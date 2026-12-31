import {
  ASR_BACKEND_OPTIONS,
  ASR_PRECISION_OPTIONS,
  TRANSLATION_ENGINE_OPTIONS,
} from '../shared/asr-precision';
import {
  SUPPORTED_LANGUAGES,
  getLanguageLabel,
  normalizeLanguageCode,
  resolveTargetLanguage,
} from '../shared/languages';
import {
  ASR_MODEL_CATALOG,
  type AsrBackendPref,
  type AsrModelId,
  type AsrPrecisionPref,
  type EngineStatus,
  type ExtensionSettings,
  type SubtitleDisplayMode,
  type TranslationEnginePref,
} from '../shared/types';
import {
  isNativeSubtitleTrackItem,
  type BilibiliPlayerRefs,
} from './bilibili-observer';

export interface SubtitleUICallbacks {
  onToggleEnabled(enabled: boolean): void;
  onToggleTranslation(enabled: boolean): void;
  onSelectTargetLanguage(targetLanguage: string): void;
  onSelectDisplayMode(displayMode: SubtitleDisplayMode): void;
  onSelectSourceLanguage(sourceLanguage: string): void;
  onSelectModel(modelId: AsrModelId): void;
  onSelectPrecision(precision: AsrPrecisionPref): void;
  onSelectBackend(backend: AsrBackendPref): void;
  onSelectTranslationEngine(engine: TranslationEnginePref): void;
  onRequestTranslationPackDownload(sourceLang: string, targetLang: string): void;
  onExportSrt(): void;
  onOpenOptions(): void;
  onNativeSubtitleActivated(): void;
}

const NATIVE_CLOSE_SELECTOR =
  '.bpx-player-ctrl-subtitle-close-switch, [data-lan="off"], [data-lan="close"]';

const ACTION_BUTTON_AFTER_SELECTORS = [
  '.bpx-player-ctrl-subtitle',
  '.bpx-player-ctrl-volume',
  '.bpx-player-ctrl-setting',
  '.bpx-player-ctrl-pip',
  '.bpx-player-ctrl-wide',
  '.bpx-player-ctrl-web',
  '.bpx-player-ctrl-full',
] as const;

const DISPLAY_MODE_OPTIONS: ReadonlyArray<{
  value: SubtitleDisplayMode;
  label: string;
}> = [
  { value: 'bilingual', label: '双语' },
  { value: 'translated', label: '仅译文' },
  { value: 'original', label: '仅原文' },
];

