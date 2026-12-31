import { uint8ArrayToBase64 } from '@/shared/base64';
import {
  BILI_AUTOSUB_BRIDGE_SOURCE,
  type AudioCaptureMode,
  type ContentToMainMessage,
  type MainToContentMessage,
} from '@/shared/types';

export interface Fmp4SegmentPayload {
  jobId: string;
  segmentKey: string;
  segmentId: string;
  mimeType: string;
  fmp4Base64: string;
  startTimeSec: number;
  durationSec: number;
}

export type MseJobSettlementOutcome = 'done' | 'skipped' | 'cancelled' | 'failed';

interface BufferedMseEntry {
  key: string;
  segmentId: string;
  mimeType: string;
  fmp4Bytes: Uint8Array;
  startTimeSec: number;
  durationSec: number;
  endTimeSec: number;
  byteLength: number;
  status: 'pending' | 'in_flight' | 'done';
  inFlightJobId: string | null;
  dispatchedAtMs: number;
  failCount: number;
}

export interface PcmChunkPayload {
  pcm16Base64: string;
  sampleRate: number;
  startTimeSec: number;
  durationSec: number;
}

export interface AudioCoordinatorCallbacks {
  onFmp4Segment(seg: Fmp4SegmentPayload): void;
  onPcmChunk(chunk: PcmChunkPayload): void;
  onAudioModeChange(mode: 'mse' | 'stream' | 'none'): void;
}

interface WorkletFrameMessage {
  pcm16: ArrayBuffer;
  rms: number;
  sampleRate: number;
  durationSec: number;
}

interface PendingPageRequest {
  waitForFinal: boolean;
  timeoutMs: number;
  timer: ReturnType<typeof setTimeout>;
  onProgress?: (progress: number) => void;
  resolve: (result: PageTranslatorBridgeResult) => void;
}

interface PageTranslatorBridgeResult {
  ok: boolean;
  availability?: string;
  translatedText?: string;
  detectedLanguage?: string;
  error?: string;
}

const MSE_FALLBACK_PLAYING_MS = 3500;
const MSE_FALLBACK_POLL_MS = 250;
const MAX_LOCAL_MSE_BYTES = 24 * 1024 * 1024; // 24 MB local MSE cache per video
const MAX_IN_FLIGHT_MSE_FAST = 4; // Keep WebGPU pipeline saturated without overflowing offscreen
const MAX_IN_FLIGHT_MSE_SLOW = 1; // Single in-flight job on slow CPU/WASM avoids stale queue lag behind playhead
const SLOW_ASR_THRESHOLD_SEC = 2.5;
const MAX_MSE_RETRIES_PER_SEGMENT = 2;
const STALE_IN_FLIGHT_RESET_MS = 180_000;
const EMPTY_UINT8 = new Uint8Array(0);

const PCM_MIN_CHUNK_SEC = 3.5;
const PCM_MAX_CHUNK_SEC = 6.0;
const PCM_PAUSE_CUT_SEC = 0.6;
const PCM_LOW_RMS_THRESHOLD = 0.012;

export class AudioCoordinator {
  private readonly callbacks: AudioCoordinatorCallbacks;
  private video: HTMLVideoElement | null = null;
  private videoKey = '';
  private active = false;
  private captureMode: AudioCaptureMode = 'auto';
  private currentMode: 'mse' | 'stream' | 'none' = 'none';
  private destroyed = false;

  // MSE capture & sliding-window dispatch state
  private receivedMseSegment = false;
  private readonly bufferedMseSegments = new Map<string, BufferedMseEntry>();
  private totalLocalMseBytes = 0;
  private mseJobSeq = 0;
  private ewmaAsrSec: number | null = null;
  private fallbackTimer: ReturnType<typeof setInterval> | null = null;
  private playingElapsedMs = 0;

  // Stream + AudioWorklet fallback state
  private audioCtx: AudioContext | null = null;
  private captureMediaStream: MediaStream | null = null;
  private streamSource: MediaStreamAudioSourceNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private silentGain: GainNode | null = null;
  private streamStarting = false;
  private streamRunning = false;
  private streamRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private streamRetryCount = 0;
  private mseDecodeFailures = 0;
  private mseDowngradedToStream = false;
  private lastSeekAtMs = 0;

  // PCM chunk accumulator (buffers 0.5s worklet frames into 3.5s-6s chunks)
  private pcmFrames: Int16Array[] = [];
  private pcmPreRollFrame: Int16Array | null = null;
  private pcmPreRollDurationSec = 0;
  private pcmSampleRate = 16000;
  private pcmChunkStartSec = 0;
  private pcmBufferedDurationSec = 0;
  private pcmTrailingSilenceSec = 0;
  private pcmHasSpeech = false;

  // Page Built-in Translator RPC state
  private reqSeq = 0;
  private readonly pendingPageRequests = new Map<string, PendingPageRequest>();

