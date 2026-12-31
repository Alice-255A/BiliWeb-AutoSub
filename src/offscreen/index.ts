import { toSimplifiedChinese } from '@/shared/chinese-script';
import { resolveTargetLanguage, shouldTranslateLanguage } from '@/shared/languages';
import { deleteLocalOpfsModel, listLocalOpfsModels } from '@/shared/opfs-models';
import {
  ASR_MODEL_CATALOG,
  NLLB_TRANSLATION_MODEL_ID,
  type AsrModelId,
  type EngineStatus,
  type ExtensionSettings,
  type ModelCacheEntry,
  type RuntimeMessage,
  type SubtitleCue,
  type TranslationEngineUsed,
} from '@/shared/types';
import type {
  AsrSpeechChunkInput,
  AsrWorkerRequest,
  AsrWorkerResponse,
} from '@/workers/asr.worker';
import { OffscreenAudioDecoder } from './audio-decoder';
import {
  LocalTranslationCoordinator,
  WorkerNllbTranslateBackend,
  type PageBridgeTranslateResponse,
} from './translator';

const TRANSFORMERS_CACHE_NAME = 'transformers-cache';
const ALL_TRACKED_MODEL_IDS: readonly string[] = [
  ...ASR_MODEL_CATALOG.map((m) => m.id),
  NLLB_TRANSLATION_MODEL_ID,
];

interface QueuedJob {
  id: string;
  segmentKey?: string;
  tabId?: number;
  videoKey: string;
  startTimeSec?: number;
  endTimeSec?: number;
  cancelled: boolean;
  cancel?: () => void;
  onCancel?: () => void;
  run: (isCancelled: () => boolean) => Promise<void>;
}

const MAX_QUEUED_JOBS_PER_VIDEO = 40;
const MAX_QUEUED_TRANSLATION_JOBS_PER_VIDEO = 40;

const audioDecoder = new OffscreenAudioDecoder();

let asrWorker: Worker | null = null;
let asrWorkerInitialized = false;
let asrSeq = 0;
let bridgeSeq = 0;
let currentBackend: 'webgpu' | 'wasm' | undefined;
let currentDtypeLabel: string | undefined;
let currentAsrModelId: AsrModelId | undefined;
let preloadNllbActive = false;
let preloadNllbTabId: number | undefined;

interface AsrRequestRoute {
  tabId?: number;
  videoKey?: string;
  isPreload?: boolean;
}
const asrRequestRoutes = new Map<string, AsrRequestRoute>();

const tabPlayheads = new Map<string, number>();

function playheadKey(tabId: number | undefined, videoKey: string): string {
  return `${tabId ?? 'any'}:${videoKey}`;
}

function getPlayheadFor(tabId: number | undefined, videoKey: string): number {
  return tabPlayheads.get(playheadKey(tabId, videoKey)) ?? 0;
}

function scoreJobPriority(job: QueuedJob): number {
  if (typeof job.startTimeSec !== 'number') return 0;
  const playhead = getPlayheadFor(job.tabId, job.videoKey);
  const start = job.startTimeSec;
  const end = job.endTimeSec ?? start;
  // Highest priority: segment covering current playhead
  if (start <= playhead + 1.0 && end >= playhead - 1.5) {
    return -1000 + Math.abs(start - playhead);
  }
  // Second: upcoming segments right ahead of playhead
  if (start >= playhead) {
    return start - playhead;
  }
  // Lowest: segments already in the past
  return 10000 + (playhead - end);
}

const asrPending = new Map<
  string,
  {
    resolve: (res: Extract<AsrWorkerResponse, { type: 'RESULT' }>) => void;
    reject: (err: Error) => void;
  }
>();

const jobQueue: QueuedJob[] = [];
let activeJob: QueuedJob | null = null;
let processingQueue = false;

const translationQueue: QueuedJob[] = [];
let activeTranslationJob: QueuedJob | null = null;
let processingTranslationQueue = false;

function getOrtBaseUrl(): string {
  return chrome.runtime.getURL('ort/');
}

function pushRuntimeMessage(message: RuntimeMessage): void {
  chrome.runtime.sendMessage(message).catch(() => {
    // Ignore when no listeners (e.g. popup/options closed or tab navigated away)
  });
}

function pushEngineStatus(
  tabId: number | undefined,
  status: EngineStatus,
  videoKey?: string
): void {
  pushRuntimeMessage({
    type: 'ENGINE_STATUS_PUSH',
    tabId,
    videoKey,
    status,
  });
}

function ensureAsrWorker(): Worker {
  if (asrWorker) return asrWorker;

  const worker = new Worker(chrome.runtime.getURL('asr.worker.js'), {
    type: 'module',
  });

  worker.addEventListener('message', (event: MessageEvent<AsrWorkerResponse>) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'PROGRESS') {
      const route = msg.requestId ? asrRequestRoutes.get(msg.requestId) : undefined;
      const targetTabId = route ? route.tabId : activeJob?.tabId;
      const targetVideoKey = route
        ? route.videoKey
        : activeJob?.videoKey;
      // Suppress stale progress from a cancelled video job unless it's an explicit preload
      if (!route?.isPreload && activeJob && activeJob.cancelled && targetVideoKey === activeJob.videoKey) {
        return;
      }

      const phase: EngineStatus['phase'] =
        msg.status === 'ready'
          ? 'loading'
          : msg.status === 'initiate' ||
              msg.status === 'download' ||
              msg.status === 'progress' ||
              msg.status === 'progress_total'
            ? 'downloading'
            : 'loading';

      pushEngineStatus(
        targetTabId,
        {
          phase,
          asrModelId: (msg.modelId as AsrModelId) ?? currentAsrModelId,
          downloadKind: 'asr',
          downloadProgress: msg.progress,
          downloadFile: msg.file ?? msg.modelId,
        },
        targetVideoKey
      );
      return;
    }

    if (msg.type === 'RESULT') {
      asrRequestRoutes.delete(msg.requestId);
      const pending = asrPending.get(msg.requestId);
      if (!pending) return;
      asrPending.delete(msg.requestId);
      pending.resolve(msg);
    }
  });

  worker.addEventListener('error', (err) => {
    const error = new Error(err.message || 'Whisper ASR worker crashed');
    for (const [, pending] of asrPending) {
      pending.reject(error);
    }
    asrPending.clear();
    asrRequestRoutes.clear();
    asrWorker?.terminate();
    asrWorker = null;
    asrWorkerInitialized = false;
  });

  asrWorker = worker;
  return worker;
}

