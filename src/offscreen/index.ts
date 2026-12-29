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
  tabId?: number;
  videoKey: string;
  cancelled: boolean;
  run: (isCancelled: () => boolean) => Promise<void>;
}

const audioDecoder = new OffscreenAudioDecoder();

let asrWorker: Worker | null = null;
let asrWorkerInitialized = false;
let asrSeq = 0;
let bridgeSeq = 0;
let currentBackend: 'webgpu' | 'wasm' | undefined;
let currentAsrModelId: AsrModelId | undefined;
let activeStatusTabId: number | undefined;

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

function getOrtBaseUrl(): string {
  return chrome.runtime.getURL('ort/');
}

function pushRuntimeMessage(message: RuntimeMessage): void {
  chrome.runtime.sendMessage(message).catch(() => {
    // Ignore when no listeners (e.g. popup/options closed or tab navigated away)
  });
}

function pushEngineStatus(tabId: number | undefined, status: EngineStatus): void {
  pushRuntimeMessage({
    type: 'ENGINE_STATUS_PUSH',
    tabId,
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
      const phase: EngineStatus['phase'] =
        msg.status === 'ready'
          ? 'loading'
          : msg.status === 'initiate' ||
              msg.status === 'download' ||
              msg.status === 'progress' ||
              msg.status === 'progress_total'
            ? 'downloading'
            : 'loading';

      pushEngineStatus(activeStatusTabId, {
        phase,
        asrModelId: (msg.modelId as AsrModelId) ?? currentAsrModelId,
        backend: currentBackend,
        downloadProgress: msg.progress,
        downloadFile: msg.file ?? msg.modelId,
      });
      return;
    }

    if (msg.type === 'RESULT') {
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
    asrWorker?.terminate();
    asrWorker = null;
    asrWorkerInitialized = false;
  });

  asrWorker = worker;
  return worker;
}

async function callAsrWorker(
  request: AsrWorkerRequest,
  transfer?: Transferable[]
): Promise<Extract<AsrWorkerResponse, { type: 'RESULT' }>> {
  const worker = ensureAsrWorker();

  if (!asrWorkerInitialized && request.type !== 'INIT') {
    asrWorkerInitialized = true;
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
  }

  const requestId =
    'requestId' in request && request.requestId
      ? request.requestId
      : `asr-${++asrSeq}`;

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
        pushEngineStatus(activeStatusTabId, {
          phase: ev.status === 'ready' ? 'loading' : 'downloading',
          asrModelId: currentAsrModelId,
          backend: currentBackend,
          downloadProgress: ev.progress,
          downloadFile: ev.file ?? ev.modelId,
        });
      },
    }),
});

function enqueueJob(job: QueuedJob): void {
  jobQueue.push(job);
  void drainQueue();
}

