import {
  normalizeLanguageCode,
  resolveTargetLanguage,
  toChromeTranslatorCode,
} from '@/shared/languages';
import {
  DEFAULT_SETTINGS,
  loadSettings,
  onSettingsChanged,
  saveSettings,
} from '@/shared/settings';
import type {
  AsrBackendPref,
  AsrModelId,
  AsrPrecisionPref,
  EngineStatus,
  ExtensionSettings,
  RuntimeMessage,
  SubtitleCue,
  SubtitleDisplayMode,
  TranslationEnginePref,
} from '@/shared/types';
import { AudioCoordinator } from './audio-coordinator';
import {
  BilibiliObserver,
  type BilibiliPlayerRefs,
} from './bilibili-observer';
import { SubtitleOverlay } from './subtitle-overlay';
import { SubtitleUIAdapter } from './subtitle-ui-adapter';
import { TimelineStore } from './timeline-store';

declare global {
  interface Window {
    __BILI_AUTOSUB_CONTENT_MOUNTED__?: boolean;
  }
}

class BiliAutoSubController {
  private settings: ExtensionSettings = {
    ...DEFAULT_SETTINGS,
    subtitleStyle: { ...DEFAULT_SETTINGS.subtitleStyle },
  };
  private browserLanguage = 'zh-Hans';
  private status: EngineStatus = { phase: 'idle' };

  private refs: BilibiliPlayerRefs | null = null;
  private boundVideo: HTMLVideoElement | null = null;
  private videoKey = '';
  private sessionActive = false;
  private sessionRunId = 0;
  private autoStartedSession = false;
  private pausedByNative = false;
  private userDisabledVideos = new Set<string>();
  private autoStartTimer: ReturnType<typeof setTimeout> | null = null;
  private jobSeq = 0;
  private seekSeq = 0;
  private rafId: number | null = null;
  private offscreenReady = false;
  private lastPlayheadPushMs = 0;
  // In real-time stream capture mode, PCM chunks only flush AFTER speech ends (3.5-6s + ASR latency),
  // so their historical audio timestamps [startTime, endTime] have ALREADY elapsed by the time cues arrive!
  // Hold the most recent live stream cue(s) briefly on screen so users actually see real-time captions
  // even at 1x/1.5x/2x playback, while MSE pre-buffered cues always match exact video timestamps.
  private streamLiveCues: SubtitleCue[] = [];
  private streamLiveExpiresAtMs = 0;

  private readonly timeline = new TimelineStore();
  private readonly overlay = new SubtitleOverlay();
  private readonly uiAdapter: SubtitleUIAdapter;
  private readonly audioCoordinator: AudioCoordinator;
  private readonly observer: BilibiliObserver;
  private unsubscribeSettings: (() => void) | null = null;
  private settingsChain: Promise<void> = Promise.resolve();

  constructor() {
    this.uiAdapter = new SubtitleUIAdapter({
      onToggleEnabled: (enabled) => {
        void this.handleUserToggleEnabled(enabled);
      },
      onToggleTranslation: (enabled) => {
        void this.patchSettings({ translationEnabled: enabled });
      },
      onSelectTargetLanguage: (targetLanguage) => {
        void this.patchSettings({ targetLanguage });
      },
      onSelectDisplayMode: (displayMode: SubtitleDisplayMode) => {
        void this.patchSettings({ displayMode });
      },
      onSelectSourceLanguage: (sourceLanguage) => {
        void this.patchSettings({ sourceLanguage });
      },
      onSelectModel: (asrModelId: AsrModelId) => {
        void this.patchSettings({ asrModelId });
      },
      onSelectPrecision: (asrPrecision: AsrPrecisionPref) => {
        void this.patchSettings({ asrPrecision });
      },
      onSelectBackend: (asrBackend: AsrBackendPref) => {
        void this.patchSettings({ asrBackend });
      },
      onSelectTranslationEngine: (translationEngine: TranslationEnginePref) => {
        void this.patchSettings({ translationEngine });
      },
      onRequestTranslationPackDownload: (sourceLang, targetLang) => {
        void this.handleDownloadChromeTranslationPack(sourceLang, targetLang);
      },
      onExportSrt: () => {
        this.exportCurrentSrt();
      },
      onOpenOptions: () => {
        chrome.runtime
          .sendMessage({ type: 'OPEN_OPTIONS_PAGE' } satisfies RuntimeMessage)
          .catch(() => {});
      },
      onNativeSubtitleActivated: () => {
        this.handleNativeSubtitleActivated();
      },
    });

    this.audioCoordinator = new AudioCoordinator({
      onFmp4Segment: (seg) => {
        void this.dispatchFmp4Segment(seg);
      },
      onPcmChunk: (chunk) => {
        void this.dispatchPcmChunk(chunk);
      },
      onAudioModeChange: (audioMode) => {
        this.updateStatus({ audioMode });
      },
    });

    this.observer = new BilibiliObserver({
      onPlayerUpdate: (refs) => {
        this.handlePlayerUpdate(refs);
      },
      onVideoChanged: (newVideoKey, refs) => {
        this.handleVideoChanged(newVideoKey, refs);
      },
    });
  }

