import type {
  EngineStatus,
  ExtensionSettings,
  SubtitleCue,
  SubtitleStyle,
} from '../shared/types';

export class SubtitleOverlay {
  private videoArea: HTMLElement | null = null;
  private overlayEl: HTMLElement | null = null;
  private toastEl: HTMLElement | null = null;
  private cuesEl: HTMLElement | null = null;

  private visible = true;
  private lastRenderSignature = '';
  private lastStatusPhase: EngineStatus['phase'] = 'idle';

  mount(videoArea: HTMLElement): void {
    if (!this.overlayEl) {
      this.createElements();
    }

    if (this.videoArea === videoArea && this.overlayEl?.parentElement === videoArea) {
      return;
    }

    this.videoArea = videoArea;
    if (this.overlayEl) {
      videoArea.appendChild(this.overlayEl);
    }
  }

  renderCues(cues: SubtitleCue[], settings: ExtensionSettings): void {
    if (!this.cuesEl) return;

    const displayMode = settings.translationEnabled
      ? settings.displayMode
      : 'original';
    const signature =
      cues.length === 0
        ? ''
        : `${displayMode}|${settings.translationEnabled ? 1 : 0}|${cues
            .map(
              (c) =>
                `${c.id}:${c.originalText}\u0001${c.translatedText ?? ''}`
            )
            .join('\u0002')}`;

    if (signature === this.lastRenderSignature) {
      return;
    }
    this.lastRenderSignature = signature;

    // Hide status toast automatically once running & cues arrive
    if (cues.length > 0 && this.lastStatusPhase === 'running' && this.toastEl) {
      this.toastEl.hidden = true;
    }

    this.cuesEl.textContent = '';

    if (cues.length === 0) {
      return;
    }

    const fragment = document.createDocumentFragment();

    for (const cue of cues) {
      const original = cue.originalText.trim();
      const translated = cue.translatedText?.trim() ?? '';
      if (!original && !translated) continue;

      const cueBox = document.createElement('div');
      cueBox.className = 'bili-autosub-cue';

      if (displayMode === 'bilingual') {
        if (translated && translated !== original) {
          const primaryLine = document.createElement('div');
          primaryLine.className = 'bili-autosub-line-primary';
          primaryLine.textContent = translated;
          cueBox.appendChild(primaryLine);

          const secondaryLine = document.createElement('div');
          secondaryLine.className = 'bili-autosub-line-secondary';
          secondaryLine.textContent = original;
          cueBox.appendChild(secondaryLine);
        } else {
          const primaryLine = document.createElement('div');
          primaryLine.className = 'bili-autosub-line-primary';
          primaryLine.textContent = original || translated;
          cueBox.appendChild(primaryLine);
        }
      } else if (displayMode === 'translated') {
        const primaryLine = document.createElement('div');
        primaryLine.className = 'bili-autosub-line-primary';
        primaryLine.textContent = translated || original;
        cueBox.appendChild(primaryLine);
      } else {
        const primaryLine = document.createElement('div');
        primaryLine.className = 'bili-autosub-line-primary';
        primaryLine.textContent = original;
        cueBox.appendChild(primaryLine);
      }

      fragment.appendChild(cueBox);
    }

    this.cuesEl.appendChild(fragment);
  }

  renderStatusToast(status: EngineStatus): void {
    this.lastStatusPhase = status.phase;
    if (!this.toastEl) return;

    this.toastEl.className = 'bili-autosub-toast';

    if (status.phase === 'downloading') {
      const pct = Math.max(
        0,
        Math.min(100, Math.round(status.downloadProgress ?? 0))
      );
      this.toastEl.textContent =
        status.downloadKind === 'translation'
          ? `正在下载本地翻译模型 ${pct}%`
          : `正在下载本地语音模型 ${pct}%`;
      this.toastEl.hidden = false;
      return;
    }

    if (status.phase === 'loading') {
      const backendSuffix = status.backend
        ? ` (${status.backend.toUpperCase()})`
        : '';
      this.toastEl.textContent = `正在加载本地识别模型${backendSuffix}...`;
      this.toastEl.hidden = false;
      return;
    }

    if (status.phase === 'error') {
      this.toastEl.classList.add('is-error');
      this.toastEl.textContent = status.errorMessage
        ? `本地字幕异常: ${status.errorMessage}`
        : '本地字幕引擎异常，请检查设置';
      this.toastEl.hidden = false;
      return;
    }

    this.toastEl.textContent = '';
    this.toastEl.hidden = true;
  }

  applyStyle(style: SubtitleStyle): void {
    if (!this.overlayEl) return;
    const fontSize = Math.max(12, Math.min(48, Math.round(style.fontSize)));
    const bottomOffset = Math.max(
      8,
      Math.min(260, Math.round(style.bottomOffsetPx))
    );
    const bgOpacity = Math.max(0, Math.min(1, style.bgOpacity));

    this.overlayEl.style.setProperty('--bili-autosub-font-size', `${fontSize}px`);
    this.overlayEl.style.setProperty(
      '--bili-autosub-bottom-offset',
      `${bottomOffset}px`
    );
    this.overlayEl.style.setProperty(
      '--bili-autosub-bg-opacity',
      String(bgOpacity)
    );
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (!this.overlayEl) return;
    this.overlayEl.hidden = !visible;
    this.overlayEl.classList.toggle('bili-autosub-overlay-hidden', !visible);
  }

  destroy(): void {
    if (this.overlayEl?.parentElement) {
      this.overlayEl.parentElement.removeChild(this.overlayEl);
    }
    this.overlayEl = null;
    this.toastEl = null;
    this.cuesEl = null;
    this.videoArea = null;
    this.lastRenderSignature = '';
    this.lastStatusPhase = 'idle';
  }

  private createElements(): void {
    const overlay = document.createElement('div');
    overlay.className = 'bili-autosub-overlay';
    overlay.setAttribute('aria-live', 'polite');
    overlay.hidden = !this.visible;
    overlay.classList.toggle('bili-autosub-overlay-hidden', !this.visible);

    const toast = document.createElement('div');
    toast.className = 'bili-autosub-toast';
    toast.hidden = true;

    const cuesWrap = document.createElement('div');
    cuesWrap.className = 'bili-autosub-cues';

    overlay.appendChild(toast);
    overlay.appendChild(cuesWrap);

    this.overlayEl = overlay;
    this.toastEl = toast;
    this.cuesEl = cuesWrap;
  }
}