async function callAsrWorker(
  request: AsrWorkerRequest,
  transfer?: Transferable[],
  route?: AsrRequestRoute
): Promise<Extract<AsrWorkerResponse, { type: 'RESULT' }>> {
  const worker = ensureAsrWorker();

  if (!asrWorkerInitialized && request.type !== 'INIT') {
    const initId = `asr-init-${++asrSeq}`;
    await new Promise<void>((resolve, reject) => {
      asrPending.set(initId, {
        resolve: () => resolve(),
        reject,
      });
      worker.postMessage({
        type: 'INIT',
        requestId: initId,
        ortBaseUrl: getOrtBaseUrl(),
      } satisfies AsrWorkerRequest);
    });
    asrWorkerInitialized = true;
  }

  const requestId =
    'requestId' in request && request.requestId
      ? request.requestId
      : `asr-${++asrSeq}`;

  if (route) {
    asrRequestRoutes.set(requestId, route);
  }

  return new Promise((resolve, reject) => {
    asrPending.set(requestId, { resolve, reject });
    const payload = { ...request, requestId };
    if (transfer && transfer.length > 0) {
      worker.postMessage(payload, transfer);
    } else {
      worker.postMessage(payload);
    }
  });
}

async function requestPageBridgeTranslate(req: {
  tabId: number;
  sourceLang: string;
  targetLang: string;
  text: string;
}): Promise<PageBridgeTranslateResponse> {
  const requestId = `page-tr-${++bridgeSeq}`;
  const res = (await chrome.runtime.sendMessage({
    type: 'OFFSCREEN_REQUEST_PAGE_TRANSLATE',
    tabId: req.tabId,
    requestId,
    sourceLang: req.sourceLang,
    targetLang: req.targetLang,
    text: req.text,
  } satisfies RuntimeMessage)) as PageBridgeTranslateResponse | undefined;

  return res ?? { ok: false, error: 'No response from page translation bridge' };
}

const translator = new LocalTranslationCoordinator({
  cacheCapacity: 2000,
  pageBridgeTranslate: requestPageBridgeTranslate,
  createNllbBackend: () =>
    new WorkerNllbTranslateBackend({
      workerUrl: chrome.runtime.getURL('translate.worker.js'),
      ortBaseUrl: getOrtBaseUrl(),
      onProgress: (ev) => {
        const isReady = ev.status === 'ready';
        if (preloadNllbActive) {
          // Explicit Options preload: report full downloading phase for the Options progress bar
          pushEngineStatus(
            preloadNllbTabId,
            {
              phase: isReady ? 'running' : 'downloading',
              asrModelId: currentAsrModelId,
              backend: currentBackend,
              asrDtypeLabel: currentDtypeLabel,
              downloadKind: 'translation',
              downloadProgress: ev.progress,
              downloadFile: ev.file ?? ev.modelId,
            },
            undefined
          );
        }
        // During active video playback, report NLLB download progress in dedicated fields
        // WITHOUT clobbering the running ASR phase or flashing overlay toasts over live subtitles!
        const trJob = activeTranslationJob;
        if (trJob && !trJob.cancelled && typeof trJob.tabId === 'number') {
          pushEngineStatus(
            trJob.tabId,
            {
              phase: 'running',
              asrModelId: currentAsrModelId,
              backend: currentBackend,
              asrDtypeLabel: currentDtypeLabel,
              translationDownloadProgress: isReady ? undefined : ev.progress,
              translationDownloadFile: isReady ? undefined : (ev.file ?? ev.modelId),
            },
            trJob.videoKey
          );
        }
      },
    }),
});

function enqueueJob(job: QueuedJob): void {
  jobQueue.push(job);

  // Bound per-video queued backlog so Bilibili's aggressive DASH prebuffer never stalls seeks/switches.
  const sameVideoIndices: number[] = [];
  for (let i = 0; i < jobQueue.length; i++) {
    const q = jobQueue[i];
    if (q.tabId === job.tabId && q.videoKey === job.videoKey) {
      sameVideoIndices.push(i);
    }
  }
  while (sameVideoIndices.length > MAX_QUEUED_JOBS_PER_VIDEO) {
    // Drop the lowest-priority (furthest from playhead) segment for this video
    let worstIdxPos = 0;
    let worstScore = Number.NEGATIVE_INFINITY;
    for (let k = 0; k < sameVideoIndices.length; k++) {
      const score = scoreJobPriority(jobQueue[sameVideoIndices[k]]);
      if (score > worstScore) {
        worstScore = score;
        worstIdxPos = k;
      }
    }
    const dropIdx = sameVideoIndices[worstIdxPos];
    const dropped = jobQueue[dropIdx];
    dropped.cancelled = true;
    dropped.onCancel?.();
    jobQueue.splice(dropIdx, 1);
    sameVideoIndices.splice(worstIdxPos, 1);
    for (let k = worstIdxPos; k < sameVideoIndices.length; k++) {
      sameVideoIndices[k]--;
    }
  }

  void drainQueue();
}

