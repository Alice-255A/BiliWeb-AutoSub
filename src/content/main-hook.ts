import {
  combineInitAndMedia,
  extractInitSegmentBytes,
  inspectMp4Chunk,
  parseInitSegment,
  parseMediaSegment,
  type InitSegmentInfo,
} from '@/audio/fmp4-parser';
import {
  BILI_AUTOSUB_BRIDGE_SOURCE,
  type ContentToMainMessage,
  type MainToContentMessage,
} from '@/shared/types';
import { extractBilibiliVideoKey } from '@/shared/video-key';

type ChromeAvailability =
  | 'available'
  | 'downloadable'
  | 'downloading'
  | 'unavailable';

interface ChromeDownloadProgressEvent {
  loaded: number;
  total?: number;
}

interface ChromeDownloadMonitor {
  addEventListener(
    type: 'downloadprogress',
    listener: (e: ChromeDownloadProgressEvent) => void
  ): void;
}

interface ChromeTranslatorInstance {
  translate(text: string): Promise<string>;
  destroy?: () => void;
}

interface ChromeTranslatorStatic {
  availability(options: {
    sourceLanguage: string;
    targetLanguage: string;
  }): Promise<string>;
  create(options: {
    sourceLanguage: string;
    targetLanguage: string;
    monitor?: (monitor: ChromeDownloadMonitor) => void;
  }): Promise<ChromeTranslatorInstance>;
}

interface ChromeLanguageDetectorInstance {
  detect(
    text: string
  ): Promise<Array<{ detectedLanguage: string; confidence: number }>>;
  destroy?: () => void;
}

interface ChromeLanguageDetectorStatic {
  availability(): Promise<string>;
  create(options?: {
    monitor?: (monitor: ChromeDownloadMonitor) => void;
  }): Promise<ChromeLanguageDetectorInstance>;
}

declare global {
  interface Window {
    __BILI_AUTOSUB_MAIN_HOOK__?: boolean;
    Translator?: ChromeTranslatorStatic;
    LanguageDetector?: ChromeLanguageDetectorStatic;
  }
}

interface BufferedSegment {
  segmentId: string;
  mimeType: string;
  data: Uint8Array;
  startTimeSec: number;
  durationSec: number;
  timescale: number;
  byteLength: number;
}

interface AudioBufferState {
  id: number;
  mimeType: string;
  createdAt: number;
  pendingFtyp: Uint8Array | null;
  pendingMedia: Uint8Array | null;
  initSegment: Uint8Array | null;
  initInfo: InitSegmentInfo | null;
  ringBuffer: BufferedSegment[];
  totalBufferedBytes: number;
  seq: number;
  lastEndTimeSec: number;
}

const MAX_RING_BUFFER_BYTES = 32 * 1024 * 1024; // 32 MB cap per buffer
const MAX_PENDING_MEDIA_BYTES = 4 * 1024 * 1024; // 4 MB safety cap for split moof+mdat
const MAX_TRACKED_STATES = 6;

function withTimeout<T>(promise: Promise<T>, ms: number, errorMessage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(errorMessage));
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function normalizeAvailability(raw?: string): ChromeAvailability {
  switch (raw) {
    case 'available':
    case 'readily':
      return 'available';
    case 'downloadable':
    case 'after-download':
      return 'downloadable';
    case 'downloading':
      return 'downloading';
    default:
      return 'unavailable';
  }
}

function cloneBufferSource(data: BufferSource): Uint8Array | null {
  if (data instanceof ArrayBuffer) {
    const copy = new Uint8Array(data.byteLength);
    copy.set(new Uint8Array(data));
    return copy;
  }
  if (ArrayBuffer.isView(data)) {
    const copy = new Uint8Array(data.byteLength);
    copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    return copy;
  }
  return null;
}