function formatDurationMmSs(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function createAutoSubIconSvg(): SVGSVGElement {
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', '0 0 22 22');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('bili-autosub-btn-svg');

  const path = document.createElementNS(svgNS, 'path');
  path.setAttribute(
    'd',
    'M4.5 4.5h13A2.5 2.5 0 0 1 20 7v8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 2 15V7a2.5 2.5 0 0 1 2.5-2.5zm0 1.6a.9.9 0 0 0-.9.9v8a.9.9 0 0 0 .9.9h13a.9.9 0 0 0 .9-.9V7a.9.9 0 0 0-.9-.9h-13zm5.2 2.9v1.5H7.6c-.45 0-.8.35-.8.8v1.4c0 .45.35.8.8.8h2.1V15H7.4a2.1 2.1 0 0 1-2.1-2.1v-1.8A2.1 2.1 0 0 1 7.4 9h2.3zm6.6 0v1.5h-2.1c-.45 0-.8.35-.8.8v1.4c0 .45.35.8.8.8h2.1V15H14a2.1 2.1 0 0 1-2.1-2.1v-1.8A2.1 2.1 0 0 1 14 9h2.3z'
  );
  path.setAttribute('fill', 'currentColor');
  svg.appendChild(path);
  return svg;
}

export class SubtitleUIAdapter {
  private readonly callbacks: SubtitleUICallbacks;

  private refs: BilibiliPlayerRefs | null = null;
  private nativeBtn: HTMLElement | null = null;
  private actionBtn: HTMLElement | null = null;

  private panelEl: HTMLElement | null = null;
  private statusBadgeEl: HTMLElement | null = null;
  private statusMetaEl: HTMLElement | null = null;
  private toggleEnabledInput: HTMLInputElement | null = null;
  private toggleTranslationInput: HTMLInputElement | null = null;
  private targetLangSelect: HTMLSelectElement | null = null;
  private autoTargetLangOption: HTMLOptionElement | null = null;
  private displayModeButtons = new Map<SubtitleDisplayMode, HTMLButtonElement>();
  private downloadPackBannerEl: HTMLElement | null = null;
  private downloadPackBtn: HTMLButtonElement | null = null;
  private sourceLangSelect: HTMLSelectElement | null = null;
  private modelSelect: HTMLSelectElement | null = null;
  private precisionSelect: HTMLSelectElement | null = null;
  private backendSelect: HTMLSelectElement | null = null;
  private translationEngineSelect: HTMLSelectElement | null = null;

  private nativeMutationObserver: MutationObserver | null = null;
  private prevNativeActive = false;
  private suppressNextMutationNotify = false;
  private pendingDownloadPair: { sourceLang: string; targetLang: string } | null = null;

  private currentSettings: ExtensionSettings | null = null;
  private currentStatus: EngineStatus | null = null;
  private currentBrowserLang = 'zh-CN';

  constructor(callbacks: SubtitleUICallbacks) {
    this.callbacks = callbacks;
  }

  mount(
    refs: BilibiliPlayerRefs,
    settings: ExtensionSettings,
    status: EngineStatus,
    browserLanguage: string
  ): void {
    this.refs = refs;
    this.currentSettings = settings;
    this.currentStatus = status;
    this.currentBrowserLang = browserLanguage || 'zh-CN';

    if (!this.panelEl) {
      this.panelEl = this.createPanelElement();
    }

    // Always mount our own dedicated control-bar button (never reuse or mutate Bilibili's native subtitle button)
    this.mountDedicatedButton(refs.controlBarRight);

    // Keep read-only observation on Bilibili's native subtitle button (if present) for mutual exclusion
    this.syncNativeSubtitleObserver(refs.nativeSubtitleBtn);

    this.attachDocumentOutsideClickListener();
    this.update(settings, status, browserLanguage);
  }

  update(
    settings: ExtensionSettings,
    status: EngineStatus,
    browserLanguage: string
  ): void {
    this.currentSettings = settings;
    this.currentStatus = status;
    this.currentBrowserLang = browserLanguage || 'zh-CN';

    if (!this.panelEl) return;

    // 1. Auto target language option label
    if (this.autoTargetLangOption) {
      const browserLabel = getLanguageLabel(this.currentBrowserLang);
      this.autoTargetLangOption.textContent = `跟随浏览器 (${browserLabel})`;
    }

    // 2. Switches
    if (this.toggleEnabledInput) {
      this.toggleEnabledInput.checked = settings.enabled;
    }
    if (this.toggleTranslationInput) {
      this.toggleTranslationInput.checked = settings.translationEnabled;
    }

    // 3. Target language select (kept visible, disabled when translation is off)
    if (this.targetLangSelect) {
      const targetValue = settings.targetLanguage || 'auto';
      this.ensureSelectOptionValue(this.targetLangSelect, targetValue);
      this.targetLangSelect.value = targetValue;
      this.targetLangSelect.disabled = !settings.translationEnabled;
      this.targetLangSelect.classList.toggle(
        'is-disabled',
        !settings.translationEnabled
      );
    }

    // 4. Display mode segmented buttons
    for (const [mode, btn] of this.displayModeButtons) {
      const isSelected = settings.displayMode === mode;
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
    }

    // 5. Optional Chrome built-in translator download pack banner
    const needed = status.translationDownloadNeeded;
    this.pendingDownloadPair = needed ? { ...needed } : null;
    if (this.downloadPackBannerEl && this.downloadPackBtn) {
      if (needed) {
        this.downloadPackBannerEl.hidden = false;
        if (status.translationPackDownloading) {
          this.downloadPackBtn.disabled = true;
          const pct =
            typeof status.translationPackProgress === 'number' &&
            status.translationPackProgress > 0
              ? ` ${Math.round(status.translationPackProgress)}%`
              : '...';
          this.downloadPackBtn.textContent = `正在下载离线翻译包 (${getLanguageLabel(
            needed.sourceLang
          )} -> ${getLanguageLabel(needed.targetLang)})${pct}`;
        } else {
          this.downloadPackBtn.disabled = false;
          this.downloadPackBtn.textContent = `点击下载离线翻译包 (${getLanguageLabel(
            needed.sourceLang
          )} -> ${getLanguageLabel(needed.targetLang)})`;
        }
      } else {
        this.downloadPackBtn.disabled = false;
        this.downloadPackBannerEl.hidden = true;
      }
    }

    // 6. Advanced selects
    if (this.sourceLangSelect) {
      const srcValue = settings.sourceLanguage || 'auto';
      this.ensureSelectOptionValue(this.sourceLangSelect, srcValue);
      this.sourceLangSelect.value = srcValue;
    }
    if (this.modelSelect) {
      this.modelSelect.value = settings.asrModelId;
    }
    if (this.precisionSelect) {
      this.precisionSelect.value = settings.asrPrecision;
    }
    if (this.backendSelect) {
      this.backendSelect.value = settings.asrBackend;
    }
    if (this.translationEngineSelect) {
      this.translationEngineSelect.value = settings.translationEngine;
      this.translationEngineSelect.disabled = !settings.translationEnabled;
      this.translationEngineSelect.classList.toggle(
        'is-disabled',
        !settings.translationEnabled
      );
    }

    // 7. Status badge & meta line
    this.renderStatusBadge(settings, status);

    // 8. Active indicator on our dedicated AutoSub button
    if (this.actionBtn) {
      const isAutoSubActive = settings.enabled && status.phase !== 'paused';
      this.actionBtn.classList.toggle('bili-autosub-btn-active', isAutoSubActive);
    }

    // 9. Reposition dedicated button if Bilibili lazily inserted subtitle/volume anchors after mount
    if (this.actionBtn && this.refs?.controlBarRight) {
      this.ensureButtonSlotPosition(this.refs.controlBarRight, this.actionBtn);
    }
  }

  isNativeSubtitleActive(): boolean {
    if (!this.nativeBtn) return false;
    const activeItems = this.nativeBtn.querySelectorAll(
      '.bpx-player-ctrl-subtitle-language-item.bpx-state-active'
    );
    for (const item of activeItems) {
      if (isNativeSubtitleTrackItem(item)) {
        return true;
      }
    }
    return false;
  }

  deactivateNativeSubtitleIfActive(): boolean {
    if (!this.nativeBtn || !this.isNativeSubtitleActive()) {
      return false;
    }

    const candidates = this.nativeBtn.querySelectorAll<HTMLElement>(
      NATIVE_CLOSE_SELECTOR
    );
    for (const closeEl of candidates) {
      if (closeEl.closest('.bili-autosub-panel')) continue;
      closeEl.click();
      this.prevNativeActive = this.isNativeSubtitleActive();
      return true;
    }

    return false;
  }

  destroy(): void {
    this.detachNativeButtonObserver();
    this.removeDocumentOutsideClickListener();

    if (this.panelEl?.parentElement) {
      this.panelEl.parentElement.removeChild(this.panelEl);
    }
    this.panelEl = null;

    this.removeDedicatedButton();

    this.nativeBtn = null;
    this.refs = null;
    this.displayModeButtons.clear();
    this.pendingDownloadPair = null;
  }

  private mountDedicatedButton(controlBarRight: HTMLElement): void {
    if (!this.actionBtn) {
      this.actionBtn = this.createDedicatedButton();
    }

    if (this.actionBtn.parentElement !== controlBarRight) {
      this.insertAtActionSlot(controlBarRight, this.actionBtn);
    } else {
      this.ensureButtonSlotPosition(controlBarRight, this.actionBtn);
    }

    const menuContent = this.actionBtn.querySelector<HTMLElement>(
      '.bili-autosub-menu-content'
    );
    if (menuContent && this.panelEl && this.panelEl.parentElement !== menuContent) {
      menuContent.appendChild(this.panelEl);
    }
  }

  private createDedicatedButton(): HTMLElement {
    const btn = document.createElement('div');
    btn.className = 'bpx-player-ctrl-btn bili-autosub-btn';
    btn.setAttribute('role', 'button');
    btn.setAttribute('tabindex', '0');
    btn.setAttribute('aria-label', '本地 AI 字幕');
    btn.dataset.autosubRole = 'control-btn';

    const trigger = document.createElement('div');
    trigger.className = 'bili-autosub-btn-trigger';
    trigger.appendChild(createAutoSubIconSvg());

    const label = document.createElement('span');
    label.className = 'bili-autosub-btn-text';
    label.textContent = 'AI字幕';
    trigger.appendChild(label);

    const menu = document.createElement('div');
    menu.className = 'bili-autosub-menu';

    const menuContent = document.createElement('div');
    menuContent.className = 'bili-autosub-menu-content';
    menu.appendChild(menuContent);

    btn.appendChild(trigger);
    btn.appendChild(menu);

    btn.addEventListener('click', this.handleActionBtnClick);
    btn.addEventListener('keydown', this.handleActionBtnKeydown);
    btn.addEventListener('mouseenter', this.handleHostMenuPositionSync);
    btn.addEventListener('mouseleave', this.handleHostMouseLeave);
    btn.addEventListener('focusin', this.handleHostMenuPositionSync);

    return btn;
  }

  private findActionSlotAnchor(controlBarRight: HTMLElement): HTMLElement | null {
    for (const selector of ACTION_BUTTON_AFTER_SELECTORS) {
      const anchor = controlBarRight.querySelector<HTMLElement>(selector);
      if (anchor && anchor.parentElement === controlBarRight) {
        return anchor;
      }
    }
    return null;
  }

  private ensureButtonSlotPosition(
    controlBarRight: HTMLElement,
    actionBtn: HTMLElement
  ): void {
    const anchor = this.findActionSlotAnchor(controlBarRight);
    if (anchor && actionBtn.nextElementSibling !== anchor) {
      controlBarRight.insertBefore(actionBtn, anchor);
    }
  }

  private insertAtActionSlot(
    controlBarRight: HTMLElement,
    actionBtn: HTMLElement
  ): void {
    const anchor = this.findActionSlotAnchor(controlBarRight);
    if (anchor) {
      controlBarRight.insertBefore(actionBtn, anchor);
      return;
    }
    controlBarRight.prepend(actionBtn);
  }

  private removeDedicatedButton(): void {
    if (!this.actionBtn) return;
    this.actionBtn.removeEventListener('click', this.handleActionBtnClick);
    this.actionBtn.removeEventListener('keydown', this.handleActionBtnKeydown);
    this.actionBtn.removeEventListener('mouseenter', this.handleHostMenuPositionSync);
    this.actionBtn.removeEventListener('mouseleave', this.handleHostMouseLeave);
    this.actionBtn.removeEventListener('focusin', this.handleHostMenuPositionSync);
    if (this.actionBtn.parentElement) {
      this.actionBtn.parentElement.removeChild(this.actionBtn);
    }
    this.actionBtn = null;
  }

  private syncNativeSubtitleObserver(nativeBtn: HTMLElement | null): void {
    if (this.nativeBtn === nativeBtn) return;
    this.detachNativeButtonObserver();
    this.nativeBtn = nativeBtn;
    if (!nativeBtn) return;

    this.prevNativeActive = this.isNativeSubtitleActive();
    nativeBtn.addEventListener('click', this.handleNativeContainerClick);

    if (typeof MutationObserver !== 'undefined') {
      this.nativeMutationObserver = new MutationObserver(() => {
        const nowActive = this.isNativeSubtitleActive();
        const becameActive = !this.prevNativeActive && nowActive;
        this.prevNativeActive = nowActive;

        if (becameActive && !this.suppressNextMutationNotify) {
          this.callbacks.onNativeSubtitleActivated();
        }
      });

      this.nativeMutationObserver.observe(nativeBtn, {
        subtree: true,
        attributes: true,
        attributeFilter: ['class'],
      });
    }
  }

  private detachNativeButtonObserver(): void {
    if (this.nativeBtn) {
      this.nativeBtn.removeEventListener('click', this.handleNativeContainerClick);
    }
    if (this.nativeMutationObserver) {
      this.nativeMutationObserver.disconnect();
      this.nativeMutationObserver = null;
    }
    this.prevNativeActive = false;
    this.suppressNextMutationNotify = false;
  }

  private readonly handleNativeContainerClick = (event: MouseEvent): void => {
    const target = event.target;
    if (!(target instanceof Element)) return;

    // Ignore native close switches
    if (target.closest(NATIVE_CLOSE_SELECTOR)) {
      this.prevNativeActive = false;
      return;
    }

    const trackItem = target.closest('.bpx-player-ctrl-subtitle-language-item');
    if (trackItem && isNativeSubtitleTrackItem(trackItem)) {
      this.suppressNextMutationNotify = true;
      this.prevNativeActive = true;
      this.callbacks.onNativeSubtitleActivated();

      queueMicrotask(() => {
        queueMicrotask(() => {
          this.suppressNextMutationNotify = false;
          this.prevNativeActive = this.isNativeSubtitleActive();
        });
      });
    }
  };

  private readonly handleActionBtnClick = (event: MouseEvent): void => {
    const target = event.target;
    if (target instanceof Element && target.closest('.bili-autosub-panel')) {
      return;
    }
    event.stopPropagation();
    if (!this.actionBtn) return;
    const isOpen = this.actionBtn.classList.contains('bili-autosub-menu-open');
    if (isOpen) {
      this.closeMenu(true);
    } else {
      this.actionBtn.classList.remove('bili-autosub-menu-dismissed');
      this.actionBtn.classList.add('bili-autosub-menu-open');
      this.clampMenuWithinPlayer();
    }
  };

  private closeMenu(dismissHover = false): void {
    if (!this.actionBtn) return;
    this.actionBtn.classList.remove('bili-autosub-menu-open');
    if (dismissHover) {
      this.actionBtn.classList.add('bili-autosub-menu-dismissed');
    }
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (active instanceof HTMLElement && this.actionBtn.contains(active)) {
      active.blur();
    }
  }

  private readonly handleHostMouseLeave = (): void => {
    this.actionBtn?.classList.remove('bili-autosub-menu-dismissed');
  };

  private readonly handleHostMenuPositionSync = (): void => {
    this.clampMenuWithinPlayer();
  };

  private readonly handleViewportResize = (): void => {
    if (this.actionBtn?.classList.contains('bili-autosub-menu-open')) {
      this.clampMenuWithinPlayer(false);
    }
  };

  /**
   * Keeps our expanded AutoSub menu horizontally inside the player container
   * even on narrow windows where the button sits near the right edge.
   */
  private clampMenuWithinPlayer(allowDeferredRetry = true): void {
    const container = this.refs?.container;
    if (!this.actionBtn || !container) return;

    const menu = this.actionBtn.querySelector<HTMLElement>('.bili-autosub-menu');
    const menuContent = this.actionBtn.querySelector<HTMLElement>(
      '.bili-autosub-menu-content'
    );
    if (!menu) return;

    menu.style.setProperty('--bili-autosub-menu-shift-x', '0px');

    const containerRect = container.getBoundingClientRect();
    const btnRect = this.actionBtn.getBoundingClientRect();
    if (menuContent && containerRect.height > 0 && btnRect.top > containerRect.top) {
      const availableAbove = Math.floor(btnRect.top - containerRect.top - 22);
      if (availableAbove >= 60) {
        menuContent.style.maxHeight = `${Math.min(440, availableAbove)}px`;
      }
    }

    const menuRect = menu.getBoundingClientRect();
    if (containerRect.width <= 0 || menuRect.width <= 0) {
      if (allowDeferredRetry && typeof window !== 'undefined') {
        if (typeof window.requestAnimationFrame === 'function') {
          window.requestAnimationFrame(() => {
            this.clampMenuWithinPlayer(false);
          });
        }
      }
      return;
    }

    const margin = 8;
    let shiftX = 0;
    if (menuRect.right > containerRect.right - margin) {
      shiftX = containerRect.right - margin - menuRect.right;
    } else if (menuRect.left < containerRect.left + margin) {
      shiftX = containerRect.left + margin - menuRect.left;
    }

    if (shiftX !== 0) {
      menu.style.setProperty('--bili-autosub-menu-shift-x', `${Math.round(shiftX)}px`);
    }
  }

  private readonly handleActionBtnKeydown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.closeMenu(true);
      return;
    }
    const target = event.target;
    if (target instanceof Element && target.closest('.bili-autosub-panel')) {
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      if (this.actionBtn?.classList.contains('bili-autosub-menu-open')) {
        this.closeMenu(true);
      } else {
        this.actionBtn?.classList.remove('bili-autosub-menu-dismissed');
        this.actionBtn?.classList.add('bili-autosub-menu-open');
        this.clampMenuWithinPlayer();
      }
    }
  };

  private readonly handleDocumentOutsideClick = (event: MouseEvent): void => {
    if (!this.actionBtn) return;
    const isOpen =
      this.actionBtn.classList.contains('bili-autosub-menu-open') ||
      this.actionBtn.classList.contains('bili-autosub-menu-dismissed');
    if (!isOpen) return;
    const target = event.target;
    if (target instanceof Node && !this.actionBtn.contains(target)) {
      this.closeMenu(false);
    }
  };

  private attachDocumentOutsideClickListener(): void {
    if (typeof document !== 'undefined') {
      document.removeEventListener('click', this.handleDocumentOutsideClick);
      document.addEventListener('click', this.handleDocumentOutsideClick);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', this.handleViewportResize);
      window.addEventListener('resize', this.handleViewportResize);
      document.removeEventListener('fullscreenchange', this.handleViewportResize);
      document.addEventListener('fullscreenchange', this.handleViewportResize);
    }
  }

  private removeDocumentOutsideClickListener(): void {
    if (typeof document !== 'undefined') {
      document.removeEventListener('click', this.handleDocumentOutsideClick);
      document.removeEventListener('fullscreenchange', this.handleViewportResize);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', this.handleViewportResize);
    }
  }

  private ensureSelectOptionValue(select: HTMLSelectElement, value: string): void {
    const exists = Array.from(select.options).some((opt) => opt.value === value);
    if (!exists && value) {
      const extra = document.createElement('option');
      extra.value = value;
      extra.textContent = getLanguageLabel(value);
      select.appendChild(extra);
    }
  }

  private renderStatusBadge(
    settings: ExtensionSettings,
    status: EngineStatus
  ): void {
    if (!this.statusBadgeEl || !this.statusMetaEl) return;

    const badge = this.statusBadgeEl;
    const meta = this.statusMetaEl;
    badge.className = 'bili-autosub-status-badge';
    meta.className = 'bili-autosub-status-meta';
    meta.hidden = true;
    meta.textContent = '';

    if (!settings.enabled) {
      badge.textContent = '未开启';
      badge.classList.add('is-idle');
      if (status.errorMessage) {
        meta.textContent = status.errorMessage;
        meta.className = 'bili-autosub-status-meta is-error';
        meta.hidden = false;
      }
      return;
    }

    switch (status.phase) {
      case 'downloading': {
        const pct = Math.max(
          0,
          Math.min(100, Math.round(status.downloadProgress ?? 0))
        );
        badge.textContent =
          status.downloadKind === 'translation'
            ? `下载翻译 ${pct}%`
            : `下载模型 ${pct}%`;
        badge.classList.add('is-loading');
        if (status.downloadFile) {
          meta.textContent = status.downloadFile;
          meta.hidden = false;
        }
        break;
      }
      case 'loading': {
        badge.textContent = '加载中...';
        badge.classList.add('is-loading');
        if (status.backend) {
          const hw = status.backend.toUpperCase();
          meta.textContent = status.asrDtypeLabel
            ? `引擎: ${hw} · ${status.asrDtypeLabel}`
            : `引擎: ${hw}`;
          meta.hidden = false;
        }
        break;
      }
      case 'error': {
        badge.textContent = '错误';
        badge.classList.add('is-error');
        if (status.errorMessage) {
          meta.textContent = status.errorMessage;
          meta.className = 'bili-autosub-status-meta is-error';
          meta.hidden = false;
        }
        break;
      }
      case 'paused': {
        badge.textContent = '已暂停';
        badge.classList.add('is-idle');
        break;
      }
      case 'running': {
        badge.classList.add('is-running');
        const detected = status.detectedLanguage
          ? normalizeLanguageCode(status.detectedLanguage)
          : 'unknown';
        const effectiveTarget = status.effectiveTargetLanguage
          ? normalizeLanguageCode(status.effectiveTargetLanguage)
          : resolveTargetLanguage(settings.targetLanguage, this.currentBrowserLang);

        const hwMeta = status.backend
          ? `${status.backend === 'webgpu' ? 'WebGPU' : 'WASM'}${
              status.asrDtypeLabel ? ` ${status.asrDtypeLabel}` : ''
            }`
          : '';

        const bgTrMeta =
          typeof status.translationDownloadProgress === 'number' &&
          status.translationDownloadProgress < 100
            ? `翻译模型下载 ${Math.round(status.translationDownloadProgress)}%`
            : '';

        if (detected !== 'unknown' && detected !== 'auto') {
          if (settings.translationEnabled && detected !== effectiveTarget) {
            badge.textContent = `${getLanguageLabel(detected)} -> ${getLanguageLabel(
              effectiveTarget
            )}`;
          } else {
            badge.textContent = getLanguageLabel(detected);
          }

          const metaParts: string[] = [];
          if (
            typeof status.bufferedUntilSec === 'number' &&
            status.bufferedUntilSec > 0
          ) {
            metaParts.push(`已缓冲 ${formatDurationMmSs(status.bufferedUntilSec)}`);
          }
          if (hwMeta) {
            metaParts.push(hwMeta);
          }
          if (bgTrMeta) {
            metaParts.push(bgTrMeta);
          }
          if (metaParts.length > 0) {
            meta.className = 'bili-autosub-status-meta';
            meta.textContent = metaParts.join(' · ');
            meta.hidden = false;
          }
        } else if (
          typeof status.bufferedUntilSec === 'number' &&
          status.bufferedUntilSec > 0
        ) {
          badge.textContent = `已缓冲 ${formatDurationMmSs(status.bufferedUntilSec)}`;
          const metaParts = [hwMeta, bgTrMeta].filter(Boolean);
          if (metaParts.length > 0) {
            meta.className = 'bili-autosub-status-meta';
            meta.textContent = metaParts.join(' · ');
            meta.hidden = false;
          }
        } else {
          badge.textContent = '识别中...';
          const metaParts = [hwMeta, bgTrMeta].filter(Boolean);
          if (metaParts.length > 0) {
            meta.className = 'bili-autosub-status-meta';
            meta.textContent = metaParts.join(' · ');
            meta.hidden = false;
          }
        }
        break;
      }
      case 'idle':
      default: {
        badge.textContent = '准备中...';
        badge.classList.add('is-loading');
        break;
      }
    }
  }

  private createPanelElement(): HTMLElement {
    const panel = document.createElement('div');
    panel.className = 'bili-autosub-panel';

    // Stop propagation on interaction events so Bilibili player never pauses/toggles/closes unexpectedly
    const stopProp = (event: Event) => {
      // Allow Escape to bubble up to handleActionBtnKeydown so users can dismiss the menu from inside the panel
      if (event instanceof KeyboardEvent && event.key === 'Escape') {
        return;
      }
      event.stopPropagation();
    };
    for (const evtName of [
      'click',
      'mousedown',
      'mouseup',
      'pointerdown',
      'dblclick',
      'keydown',
      'keyup',
      'wheel',
    ] as const) {
      panel.addEventListener(evtName, stopProp);
    }

    // Header row
    const header = document.createElement('div');
    header.className = 'bili-autosub-header';

    const title = document.createElement('span');
    title.className = 'bili-autosub-title';
    title.textContent = '本地 AI 字幕';

    const badge = document.createElement('span');
    badge.className = 'bili-autosub-status-badge is-idle';
    badge.dataset.autosubRole = 'status-badge';
    badge.textContent = '未开启';
    this.statusBadgeEl = badge;

    header.appendChild(title);
    header.appendChild(badge);
    panel.appendChild(header);

    // Optional meta/error detail line
    const statusMeta = document.createElement('div');
    statusMeta.className = 'bili-autosub-status-meta';
    statusMeta.dataset.autosubRole = 'status-meta';
    statusMeta.hidden = true;
    this.statusMetaEl = statusMeta;
    panel.appendChild(statusMeta);

    // Row 1: Main switch - 开启本地识别
    const enabledRow = this.createToggleRow(
      '开启本地识别',
      'toggle-enabled',
      (checked) => this.callbacks.onToggleEnabled(checked)
    );
    this.toggleEnabledInput = enabledRow.input;
    panel.appendChild(enabledRow.row);

    // Row 2: Translation switch - 自动翻译
    const translationRow = this.createToggleRow(
      '自动翻译',
      'toggle-translation',
      (checked) => this.callbacks.onToggleTranslation(checked)
    );
    this.toggleTranslationInput = translationRow.input;
    panel.appendChild(translationRow.row);

    // Row 3: Target language <select>
    const targetLangRow = document.createElement('div');
    targetLangRow.className = 'bili-autosub-field-row';

    const targetLangLabel = document.createElement('label');
    targetLangLabel.className = 'bili-autosub-label';
    targetLangLabel.textContent = '目标语言';

    const targetSelect = document.createElement('select');
    targetSelect.className = 'bili-autosub-select';
    targetSelect.dataset.autosubRole = 'select-target-lang';
    targetSelect.setAttribute('aria-label', '目标语言');

    const autoOpt = document.createElement('option');
    autoOpt.value = 'auto';
    autoOpt.textContent = `跟随浏览器 (${getLanguageLabel(this.currentBrowserLang)})`;
    this.autoTargetLangOption = autoOpt;
    targetSelect.appendChild(autoOpt);

    for (const lang of SUPPORTED_LANGUAGES) {
      const opt = document.createElement('option');
      opt.value = lang.code;
      opt.textContent = lang.label;
      targetSelect.appendChild(opt);
    }

    targetSelect.addEventListener('change', () => {
      this.callbacks.onSelectTargetLanguage(targetSelect.value);
    });
    this.targetLangSelect = targetSelect;

    targetLangRow.appendChild(targetLangLabel);
    targetLangRow.appendChild(targetSelect);
    panel.appendChild(targetLangRow);

    // Row 4: Display mode segmented control
    const modeRow = document.createElement('div');
    modeRow.className = 'bili-autosub-field-row bili-autosub-mode-row';

    const modeLabel = document.createElement('span');
    modeLabel.className = 'bili-autosub-label';
    modeLabel.textContent = '显示模式';

    const segmented = document.createElement('div');
    segmented.className = 'bili-autosub-segmented';
    segmented.setAttribute('role', 'group');
    segmented.setAttribute('aria-label', '字幕显示模式');

    this.displayModeButtons.clear();
    for (const item of DISPLAY_MODE_OPTIONS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'bili-autosub-seg-btn';
      btn.dataset.autosubRole = 'display-mode';
      btn.dataset.mode = item.value;
      btn.value = item.value;
      btn.textContent = item.label;
      btn.setAttribute('aria-pressed', 'false');
      btn.addEventListener('click', () => {
        this.callbacks.onSelectDisplayMode(item.value);
      });
      this.displayModeButtons.set(item.value, btn);
      segmented.appendChild(btn);
    }

    modeRow.appendChild(modeLabel);
    modeRow.appendChild(segmented);
    panel.appendChild(modeRow);

    // Row 5: Optional Chrome Built-in Translator pack download banner
    const downloadBanner = document.createElement('div');
    downloadBanner.className = 'bili-autosub-download-banner';
    downloadBanner.hidden = true;

    const downloadBtn = document.createElement('button');
    downloadBtn.type = 'button';
    downloadBtn.className = 'bili-autosub-download-btn';
    downloadBtn.dataset.autosubRole = 'download-pack-btn';
    downloadBtn.addEventListener('click', () => {
      if (this.pendingDownloadPair) {
        this.callbacks.onRequestTranslationPackDownload(
          this.pendingDownloadPair.sourceLang,
          this.pendingDownloadPair.targetLang
        );
      }
    });

    downloadBanner.appendChild(downloadBtn);
    this.downloadPackBannerEl = downloadBanner;
    this.downloadPackBtn = downloadBtn;
    panel.appendChild(downloadBanner);

    // Row 6: Collapsible 高级与工具 <details>
    const details = document.createElement('details');
    details.className = 'bili-autosub-advanced';
    details.addEventListener('toggle', () => {
      this.clampMenuWithinPlayer();
    });

    const summary = document.createElement('summary');
    summary.className = 'bili-autosub-advanced-summary';
    summary.textContent = '高级与工具';
    details.appendChild(summary);

    const advBody = document.createElement('div');
    advBody.className = 'bili-autosub-advanced-body';

    // Source language select
    const srcRow = document.createElement('div');
    srcRow.className = 'bili-autosub-field-row';

    const srcLabel = document.createElement('label');
    srcLabel.className = 'bili-autosub-label';
    srcLabel.textContent = '识别源语言';

    const srcSelect = document.createElement('select');
    srcSelect.className = 'bili-autosub-select';
    srcSelect.dataset.autosubRole = 'select-source-lang';
    srcSelect.setAttribute('aria-label', '识别源语言');

    const srcAuto = document.createElement('option');
    srcAuto.value = 'auto';
    srcAuto.textContent = '自动检测';
    srcSelect.appendChild(srcAuto);

    for (const lang of SUPPORTED_LANGUAGES) {
      const opt = document.createElement('option');
      opt.value = lang.code;
      opt.textContent = lang.label;
      srcSelect.appendChild(opt);
    }

    srcSelect.addEventListener('change', () => {
      this.callbacks.onSelectSourceLanguage(srcSelect.value);
    });
    this.sourceLangSelect = srcSelect;

    srcRow.appendChild(srcLabel);
    srcRow.appendChild(srcSelect);
    advBody.appendChild(srcRow);

    // Whisper model select
    const modelRow = document.createElement('div');
    modelRow.className = 'bili-autosub-field-row';

    const modelLabel = document.createElement('label');
    modelLabel.className = 'bili-autosub-label';
    modelLabel.textContent = '本地模型';

    const modelSelect = document.createElement('select');
    modelSelect.className = 'bili-autosub-select';
    modelSelect.dataset.autosubRole = 'select-model';
    modelSelect.setAttribute('aria-label', '本地 Whisper 模型');

    for (const item of ASR_MODEL_CATALOG) {
      const opt = document.createElement('option');
      opt.value = item.id;
      const shortName = item.label
        .replace(/\s*\([^)]*\)/, '')
        .replace(/^Whisper\s+/i, '');
      opt.textContent = `${shortName} (~${item.approxSizeMb}MB)`;
      modelSelect.appendChild(opt);
    }

    modelSelect.addEventListener('change', () => {
      this.callbacks.onSelectModel(modelSelect.value as AsrModelId);
    });
    this.modelSelect = modelSelect;

    modelRow.appendChild(modelLabel);
    modelRow.appendChild(modelSelect);
    advBody.appendChild(modelRow);

    // Precision select
    const precisionRow = document.createElement('div');
    precisionRow.className = 'bili-autosub-field-row';

    const precisionLabel = document.createElement('label');
    precisionLabel.className = 'bili-autosub-label';
    precisionLabel.textContent = '模型精度';

    const precisionSelect = document.createElement('select');
    precisionSelect.className = 'bili-autosub-select';
    precisionSelect.dataset.autosubRole = 'select-precision';
    precisionSelect.setAttribute('aria-label', '模型精度与量化');

    for (const item of ASR_PRECISION_OPTIONS) {
      const opt = document.createElement('option');
      opt.value = item.value;
      opt.textContent = item.shortLabel;
      precisionSelect.appendChild(opt);
    }

    precisionSelect.addEventListener('change', () => {
      this.callbacks.onSelectPrecision(precisionSelect.value as AsrPrecisionPref);
    });
    this.precisionSelect = precisionSelect;

    precisionRow.appendChild(precisionLabel);
    precisionRow.appendChild(precisionSelect);
    advBody.appendChild(precisionRow);

    // Hardware backend select
    const backendRow = document.createElement('div');
    backendRow.className = 'bili-autosub-field-row';

    const backendLabel = document.createElement('label');
    backendLabel.className = 'bili-autosub-label';
    backendLabel.textContent = '推理硬件';

    const backendSelect = document.createElement('select');
    backendSelect.className = 'bili-autosub-select';
    backendSelect.dataset.autosubRole = 'select-backend';
    backendSelect.setAttribute('aria-label', '推理硬件加速');

    for (const item of ASR_BACKEND_OPTIONS) {
      const opt = document.createElement('option');
      opt.value = item.value;
      opt.textContent = item.shortLabel;
      backendSelect.appendChild(opt);
    }

    backendSelect.addEventListener('change', () => {
      this.callbacks.onSelectBackend(backendSelect.value as AsrBackendPref);
    });
    this.backendSelect = backendSelect;

    backendRow.appendChild(backendLabel);
    backendRow.appendChild(backendSelect);
    advBody.appendChild(backendRow);

    // Translation engine select
    const trEngineRow = document.createElement('div');
    trEngineRow.className = 'bili-autosub-field-row';

    const trEngineLabel = document.createElement('label');
    trEngineLabel.className = 'bili-autosub-label';
    trEngineLabel.textContent = '翻译引擎';

    const trEngineSelect = document.createElement('select');
    trEngineSelect.className = 'bili-autosub-select';
    trEngineSelect.dataset.autosubRole = 'select-translation-engine';
    trEngineSelect.setAttribute('aria-label', '本地翻译引擎');

    for (const item of TRANSLATION_ENGINE_OPTIONS) {
      const opt = document.createElement('option');
      opt.value = item.value;
      opt.textContent = item.shortLabel;
      trEngineSelect.appendChild(opt);
    }

    trEngineSelect.addEventListener('change', () => {
      this.callbacks.onSelectTranslationEngine(
        trEngineSelect.value as TranslationEnginePref
      );
    });
    this.translationEngineSelect = trEngineSelect;

    trEngineRow.appendChild(trEngineLabel);
    trEngineRow.appendChild(trEngineSelect);
    advBody.appendChild(trEngineRow);

    // Action buttons: 导出 SRT & 模型与设置
    const actionsRow = document.createElement('div');
    actionsRow.className = 'bili-autosub-actions-row';

    const exportBtn = document.createElement('button');
    exportBtn.type = 'button';
    exportBtn.className = 'bili-autosub-action-btn';
    exportBtn.dataset.autosubRole = 'export-srt';
    exportBtn.textContent = '导出 SRT';
    exportBtn.addEventListener('click', () => {
      this.callbacks.onExportSrt();
    });

    const optionsBtn = document.createElement('button');
    optionsBtn.type = 'button';
    optionsBtn.className = 'bili-autosub-action-btn';
    optionsBtn.dataset.autosubRole = 'open-options';
    optionsBtn.textContent = '模型与设置';
    optionsBtn.addEventListener('click', () => {
      this.callbacks.onOpenOptions();
    });

    actionsRow.appendChild(exportBtn);
    actionsRow.appendChild(optionsBtn);
    advBody.appendChild(actionsRow);

    details.appendChild(advBody);
    panel.appendChild(details);

    return panel;
  }

  private createToggleRow(
    labelText: string,
    role: string,
    onChange: (checked: boolean) => void
  ): { row: HTMLElement; input: HTMLInputElement } {
    const row = document.createElement('label');
    row.className = 'bili-autosub-toggle-row';

    const text = document.createElement('span');
    text.className = 'bili-autosub-label';
    text.textContent = labelText;

    const switchWrap = document.createElement('span');
    switchWrap.className = 'bili-autosub-switch';

    const input = document.createElement('input');
    input.type = 'checkbox';
    input.className = 'bili-autosub-switch-input';
    input.dataset.autosubRole = role;
    input.addEventListener('change', () => {
      onChange(input.checked);
    });

    const slider = document.createElement('span');
    slider.className = 'bili-autosub-switch-slider';

    switchWrap.appendChild(input);
    switchWrap.appendChild(slider);

    row.appendChild(text);
    row.appendChild(switchWrap);

    return { row, input };
  }
}