function dequeueNextPrioritizedJob(): QueuedJob | undefined {
  if (jobQueue.length === 0) return undefined;
  let bestIdx = 0;
  let bestScore = scoreJobPriority(jobQueue[0]);
  for (let i = 1; i < jobQueue.length; i++) {
    const s = scoreJobPriority(jobQueue[i]);
    if (s < bestScore) {
      bestScore = s;
      bestIdx = i;
    }
  }
  return jobQueue.splice(bestIdx, 1)[0];
}

async function drainQueue(): Promise<void> {
  if (processingQueue) return;
  processingQueue = true;

  try {
    while (jobQueue.length > 0) {
      const next = dequeueNextPrioritizedJob();
      if (!next) continue;
      if (next.cancelled) {
        next.onCancel?.();
        continue;
      }

      activeJob = next;

      try {
        const cancelPromise = new Promise<void>((resolve) => {
          next.cancel = resolve;
        });
        await Promise.race([
          next.run(() => next.cancelled),
          cancelPromise,
        ]);
      } catch (err) {
        if (!next.cancelled) {
          pushEngineStatus(
            next.tabId,
            {
              phase: 'error',
              asrModelId: currentAsrModelId,
              backend: currentBackend,
              asrDtypeLabel: currentDtypeLabel,
              errorMessage: err instanceof Error ? err.message : String(err),
            },
            next.videoKey
          );
        }
      } finally {
        next.cancel = undefined;
        if (activeJob === next) {
          activeJob = null;
        }
      }
    }
  } finally {
    processingQueue = false;
  }
}

function enqueueTranslationJob(job: QueuedJob): void {
  translationQueue.push(job);

  // Bound per-video queued translation backlog so rapid MSE prebuffer never builds a huge
  // FIFO wall of future segments ahead of the live playhead (especially on CPU NLLB).
  const sameVideoIndices: number[] = [];
  for (let i = 0; i < translationQueue.length; i++) {
    const q = translationQueue[i];
    if (q.tabId === job.tabId && q.videoKey === job.videoKey) {
      sameVideoIndices.push(i);
    }
  }
  while (sameVideoIndices.length > MAX_QUEUED_TRANSLATION_JOBS_PER_VIDEO) {
    let worstIdxPos = 0;
    let worstScore = Number.NEGATIVE_INFINITY;
    for (let k = 0; k < sameVideoIndices.length; k++) {
      const score = scoreJobPriority(translationQueue[sameVideoIndices[k]]);
      if (score > worstScore) {
        worstScore = score;
        worstIdxPos = k;
      }
    }
    const dropIdx = sameVideoIndices[worstIdxPos];
    translationQueue[dropIdx].cancelled = true;
    translationQueue.splice(dropIdx, 1);
    sameVideoIndices.splice(worstIdxPos, 1);
    for (let k = worstIdxPos; k < sameVideoIndices.length; k++) {
      sameVideoIndices[k]--;
    }
  }

  void drainTranslationQueue();
}

function dequeueNextPrioritizedTranslationJob(): QueuedJob | undefined {
  if (translationQueue.length === 0) return undefined;
  let bestIdx = 0;
  let bestScore = scoreJobPriority(translationQueue[0]);
  for (let i = 1; i < translationQueue.length; i++) {
    const s = scoreJobPriority(translationQueue[i]);
    if (s < bestScore) {
      bestScore = s;
      bestIdx = i;
    }
  }
  return translationQueue.splice(bestIdx, 1)[0];
}

async function drainTranslationQueue(): Promise<void> {
  if (processingTranslationQueue) return;
  processingTranslationQueue = true;

  try {
    while (translationQueue.length > 0) {
      const next = dequeueNextPrioritizedTranslationJob();
      if (!next || next.cancelled) continue;

      activeTranslationJob = next;

      try {
        const cancelPromise = new Promise<void>((resolve) => {
          next.cancel = resolve;
        });
        await Promise.race([
          next.run(() => next.cancelled),
          cancelPromise,
        ]);
      } catch {
        // Translation failures must never break ASR subtitle rendering
      } finally {
        next.cancel = undefined;
        if (activeTranslationJob === next) {
          activeTranslationJob = null;
        }
      }
    }
  } finally {
    processingTranslationQueue = false;
  }
}

function matchesJobFilter(
  job: QueuedJob,
  tabId?: number,
  videoKey?: string
): boolean {
  const hasTab = typeof tabId === 'number';
  const hasVideo = Boolean(videoKey);
  if (hasTab && hasVideo) {
    return job.tabId === tabId && job.videoKey === videoKey;
  }
  if (hasVideo) {
    return job.videoKey === videoKey;
  }
  if (hasTab) {
    return job.tabId === tabId;
  }
  return true;
}

function cancelTranslationJobs(
  tabId?: number,
  videoKey?: string,
  abortNllbDownload = false
): void {
  for (let i = translationQueue.length - 1; i >= 0; i--) {
    if (matchesJobFilter(translationQueue[i], tabId, videoKey)) {
      translationQueue[i].cancelled = true;
      translationQueue.splice(i, 1);
    }
  }

  if (activeTranslationJob && matchesJobFilter(activeTranslationJob, tabId, videoKey)) {
    activeTranslationJob.cancelled = true;
    activeTranslationJob.cancel?.();
    // Only abort an in-flight NLLB download when explicitly requested (e.g. user turned
    // translation OFF or switched to chrome-builtin), NEVER on routine video switching
    // (otherwise browsing between videos repeatedly restarts the 853MB NLLB download from 0%)
    // and NEVER while an explicit Options preload is running.
    if (abortNllbDownload && !preloadNllbActive) {
      translator.disposeNllbIfLoading();
    }
  }
}