  async start(): Promise<void> {
    this.settings = await loadSettings();
    await this.fetchBrowserLanguage();

    this.unsubscribeSettings = onSettingsChanged((next) => {
      this.enqueueSettingsUpdate(next);
    });

    chrome.runtime.onMessage.addListener((message: RuntimeMessage, _sender, sendResponse) => {
      return this.handleRuntimeMessage(message, sendResponse);
    });

    this.observer.start();
    window.addEventListener('pagehide', this.handlePageHide);
  }

  private readonly handlePageHide = (): void => {
    this.clearAutoStartTimer();
    if (this.videoKey) {
      this.cancelOffscreenJobs(this.videoKey);
    }
  };

  private clearAutoStartTimer(): void {
    if (this.autoStartTimer !== null) {
      clearTimeout(this.autoStartTimer);
      this.autoStartTimer = null;
    }
  }

  private async fetchBrowserLanguage(): Promise<void> {
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'GET_BROWSER_LANGUAGE',
      } satisfies RuntimeMessage)) as { browserLanguage?: string } | undefined;
      if (res?.browserLanguage) {
        this.browserLanguage = normalizeLanguageCode(res.browserLanguage);
        return;
      }
    } catch {
      // Fall back to navigator.language
    }
    this.browserLanguage = normalizeLanguageCode(navigator.language || 'zh-CN');
  }

  private async ensureOffscreen(): Promise<boolean> {
    if (this.offscreenReady) return true;
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'ENSURE_OFFSCREEN',
      } satisfies RuntimeMessage)) as { ok?: boolean } | undefined;
      this.offscreenReady = Boolean(res?.ok);
      return this.offscreenReady;
    } catch {
      return false;
    }
  }

  private enqueueSettingsUpdate(next: ExtensionSettings): Promise<void> {
    this.settingsChain = this.settingsChain
      .then(() => this.handleSettingsUpdated(next))
      .catch(() => {});
    return this.settingsChain;
  }

  private async patchSettings(patch: Partial<ExtensionSettings>): Promise<void> {
    const next = await saveSettings(patch);
    await this.enqueueSettingsUpdate(next);
  }

  private async handleSettingsUpdated(next: ExtensionSettings): Promise<void> {
    const prev = this.settings;
    this.settings = next;

    this.overlay.applyStyle(next.subtitleStyle);

    // Sync enabled toggle changes coming from Popup / Options / Subtitle menu
    if (prev.enabled !== next.enabled) {
      this.clearAutoStartTimer();
      if (next.enabled) {
        this.pausedByNative = false;
        this.autoStartedSession = false;
        this.userDisabledVideos.delete(this.videoKey);
        this.uiAdapter.deactivateNativeSubtitleIfActive();
        await this.activateSession();
      } else {
        this.autoStartedSession = false;
        this.userDisabledVideos.add(this.videoKey);
        await this.deactivateSession('idle');
      }
    } else if (
      this.sessionActive &&
      prev.audioCaptureMode !== next.audioCaptureMode
    ) {
      await this.audioCoordinator.setActive(true, next.audioCaptureMode);
    }

    // Live toggle of autoStartWhenNoNativeSubtitle on an already-open video
    if (!prev.autoStartWhenNoNativeSubtitle && next.autoStartWhenNoNativeSubtitle) {
      this.scheduleAutoStartCheck();
    } else if (
      prev.autoStartWhenNoNativeSubtitle &&
      !next.autoStartWhenNoNativeSubtitle &&
      this.autoStartedSession &&
      !next.enabled
    ) {
      this.clearAutoStartTimer();
      this.autoStartedSession = false;
      await this.deactivateSession('idle');
    }

    // Cancel pending translation jobs when translation is switched OFF
    if (prev.translationEnabled && !next.translationEnabled && this.videoKey) {
      this.cancelTranslationJobs(this.videoKey, true);
    }

    // If model, backend, precision, mirror host, or source language changed while running,
    // cancel pending queue and replay buffered MSE audio (or stay running in stream mode).
    if (
      this.sessionActive &&
      (prev.asrModelId !== next.asrModelId ||
        prev.asrBackend !== next.asrBackend ||
        prev.asrPrecision !== next.asrPrecision ||
        prev.modelHost !== next.modelHost ||
        prev.customModelHostUrl !== next.customModelHostUrl ||
        prev.sourceLanguage !== next.sourceLanguage)
    ) {
      this.cancelOffscreenJobs(this.videoKey);
      this.timeline.reset(this.videoKey);
      this.clearStreamLiveCues();
      this.overlay.renderCues([], next);
      this.updateStatus({
        phase: next.audioCaptureMode === 'stream' ? 'running' : 'loading',
        backend: undefined,
        asrDtypeLabel: undefined,
        asrModelId: next.asrModelId,
        detectedLanguage: undefined,
        bufferedUntilSec: 0,
        errorMessage: undefined,
      });
      if (this.boundVideo && this.offscreenReady) {
        chrome.runtime
          .sendMessage({
            type: 'UPDATE_PLAYHEAD',
            target: 'offscreen',
            videoKey: this.videoKey,
            currentTimeSec: this.boundVideo.currentTime,
          } satisfies RuntimeMessage)
          .catch(() => {});
      }
      this.audioCoordinator.replayBufferedMse(this.boundVideo?.currentTime);
    }

    // Retroactively translate existing timeline cues when translation settings change
    const prevTarget = resolveTargetLanguage(prev.targetLanguage, this.browserLanguage);
    const nextTarget = resolveTargetLanguage(next.targetLanguage, this.browserLanguage);
    const targetOrEngineChanged =
      prevTarget !== nextTarget || prev.translationEngine !== next.translationEngine;
    if (next.translationEnabled && (!prev.translationEnabled || targetOrEngineChanged)) {
      if (targetOrEngineChanged && this.videoKey) {
        const abortNllb =
          prev.translationEngine !== next.translationEngine &&
          next.translationEngine === 'chrome-builtin';
        this.cancelTranslationJobs(this.videoKey, abortNllb);
      }
      void this.retranslateExistingCues(nextTarget);
    }

    this.updateStatus({
      effectiveTargetLanguage: nextTarget,
      translationDownloadNeeded:
        next.translationEnabled && next.translationEngine !== 'local-nllb'
          ? this.status.translationDownloadNeeded
          : null,
    });

    this.syncUiAndOverlay();
  }

  private async handleUserToggleEnabled(enabled: boolean): Promise<void> {
    this.clearAutoStartTimer();
    if (enabled) {
      this.pausedByNative = false;
      this.autoStartedSession = false;
      this.userDisabledVideos.delete(this.videoKey);
      this.uiAdapter.deactivateNativeSubtitleIfActive();
      // If settings.enabled was already true (e.g. paused by native subtitle),
      // saveSettings({ enabled: true }) won't trigger a prev!==next transition, so activate directly!
      if (this.settings.enabled && !this.sessionActive) {
        await this.activateSession();
        return;
      }
    } else {
      this.userDisabledVideos.add(this.videoKey);
      // If session was auto-started while settings.enabled was already false, deactivate directly!
      if (!this.settings.enabled && this.sessionActive) {
        this.autoStartedSession = false;
        await this.deactivateSession('idle');
        return;
      }
    }
    await this.patchSettings({ enabled });
  }

  private handleNativeSubtitleActivated(): void {
    if (!this.sessionActive && !this.settings.enabled) return;
    this.pausedByNative = true;
    void this.deactivateSession('paused');
  }

  private handlePlayerUpdate(refs: BilibiliPlayerRefs): void {
    this.refs = refs;

    if (!this.videoKey) {
      this.videoKey = refs.videoKey;
      this.timeline.reset(refs.videoKey);
    }

    this.overlay.mount(refs.videoArea);
    this.overlay.applyStyle(this.settings.subtitleStyle);
    this.uiAdapter.mount(
      refs,
      this.getEffectiveUiSettings(),
      this.status,
      this.browserLanguage
    );

    if (refs.video && refs.video !== this.boundVideo) {
      this.bindVideoElement(refs.video);
    }
    if (refs.video) {
      this.audioCoordinator.attachVideo(refs.video, refs.videoKey);
    }

    // If the player opened with a Bilibili native subtitle already active while our session is
    // running (or settings.enabled is true on first load), pause AI subtitles immediately so the
    // two subtitle layers never stack on top of each other.
    if (
      this.uiAdapter.isNativeSubtitleActive() &&
      (this.sessionActive || this.settings.enabled) &&
      !this.pausedByNative
    ) {
      this.pausedByNative = true;
      if (this.sessionActive) {
        void this.deactivateSession('paused');
      } else {
        this.updateStatus({ phase: 'paused' });
      }
      return;
    }

    // If native subtitles loaded lazily after an auto-start session began, yield cleanly.
    if (
      refs.hasNativeSubtitle &&
      this.autoStartedSession &&
      !this.settings.enabled &&
      this.sessionActive
    ) {
      this.clearAutoStartTimer();
      this.autoStartedSession = false;
      void this.deactivateSession('idle');
      return;
    }

    // Auto-start decision: either user enabled globally, or autoStartWhenNoNativeSubtitle applies
    // (debounced 1500ms so Bilibili's async native subtitle metadata finishes loading first).
    if (
      !this.pausedByNative &&
      !this.userDisabledVideos.has(refs.videoKey) &&
      !this.uiAdapter.isNativeSubtitleActive()
    ) {
      if (this.settings.enabled && !this.sessionActive) {
        this.clearAutoStartTimer();
        this.autoStartedSession = false;
        void this.activateSession();
      } else if (
        !this.settings.enabled &&
        this.settings.autoStartWhenNoNativeSubtitle &&
        !refs.hasNativeSubtitle &&
        !this.sessionActive
      ) {
        this.scheduleAutoStartCheck();
      } else {
        this.syncUiAndOverlay();
      }
    } else {
      this.syncUiAndOverlay();
    }

    this.sendHeartbeat();
  }

  private scheduleAutoStartCheck(): void {
    if (this.autoStartTimer !== null || !this.refs) return;
    const expectedKey = this.refs.videoKey;
    this.autoStartTimer = setTimeout(() => {
      this.autoStartTimer = null;
      if (!this.refs || this.refs.videoKey !== expectedKey) return;
      if (
        this.sessionActive ||
        this.settings.enabled ||
        !this.settings.autoStartWhenNoNativeSubtitle ||
        this.pausedByNative ||
        this.userDisabledVideos.has(expectedKey) ||
        this.refs.hasNativeSubtitle ||
        this.uiAdapter.isNativeSubtitleActive()
      ) {
        return;
      }
      this.autoStartedSession = true;
      void this.activateSession();
    }, 1500);
  }

  private handleVideoChanged(
    newVideoKey: string,
    refs: BilibiliPlayerRefs | null
  ): void {
    this.clearAutoStartTimer();
    const oldVideoKey = this.videoKey;
    this.videoKey = newVideoKey;
    this.pausedByNative = false;
    this.autoStartedSession = false;

    if (oldVideoKey) {
      this.cancelOffscreenJobs(oldVideoKey);
    }

    this.timeline.reset(newVideoKey);
    this.clearStreamLiveCues();
    this.audioCoordinator.resetForVideo(newVideoKey);
    this.overlay.renderCues([], this.settings);

    // If SPA navigated to a page without a video player (e.g. homepage), cleanly deactivate session.
    if (!refs && this.sessionActive) {
      void this.deactivateSession('idle');
      return;
    }

    this.updateStatus({
      phase: this.sessionActive ? 'running' : 'idle',
      detectedLanguage: undefined,
      bufferedUntilSec: 0,
      translationDownloadNeeded: null,
      translationDownloadProgress: undefined,
      translationDownloadFile: undefined,
      translationPackDownloading: false,
      translationPackProgress: undefined,
      errorMessage: undefined,
    });
    // Note: BilibiliObserver invokes onPlayerUpdate(refs) right after onVideoChanged
  }

  private async activateSession(): Promise<void> {
    if (!this.refs) return;

    const runId = ++this.sessionRunId;
    this.sessionActive = true;
    this.pausedByNative = false;
    this.overlay.setVisible(true);

    const ready = await this.ensureOffscreen();
    if (runId !== this.sessionRunId || !this.sessionActive) {
      return;
    }
    if (!ready) {
      this.sessionActive = false;
      this.updateStatus({
        phase: 'error',
        errorMessage: '无法启动本地 Offscreen 推理引擎',
      });
      return;
    }

    const effectiveTarget = resolveTargetLanguage(
      this.settings.targetLanguage,
      this.browserLanguage
    );
    this.updateStatus({
      phase: this.status.backend ? 'running' : 'loading',
      asrModelId: this.settings.asrModelId,
      effectiveTargetLanguage: effectiveTarget,
      errorMessage: undefined,
    });

    if (this.refs?.video) {
      this.audioCoordinator.attachVideo(this.refs.video, this.videoKey);
    }
    await this.audioCoordinator.setActive(true, this.settings.audioCaptureMode);
    if (runId !== this.sessionRunId || !this.sessionActive) {
      await this.audioCoordinator.setActive(false, this.settings.audioCaptureMode);
      return;
    }
    this.startRenderLoop();
    this.syncUiAndOverlay();
  }

  private async deactivateSession(nextPhase: 'idle' | 'paused'): Promise<void> {
    this.sessionRunId++;
    this.sessionActive = false;
    this.stopRenderLoop();
    await this.audioCoordinator.setActive(false, this.settings.audioCaptureMode);
    this.cancelOffscreenJobs(this.videoKey);
    this.overlay.setVisible(false);
    this.updateStatus({
      phase: nextPhase,
      audioMode: 'none',
      translationDownloadProgress: undefined,
      translationDownloadFile: undefined,
    });
    this.syncUiAndOverlay();
  }

  private getEffectiveUiSettings(): ExtensionSettings {
    // Reflect active session state in the Bilibili menu toggle when paused by native subtitle selection
    if (this.pausedByNative) {
      return { ...this.settings, enabled: false };
    }
    if (this.sessionActive && !this.settings.enabled) {
      return { ...this.settings, enabled: true };
    }
    return this.settings;
  }

  private bindVideoElement(video: HTMLVideoElement): void {
    this.unbindVideoElement();
    this.boundVideo = video;

    video.addEventListener('timeupdate', this.handleVideoTimeUpdate);
    video.addEventListener('seeked', this.handleVideoSeeked);
    video.addEventListener('play', this.handleVideoPlay);
    video.addEventListener('pause', this.handleVideoPause);
  }

  private unbindVideoElement(): void {
    if (!this.boundVideo) return;
    this.boundVideo.removeEventListener('timeupdate', this.handleVideoTimeUpdate);
    this.boundVideo.removeEventListener('seeked', this.handleVideoSeeked);
    this.boundVideo.removeEventListener('play', this.handleVideoPlay);
    this.boundVideo.removeEventListener('pause', this.handleVideoPause);
    this.boundVideo = null;
  }

  private readonly handleVideoTimeUpdate = (): void => {
    this.renderCurrentTimeCues();
    // Keep offscreen playhead warm while loading/running so slow backends (WASM)
    // always prioritize the live playback position instead of stale segments.
    if (this.sessionActive && this.boundVideo && this.videoKey) {
      const currentTime = this.boundVideo.currentTime;
      const now = Date.now();
      if (now - this.lastPlayheadPushMs >= 1000) {
        this.lastPlayheadPushMs = now;
        this.audioCoordinator.handlePlayheadAdvance(currentTime);
        if (this.offscreenReady) {
          chrome.runtime
            .sendMessage({
              type: 'UPDATE_PLAYHEAD',
              target: 'offscreen',
              videoKey: this.videoKey,
              currentTimeSec: currentTime,
            } satisfies RuntimeMessage)
            .catch(() => {});
        }
      }
    }
  };

  private readonly handleVideoSeeked = (): void => {
    if (!this.boundVideo) return;
    const targetSec = this.boundVideo.currentTime;
    const seekSeq = ++this.seekSeq;
    this.clearStreamLiveCues();
    this.audioCoordinator.handleSeek(targetSec);
    if (this.sessionActive && this.videoKey && this.offscreenReady) {
      chrome.runtime
        .sendMessage({
          type: 'SEEK_VIDEO_JOBS',
          target: 'offscreen',
          videoKey: this.videoKey,
          currentTimeSec: targetSec,
        } satisfies RuntimeMessage)
        .then((res) => {
          if (seekSeq !== this.seekSeq || !this.sessionActive) return;
          const cancelledKeys =
            res && typeof res === 'object' && Array.isArray((res as { cancelledSegmentKeys?: unknown }).cancelledSegmentKeys)
              ? ((res as { cancelledSegmentKeys: string[] }).cancelledSegmentKeys)
              : undefined;
          this.audioCoordinator.handleSeekSettled(targetSec, cancelledKeys);
        })
        .catch(() => {
          if (seekSeq === this.seekSeq && this.sessionActive) {
            this.audioCoordinator.handleSeekSettled(targetSec);
          }
        });
    } else if (this.sessionActive) {
      this.audioCoordinator.handleSeekSettled(targetSec);
    }
    this.renderCurrentTimeCues();
  };

  private readonly handleVideoPlay = (): void => {
    if (this.sessionActive) {
      this.startRenderLoop();
    }
  };

  private readonly handleVideoPause = (): void => {
    this.stopRenderLoop();
    this.renderCurrentTimeCues();
    if (this.sessionActive && this.boundVideo) {
      this.audioCoordinator.handlePlayheadAdvance(this.boundVideo.currentTime);
    }
  };

  private startRenderLoop(): void {
    if (this.rafId !== null) return;
    const tick = () => {
      if (!this.sessionActive) {
        this.rafId = null;
        return;
      }
      this.renderCurrentTimeCues();
      this.rafId = window.requestAnimationFrame(tick);
    };
    this.rafId = window.requestAnimationFrame(tick);
  }

  private stopRenderLoop(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private clearStreamLiveCues(): void {
    this.streamLiveCues = [];
    this.streamLiveExpiresAtMs = 0;
  }

  private renderCurrentTimeCues(): void {
    if (!this.sessionActive || !this.boundVideo) return;
    const activeCues = this.timeline.getActiveCues(this.boundVideo.currentTime);
    if (activeCues.length > 0) {
      this.overlay.renderCues(activeCues, this.settings);
      return;
    }
    if (
      this.status.audioMode === 'stream' &&
      this.streamLiveCues.length > 0 &&
      Date.now() < this.streamLiveExpiresAtMs
    ) {
      // Pull fresh cue objects (with any async translations applied) from timeline store
      const byId = new Map(this.timeline.getAllCues().map((c) => [c.id, c]));
      const liveResolved = this.streamLiveCues
        .map((c) => byId.get(c.id) ?? c)
        .slice(-2);
      this.overlay.renderCues(liveResolved, this.settings);
      return;
    }
    this.overlay.renderCues([], this.settings);
  }

  private async dispatchFmp4Segment(seg: {
    jobId: string;
    segmentKey: string;
    segmentId: string;
    mimeType: string;
    fmp4Base64: string;
    startTimeSec: number;
    durationSec: number;
  }): Promise<void> {
    const capturedVideoKey = this.videoKey;
    if (!this.sessionActive || !capturedVideoKey) {
      this.audioCoordinator.handleMseJobSettled(seg.segmentKey, seg.jobId, 'cancelled');
      return;
    }
    const ok = await this.ensureOffscreen();
    if (!ok || !this.sessionActive || this.videoKey !== capturedVideoKey) {
      this.audioCoordinator.handleMseJobSettled(seg.segmentKey, seg.jobId, 'cancelled');
      return;
    }

    chrome.runtime
      .sendMessage({
        type: 'TRANSCRIBE_FMP4',
        target: 'offscreen',
        jobId: seg.jobId,
        segmentKey: seg.segmentKey,
        videoKey: capturedVideoKey,
        mimeType: seg.mimeType,
        fmp4Base64: seg.fmp4Base64,
        startTimeSec: seg.startTimeSec,
        durationSec: seg.durationSec,
        playheadSec: this.boundVideo?.currentTime,
        settings: this.settings,
        browserLanguage: this.browserLanguage,
      } satisfies RuntimeMessage)
      .catch((err) => {
        this.offscreenReady = false;
        this.audioCoordinator.handleMseJobSettled(seg.segmentKey, seg.jobId, 'cancelled');
        this.updateStatus({
          phase: 'error',
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      });
  }

  private async dispatchPcmChunk(chunk: {
    pcm16Base64: string;
    sampleRate: number;
    startTimeSec: number;
    durationSec: number;
  }): Promise<void> {
    const capturedVideoKey = this.videoKey;
    if (!this.sessionActive || !capturedVideoKey) return;
    const ok = await this.ensureOffscreen();
    if (!ok || !this.sessionActive || this.videoKey !== capturedVideoKey) return;

    const jobId = `pcm-${++this.jobSeq}`;
    chrome.runtime
      .sendMessage({
        type: 'TRANSCRIBE_PCM16',
        target: 'offscreen',
        jobId,
        videoKey: capturedVideoKey,
        pcm16Base64: chunk.pcm16Base64,
        sampleRate: chunk.sampleRate,
        startTimeSec: chunk.startTimeSec,
        durationSec: chunk.durationSec,
        settings: this.settings,
        browserLanguage: this.browserLanguage,
      } satisfies RuntimeMessage)
      .catch((err) => {
        this.offscreenReady = false;
        this.updateStatus({
          phase: 'error',
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      });
  }

  private async retranslateExistingCues(targetLang: string): Promise<void> {
    if (!this.videoKey || !this.settings.translationEnabled) return;
    const pending = this.timeline.getCuesNeedingTranslation(
      targetLang,
      this.settings.translationEngine
    );
    if (pending.length === 0) return;

    const ok = await this.ensureOffscreen();
    if (!ok) return;

    chrome.runtime
      .sendMessage({
        type: 'TRANSLATE_CUES',
        target: 'offscreen',
        jobId: `retrans-${++this.jobSeq}`,
        videoKey: this.videoKey,
        cues: pending.map((c) => ({
          id: c.id,
          text: c.originalText,
          sourceLang: c.detectedLang,
        })),
        targetLang,
        settings: this.settings,
      } satisfies RuntimeMessage)
      .catch(() => {});
  }

  private cancelOffscreenJobs(videoKey?: string): void {
    if (!this.offscreenReady) return;
    chrome.runtime
      .sendMessage({
        type: 'CANCEL_VIDEO_JOBS',
        target: 'offscreen',
        videoKey,
      } satisfies RuntimeMessage)
      .catch(() => {});
  }

  private cancelTranslationJobs(videoKey?: string, abortNllbDownload = false): void {
    if (!this.offscreenReady) return;
    chrome.runtime
      .sendMessage({
        type: 'CANCEL_TRANSLATION_JOBS',
        target: 'offscreen',
        videoKey,
        abortNllbDownload,
      } satisfies RuntimeMessage)
      .catch(() => {});
  }

  private async handleDownloadChromeTranslationPack(
    sourceLang: string,
    targetLang: string
  ): Promise<void> {
    const chromeSrc = toChromeTranslatorCode(sourceLang);
    const chromeTgt = toChromeTranslatorCode(targetLang);
    this.updateStatus({
      translationPackDownloading: true,
      translationPackProgress: 0,
      errorMessage: undefined,
    });
    const res = await this.audioCoordinator.requestPageTranslatorPrepare(
      chromeSrc,
      chromeTgt,
      (progress) => {
        this.updateStatus({
          translationPackDownloading: true,
          translationPackProgress: progress,
        });
      }
    );
    if (res.ok) {
      this.updateStatus({
        phase: this.sessionActive ? 'running' : this.status.phase,
        downloadKind: undefined,
        downloadProgress: undefined,
        downloadFile: undefined,
        translationPackDownloading: false,
        translationPackProgress: undefined,
        translationDownloadNeeded: null,
        errorMessage: undefined,
      });
      if (this.offscreenReady) {
        chrome.runtime
          .sendMessage({
            type: 'CHROME_TRANSLATION_PACK_READY',
            target: 'offscreen',
            sourceLang,
            targetLang,
          } satisfies RuntimeMessage)
          .catch(() => {});
      }
      const resolvedTarget = resolveTargetLanguage(
        this.settings.targetLanguage,
        this.browserLanguage
      );
      void this.retranslateExistingCues(resolvedTarget);
    } else {
      this.updateStatus({
        translationPackDownloading: false,
        translationPackProgress: undefined,
        ...(res.error ? { errorMessage: `翻译包下载失败：${res.error}` } : {}),
      });
    }
  }

  private handleRuntimeMessage(
    message: RuntimeMessage,
    sendResponse: (response?: unknown) => void
  ): boolean {
    if (!message || typeof message !== 'object' || !('type' in message)) {
      return false;
    }

    switch (message.type) {
      case 'ENGINE_STATUS_PUSH': {
        if (message.videoKey && this.videoKey && message.videoKey !== this.videoKey) {
          return false;
        }
        if (!this.sessionActive && message.status.phase !== 'downloading') {
          return false;
        }
        // Background SW already recorded this push; update local UI without echoing a heartbeat back
        this.updateStatus(message.status, false);
        return false;
      }

      case 'AUDIO_DECODE_FAILED_PUSH': {
        if (message.videoKey !== this.videoKey || !this.sessionActive) {
          return false;
        }
        void this.audioCoordinator.handleMseDecodeFailure().then((downgraded) => {
          if (!downgraded) {
            this.updateStatus({
              phase: 'error',
              errorMessage: `音频解码失败 (${message.mimeType || 'unknown'}): ${message.error}`,
            });
          }
        });
        return false;
      }

      case 'MSE_JOB_SETTLED_PUSH': {
        if (message.videoKey !== this.videoKey) return false;
        this.audioCoordinator.handleMseJobSettled(
          message.segmentKey,
          message.jobId,
          message.outcome,
          message.asrDurationMs
        );
        if (message.outcome === 'done' && this.sessionActive) {
          const contiguousUntil = this.audioCoordinator.getContiguousBufferedUntilSec(
            this.boundVideo?.currentTime ?? 0
          );
          if (
            typeof contiguousUntil === 'number' &&
            contiguousUntil > 0 &&
            Math.abs(contiguousUntil - (this.status.bufferedUntilSec ?? 0)) >= 0.5
          ) {
            this.updateStatus({ bufferedUntilSec: contiguousUntil }, true);
          }
        }
        return false;
      }

      case 'CUES_READY_PUSH': {
        if (message.videoKey !== this.videoKey) return false;
        if (message.audioMode === 'mse') {
          this.audioCoordinator.resetMseDecodeFailures();
        }
        this.timeline.upsertCues(message.cues);
        if (message.audioMode === 'stream' && message.cues.length > 0) {
          this.streamLiveCues = message.cues.slice(-2);
          // Hold slightly longer when translation is enabled so async NLLB/Chrome translations land on-screen
          this.streamLiveExpiresAtMs =
            Date.now() + (this.settings.translationEnabled ? 8500 : 5500);
        }
        const contiguousUntil =
          message.audioMode === 'mse'
            ? this.audioCoordinator.getContiguousBufferedUntilSec(
                this.boundVideo?.currentTime ?? 0
              )
            : null;
        const bufferedUntilSec =
          typeof contiguousUntil === 'number' && contiguousUntil > 0
            ? contiguousUntil
            : Math.max(
                this.status.bufferedUntilSec ?? 0,
                message.bufferedUntilSec ?? this.timeline.getMaxBufferedTime()
              );
        this.updateStatus({
          phase: this.sessionActive ? 'running' : this.status.phase,
          ...(message.detectedLanguage && message.detectedLanguage !== 'unknown'
            ? { detectedLanguage: message.detectedLanguage }
            : {}),
          bufferedUntilSec,
          errorMessage: undefined,
        });
        this.renderCurrentTimeCues();
        return false;
      }

      case 'TRANSLATED_CUES_PUSH': {
        if (message.videoKey !== this.videoKey) return false;
        const currentTarget = resolveTargetLanguage(
          this.settings.targetLanguage,
          this.browserLanguage
        );
        this.timeline.applyTranslations(message.translations, currentTarget);
        if (this.status.audioMode === 'stream' && this.streamLiveCues.length > 0) {
          this.streamLiveExpiresAtMs = Math.max(this.streamLiveExpiresAtMs, Date.now() + 4500);
        }
        this.renderCurrentTimeCues();
        return false;
      }

      case 'CONTENT_TRANSLATE_ON_PAGE': {
        this.audioCoordinator
          .requestPageTranslatorRun(
            message.sourceLang,
            message.targetLang,
            message.text
          )
          .then((res) => sendResponse(res))
          .catch((err) =>
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })
          );
        return true;
      }

      case 'CONTENT_GET_STATE': {
        sendResponse({
          videoKey: this.videoKey,
          title: this.getVideoTitle(),
          hasNativeSubtitle: this.refs?.hasNativeSubtitle ?? false,
          status: this.status,
        });
        return false;
      }

      case 'CONTENT_EXPORT_SRT': {
        this.exportCurrentSrt();
        sendResponse({ ok: true });
        return false;
      }

      default:
        return false;
    }
  }

  private updateStatus(
    patch: Partial<EngineStatus>,
    notifyBackground = true
  ): void {
    this.status = {
      ...this.status,
      ...patch,
    };
    this.syncUiAndOverlay();
    if (notifyBackground) {
      this.sendHeartbeat();
    }
  }

  private syncUiAndOverlay(): void {
    const uiSettings = this.getEffectiveUiSettings();
    this.uiAdapter.update(uiSettings, this.status, this.browserLanguage);
    this.overlay.setVisible(this.sessionActive);
    if (this.sessionActive) {
      this.overlay.renderStatusToast(this.status);
      this.renderCurrentTimeCues();
    }
  }

  private getVideoTitle(): string {
    const h1 =
      document.querySelector<HTMLElement>('h1.video-title') ??
      document.querySelector<HTMLElement>('.video-title') ??
      document.querySelector<HTMLElement>('.mediainfo_mediaTitle__Zyiqh');
    const raw = h1?.textContent?.trim() || document.title.replace(/_哔哩哔哩.*$/, '').trim();
    return raw || this.videoKey || 'bilibili-autosub';
  }

  private exportCurrentSrt(): void {
    const mode: SubtitleDisplayMode = this.settings.translationEnabled
      ? this.settings.displayMode
      : 'original';
    const srt = this.timeline.exportSrt(mode);
    if (!srt.trim()) {
      this.updateStatus({
        errorMessage: '暂无可导出的本地识别字幕，请先播放视频并开启本地识别',
      });
      return;
    }

    const safeName = this.getVideoTitle()
      .replace(/[\\/:*?"<>|]+/g, '_')
      .slice(0, 80);
    const blob = new Blob([srt], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${safeName}.srt`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  private sendHeartbeat(): void {
    chrome.runtime
      .sendMessage({
        type: 'CONTENT_HEARTBEAT',
        videoKey: this.videoKey,
        title: this.getVideoTitle(),
        hasNativeSubtitle: this.refs?.hasNativeSubtitle ?? false,
        status: this.status,
      } satisfies RuntimeMessage)
      .catch(() => {});
  }
}

if (!window.__BILI_AUTOSUB_CONTENT_MOUNTED__) {
  window.__BILI_AUTOSUB_CONTENT_MOUNTED__ = true;
  const controller = new BiliAutoSubController();
  void controller.start();
}