  private readonly boundWindowMessageHandler: (event: MessageEvent) => void;

  constructor(callbacks: AudioCoordinatorCallbacks) {
    this.callbacks = callbacks;
    this.boundWindowMessageHandler = this.handleWindowMessage.bind(this);
    if (typeof window !== 'undefined') {
      window.addEventListener('message', this.boundWindowMessageHandler);
    }
  }

  attachVideo(video: HTMLVideoElement, videoKey: string): void {
    if (this.destroyed) return;

    const videoChanged = this.video !== video;
    this.video = video;

    if (!this.videoKey) {
      // First attachment on initial page load: keep any MSE segments already buffered by main-hook
      this.videoKey = videoKey;
    } else if (videoKey !== this.videoKey) {
      this.resetForVideo(videoKey);
    } else if (videoChanged && this.streamRunning) {
      this.stopStreamCapture();
      if (this.active) {
        void this.startStreamCapture();
      }
    }

    if (this.active && this.captureMode === 'auto' && !this.receivedMseSegment) {
      this.startMseFallbackMonitor();
    }
  }

  async setActive(
    active: boolean,
    captureMode: AudioCaptureMode
  ): Promise<void> {
    if (this.destroyed) return;

    this.active = active;
    this.captureMode = captureMode;

    if (!active) {
      this.clearMseFallbackMonitor();
      this.postToMain({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'content-to-main',
        type: 'SET_CAPTURE_ACTIVE',
        active: false,
      });
      // Revert any interrupted in-flight jobs back to pending so re-enabling resumes cleanly,
      // while keeping already-completed segments marked 'done' (their cues remain in TimelineStore).
      this.revertAllInFlightToPending();
      this.stopStreamCapture();
      this.setAudioMode('none');
      return;
    }

    if (captureMode === 'stream') {
      this.clearMseFallbackMonitor();
      this.postToMain({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'content-to-main',
        type: 'SET_CAPTURE_ACTIVE',
        active: false,
      });
      await this.startStreamCapture();
      return;
    }

    if (captureMode === 'mse') {
      this.clearMseFallbackMonitor();
      this.stopStreamCapture();
      this.postToMain({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'content-to-main',
        type: 'SET_CAPTURE_ACTIVE',
        active: true,
        flushBuffered: true,
      });
      if (this.receivedMseSegment) {
        this.setAudioMode('mse');
      }
      this.pumpMseDispatch();
      return;
    }

    // captureMode === 'auto': prefer MSE first, fall back to captureStream after 3.5s playing
    this.postToMain({
      source: BILI_AUTOSUB_BRIDGE_SOURCE,
      direction: 'content-to-main',
      type: 'SET_CAPTURE_ACTIVE',
      active: true,
      flushBuffered: true,
    });

    if (this.receivedMseSegment) {
      this.stopStreamCapture();
      this.setAudioMode('mse');
      this.pumpMseDispatch();
    } else if (!this.streamRunning && !this.streamStarting) {
      this.startMseFallbackMonitor();
    }
  }

  resetForVideo(videoKey: string): void {
    this.videoKey = videoKey;
    this.clearLocalMseBuffer();
    this.ewmaAsrSec = null;
    this.receivedMseSegment = false;
    this.mseDecodeFailures = 0;
    this.mseDowngradedToStream = false;
    this.playingElapsedMs = 0;
    this.streamRetryCount = 0;
    this.clearPcmBuffer();

    if (this.workletNode) {
      try {
        this.workletNode.port.postMessage({ type: 'reset' });
      } catch {
        // Ignore worklet port error
      }
    }

    this.postToMain({
      source: BILI_AUTOSUB_BRIDGE_SOURCE,
      direction: 'content-to-main',
      type: 'RESET_CAPTURE_BUFFERS',
    });

    if (this.active && this.captureMode === 'auto') {
      if (this.streamRunning) {
        this.stopStreamCapture();
      }
      this.setAudioMode('none');
      this.postToMain({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'content-to-main',
        type: 'SET_CAPTURE_ACTIVE',
        active: true,
        flushBuffered: true,
      });
      this.startMseFallbackMonitor();
    } else if (this.active && this.captureMode === 'mse') {
      this.setAudioMode('none');
      this.postToMain({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'content-to-main',
        type: 'SET_CAPTURE_ACTIVE',
        active: true,
        flushBuffered: true,
      });
    }
  }

  replayBufferedMse(_minStartTimeSec?: number): void {
    if (this.destroyed || !this.active || this.captureMode === 'stream') return;
    // Clear local segment state and replay the full main-hook ring buffer;
    // pumpMseDispatch() prioritizes current video.currentTime first while keeping
    // earlier segments pending so rewinding after a model switch still works!
    this.clearLocalMseBuffer();
    this.ewmaAsrSec = null;
    this.postToMain({
      source: BILI_AUTOSUB_BRIDGE_SOURCE,
      direction: 'content-to-main',
      type: 'SET_CAPTURE_ACTIVE',
      active: true,
      flushBuffered: true,
    });
  }