function cancelVideoJobs(tabId?: number, videoKey?: string): void {
  for (let i = jobQueue.length - 1; i >= 0; i--) {
    if (matchesJobFilter(jobQueue[i], tabId, videoKey)) {
      jobQueue[i].cancelled = true;
      jobQueue[i].onCancel?.();
      jobQueue.splice(i, 1);
    }
  }

  if (activeJob && matchesJobFilter(activeJob, tabId, videoKey)) {
    activeJob.cancelled = true;
    activeJob.cancel?.();
    activeJob.onCancel?.();
  }

  cancelTranslationJobs(tabId, videoKey);

  if (typeof tabId === 'number' && !videoKey) {
    const prefix = `${tabId}:`;
    for (const key of tabPlayheads.keys()) {
      if (key.startsWith(prefix)) {
        tabPlayheads.delete(key);
      }
    }
  } else if (videoKey) {
    tabPlayheads.delete(playheadKey(tabId, videoKey));
  }

  if (asrWorker) {
    asrWorker.postMessage({
      type: 'RESET_VIDEO',
      videoKey,
    } satisfies AsrWorkerRequest);
  }
}

function handleSeekVideoJobs(
  tabId: number | undefined,
  videoKey: string,
  currentTimeSec: number
): string[] {
  tabPlayheads.set(playheadKey(tabId, videoKey), Math.max(0, currentTimeSec));
  const cancelledSegmentKeys: string[] = [];

  for (let i = jobQueue.length - 1; i >= 0; i--) {
    const job = jobQueue[i];
    if (!matchesJobFilter(job, tabId, videoKey)) continue;
    if (typeof job.startTimeSec !== 'number') continue;
    const end = job.endTimeSec ?? job.startTimeSec;
    if (end < currentTimeSec - 2.0 || job.startTimeSec > currentTimeSec + 45.0) {
      job.cancelled = true;
      if (job.segmentKey) {
        cancelledSegmentKeys.push(job.segmentKey);
      }
      job.onCancel?.();
      jobQueue.splice(i, 1);
    }
  }

  if (
    activeJob &&
    matchesJobFilter(activeJob, tabId, videoKey) &&
    typeof activeJob.startTimeSec === 'number'
  ) {
    const end = activeJob.endTimeSec ?? activeJob.startTimeSec;
    if (end < currentTimeSec - 8.0 || activeJob.startTimeSec > currentTimeSec + 20.0) {
      activeJob.cancelled = true;
      if (activeJob.segmentKey) {
        cancelledSegmentKeys.push(activeJob.segmentKey);
      }
      activeJob.cancel?.();
      activeJob.onCancel?.();
    }
  }

  // Keep queued translation jobs intact (dequeueNextPrioritizedTranslationJob already prioritizes
  // the new playhead first); only preempt an in-flight far-away translation job so the seeked
  // scene translates without waiting behind distant cues.
  if (
    activeTranslationJob &&
    matchesJobFilter(activeTranslationJob, tabId, videoKey) &&
    typeof activeTranslationJob.startTimeSec === 'number'
  ) {
    const end = activeTranslationJob.endTimeSec ?? activeTranslationJob.startTimeSec;
    if (end < currentTimeSec - 8.0 || activeTranslationJob.startTimeSec > currentTimeSec + 20.0) {
      activeTranslationJob.cancelled = true;
      activeTranslationJob.cancel?.();
    }
  }

  return cancelledSegmentKeys;
}

async function runCueTranslationBatch(params: {
  tabId?: number;
  videoKey: string;
  cues: Array<{ id: string; text: string; sourceLang: string }>;
  targetLang: string;
  settings: ExtensionSettings;
  isCancelled: () => boolean;
}): Promise<void> {
  const { tabId, videoKey, cues, targetLang, settings, isCancelled } = params;
  if (cues.length === 0 || !settings.translationEnabled) return;

  let lastEngine: TranslationEngineUsed = 'none';
  let downloadNeeded: { sourceLang: string; targetLang: string } | null = null;
  let notifiedDownloadPair = '';

  for (const item of cues) {
    if (isCancelled()) return;
    if (!shouldTranslateLanguage(item.sourceLang, targetLang, settings.translationEnabled)) {
      continue;
    }

    // Surface 1-click Chrome offline pack banner IMMEDIATELY before any slow NLLB download
    if (
      settings.translationEngine === 'auto' ||
      settings.translationEngine === 'chrome-builtin'
    ) {
      const pairKey = `${item.sourceLang}->${targetLang}`;
      if (notifiedDownloadPair !== pairKey) {
        const chromeAvail = await translator.checkChromeAvailability(
          item.sourceLang,
          targetLang
        );
        if (isCancelled()) return;
        if (chromeAvail === 'downloadable' || chromeAvail === 'downloading') {
          notifiedDownloadPair = pairKey;
          downloadNeeded = { sourceLang: item.sourceLang, targetLang };
          pushEngineStatus(
            tabId,
            {
              phase: 'running',
              backend: currentBackend,
              asrDtypeLabel: currentDtypeLabel,
              asrModelId: currentAsrModelId,
              effectiveTargetLanguage: targetLang,
              translationDownloadNeeded: downloadNeeded,
            },
            videoKey
          );
        }
      }
    }

    const res = await translator.translate({
      text: item.text,
      sourceLang: item.sourceLang,
      targetLang,
      settings,
      tabId,
    });
    if (isCancelled()) return;

    if (res.downloadNeeded) {
      downloadNeeded = res.downloadNeeded;
    } else if (res.engine === 'chrome-builtin') {
      downloadNeeded = null;
    }

    if (res.translatedText) {
      lastEngine = res.engine;
      pushRuntimeMessage({
        type: 'TRANSLATED_CUES_PUSH',
        tabId,
        videoKey,
        translations: [
          {
            id: item.id,
            translatedText: res.translatedText,
            targetLang,
            engine: res.engine,
          },
        ],
      });
    }
  }

  if (isCancelled()) return;

  pushEngineStatus(
    tabId,
    {
      phase: 'running',
      backend: currentBackend,
      asrDtypeLabel: currentDtypeLabel,
      asrModelId: currentAsrModelId,
      effectiveTargetLanguage: targetLang,
      translationEngine: lastEngine,
      translationDownloadNeeded: downloadNeeded,
    },
    videoKey
  );
}