function normalizeChromeTranslatorLang(raw: string): string {
  const cleaned = (raw || '').trim().replace(/_/g, '-');
  const lower = cleaned.toLowerCase();
  if (
    lower === 'zh' ||
    lower === 'zh-hans' ||
    lower.startsWith('zh-cn') ||
    lower.startsWith('zh-sg') ||
    lower.includes('hans')
  ) {
    return 'zh';
  }
  if (
    lower === 'zh-hant' ||
    lower.startsWith('zh-tw') ||
    lower.startsWith('zh-hk') ||
    lower.startsWith('zh-mo') ||
    lower.includes('hant')
  ) {
    return 'zh-Hant';
  }
  return cleaned;
}

function toClonedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function initMainHook(): void {
  if (typeof window === 'undefined' || window.__BILI_AUTOSUB_MAIN_HOOK__) {
    return;
  }
  window.__BILI_AUTOSUB_MAIN_HOOK__ = true;

  const bufferStates = new WeakMap<SourceBuffer, AudioBufferState>();
  const trackedStates: AudioBufferState[] = [];
  let stateIdSeq = 0;
  let captureActive = false;
  let lastAudioMimeType: string | undefined;

  const translatorCache = new Map<string, ChromeTranslatorInstance>();
  const translatorInFlight = new Map<string, Promise<ChromeTranslatorInstance>>();
  let langDetectorInstance: ChromeLanguageDetectorInstance | null = null;
  let langDetectorInFlight: Promise<ChromeLanguageDetectorInstance> | null = null;

  function postToContent(
    msg: MainToContentMessage,
    transfer?: Transferable[]
  ): void {
    try {
      if (transfer && transfer.length > 0) {
        window.postMessage(msg, '*', transfer);
      } else {
        window.postMessage(msg, '*');
      }
    } catch {
      // Ignore postMessage failures during page teardown
    }
  }

  function registerState(state: AudioBufferState): void {
    trackedStates.push(state);
    while (trackedStates.length > MAX_TRACKED_STATES) {
      const evicted = trackedStates.shift();
      if (evicted) {
        evicted.ringBuffer.length = 0;
        evicted.totalBufferedBytes = 0;
      }
    }
  }

  function emitAudioSegment(seg: BufferedSegment): void {
    // Always clone so the retained ringBuffer copy stays intact for late enable / model switch
    const fmp4Buffer = toClonedArrayBuffer(seg.data);
    postToContent(
      {
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'main-to-content',
        type: 'MSE_AUDIO_SEGMENT',
        segmentId: seg.segmentId,
        mimeType: seg.mimeType,
        fmp4Buffer,
        startTimeSec: seg.startTimeSec,
        durationSec: seg.durationSec,
        timescale: seg.timescale,
      },
      [fmp4Buffer]
    );
  }

  function enqueueRingSegment(
    state: AudioBufferState,
    seg: BufferedSegment
  ): void {
    state.ringBuffer.push(seg);
    state.totalBufferedBytes += seg.byteLength;

    while (
      state.totalBufferedBytes > MAX_RING_BUFFER_BYTES &&
      state.ringBuffer.length > 0
    ) {
      const oldest = state.ringBuffer.shift();
      if (oldest) {
        state.totalBufferedBytes -= oldest.byteLength;
      }
    }
    if (state.totalBufferedBytes < 0) {
      state.totalBufferedBytes = 0;
    }
  }

  function flushAllRingBuffers(minStartTimeSec?: number): void {
    // Merge across active audio SourceBuffers (newest first for dedup) so mid-video
    // quality switches creating a second SourceBuffer never drop earlier/later ranges.
    const cutoff =
      typeof minStartTimeSec === 'number' && Number.isFinite(minStartTimeSec) && minStartTimeSec > 0
        ? minStartTimeSec
        : 0;
    const mergedByBucket = new Map<number, BufferedSegment>();
    for (let i = trackedStates.length - 1; i >= 0; i--) {
      const state = trackedStates[i];
      if (state.ringBuffer.length === 0) continue;
      for (const seg of state.ringBuffer) {
        const segEnd = seg.startTimeSec + Math.max(0, seg.durationSec);
        if (cutoff > 0 && segEnd < cutoff) continue;
        const bucket = Math.round(seg.startTimeSec * 10);
        if (!mergedByBucket.has(bucket)) {
          mergedByBucket.set(bucket, seg);
        }
      }
    }
    if (mergedByBucket.size === 0) return;
    const sorted = Array.from(mergedByBucket.values()).sort(
      (a, b) => a.startTimeSec - b.startTimeSec
    );
    for (const seg of sorted) {
      emitAudioSegment(seg);
    }
  }

  function clearStaleRingBuffers(maxAgeMs = 0): void {
    const now = Date.now();
    for (const state of trackedStates) {
      if (maxAgeMs > 0 && now - state.createdAt < maxAgeMs) {
        continue;
      }
      state.pendingMedia = null;
      state.ringBuffer.length = 0;
      state.totalBufferedBytes = 0;
      state.lastEndTimeSec = 0;
    }
  }

  function processAudioChunk(
    state: AudioBufferState,
    rawBytes: Uint8Array,
    timestampOffsetSec = 0
  ): void {
    // Reassemble split moof/mdat appends when previous chunk lacked a complete mdat
    let bytes = rawBytes;
    if (state.pendingMedia) {
      const merged = combineInitAndMedia(state.pendingMedia, rawBytes);
      const mergedInfo = inspectMp4Chunk(merged);
      if (mergedInfo.kind === 'init' || mergedInfo.kind === 'combined') {
        state.pendingMedia = null;
        bytes = rawBytes;
      } else if (merged.byteLength > MAX_PENDING_MEDIA_BYTES) {
        state.pendingMedia = null;
        return;
      } else if (mergedInfo.boxes.includes('moof') && mergedInfo.boxes.includes('mdat')) {
        state.pendingMedia = null;
        bytes = merged;
      } else {
        state.pendingMedia = merged;
        return;
      }
    }

    const info = inspectMp4Chunk(bytes);

    if (info.kind === 'init') {
      const initBytes = state.pendingFtyp
        ? combineInitAndMedia(state.pendingFtyp, bytes)
        : bytes;
      state.pendingFtyp = null;
      state.pendingMedia = null;
      state.initSegment = initBytes;
      state.initInfo = parseInitSegment(initBytes);
      return;
    }

    if (info.kind === 'unknown') {
      // Handle split ftyp box arriving right before moov
      if (info.boxes.includes('ftyp')) {
        state.pendingFtyp = bytes;
      }
      return;
    }

    // Defer media chunk if moof arrived without its paired mdat yet
    if (info.kind === 'media' && !info.boxes.includes('mdat')) {
      state.pendingMedia = bytes;
      return;
    }

    let standaloneBytes: Uint8Array;
    if (info.kind === 'combined') {
      const extractedInit = extractInitSegmentBytes(bytes);
      if (extractedInit) {
        state.initSegment = state.pendingFtyp
          ? combineInitAndMedia(state.pendingFtyp, extractedInit)
          : extractedInit;
      }
      state.pendingFtyp = null;
      const parsedInit = parseInitSegment(bytes);
      if (parsedInit) {
        state.initInfo = parsedInit;
      }
      // Clone so standaloneBytes has its own detachable ArrayBuffer
      standaloneBytes = new Uint8Array(bytes.byteLength);
      standaloneBytes.set(bytes);
    } else {
      // 'media' chunk
      if (!state.initSegment) {
        return;
      }
      standaloneBytes = combineInitAndMedia(state.initSegment, bytes);
    }

    const mediaInfo = parseMediaSegment(bytes, state.initInfo);
    const hasExplicitTfdt = Boolean(mediaInfo?.hasTfdt);
    const rawStartSec = hasExplicitTfdt
      ? mediaInfo!.startTimeSec
      : state.seq === 0
        ? mediaInfo?.startTimeSec ?? 0
        : state.lastEndTimeSec;
    const offset = Number.isFinite(timestampOffsetSec) ? timestampOffsetSec : 0;
    const startTimeSec = Math.max(0, rawStartSec + offset);
    const durationSec = mediaInfo?.durationSec ?? 0;
    const timescale = state.initInfo?.timescale ?? 48000;
    state.lastEndTimeSec = startTimeSec + Math.max(0, durationSec);

    state.seq += 1;
    const seg: BufferedSegment = {
      segmentId: `mse-${state.id}-${state.seq}-${Math.round(startTimeSec * 1000)}`,
      mimeType: state.mimeType,
      data: standaloneBytes,
      startTimeSec,
      durationSec,
      timescale,
      byteLength: standaloneBytes.byteLength,
    };

    // Always retain bounded ring buffer copy so late-enable, seek, or model switching can replay immediately
    enqueueRingSegment(state, seg);
    if (captureActive) {
      emitAudioSegment(seg);
    }
  }

  // Hook history.pushState / replaceState + popstate so SPA video switches notify content-ui immediately
  // and evict old video MSE buffers ONLY when the canonical videoKey actually changes
  // (preventing Bilibili's query-param cleanup replaceState from wiping segment 0!).
  let lastKnownVideoKey = extractBilibiliVideoKey(location.href);
  const notifyIfVideoKeyChanged = (): void => {
    const nextHref = location.href;
    const nextVideoKey = extractBilibiliVideoKey(nextHref);
    if (nextVideoKey === lastKnownVideoKey) return;
    lastKnownVideoKey = nextVideoKey;
    clearStaleRingBuffers(0);
    postToContent({
      source: BILI_AUTOSUB_BRIDGE_SOURCE,
      direction: 'main-to-content',
      type: 'URL_CHANGED',
      href: nextHref,
    });
  };

  if (typeof history !== 'undefined') {
    const origPushState = history.pushState;
    const origReplaceState = history.replaceState;
    if (typeof origPushState === 'function') {
      history.pushState = function patchedPushState(
        this: History,
        ...args: Parameters<History['pushState']>
      ): void {
        origPushState.apply(this, args);
        try {
          notifyIfVideoKeyChanged();
        } catch {
          // Never interfere with Bilibili SPA routing
        }
      };
    }
    if (typeof origReplaceState === 'function') {
      history.replaceState = function patchedReplaceState(
        this: History,
        ...args: Parameters<History['replaceState']>
      ): void {
        origReplaceState.apply(this, args);
        try {
          notifyIfVideoKeyChanged();
        } catch {
          // Never interfere with Bilibili SPA routing
        }
      };
    }
  }
  window.addEventListener('popstate', () => {
    try {
      notifyIfVideoKeyChanged();
    } catch {
      // Ignore
    }
  });

  // Hook MediaSource.prototype.addSourceBuffer and SourceBuffer.prototype.appendBuffer
  if (
    typeof MediaSource !== 'undefined' &&
    MediaSource.prototype &&
    typeof SourceBuffer !== 'undefined' &&
    SourceBuffer.prototype
  ) {
    const origAddSourceBuffer = MediaSource.prototype.addSourceBuffer;
    const origAppendBuffer = SourceBuffer.prototype.appendBuffer;

    MediaSource.prototype.addSourceBuffer = function patchedAddSourceBuffer(
      this: MediaSource,
      mimeType: string
    ): SourceBuffer {
      const sb = origAddSourceBuffer.call(this, mimeType);
      try {
        if (
          typeof mimeType === 'string' &&
          mimeType.trim().toLowerCase().startsWith('audio/')
        ) {
          const state: AudioBufferState = {
            id: ++stateIdSeq,
            mimeType,
            createdAt: Date.now(),
            pendingFtyp: null,
            pendingMedia: null,
            initSegment: null,
            initInfo: null,
            ringBuffer: [],
            totalBufferedBytes: 0,
            seq: 0,
            lastEndTimeSec: 0,
          };
          bufferStates.set(sb, state);
          registerState(state);
          lastAudioMimeType = mimeType;

          postToContent({
            source: BILI_AUTOSUB_BRIDGE_SOURCE,
            direction: 'main-to-content',
            type: 'MSE_READY',
            hasAudioBuffer: true,
            mimeType,
          });
        }
      } catch {
        // Never disrupt native MediaSource operation
      }
      return sb;
    };

    SourceBuffer.prototype.appendBuffer = function patchedAppendBuffer(
      this: SourceBuffer,
      data: BufferSource
    ): void {
      const state = bufferStates.get(this);
      let cloned: Uint8Array | null = null;
      if (state) {
        try {
          cloned = cloneBufferSource(data);
        } catch {
          cloned = null;
        }
      }

      let appendSucceeded = false;
      try {
        origAppendBuffer.call(this, data);
        appendSucceeded = true;
      } finally {
        if (appendSucceeded && state && cloned && cloned.byteLength > 0) {
          try {
            processAudioChunk(state, cloned, this.timestampOffset || 0);
          } catch {
            // Never interfere with Bilibili video playback
          }
        }
      }
    };
  }

  // Chrome Built-in AI Translator / LanguageDetector bridge
  function getTranslatorApi(): ChromeTranslatorStatic | null {
    const api = (self as unknown as Window).Translator;
    if (
      api &&
      typeof api.availability === 'function' &&
      typeof api.create === 'function'
    ) {
      return api;
    }
    return null;
  }

  function getLanguageDetectorApi(): ChromeLanguageDetectorStatic | null {
    const api = (self as unknown as Window).LanguageDetector;
    if (
      api &&
      typeof api.availability === 'function' &&
      typeof api.create === 'function'
    ) {
      return api;
    }
    return null;
  }

  async function getOrCreateTranslator(
    sourceLang: string,
    targetLang: string,
    requestId: string
  ): Promise<ChromeTranslatorInstance> {
    const src = normalizeChromeTranslatorLang(sourceLang);
    const tgt = normalizeChromeTranslatorLang(targetLang);
    const cacheKey = `${src}->${tgt}`;
    const existing = translatorCache.get(cacheKey);
    if (existing) return existing;

    const inFlight = translatorInFlight.get(cacheKey);
    if (inFlight) return inFlight;

    const api = getTranslatorApi();
    if (!api) {
      throw new Error('Chrome Built-in Translator API is unavailable');
    }

    const createPromise = api
      .create({
        sourceLanguage: src,
        targetLanguage: tgt,
        monitor(monitor: ChromeDownloadMonitor) {
          try {
            monitor.addEventListener('downloadprogress', (e) => {
              const rawPct =
                e.total && e.total > 0
                  ? (e.loaded / e.total) * 100
                  : e.loaded <= 1
                    ? e.loaded * 100
                    : e.loaded;
              const progress = Math.max(0, Math.min(99, Math.round(rawPct)));
              postToContent({
                source: BILI_AUTOSUB_BRIDGE_SOURCE,
                direction: 'main-to-content',
                type: 'PAGE_TRANSLATOR_RESULT',
                requestId,
                ok: true,
                availability: 'downloading',
                progress,
              });
            });
          } catch {
            // Monitor events are optional
          }
        },
      })
      .then((instance) => {
        translatorCache.set(cacheKey, instance);
        translatorInFlight.delete(cacheKey);
        return instance;
      })
      .catch((err) => {
        translatorInFlight.delete(cacheKey);
        throw err;
      });

    translatorInFlight.set(cacheKey, createPromise);
    return createPromise;
  }

  async function handleTranslatorCheck(
    requestId: string,
    sourceLang: string,
    targetLang: string
  ): Promise<void> {
    const api = getTranslatorApi();
    if (!api) {
      postToContent({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'main-to-content',
        type: 'PAGE_TRANSLATOR_RESULT',
        requestId,
        ok: true,
        availability: 'unavailable',
      });
      return;
    }

    const src = normalizeChromeTranslatorLang(sourceLang);
    const tgt = normalizeChromeTranslatorLang(targetLang);
    try {
      const raw = await api.availability({
        sourceLanguage: src,
        targetLanguage: tgt,
      });
      postToContent({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'main-to-content',
        type: 'PAGE_TRANSLATOR_RESULT',
        requestId,
        ok: true,
        availability: normalizeAvailability(raw),
      });
    } catch (err) {
      postToContent({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'main-to-content',
        type: 'PAGE_TRANSLATOR_RESULT',
        requestId,
        ok: false,
        availability: 'unavailable',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function handleTranslatorPrepare(
    requestId: string,
    sourceLang: string,
    targetLang: string
  ): Promise<void> {
    const api = getTranslatorApi();
    if (!api) {
      postToContent({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'main-to-content',
        type: 'PAGE_TRANSLATOR_RESULT',
        requestId,
        ok: false,
        availability: 'unavailable',
        error: 'Chrome Built-in Translator API is unavailable',
      });
      return;
    }

    const src = normalizeChromeTranslatorLang(sourceLang);
    const tgt = normalizeChromeTranslatorLang(targetLang);
    try {
      const rawAvail = await api.availability({
        sourceLanguage: src,
        targetLanguage: tgt,
      });
      const avail = normalizeAvailability(rawAvail);
      if (avail === 'unavailable') {
        postToContent({
          source: BILI_AUTOSUB_BRIDGE_SOURCE,
          direction: 'main-to-content',
          type: 'PAGE_TRANSLATOR_RESULT',
          requestId,
          ok: false,
          availability: 'unavailable',
          error: `Language pair ${src}->${tgt} is unavailable`,
        });
        return;
      }

      await getOrCreateTranslator(src, tgt, requestId);
      postToContent({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'main-to-content',
        type: 'PAGE_TRANSLATOR_RESULT',
        requestId,
        ok: true,
        availability: 'available',
        progress: 100,
      });
    } catch (err) {
      postToContent({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'main-to-content',
        type: 'PAGE_TRANSLATOR_RESULT',
        requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function handleTranslatorRun(
    requestId: string,
    sourceLang: string,
    targetLang: string,
    text: string
  ): Promise<void> {
    const api = getTranslatorApi();
    if (!api) {
      postToContent({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'main-to-content',
        type: 'PAGE_TRANSLATOR_RESULT',
        requestId,
        ok: false,
        availability: 'unavailable',
        error: 'Chrome Built-in Translator API is unavailable',
      });
      return;
    }

    const src = normalizeChromeTranslatorLang(sourceLang);
    const tgt = normalizeChromeTranslatorLang(targetLang);
    const cacheKey = `${src}->${tgt}`;

    try {
      if (!translatorCache.has(cacheKey)) {
        const rawAvail = await withTimeout(
          api.availability({
            sourceLanguage: src,
            targetLanguage: tgt,
          }),
          5000,
          'Chrome Translator availability check timed out'
        );
        const avail = normalizeAvailability(rawAvail);
        if (avail === 'unavailable') {
          postToContent({
            source: BILI_AUTOSUB_BRIDGE_SOURCE,
            direction: 'main-to-content',
            type: 'PAGE_TRANSLATOR_RESULT',
            requestId,
            ok: false,
            availability: 'unavailable',
            error: `Language pair ${src}->${tgt} is unavailable`,
          });
          return;
        }
        const hasGesture = Boolean(
          (navigator as unknown as { userActivation?: { isActive?: boolean } })
            .userActivation?.isActive
        );
        if ((avail === 'downloadable' || avail === 'downloading') && !hasGesture) {
          postToContent({
            source: BILI_AUTOSUB_BRIDGE_SOURCE,
            direction: 'main-to-content',
            type: 'PAGE_TRANSLATOR_RESULT',
            requestId,
            ok: false,
            availability: avail,
            error: 'User activation required to download Chrome translation pack',
          });
          return;
        }
      }

      const translator = await withTimeout(
        getOrCreateTranslator(src, tgt, requestId),
        25000,
        'Chrome Translator initialization timed out'
      );
      const translatedText = await withTimeout(
        translator.translate(text),
        10000,
        'Chrome Translator request timed out'
      );
      postToContent({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'main-to-content',
        type: 'PAGE_TRANSLATOR_RESULT',
        requestId,
        ok: true,
        availability: 'available',
        translatedText,
      });
    } catch (err) {
      postToContent({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'main-to-content',
        type: 'PAGE_TRANSLATOR_RESULT',
        requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function handleLangDetect(
    requestId: string,
    text: string
  ): Promise<void> {
    const api = getLanguageDetectorApi();
    if (!api) {
      postToContent({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'main-to-content',
        type: 'PAGE_TRANSLATOR_RESULT',
        requestId,
        ok: false,
        availability: 'unavailable',
        error: 'Chrome LanguageDetector API is unavailable',
      });
      return;
    }

    try {
      if (!langDetectorInstance) {
        if (!langDetectorInFlight) {
          langDetectorInFlight = api
            .create()
            .then((inst) => {
              langDetectorInstance = inst;
              langDetectorInFlight = null;
              return inst;
            })
            .catch((err) => {
              langDetectorInFlight = null;
              throw err;
            });
        }
        await langDetectorInFlight;
      }

      const results = await langDetectorInstance!.detect(text);
      const top = results?.[0];
      postToContent({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'main-to-content',
        type: 'PAGE_TRANSLATOR_RESULT',
        requestId,
        ok: true,
        detectedLanguage: top?.detectedLanguage ?? 'unknown',
      });
    } catch (err) {
      postToContent({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'main-to-content',
        type: 'PAGE_TRANSLATOR_RESULT',
        requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Listen to messages from content script (ISOLATED world)
  window.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== window) return;
    const msg = event.data as ContentToMainMessage | null | undefined;
    if (
      !msg ||
      typeof msg !== 'object' ||
      msg.source !== BILI_AUTOSUB_BRIDGE_SOURCE ||
      msg.direction !== 'content-to-main'
    ) {
      return;
    }

    switch (msg.type) {
      case 'SET_CAPTURE_ACTIVE': {
        captureActive = Boolean(msg.active);
        if (captureActive) {
          if (trackedStates.length > 0) {
            postToContent({
              source: BILI_AUTOSUB_BRIDGE_SOURCE,
              direction: 'main-to-content',
              type: 'MSE_READY',
              hasAudioBuffer: true,
              mimeType: lastAudioMimeType,
            });
          }
          if (msg.flushBuffered) {
            flushAllRingBuffers(msg.minStartTimeSec);
          }
        }
        break;
      }

      case 'RESET_CAPTURE_BUFFERS': {
        // Only clear older buffers; preserve any brand-new SourceBuffer created during SPA navigation
        clearStaleRingBuffers(1200);
        break;
      }

      case 'PAGE_TRANSLATOR_CHECK': {
        void handleTranslatorCheck(msg.requestId, msg.sourceLang, msg.targetLang);
        break;
      }

      case 'PAGE_TRANSLATOR_PREPARE': {
        void handleTranslatorPrepare(
          msg.requestId,
          msg.sourceLang,
          msg.targetLang
        );
        break;
      }

      case 'PAGE_TRANSLATOR_RUN': {
        void handleTranslatorRun(
          msg.requestId,
          msg.sourceLang,
          msg.targetLang,
          msg.text
        );
        break;
      }

      case 'PAGE_LANG_DETECT': {
        void handleLangDetect(msg.requestId, msg.text);
        break;
      }
    }
  });
}

initMainHook();