  handleMseJobSettled(
    segmentKey: string | undefined,
    jobId: string,
    outcome: MseJobSettlementOutcome,
    asrDurationMs?: number
  ): void {
    if (this.destroyed) return;

    const entry = segmentKey ? this.bufferedMseSegments.get(segmentKey) : undefined;
    if (entry) {
      // Ignore stale settlement from an older jobId when a newer dispatch is already in flight
      if (
        entry.status === 'in_flight' &&
        entry.inFlightJobId &&
        jobId &&
        entry.inFlightJobId !== jobId
      ) {
        return;
      }

      if (outcome === 'done') {
        entry.status = 'done';
        entry.inFlightJobId = null;
        if (entry.byteLength > 0) {
          this.totalLocalMseBytes = Math.max(0, this.totalLocalMseBytes - entry.byteLength);
          entry.fmp4Bytes = EMPTY_UINT8;
          entry.byteLength = 0;
        }
        if (
          typeof asrDurationMs === 'number' &&
          Number.isFinite(asrDurationMs) &&
          asrDurationMs > 0
        ) {
          const sampleSec = Math.max(0.05, Math.min(20, asrDurationMs / 1000));
          this.ewmaAsrSec =
            this.ewmaAsrSec === null
              ? sampleSec
              : this.ewmaAsrSec * 0.65 + sampleSec * 0.35;
        }
      } else if (outcome === 'cancelled' || outcome === 'skipped') {
        if (entry.status === 'in_flight') {
          entry.status = 'pending';
          entry.inFlightJobId = null;
        }
      } else if (outcome === 'failed') {
        if (entry.status === 'in_flight') {
          entry.inFlightJobId = null;
          entry.failCount += 1;
          if (entry.failCount >= MAX_MSE_RETRIES_PER_SEGMENT) {
            entry.status = 'done';
            if (entry.byteLength > 0) {
              this.totalLocalMseBytes = Math.max(0, this.totalLocalMseBytes - entry.byteLength);
              entry.fmp4Bytes = EMPTY_UINT8;
              entry.byteLength = 0;
            }
          } else {
            entry.status = 'pending';
          }
        }
      }
    }

    this.pumpMseDispatch();
  }

  handlePlayheadAdvance(_currentTimeSec: number): void {
    if (this.destroyed || !this.active || this.captureMode === 'stream' || this.mseDowngradedToStream) {
      return;
    }
    this.recoverStaleInFlightEntries();
    this.pumpMseDispatch();
  }

  handleSeekSettled(currentTimeSec: number, cancelledSegmentKeys?: string[]): void {
    if (this.destroyed || !this.active || this.captureMode === 'stream' || this.mseDowngradedToStream) {
      return;
    }

    if (Array.isArray(cancelledSegmentKeys)) {
      for (const key of cancelledSegmentKeys) {
        const entry = this.bufferedMseSegments.get(key);
        if (entry && entry.status === 'in_flight') {
          entry.status = 'pending';
          entry.inFlightJobId = null;
        }
      }
    }

    // If we have no local entry covering the seeked region (e.g. evicted or missed),
    // ask main-hook to replay any buffered segments around the target timestamp (idempotent).
    const safeSec = Math.max(0, Number.isFinite(currentTimeSec) ? currentTimeSec : 0);
    let hasCoverageNearTarget = false;
    for (const entry of this.bufferedMseSegments.values()) {
      if (entry.startTimeSec <= safeSec + 5 && entry.endTimeSec >= safeSec - 1) {
        hasCoverageNearTarget = true;
        break;
      }
    }
    if (!hasCoverageNearTarget && this.receivedMseSegment) {
      this.postToMain({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'content-to-main',
        type: 'SET_CAPTURE_ACTIVE',
        active: true,
        flushBuffered: true,
        minStartTimeSec: Math.max(0, safeSec - 5),
      });
    }

    this.pumpMseDispatch();
  }

  getContiguousBufferedUntilSec(playheadSec: number): number | null {
    if (this.bufferedMseSegments.size === 0) return null;
    const safePlayhead = Math.max(0, Number.isFinite(playheadSec) ? playheadSec : 0);
    const doneRanges = Array.from(this.bufferedMseSegments.values())
      .filter((e) => e.status === 'done')
      .sort((a, b) => a.startTimeSec - b.startTimeSec);
    if (doneRanges.length === 0) return 0;

    // Advance frontier contiguously across completed segments starting at or covering playhead
    let frontier = safePlayhead;
    let matchedAny = false;
    for (const seg of doneRanges) {
      if (seg.endTimeSec < safePlayhead - 1.5) continue;
      if (seg.startTimeSec <= frontier + 1.2) {
        matchedAny = true;
        if (seg.endTimeSec > frontier) {
          frontier = seg.endTimeSec;
        }
      } else if (matchedAny) {
        break;
      } else {
        // Playhead is in a gap before the next done segment; don't over-report buffered time
        break;
      }
    }
    return matchedAny ? frontier : 0;
  }