interface TranscriptionPipelineResult {
  outcome: 'done' | 'skipped' | 'cancelled';
  inferenceMs?: number;
}

async function runTranscriptionPipeline(params: {
  jobId: string;
  tabId?: number;
  videoKey: string;
  pcm16k: Float32Array;
  startTimeSec: number;
  durationSec: number;
  settings: ExtensionSettings;
  browserLanguage: string;
  audioMode: 'mse' | 'stream';
  isCancelled: () => boolean;
}): Promise<TranscriptionPipelineResult> {
  const {
    jobId,
    tabId,
    videoKey,
    pcm16k,
    startTimeSec,
    durationSec,
    settings,
    browserLanguage,
    audioMode,
    isCancelled,
  } = params;

  const bufferedUntilSec = startTimeSec + Math.max(0, durationSec);
  const effectiveTarget = resolveTargetLanguage(
    settings.targetLanguage,
    browserLanguage
  );

  if (isCancelled()) return { outcome: 'cancelled' };

  // Skip already-passed segments that finished well behind the current playhead when
  // WASM or a busy worker was catching up (AudioCoordinator keeps skipped segments pending
  // in case the user rewinds to them later).
  const currentPlayhead = getPlayheadFor(tabId, videoKey);
  if (
    audioMode === 'mse' &&
    currentPlayhead > 5 &&
    startTimeSec + Math.max(0, durationSec) < currentPlayhead - 3.0
  ) {
    return { outcome: 'skipped' };
  }

  const speechChunks: AsrSpeechChunkInput[] = audioDecoder.segmentSpeech(
    pcm16k,
    startTimeSec
  );

  if (speechChunks.length === 0) {
    pushEngineStatus(
      tabId,
      {
        phase: 'running',
        backend: currentBackend,
        asrDtypeLabel: currentDtypeLabel,
        asrModelId: settings.asrModelId,
        effectiveTargetLanguage: effectiveTarget,
        audioMode,
        bufferedUntilSec,
      },
      videoKey
    );
    return { outcome: 'done', inferenceMs: 0 };
  }

  const ownedChunks: AsrSpeechChunkInput[] = speechChunks.map((c) => ({
    startTimeSec: c.startTimeSec,
    endTimeSec: c.endTimeSec,
    audio: new Float32Array(c.audio),
  }));
  const transferables: Transferable[] = ownedChunks.map((c) => c.audio.buffer);
  const asrRes = await callAsrWorker(
    {
      type: 'TRANSCRIBE',
      requestId: `asr-job-${jobId}-${++asrSeq}`,
      videoKey,
      chunks: ownedChunks,
      settings,
      ortBaseUrl: getOrtBaseUrl(),
    },
    transferables,
    { tabId, videoKey, isPreload: false }
  );

  if (isCancelled()) return { outcome: 'cancelled' };

  if (!asrRes.ok) {
    throw new Error(asrRes.error);
  }

  const inferenceMs = asrRes.inferenceMs;

  currentBackend = asrRes.backend ?? currentBackend;
  currentDtypeLabel = asrRes.dtypeLabel ?? currentDtypeLabel;
  currentAsrModelId = asrRes.modelId ?? settings.asrModelId;

  const rawCues = asrRes.cues ?? [];
  const detectedLanguage = asrRes.detectedLanguage ?? 'unknown';

  // For real-time AudioWorklet stream mode at non-1x playbackRate (e.g. 1.5x / 2x),
  // durationSec reflects video timeline span while pcm16k length reflects wall-clock audio.
  // Proportionally remap recognized cue offsets across the true video timeline window.
  const pcmWallDurSec = pcm16k.length / 16000;
  const rawTimeScale =
    audioMode === 'stream' && pcmWallDurSec > 0.1 && durationSec > 0.1
      ? durationSec / pcmWallDurSec
      : 1;
  const streamTimeScale =
    Math.abs(rawTimeScale - 1) > 0.03
      ? Math.max(0.25, Math.min(4.0, rawTimeScale))
      : 1;

  let lastTranslationEngine: TranslationEngineUsed = 'none';
  const cues: SubtitleCue[] = [];
  const cuesNeedingTranslation: Array<{ id: string; text: string; sourceLang: string }> = [];
  const now = Date.now();

  for (let i = 0; i < rawCues.length; i++) {
    if (isCancelled()) return { outcome: 'cancelled' };
    const raw = rawCues[i];
    const cueLang = raw.detectedLang || detectedLanguage;
    // Whisper frequently mixes Traditional Chinese characters into Mandarin (<|zh|>) transcripts;
    // normalize to Simplified Chinese unless the user explicitly opted into Traditional Chinese.
    const shouldSimplifyOriginal =
      cueLang === 'zh-Hans' &&
      settings.sourceLanguage !== 'zh-Hant' &&
      effectiveTarget !== 'zh-Hant';
    const originalText = shouldSimplifyOriginal
      ? toSimplifiedChinese(raw.text)
      : raw.text;

    const mappedStart =
      streamTimeScale !== 1
        ? startTimeSec + Math.max(0, raw.startTime - startTimeSec) * streamTimeScale
        : raw.startTime;
    const mappedEnd =
      streamTimeScale !== 1
        ? Math.max(
            mappedStart + 0.3,
            startTimeSec + Math.max(0, raw.endTime - startTimeSec) * streamTimeScale
          )
        : raw.endTime;

    const cue: SubtitleCue = {
      id: `${videoKey}:${Math.round(mappedStart * 1000)}:${i}`,
      videoKey,
      startTime: Number(mappedStart.toFixed(2)),
      endTime: Number(mappedEnd.toFixed(2)),
      originalText,
      detectedLang: cueLang,
      createdAt: now,
    };

    if (
      shouldTranslateLanguage(
        cueLang,
        effectiveTarget,
        settings.translationEnabled
      )
    ) {
      // Attach instant LRU cache hits synchronously; queue uncached lines asynchronously
      const cached = translator.getCachedTranslation(
        cueLang,
        effectiveTarget,
        originalText,
        settings.translationEngine
      );
      if (cached) {
        cue.translatedText = cached.translatedText;
        cue.targetLang = effectiveTarget;
        cue.translationEngine = cached.engine;
        lastTranslationEngine = cached.engine;
      } else {
        cuesNeedingTranslation.push({
          id: cue.id,
          text: originalText,
          sourceLang: cueLang,
        });
      }
    }

    cues.push(cue);
  }

  if (isCancelled()) return { outcome: 'cancelled' };

  // Push recognized cues IMMEDIATELY so subtitles render with zero translation blocking
  if (cues.length > 0) {
    pushRuntimeMessage({
      type: 'CUES_READY_PUSH',
      tabId,
      videoKey,
      cues,
      detectedLanguage,
      bufferedUntilSec,
      audioMode,
    });
  }

  const sameLanguageAsTarget =
    detectedLanguage !== 'unknown' &&
    !shouldTranslateLanguage(detectedLanguage, effectiveTarget, settings.translationEnabled);

  pushEngineStatus(
    tabId,
    {
      phase: 'running',
      backend: currentBackend,
      asrDtypeLabel: currentDtypeLabel,
      asrModelId: currentAsrModelId,
      ...(detectedLanguage !== 'unknown' ? { detectedLanguage } : {}),
      effectiveTargetLanguage: effectiveTarget,
      ...(lastTranslationEngine !== 'none'
        ? { translationEngine: lastTranslationEngine }
        : sameLanguageAsTarget
          ? { translationEngine: 'none' }
          : {}),
      ...(sameLanguageAsTarget ? { translationDownloadNeeded: null } : {}),
      audioMode,
      bufferedUntilSec,
      errorMessage: undefined,
    },
    videoKey
  );

  // Translate asynchronously on the separate translation queue prioritized by current playhead
  if (cuesNeedingTranslation.length > 0) {
    enqueueTranslationJob({
      id: `auto-tr-${jobId}`,
      tabId,
      videoKey,
      startTimeSec,
      endTimeSec: startTimeSec + Math.max(0, durationSec),
      cancelled: false,
      run: async (isTransCancelled) => {
        await runCueTranslationBatch({
          tabId,
          videoKey,
          cues: cuesNeedingTranslation,
          targetLang: effectiveTarget,
          settings,
          isCancelled: isTransCancelled,
        });
      },
    });
  }

  return { outcome: 'done', inferenceMs };
}