async function drainQueue(): Promise<void> {
  if (processingQueue) return;
  processingQueue = true;

  try {
    while (jobQueue.length > 0) {
      const next = jobQueue.shift()!;
      if (next.cancelled) continue;

      activeJob = next;
      activeStatusTabId = next.tabId;

      try {
        await next.run(() => next.cancelled);
      } catch (err) {
        if (!next.cancelled) {
          pushEngineStatus(next.tabId, {
            phase: 'error',
            asrModelId: currentAsrModelId,
            backend: currentBackend,
            errorMessage: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        if (activeJob === next) {
          activeJob = null;
        }
      }
    }
  } finally {
    processingQueue = false;
  }
}

function cancelVideoJobs(tabId?: number, videoKey?: string): void {
  const matches = (job: QueuedJob): boolean => {
    if (videoKey && job.videoKey === videoKey) return true;
    if (typeof tabId === 'number' && job.tabId === tabId) return true;
    if (!videoKey && typeof tabId !== 'number') return true;
    return false;
  };

  for (let i = jobQueue.length - 1; i >= 0; i--) {
    if (matches(jobQueue[i])) {
      jobQueue[i].cancelled = true;
      jobQueue.splice(i, 1);
    }
  }

  if (activeJob && matches(activeJob)) {
    activeJob.cancelled = true;
  }

  if (asrWorker) {
    asrWorker.postMessage({
      type: 'RESET_VIDEO',
      videoKey,
    } satisfies AsrWorkerRequest);
  }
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
}): Promise<void> {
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

  if (isCancelled()) return;

  const speechChunks: AsrSpeechChunkInput[] = audioDecoder.segmentSpeech(
    pcm16k,
    startTimeSec
  );

  if (speechChunks.length === 0) {
    pushEngineStatus(tabId, {
      phase: 'running',
      backend: currentBackend,
      asrModelId: settings.asrModelId,
      effectiveTargetLanguage: effectiveTarget,
      audioMode,
      bufferedUntilSec,
    });
    return;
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
    transferables
  );

  if (isCancelled()) return;

  if (!asrRes.ok) {
    throw new Error(asrRes.error);
  }

  currentBackend = asrRes.backend ?? currentBackend;
  currentAsrModelId = asrRes.modelId ?? settings.asrModelId;

  const rawCues = asrRes.cues ?? [];
  const detectedLanguage = asrRes.detectedLanguage ?? 'unknown';

  let lastTranslationEngine: TranslationEngineUsed = 'none';
  let downloadNeeded: { sourceLang: string; targetLang: string } | null = null;

  const cues: SubtitleCue[] = [];
  const now = Date.now();

  for (let i = 0; i < rawCues.length; i++) {
    if (isCancelled()) return;
    const raw = rawCues[i];
    const cueLang = raw.detectedLang || detectedLanguage;
    const cue: SubtitleCue = {
      id: `${videoKey}:${Math.round(raw.startTime * 1000)}:${i}`,
      videoKey,
      startTime: raw.startTime,
      endTime: raw.endTime,
      originalText: raw.text,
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
      const tr = await translator.translate({
        text: raw.text,
        sourceLang: cueLang,
        targetLang: effectiveTarget,
        settings,
        tabId,
      });

      if (isCancelled()) return;

      if (tr.downloadNeeded) {
        downloadNeeded = tr.downloadNeeded;
      }
      if (tr.translatedText) {
        cue.translatedText = tr.translatedText;
        cue.targetLang = effectiveTarget;
        cue.translationEngine = tr.engine;
        lastTranslationEngine = tr.engine;
      }
    }

    cues.push(cue);
  }

  if (isCancelled()) return;

  if (cues.length > 0) {
    pushRuntimeMessage({
      type: 'CUES_READY_PUSH',
      tabId,
      videoKey,
      cues,
      detectedLanguage,
      bufferedUntilSec,
    });
  }

  pushEngineStatus(tabId, {
    phase: 'running',
    backend: currentBackend,
    asrModelId: currentAsrModelId,
    detectedLanguage,
    effectiveTargetLanguage: effectiveTarget,
    translationEngine: lastTranslationEngine,
    translationDownloadNeeded: downloadNeeded,
    audioMode,
    bufferedUntilSec,
  });
}

async function getModelCacheStatus(): Promise<ModelCacheEntry[]> {
  const browserStats = new Map<string, { fileCount: number; totalBytes: number }>();

  if (typeof caches !== 'undefined') {
    try {
      const cache = await caches.open(TRANSFORMERS_CACHE_NAME);
      const requests = await cache.keys();

      for (const request of requests) {
        const url = decodeURIComponent(request.url);
        const matchedModel = ALL_TRACKED_MODEL_IDS.find((id) => url.includes(id));
        if (!matchedModel) continue;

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
        };
        prev.fileCount += 1;
        prev.totalBytes += size;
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

    if (oStat?.cached && (!bStat || bStat.fileCount === 0)) {
      results.push(oStat);
    } else if (bStat && bStat.fileCount > 0) {
      results.push({
        modelId,
        cached: true,
        fileCount: bStat.fileCount,
        totalBytes: bStat.totalBytes,
        source: 'browser-cache',
      });
    } else if (oStat?.cached) {
      results.push(oStat);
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

  if (!modelId || modelId === currentAsrModelId) {
    if (asrWorker) {
      asrWorker.postMessage({ type: 'UNLOAD' } satisfies AsrWorkerRequest);
    }
    currentAsrModelId = undefined;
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
      enqueueJob({
        id: message.jobId,
        tabId,
        videoKey: message.videoKey,
        cancelled: false,
        run: async (isCancelled) => {
          const pcm16k = await audioDecoder.decodeFmp4Base64To16kMono(
            message.fmp4Base64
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
            audioMode: 'mse',
            isCancelled,
          });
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
      enqueueJob({
        id: message.jobId,
        tabId,
        videoKey: message.videoKey,
        cancelled: false,
        run: async (isCancelled) => {
          const translations: Array<{
            id: string;
            translatedText: string;
            targetLang: string;
            engine: TranslationEngineUsed;
          }> = [];

          let lastEngine: TranslationEngineUsed = 'none';
          let downloadNeeded: { sourceLang: string; targetLang: string } | null = null;

          for (const item of message.cues) {
            if (isCancelled()) return;
            const res = await translator.translate({
              text: item.text,
              sourceLang: item.sourceLang,
              targetLang: message.targetLang,
              settings: message.settings,
              tabId,
            });
            if (isCancelled()) return;

            if (res.downloadNeeded) {
              downloadNeeded = res.downloadNeeded;
            }
            if (res.translatedText) {
              translations.push({
                id: item.id,
                translatedText: res.translatedText,
                targetLang: message.targetLang,
                engine: res.engine,
              });
              lastEngine = res.engine;
            }
          }

          if (isCancelled()) return;

          if (translations.length > 0) {
            pushRuntimeMessage({
              type: 'TRANSLATED_CUES_PUSH',
              tabId,
              videoKey: message.videoKey,
              translations,
            });
          }

          if (downloadNeeded || lastEngine !== 'none') {
            pushEngineStatus(tabId, {
              phase: 'running',
              backend: currentBackend,
              asrModelId: currentAsrModelId,
              effectiveTargetLanguage: message.targetLang,
              translationEngine: lastEngine,
              translationDownloadNeeded: downloadNeeded,
            });
          }
        },
      });
      sendResponse({ ok: true, queued: true, jobId: message.jobId });
      return false;
    }

    case 'CANCEL_VIDEO_JOBS': {
      const tabId = message.tabId ?? sender.tab?.id;
      cancelVideoJobs(tabId, message.videoKey);
      sendResponse({ ok: true });
      return false;
    }

    case 'PRELOAD_MODEL': {
      activeStatusTabId = sender.tab?.id;
      callAsrWorker({
        type: 'LOAD_MODEL',
        requestId: `asr-preload-${++asrSeq}`,
        modelId: message.modelId,
        settings: message.settings,
        ortBaseUrl: getOrtBaseUrl(),
      })
        .then((res) => {
          if (res.ok) {
            currentBackend = res.backend ?? currentBackend;
            currentAsrModelId = res.modelId ?? message.modelId;
            sendResponse({ ok: true, backend: currentBackend });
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
      activeStatusTabId = sender.tab?.id;
      translator
        .preloadNllb(message.settings)
        .then(() => sendResponse({ ok: true }))
        .catch((err) =>
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        );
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