  resetMseDecodeFailures(): void {
    this.mseDecodeFailures = 0;
  }

  async handleMseDecodeFailure(): Promise<boolean> {
    if (this.destroyed || !this.active || this.captureMode === 'mse') {
      return false;
    }
    this.mseDecodeFailures += 1;
    // After 2 consecutive decode failures (e.g. Dolby ec-3 / unsupported Hi-Res / DRM enca),
    // automatically downgrade to real-time AudioWorklet stream capture.
    if (this.mseDecodeFailures >= 2 && !this.mseDowngradedToStream) {
      this.mseDowngradedToStream = true;
      this.clearMseFallbackMonitor();
      this.postToMain({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'content-to-main',
        type: 'SET_CAPTURE_ACTIVE',
        active: false,
      });
      await this.startStreamCapture();
      return true;
    }
    return false;
  }

  handleSeek(currentTimeSec: number): void {
    this.clearPcmBuffer();
    this.pcmChunkStartSec = Math.max(0, currentTimeSec);
    this.lastSeekAtMs = Date.now();

    if (this.workletNode) {
      try {
        this.workletNode.port.postMessage({ type: 'reset' });
      } catch {
        // Ignore worklet port error
      }
    }
  }

  requestPageTranslatorCheck(
    sourceLang: string,
    targetLang: string
  ): Promise<{ ok: boolean; availability?: string; error?: string }> {
    return this.sendPageBridgeRequest(
      (requestId) => ({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'content-to-main',
        type: 'PAGE_TRANSLATOR_CHECK',
        requestId,
        sourceLang,
        targetLang,
      }),
      false,
      5000
    ).then((res) => ({
      ok: res.ok,
      availability: res.availability,
      error: res.error,
    }));
  }

  requestPageTranslatorPrepare(
    sourceLang: string,
    targetLang: string,
    onProgress?: (progress: number) => void
  ): Promise<{ ok: boolean; availability?: string; error?: string }> {
    return this.sendPageBridgeRequest(
      (requestId) => ({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'content-to-main',
        type: 'PAGE_TRANSLATOR_PREPARE',
        requestId,
        sourceLang,
        targetLang,
      }),
      true,
      120000,
      onProgress
    ).then((res) => ({
      ok: res.ok,
      availability: res.availability,
      error: res.error,
    }));
  }