async function getModelCacheStatus(): Promise<ModelCacheEntry[]> {
  // Note: Whisper & NLLB encoder-decoder models require BOTH encoder and decoder .onnx weights;
  // counting a single .onnx file as "cached" misreports half-downloaded models as complete.
  const browserStats = new Map<
    string,
    {
      fileCount: number;
      totalBytes: number;
      hasEncoder: boolean;
      hasDecoder: boolean;
      hasWeights: boolean;
    }
  >();

  if (typeof caches !== 'undefined') {
    try {
      const cache = await caches.open(TRANSFORMERS_CACHE_NAME);
      const requests = await cache.keys();

      const seenModelFiles = new Set<string>();
      for (const request of requests) {
        const url = decodeURIComponent(request.url);
        const matchedModel = ALL_TRACKED_MODEL_IDS.find((id) => url.includes(id));
        if (!matchedModel) continue;

        // Deduplicate identical model files cached under multiple mirrors (hf-mirror vs huggingface)
        const idx = url.indexOf(matchedModel);
        const canonicalRel = url.slice(idx).split('?')[0].split('#')[0];
        if (seenModelFiles.has(canonicalRel)) continue;
        seenModelFiles.add(canonicalRel);

        let size = 0;
        try {
          const resp = await cache.match(request);
          if (resp) {
            const headerLen = resp.headers.get('content-length');
            if (headerLen && /^\d+$/.test(headerLen)) {
              size = Number(headerLen);
            } else {
              const blob = await resp.blob();
              size = blob.size;
            }
          }
        } catch {
          // Ignore per-entry size read failure
        }

        const prev = browserStats.get(matchedModel) ?? {
          fileCount: 0,
          totalBytes: 0,
          hasEncoder: false,
          hasDecoder: false,
          hasWeights: false,
        };
        prev.fileCount += 1;
        prev.totalBytes += size;
        if (/\.(onnx|onnx_data)(\?|$)/i.test(url)) {
          if (/encoder/i.test(url)) prev.hasEncoder = true;
          if (/decoder/i.test(url)) prev.hasDecoder = true;
          prev.hasWeights = prev.hasEncoder && prev.hasDecoder;
        }
        browserStats.set(matchedModel, prev);
      }
    } catch {
      // Ignore Cache API inspection failures
    }
  }

  const opfsEntries = await listLocalOpfsModels();
  const opfsMap = new Map<string, ModelCacheEntry>();
  for (const entry of opfsEntries) {
    opfsMap.set(entry.modelId, entry);
  }

  const results: ModelCacheEntry[] = [];
  for (const modelId of ALL_TRACKED_MODEL_IDS) {
    const bStat = browserStats.get(modelId);
    const oStat = opfsMap.get(modelId);

    if (oStat?.cached && (!bStat || !bStat.hasWeights)) {
      results.push(oStat);
    } else if (bStat && bStat.hasWeights) {
      results.push({
        modelId,
        cached: true,
        fileCount: bStat.fileCount,
        totalBytes: bStat.totalBytes,
        source: 'browser-cache',
      });
    } else if (oStat?.cached) {
      results.push(oStat);
    } else if (bStat && bStat.fileCount > 0) {
      // Partial download (metadata only, missing ONNX weights)
      results.push({
        modelId,
        cached: false,
        fileCount: bStat.fileCount,
        totalBytes: bStat.totalBytes,
        source: 'browser-cache',
      });
    } else {
      results.push({
        modelId,
        cached: false,
        fileCount: 0,
        totalBytes: 0,
        source: 'none',
      });
    }
  }

  return results;
}

