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
  pendingFtyp: Uint8Array | null;
  initSegment: Uint8Array | null;
  initInfo: InitSegmentInfo | null;
  ringBuffer: BufferedSegment[];
  totalBufferedBytes: number;
  seq: number;
}

const MAX_RING_BUFFER_BYTES = 12 * 1024 * 1024; // 12 MB cap when capture is inactive
const MAX_TRACKED_STATES = 6;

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

function toTransferableArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
  ) {
    return bytes.buffer;
  }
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
    const fmp4Buffer = toTransferableArrayBuffer(seg.data);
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

  function flushAllRingBuffers(): void {
    for (const state of trackedStates) {
      if (state.ringBuffer.length === 0) continue;
      const queued = state.ringBuffer.splice(0, state.ringBuffer.length);
      state.totalBufferedBytes = 0;
      for (const seg of queued) {
        emitAudioSegment(seg);
      }
    }
  }

  function processAudioChunk(state: AudioBufferState, bytes: Uint8Array): void {
    const info = inspectMp4Chunk(bytes);

    if (info.kind === 'init') {
      const initBytes = state.pendingFtyp
        ? combineInitAndMedia(state.pendingFtyp, bytes)
        : bytes;
      state.pendingFtyp = null;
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
    const startTimeSec = mediaInfo?.startTimeSec ?? 0;
    const durationSec = mediaInfo?.durationSec ?? 0;
    const timescale = state.initInfo?.timescale ?? 48000;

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

    if (captureActive) {
      emitAudioSegment(seg);
    } else {
      enqueueRingSegment(state, seg);
    }
  }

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
            pendingFtyp: null,
            initSegment: null,
            initInfo: null,
            ringBuffer: [],
            totalBufferedBytes: 0,
            seq: 0,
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
            processAudioChunk(state, cloned);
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
    const cacheKey = `${sourceLang}->${targetLang}`;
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
        sourceLanguage: sourceLang,
        targetLanguage: targetLang,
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

    try {
      const raw = await api.availability({
        sourceLanguage: sourceLang,
        targetLanguage: targetLang,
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

    try {
      const rawAvail = await api.availability({
        sourceLanguage: sourceLang,
        targetLanguage: targetLang,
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
          error: `Language pair ${sourceLang}->${targetLang} is unavailable`,
        });
        return;
      }

      await getOrCreateTranslator(sourceLang, targetLang, requestId);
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
    try {
      const translator = await getOrCreateTranslator(
        sourceLang,
        targetLang,
        requestId
      );
      const translatedText = await translator.translate(text);
      postToContent({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'main-to-content',
        type: 'PAGE_TRANSLATOR_RESULT',
        requestId,
        ok: true,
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
            flushAllRingBuffers();
          }
        }
        break;
      }

      case 'RESET_CAPTURE_BUFFERS': {
        for (const state of trackedStates) {
          state.ringBuffer.length = 0;
          state.totalBufferedBytes = 0;
        }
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