  requestPageTranslatorRun(
    sourceLang: string,
    targetLang: string,
    text: string
  ): Promise<{ ok: boolean; translatedText?: string; error?: string }> {
    return this.sendPageBridgeRequest(
      (requestId) => ({
        source: BILI_AUTOSUB_BRIDGE_SOURCE,
        direction: 'content-to-main',
        type: 'PAGE_TRANSLATOR_RUN',
        requestId,
        sourceLang,
        targetLang,
        text,
      }),
      true,
      15000
    ).then((res) => ({
      ok: res.ok,
      translatedText: res.translatedText,
      error: res.error,
    }));
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.active = false;

    this.clearMseFallbackMonitor();
    this.stopStreamCapture();

    this.postToMain({
      source: BILI_AUTOSUB_BRIDGE_SOURCE,
      direction: 'content-to-main',
      type: 'SET_CAPTURE_ACTIVE',
      active: false,
    });

    if (typeof window !== 'undefined') {
      window.removeEventListener('message', this.boundWindowMessageHandler);
    }

    for (const [reqId, pending] of this.pendingPageRequests) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: 'AudioCoordinator destroyed' });
      this.pendingPageRequests.delete(reqId);
    }

    this.clearLocalMseBuffer();
    this.video = null;
    this.setAudioMode('none');
  }

  private clearLocalMseBuffer(): void {
    this.bufferedMseSegments.clear();
    this.totalLocalMseBytes = 0;
  }

  private revertAllInFlightToPending(): void {
    for (const entry of this.bufferedMseSegments.values()) {
      if (entry.status === 'in_flight') {
        entry.status = 'pending';
        entry.inFlightJobId = null;
      }
    }
  }

  private recoverStaleInFlightEntries(): void {
    const now = Date.now();
    for (const entry of this.bufferedMseSegments.values()) {
      if (
        entry.status === 'in_flight' &&
        entry.dispatchedAtMs > 0 &&
        now - entry.dispatchedAtMs > STALE_IN_FLIGHT_RESET_MS
      ) {
        entry.status = 'pending';
        entry.inFlightJobId = null;
      }
    }
  }

  private evictLocalMseIfNeeded(playheadSec: number): void {
    while (this.totalLocalMseBytes > MAX_LOCAL_MSE_BYTES) {
      let victimKey: string | null = null;
      let victimScore = Number.NEGATIVE_INFINITY;

      for (const entry of this.bufferedMseSegments.values()) {
        if (entry.status === 'in_flight' || entry.byteLength === 0) continue;
        // Prefer evicting segments strictly behind playhead (furthest in the past first).
        // Only evict future segments if total bytes still exceed 24MB with nothing behind playhead.
        const isBehind = entry.endTimeSec < playheadSec - 2;
        const score = isBehind
          ? 1_000_000 + (playheadSec - entry.endTimeSec)
          : entry.startTimeSec - playheadSec;
        if (score > victimScore) {
          victimScore = score;
          victimKey = entry.key;
        }
      }

      if (!victimKey) break;
      const victim = this.bufferedMseSegments.get(victimKey);
      if (!victim) break;
      this.totalLocalMseBytes = Math.max(0, this.totalLocalMseBytes - victim.byteLength);
      this.bufferedMseSegments.delete(victimKey);
    }
  }

  private pumpMseDispatch(): void {
    if (
      this.destroyed ||
      !this.active ||
      this.captureMode === 'stream' ||
      this.mseDowngradedToStream
    ) {
      return;
    }

    let inFlightCount = 0;
    for (const entry of this.bufferedMseSegments.values()) {
      if (entry.status === 'in_flight') {
        inFlightCount++;
      }
    }

    const isSlowBackend =
      this.ewmaAsrSec !== null && this.ewmaAsrSec >= SLOW_ASR_THRESHOLD_SEC;
    const maxInFlight = isSlowBackend ? MAX_IN_FLIGHT_MSE_SLOW : MAX_IN_FLIGHT_MSE_FAST;

    while (inFlightCount < maxInFlight) {
      const v = this.video;
      const playhead =
        v && Number.isFinite(v.currentTime) ? Math.max(0, v.currentTime) : 0;
      const isPaused = Boolean(v?.paused);
      const playbackRate =
        v && Number.isFinite(v.playbackRate) && v.playbackRate > 0 ? v.playbackRate : 1;

      // On slow backends (e.g. CPU WASM) during live playback, lead ahead of playhead so each
      // transcribed segment lands BEFORE the video passes it instead of tail-chasing expired scenes.
      // When paused or on fast WebGPU, lead is 0 so the exact current frame transcribes immediately.
      const effectiveLeadSec =
        !isPaused && isSlowBackend && this.ewmaAsrSec !== null
          ? Math.min(18.0, this.ewmaAsrSec * playbackRate * 1.2)
          : 0;

      let bestTier1: BufferedMseEntry | null = null;
      let bestTier2: BufferedMseEntry | null = null;

      for (const entry of this.bufferedMseSegments.values()) {
        if (entry.status !== 'pending' || entry.byteLength === 0) continue;
        if (entry.failCount >= MAX_MSE_RETRIES_PER_SEGMENT) continue;

        // Keep past segments (>1.0s behind playhead) pending for instant rewind recovery
        // instead of wasting ASR CPU while playing forward.
        if (entry.endTimeSec < playhead - 1.0) continue;

        if (entry.endTimeSec > playhead + effectiveLeadSec) {
          if (!bestTier1 || entry.startTimeSec < bestTier1.startTimeSec) {
            bestTier1 = entry;
          }
        } else if (!bestTier2 || entry.startTimeSec < bestTier2.startTimeSec) {
          bestTier2 = entry;
        }
      }

      const chosen = bestTier1 ?? bestTier2;
      if (!chosen) break;

      const jobId = `fmp4-${++this.mseJobSeq}-${chosen.segmentId}`;
      chosen.status = 'in_flight';
      chosen.inFlightJobId = jobId;
      chosen.dispatchedAtMs = Date.now();
      inFlightCount++;

      const fmp4Base64 = uint8ArrayToBase64(chosen.fmp4Bytes);
      this.callbacks.onFmp4Segment({
        jobId,
        segmentKey: chosen.key,
        segmentId: chosen.segmentId,
        mimeType: chosen.mimeType,
        fmp4Base64,
        startTimeSec: chosen.startTimeSec,
        durationSec: chosen.durationSec,
      });
    }
  }

  private setAudioMode(mode: 'mse' | 'stream' | 'none'): void {
    if (this.currentMode === mode) return;
    this.currentMode = mode;
    this.callbacks.onAudioModeChange(mode);
  }

  private postToMain(msg: ContentToMainMessage): void {
    if (typeof window === 'undefined') return;
    try {
      window.postMessage(msg, '*');
    } catch {
      // Ignore bridge error during page teardown
    }
  }

  private sendPageBridgeRequest(
    buildMsg: (requestId: string) => ContentToMainMessage,
    waitForFinal: boolean,
    timeoutMs: number,
    onProgress?: (progress: number) => void
  ): Promise<PageTranslatorBridgeResult> {
    if (this.destroyed || typeof window === 'undefined') {
      return Promise.resolve({
        ok: false,
        error: 'AudioCoordinator is unavailable',
      });
    }

    const requestId = `bili-tr-${++this.reqSeq}-${Date.now()}`;
    return new Promise<PageTranslatorBridgeResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPageRequests.delete(requestId);
        resolve({
          ok: false,
          error: 'Timed out waiting for page translator bridge',
        });
      }, timeoutMs);

      this.pendingPageRequests.set(requestId, {
        waitForFinal,
        timeoutMs,
        timer,
        onProgress,
        resolve,
      });

      this.postToMain(buildMsg(requestId));
    });
  }

  private handleWindowMessage(event: MessageEvent): void {
    if (this.destroyed || event.source !== window) return;

    const msg = event.data as MainToContentMessage | null | undefined;
    if (
      !msg ||
      typeof msg !== 'object' ||
      msg.source !== BILI_AUTOSUB_BRIDGE_SOURCE ||
      msg.direction !== 'main-to-content'
    ) {
      return;
    }

    switch (msg.type) {
      case 'MSE_READY': {
        // Main world confirmed an audio SourceBuffer is attached.
        break;
      }

      case 'MSE_AUDIO_SEGMENT': {
        if (
          !this.active ||
          this.captureMode === 'stream' ||
          this.mseDowngradedToStream
        ) {
          return;
        }

        this.receivedMseSegment = true;
        this.clearMseFallbackMonitor();
        if (this.streamRunning || this.streamRetryTimer !== null) {
          this.stopStreamCapture();
        }
        this.setAudioMode('mse');

        const fmp4Bytes = new Uint8Array(msg.fmp4Buffer);
        if (fmp4Bytes.byteLength === 0) return;

        const key = `${this.videoKey}:${Math.round(msg.startTimeSec * 10)}`;
        const existing = this.bufferedMseSegments.get(key);
        if (existing) {
          if (existing.status === 'done' || existing.status === 'in_flight') {
            return;
          }
          // Pending segment re-arrived (e.g. after replay); ensure bytes exist and pump dispatch
          if (existing.byteLength === 0) {
            existing.fmp4Bytes = fmp4Bytes;
            existing.byteLength = fmp4Bytes.byteLength;
            this.totalLocalMseBytes += fmp4Bytes.byteLength;
          }
          this.pumpMseDispatch();
          return;
        }

        const startTimeSec = Math.max(0, Number.isFinite(msg.startTimeSec) ? msg.startTimeSec : 0);
        const durationSec = Math.max(0, Number.isFinite(msg.durationSec) ? msg.durationSec : 0);
        const effectiveDurationSec = durationSec > 0 ? durationSec : 5.0;
        const entry: BufferedMseEntry = {
          key,
          segmentId: msg.segmentId,
          mimeType: msg.mimeType,
          fmp4Bytes,
          startTimeSec,
          durationSec,
          endTimeSec: startTimeSec + effectiveDurationSec,
          byteLength: fmp4Bytes.byteLength,
          status: 'pending',
          inFlightJobId: null,
          dispatchedAtMs: 0,
          failCount: 0,
        };

        this.bufferedMseSegments.set(key, entry);
        this.totalLocalMseBytes += entry.byteLength;

        const playhead =
          this.video && Number.isFinite(this.video.currentTime)
            ? Math.max(0, this.video.currentTime)
            : 0;
        this.evictLocalMseIfNeeded(playhead);
        this.pumpMseDispatch();
        break;
      }

      case 'PAGE_TRANSLATOR_RESULT': {
        const pending = this.pendingPageRequests.get(msg.requestId);
        if (!pending) return;

        // Intermediate download progress notification during PREPARE/RUN
        if (
          pending.waitForFinal &&
          msg.ok &&
          msg.availability === 'downloading' &&
          msg.translatedText === undefined &&
          typeof msg.progress === 'number' &&
          msg.progress < 100
        ) {
          pending.onProgress?.(msg.progress);
          clearTimeout(pending.timer);
          pending.timer = setTimeout(() => {
            this.pendingPageRequests.delete(msg.requestId);
            pending.resolve({
              ok: false,
              error: 'Timed out during translator model download',
            });
          }, pending.timeoutMs);
          return;
        }

        clearTimeout(pending.timer);
        this.pendingPageRequests.delete(msg.requestId);
        pending.resolve({
          ok: msg.ok,
          availability: msg.availability,
          translatedText: msg.translatedText,
          detectedLanguage: msg.detectedLanguage,
          error: msg.error,
        });
        break;
      }
    }
  }

  private startMseFallbackMonitor(): void {
    if (this.fallbackTimer !== null) return;
    this.playingElapsedMs = 0;

    this.fallbackTimer = setInterval(() => {
      if (
        this.destroyed ||
        !this.active ||
        this.captureMode !== 'auto' ||
        this.receivedMseSegment ||
        this.streamRunning ||
        this.streamStarting
      ) {
        this.clearMseFallbackMonitor();
        return;
      }

      const v = this.video;
      if (v && !v.paused && v.readyState >= 2) {
        this.playingElapsedMs += MSE_FALLBACK_POLL_MS;
        if (this.playingElapsedMs >= MSE_FALLBACK_PLAYING_MS) {
          this.clearMseFallbackMonitor();
          void this.startStreamCapture();
        }
      }
    }, MSE_FALLBACK_POLL_MS);
  }

  private clearMseFallbackMonitor(): void {
    if (this.fallbackTimer !== null) {
      clearInterval(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    this.playingElapsedMs = 0;
  }

  private async startStreamCapture(): Promise<void> {
    if (
      this.destroyed ||
      !this.active ||
      !this.video ||
      this.streamRunning ||
      this.streamStarting
    ) {
      return;
    }

    const videoEl = this.video as HTMLVideoElement & {
      captureStream?: () => MediaStream;
      mozCaptureStream?: () => MediaStream;
    };
    const captureFn = videoEl.captureStream ?? videoEl.mozCaptureStream;
    if (typeof captureFn !== 'function') {
      return;
    }

    this.streamStarting = true;
    let audioCtx: AudioContext | null = null;
    let stream: MediaStream | null = null;

    try {
      stream = captureFn.call(videoEl);
      if (stream.getAudioTracks().length === 0) {
        stream.getTracks().forEach((t) => {
          try { t.stop(); } catch { /* ignore */ }
        });
        this.streamStarting = false;
        // Retry briefly when metadata/audio track is not attached yet
        if (this.streamRetryCount < 6 && !this.destroyed && this.active) {
          this.streamRetryCount += 1;
          this.streamRetryTimer = setTimeout(() => {
            this.streamRetryTimer = null;
            void this.startStreamCapture();
          }, 800);
        }
        return;
      }
      this.streamRetryCount = 0;

      audioCtx = new AudioContext();
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume().catch(() => {});
      }

      const workletUrl = chrome.runtime.getURL('audio-worklet.js');
      await audioCtx.audioWorklet.addModule(workletUrl);

      // Re-check state after async module load
      if (
        this.destroyed ||
        !this.active ||
        this.video !== videoEl ||
        (this.captureMode === 'auto' && this.receivedMseSegment && !this.mseDowngradedToStream)
      ) {
        stream.getTracks().forEach((t) => {
          try { t.stop(); } catch { /* ignore */ }
        });
        await audioCtx.close().catch(() => {});
        this.streamStarting = false;
        return;
      }

      const source = audioCtx.createMediaStreamSource(stream);
      const worklet = new AudioWorkletNode(
        audioCtx,
        'bili-autosub-pcm-processor'
      );
      const silentGain = audioCtx.createGain();
      silentGain.gain.value = 0;

      worklet.port.onmessage = (event: MessageEvent<WorkletFrameMessage>) => {
        this.handleWorkletFrame(event.data);
      };

      // Route through silent gain to destination so Chromium keeps pulling the worklet
      // without duplicating audible playback.
      source.connect(worklet);
      worklet.connect(silentGain);
      silentGain.connect(audioCtx.destination);

      this.audioCtx = audioCtx;
      this.captureMediaStream = stream;
      this.streamSource = source;
      this.workletNode = worklet;
      this.silentGain = silentGain;
      this.streamRunning = true;
      this.streamStarting = false;
      this.clearPcmBuffer();
      this.setAudioMode('stream');
    } catch {
      this.streamStarting = false;
      if (stream) {
        stream.getTracks().forEach((t) => {
          try { t.stop(); } catch { /* ignore */ }
        });
      }
      if (audioCtx) {
        await audioCtx.close().catch(() => {});
      }
    }
  }

  private stopStreamCapture(): void {
    this.streamRunning = false;
    this.streamStarting = false;
    if (this.streamRetryTimer !== null) {
      clearTimeout(this.streamRetryTimer);
      this.streamRetryTimer = null;
    }
    this.clearPcmBuffer();

    if (this.captureMediaStream) {
      this.captureMediaStream.getTracks().forEach((t) => {
        try { t.stop(); } catch { /* ignore */ }
      });
      this.captureMediaStream = null;
    }

    if (this.workletNode) {
      try {
        this.workletNode.port.onmessage = null;
        this.workletNode.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      this.workletNode = null;
    }

    if (this.streamSource) {
      try {
        this.streamSource.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      this.streamSource = null;
    }

    if (this.silentGain) {
      try {
        this.silentGain.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      this.silentGain = null;
    }

    if (this.audioCtx) {
      const ctx = this.audioCtx;
      this.audioCtx = null;
      void ctx.close().catch(() => {});
    }
  }

  private handleWorkletFrame(frame: WorkletFrameMessage): void {
    if (this.destroyed || !this.active || !this.streamRunning || !frame?.pcm16) {
      return;
    }

    const v = this.video;
    if (v && v.paused) {
      // Flush pending speech if user paused playback, and skip silent paused frames
      if (this.pcmHasSpeech && this.pcmBufferedDurationSec >= 0.5) {
        this.flushPcmBuffer();
      } else {
        this.clearPcmBuffer();
      }
      return;
    }

    // Drop stale pre-seek frames arriving right after handleSeek()
    if (this.lastSeekAtMs > 0 && Date.now() - this.lastSeekAtMs < 350) {
      return;
    }

    const samples = new Int16Array(frame.pcm16);
    if (samples.length === 0) return;

    const sampleRate = frame.sampleRate || 16000;
    const playbackRate = v && Number.isFinite(v.playbackRate) && v.playbackRate > 0 ? v.playbackRate : 1;
    const durationSec =
      (frame.durationSec > 0 ? frame.durationSec : samples.length / sampleRate) * playbackRate;
    const nowVideoSec = v ? v.currentTime : 0;
    const isSpeechFrame = frame.rms >= PCM_LOW_RMS_THRESHOLD;

    // Detect unannounced time discontinuity (e.g. jump/seek > 2.0s accounting for playbackRate)
    if (this.pcmFrames.length > 0 && v) {
      const expectedSec =
        this.pcmChunkStartSec + this.pcmBufferedDurationSec + durationSec;
      if (Math.abs(nowVideoSec - expectedSec) > Math.max(2.0, 1.5 * playbackRate)) {
        if (this.pcmHasSpeech && this.pcmBufferedDurationSec >= 0.8) {
          this.flushPcmBuffer();
        } else {
          this.clearPcmBuffer();
        }
      }
    }

    // Do not buffer indefinite leading silence; keep a single 0.5s pre-roll frame
    if (this.pcmFrames.length === 0 && !isSpeechFrame) {
      this.pcmPreRollFrame = samples;
      this.pcmPreRollDurationSec = durationSec;
      return;
    }

    if (this.pcmFrames.length === 0) {
      this.pcmSampleRate = sampleRate;
      let totalLeading = durationSec;
      if (this.pcmPreRollFrame) {
        this.pcmFrames.push(this.pcmPreRollFrame);
        this.pcmBufferedDurationSec += this.pcmPreRollDurationSec;
        totalLeading += this.pcmPreRollDurationSec;
        this.pcmPreRollFrame = null;
        this.pcmPreRollDurationSec = 0;
      }
      this.pcmChunkStartSec = Math.max(0, nowVideoSec - totalLeading);
    }

    this.pcmFrames.push(samples);
    this.pcmBufferedDurationSec += durationSec;

    if (isSpeechFrame) {
      this.pcmHasSpeech = true;
      this.pcmTrailingSilenceSec = 0;
    } else {
      this.pcmTrailingSilenceSec += durationSec;
    }

    const reachedMax = this.pcmBufferedDurationSec >= PCM_MAX_CHUNK_SEC;
    const reachedNaturalPause =
      this.pcmBufferedDurationSec >= PCM_MIN_CHUNK_SEC &&
      this.pcmTrailingSilenceSec >= PCM_PAUSE_CUT_SEC;

    if (reachedMax || reachedNaturalPause) {
      this.flushPcmBuffer();
    }
  }

  private flushPcmBuffer(): void {
    if (this.pcmFrames.length === 0 || !this.pcmHasSpeech) {
      this.clearPcmBuffer();
      return;
    }

    let totalSamples = 0;
    for (const f of this.pcmFrames) {
      totalSamples += f.length;
    }

    const merged = new Int16Array(totalSamples);
    let offset = 0;
    for (const f of this.pcmFrames) {
      merged.set(f, offset);
      offset += f.length;
    }

    const startTimeSec = this.pcmChunkStartSec;
    const durationSec = this.pcmBufferedDurationSec;
    const sampleRate = this.pcmSampleRate;

    this.clearPcmBuffer();

    const pcm16Base64 = uint8ArrayToBase64(
      new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength)
    );

    this.callbacks.onPcmChunk({
      pcm16Base64,
      sampleRate,
      startTimeSec,
      durationSec,
    });
  }

  private clearPcmBuffer(): void {
    this.pcmFrames = [];
    this.pcmPreRollFrame = null;
    this.pcmPreRollDurationSec = 0;
    this.pcmBufferedDurationSec = 0;
    this.pcmTrailingSilenceSec = 0;
    this.pcmHasSpeech = false;
  }
}