async function clearModelCache(modelId?: string): Promise<void> {
  if (typeof caches !== 'undefined') {
    try {
      if (modelId) {
        const cache = await caches.open(TRANSFORMERS_CACHE_NAME);
        const requests = await cache.keys();
        const encoded = encodeURIComponent(modelId);
        for (const req of requests) {
          const decodedUrl = decodeURIComponent(req.url);
          if (decodedUrl.includes(modelId) || req.url.includes(encoded)) {
            await cache.delete(req);
          }
        }
      } else {
        await caches.delete(TRANSFORMERS_CACHE_NAME);
      }
    } catch {
      // Ignore Cache API deletion errors
    }
  }

  await deleteLocalOpfsModel(modelId);

  if (!modelId || modelId === currentAsrModelId || asrWorkerInitialized) {
    if (asrWorker) {
      try {
        await callAsrWorker({
          type: 'UNLOAD',
          requestId: `asr-unload-${++asrSeq}`,
        });
      } catch {
        // Ignore unload failures
      }
    }
    if (!modelId || modelId === currentAsrModelId) {
      currentAsrModelId = undefined;
      currentDtypeLabel = undefined;
    }
  }

  if (!modelId || modelId === NLLB_TRANSLATION_MODEL_ID) {
    translator.disposeNllb();
    if (!modelId) {
      translator.clearCache();
    }
  }
}

