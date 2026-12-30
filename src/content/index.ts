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
  private pausedByNative = false;
  private userDisabledVideos = new Set<string>();
  private jobSeq = 0;
  private rafId: number | null = null;
  private offscreenReady = false;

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
      if (next.enabled) {
        this.pausedByNative = false;
        this.userDisabledVideos.delete(this.videoKey);
        await this.activateSession();
      } else {
        this.userDisabledVideos.add(this.videoKey);
        await this.deactivateSession('idle');
      }
    } else if (
      this.sessionActive &&
      prev.audioCaptureMode !== next.audioCaptureMode
    ) {
      await this.audioCoordinator.setActive(true, next.audioCaptureMode);
    }

    // If model, backend, precision, or source language changed while running, cancel pending queue and replay buffered MSE audio
    if (
      this.sessionActive &&
      (prev.asrModelId !== next.asrModelId ||
        prev.asrBackend !== next.asrBackend ||
        prev.asrPrecision !== next.asrPrecision ||
        prev.sourceLanguage !== next.sourceLanguage)
    ) {
      this.cancelOffscreenJobs(this.videoKey);
      this.timeline.reset(this.videoKey);
      this.overlay.renderCues([], next);
      this.updateStatus({
        phase: 'loading',
        backend: undefined,
        asrDtypeLabel: undefined,
        asrModelId: next.asrModelId,
        detectedLanguage: undefined,
        bufferedUntilSec: 0,
        errorMessage: undefined,
      });
      this.audioCoordinator.replayBufferedMse();
    }

    // Retroactively translate existing timeline cues when translation settings change
    const prevTarget = resolveTargetLanguage(prev.targetLanguage, this.browserLanguage);
    const nextTarget = resolveTargetLanguage(next.targetLanguage, this.browserLanguage);
    if (
      next.translationEnabled &&
      (!prev.translationEnabled ||
        prevTarget !== nextTarget ||
        prev.translationEngine !== next.translationEngine)
    ) {
      void this.retranslateExistingCues(nextTarget);
    }

    this.updateStatus({
      effectiveTargetLanguage: nextTarget,
      translationDownloadNeeded: next.translationEnabled
        ? this.status.translationDownloadNeeded
        : null,
    });

    this.syncUiAndOverlay();
  }

  private async handleUserToggleEnabled(enabled: boolean): Promise<void> {
    if (enabled) {
      this.pausedByNative = false;
      this.userDisabledVideos.delete(this.videoKey);
      this.uiAdapter.deactivateNativeSubtitleIfActive();
    } else {
      this.userDisabledVideos.add(this.videoKey);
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

    // Auto-start decision: either user enabled globally, or autoStartWhenNoNativeSubtitle applies
    const shouldAutoRun =
      !this.pausedByNative &&
      !this.userDisabledVideos.has(refs.videoKey) &&
      !this.uiAdapter.isNativeSubtitleActive() &&
      (this.settings.enabled ||
        (this.settings.autoStartWhenNoNativeSubtitle && !refs.hasNativeSubtitle));

    if (shouldAutoRun && !this.sessionActive) {
      void this.activateSession();
    } else {
      this.syncUiAndOverlay();
    }

    this.sendHeartbeat();
  }

  private handleVideoChanged(
    newVideoKey: string,
    _refs: BilibiliPlayerRefs | null
  ): void {
    const oldVideoKey = this.videoKey;
    this.videoKey = newVideoKey;
    this.pausedByNative = false;

    if (oldVideoKey) {
      this.cancelOffscreenJobs(oldVideoKey);
    }

    this.timeline.reset(newVideoKey);
    this.audioCoordinator.resetForVideo(newVideoKey);
    this.overlay.renderCues([], this.settings);

    this.updateStatus({
      phase: this.sessionActive ? 'running' : 'idle',
      detectedLanguage: undefined,
      bufferedUntilSec: 0,
      translationDownloadNeeded: null,
      errorMessage: undefined,
    });
    // Note: BilibiliObserver invokes onPlayerUpdate(refs) right after onVideoChanged
  }

  private async activateSession(): Promise<void> {
    if (!this.refs) return;

    this.sessionActive = true;
    this.pausedByNative = false;
    this.overlay.setVisible(true);

    const ready = await this.ensureOffscreen();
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

    if (this.refs.video) {
      this.audioCoordinator.attachVideo(this.refs.video, this.videoKey);
    }
    await this.audioCoordinator.setActive(true, this.settings.audioCaptureMode);
    this.startRenderLoop();
    this.syncUiAndOverlay();
  }

  private async deactivateSession(nextPhase: 'idle' | 'paused'): Promise<void> {
    this.sessionActive = false;
    this.stopRenderLoop();
    await this.audioCoordinator.setActive(false, this.settings.audioCaptureMode);
    this.cancelOffscreenJobs(this.videoKey);
    this.overlay.setVisible(false);
    this.updateStatus({
      phase: nextPhase,
      audioMode: 'none',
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
  };

  private readonly handleVideoSeeked = (): void => {
    if (!this.boundVideo) return;
    this.audioCoordinator.handleSeek(this.boundVideo.currentTime);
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

  private renderCurrentTimeCues(): void {
    if (!this.sessionActive || !this.boundVideo) return;
    const activeCues = this.timeline.getActiveCues(this.boundVideo.currentTime);
    this.overlay.renderCues(activeCues, this.settings);
  }

  private async dispatchFmp4Segment(seg: {
    segmentId: string;
    mimeType: string;
    fmp4Base64: string;
    startTimeSec: number;
    durationSec: number;
  }): Promise<void> {
    if (!this.sessionActive || !this.videoKey) return;
    const ok = await this.ensureOffscreen();
    if (!ok) return;

    const jobId = `fmp4-${++this.jobSeq}-${seg.segmentId}`;
    chrome.runtime
      .sendMessage({
        type: 'TRANSCRIBE_FMP4',
        target: 'offscreen',
        jobId,
        videoKey: this.videoKey,
        mimeType: seg.mimeType,
        fmp4Base64: seg.fmp4Base64,
        startTimeSec: seg.startTimeSec,
        durationSec: seg.durationSec,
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

  private async dispatchPcmChunk(chunk: {
    pcm16Base64: string;
    sampleRate: number;
    startTimeSec: number;
    durationSec: number;
  }): Promise<void> {
    if (!this.sessionActive || !this.videoKey) return;
    const ok = await this.ensureOffscreen();
    if (!ok) return;

    const jobId = `pcm-${++this.jobSeq}`;
    chrome.runtime
      .sendMessage({
        type: 'TRANSCRIBE_PCM16',
        target: 'offscreen',
        jobId,
        videoKey: this.videoKey,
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
    const pending = this.timeline.getCuesNeedingTranslation(targetLang);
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

  private async handleDownloadChromeTranslationPack(
    sourceLang: string,
    targetLang: string
  ): Promise<void> {
    const chromeSrc = toChromeTranslatorCode(sourceLang);
    const chromeTgt = toChromeTranslatorCode(targetLang);
    const res = await this.audioCoordinator.requestPageTranslatorPrepare(
      chromeSrc,
      chromeTgt
    );
    if (res.ok) {
      this.updateStatus({
        phase: this.sessionActive ? 'running' : this.status.phase,
        downloadKind: undefined,
        downloadProgress: undefined,
        downloadFile: undefined,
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
    } else if (res.error) {
      this.updateStatus({ errorMessage: `翻译包下载失败：${res.error}` });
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
        if (!this.sessionActive && message.status.phase !== 'downloading') {
          return false;
        }
        // Background SW already recorded this push; update local UI without echoing a heartbeat back
        this.updateStatus(message.status, false);
        return false;
      }

      case 'CUES_READY_PUSH': {
        if (message.videoKey !== this.videoKey) return false;
        this.timeline.upsertCues(message.cues);
        const bufferedUntilSec = Math.max(
          this.status.bufferedUntilSec ?? 0,
          message.bufferedUntilSec ?? this.timeline.getMaxBufferedTime()
        );
        this.updateStatus({
          phase: this.sessionActive ? 'running' : this.status.phase,
          detectedLanguage: message.detectedLanguage || this.status.detectedLanguage,
          bufferedUntilSec,
        });
        this.renderCurrentTimeCues();
        return false;
      }

      case 'TRANSLATED_CUES_PUSH': {
        if (message.videoKey !== this.videoKey) return false;
        this.timeline.applyTranslations(message.translations);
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