chrome.runtime.onMessage.addListener((message: RuntimeMessage, sender, sendResponse) => {
  if (
    !message ||
    typeof message !== 'object' ||
    !('target' in message) ||
    message.target !== 'offscreen'
  ) {
    return false;
  }

  switch (message.type) {
    case 'TRANSCRIBE_FMP4': {
      const tabId = message.tabId ?? sender.tab?.id;
      if (typeof message.playheadSec === 'number' && Number.isFinite(message.playheadSec)) {
        tabPlayheads.set(playheadKey(tabId, message.videoKey), Math.max(0, message.playheadSec));
      }
      let settled = false;
      const emitSettled = (
        outcome: 'done' | 'skipped' | 'cancelled' | 'failed',
        asrDurationMs?: number
      ) => {
        if (settled) return;
        settled = true;
        pushRuntimeMessage({
          type: 'MSE_JOB_SETTLED_PUSH',
          tabId,
          videoKey: message.videoKey,
          jobId: message.jobId,
          segmentKey: message.segmentKey,
          startTimeSec: message.startTimeSec,
          durationSec: message.durationSec,
          outcome,
          asrDurationMs,
        });
      };

      enqueueJob({
        id: message.jobId,
        segmentKey: message.segmentKey,
        tabId,
        videoKey: message.videoKey,
        startTimeSec: message.startTimeSec,
        endTimeSec: message.startTimeSec + Math.max(0, message.durationSec),
        cancelled: false,
        onCancel: () => emitSettled('cancelled'),
        run: async (isCancelled) => {
          let pcm16k: Float32Array;
          try {
            pcm16k = await audioDecoder.decodeFmp4Base64To16kMono(
              message.fmp4Base64
            );
          } catch (decodeErr) {
            if (isCancelled()) {
              emitSettled('cancelled');
              return;
            }
            const errMsg = decodeErr instanceof Error ? decodeErr.message : String(decodeErr);
            pushRuntimeMessage({
              type: 'AUDIO_DECODE_FAILED_PUSH',
              tabId,
              videoKey: message.videoKey,
              mimeType: message.mimeType,
              error: errMsg,
            });
            emitSettled('failed');
            return;
          }
          if (isCancelled()) {
            emitSettled('cancelled');
            return;
          }
          try {
            const res = await runTranscriptionPipeline({
              jobId: message.jobId,
              tabId,
              videoKey: message.videoKey,
              pcm16k,
              startTimeSec: message.startTimeSec,
              durationSec: message.durationSec,
              settings: message.settings,
              browserLanguage: message.browserLanguage,
              audioMode: 'mse',
              isCancelled,
            });
            emitSettled(res.outcome, res.inferenceMs);
          } catch (err) {
            emitSettled(isCancelled() ? 'cancelled' : 'failed');
            throw err;
          }
        },
      });
      sendResponse({ ok: true, queued: true, jobId: message.jobId });
      return false;
    }

    case 'TRANSCRIBE_PCM16': {
      const tabId = message.tabId ?? sender.tab?.id;
      enqueueJob({
        id: message.jobId,
        tabId,
        videoKey: message.videoKey,
        startTimeSec: message.startTimeSec,
        endTimeSec: message.startTimeSec + Math.max(0, message.durationSec),
        cancelled: false,
        run: async (isCancelled) => {
          const pcm16k = audioDecoder.decodePcm16Base64To16k(
            message.pcm16Base64,
            message.sampleRate
          );
          if (isCancelled()) return;
          await runTranscriptionPipeline({
            jobId: message.jobId,
            tabId,
            videoKey: message.videoKey,
            pcm16k,
            startTimeSec: message.startTimeSec,
            durationSec: message.durationSec,
            settings: message.settings,
            browserLanguage: message.browserLanguage,
            audioMode: 'stream',
            isCancelled,
          });
        },
      });
      sendResponse({ ok: true, queued: true, jobId: message.jobId });
      return false;
    }

    case 'TRANSLATE_CUES': {
      const tabId = message.tabId ?? sender.tab?.id;
      enqueueTranslationJob({
        id: message.jobId,
        tabId,
        videoKey: message.videoKey,
        cancelled: false,
        run: async (isCancelled) => {
          await runCueTranslationBatch({
            tabId,
            videoKey: message.videoKey,
            cues: message.cues,
            targetLang: message.targetLang,
            settings: message.settings,
            isCancelled,
          });
        },
      });
      sendResponse({ ok: true, queued: true, jobId: message.jobId });
      return false;
    }

    case 'CHROME_TRANSLATION_PACK_READY': {
      const tabId = sender.tab?.id;
      // Abort any slow in-flight NLLB download/queue so re-translation uses Chrome Built-in immediately
      cancelTranslationJobs(tabId, undefined, true);
      if (!preloadNllbActive) {
        translator.disposeNllb();
      }
      sendResponse({ ok: true });
      return false;
    }

    case 'CANCEL_VIDEO_JOBS': {
      const tabId = message.tabId ?? sender.tab?.id;
      cancelVideoJobs(tabId, message.videoKey);
      sendResponse({ ok: true });
      return false;
    }

    case 'CANCEL_TRANSLATION_JOBS': {
      const tabId = message.tabId ?? sender.tab?.id;
      cancelTranslationJobs(tabId, message.videoKey, Boolean(message.abortNllbDownload));
      sendResponse({ ok: true });
      return false;
    }

    case 'SEEK_VIDEO_JOBS': {
      const tabId = message.tabId ?? sender.tab?.id;
      const cancelledSegmentKeys = handleSeekVideoJobs(
        tabId,
        message.videoKey,
        message.currentTimeSec
      );
      sendResponse({ ok: true, cancelledSegmentKeys });
      return false;
    }

    case 'UPDATE_PLAYHEAD': {
      const tabId = message.tabId ?? sender.tab?.id;
      if (Number.isFinite(message.currentTimeSec)) {
        tabPlayheads.set(
          playheadKey(tabId, message.videoKey),
          Math.max(0, message.currentTimeSec)
        );
      }
      sendResponse({ ok: true });
      return false;
    }

    case 'PRELOAD_MODEL': {
      callAsrWorker(
        {
          type: 'LOAD_MODEL',
          requestId: `asr-preload-${++asrSeq}`,
          modelId: message.modelId,
          settings: message.settings,
          ortBaseUrl: getOrtBaseUrl(),
        },
        undefined,
        { tabId: sender.tab?.id, videoKey: undefined, isPreload: true }
      )
        .then((res) => {
          if (res.ok) {
            currentBackend = res.backend ?? currentBackend;
            currentDtypeLabel = res.dtypeLabel ?? currentDtypeLabel;
            currentAsrModelId = res.modelId ?? message.modelId;
            sendResponse({
              ok: true,
              backend: currentBackend,
              dtypeLabel: currentDtypeLabel,
            });
          } else {
            sendResponse({ ok: false, error: res.error });
          }
        })
        .catch((err) => {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      return true;
    }

    case 'PRELOAD_TRANSLATOR_MODEL': {
      preloadNllbActive = true;
      preloadNllbTabId = sender.tab?.id;
      translator
        .preloadNllb(message.settings)
        .then(() => sendResponse({ ok: true }))
        .catch((err) =>
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        )
        .finally(() => {
          preloadNllbActive = false;
          preloadNllbTabId = undefined;
        });
      return true;
    }

    case 'GET_MODEL_CACHE_STATUS': {
      getModelCacheStatus()
        .then((entries) => sendResponse({ ok: true, entries }))
        .catch((err) =>
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      return true;
    }

    case 'CLEAR_MODEL_CACHE': {
      clearModelCache(message.modelId)
        .then(() => sendResponse({ ok: true }))
        .catch((err) =>
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      return true;
    }

    default:
      return false;
  }
});
