import {
  SUPPORTED_LANGUAGES,
  getLanguageLabel,
  normalizeLanguageCode,
  resolveTargetLanguage,
} from '../shared/languages';
import {
  ASR_MODEL_CATALOG,
  type AsrModelId,
  type EngineStatus,
  type ExtensionSettings,
  type SubtitleDisplayMode,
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
  onRequestTranslationPackDownload(sourceLang: string, targetLang: string): void;
  onExportSrt(): void;
  onOpenOptions(): void;
  onNativeSubtitleActivated(): void;
}

const NATIVE_CLOSE_SELECTOR =
  '.bpx-player-ctrl-subtitle-close-switch, [data-lan="off"], [data-lan="close"]';

const SUBTITLE_SLOT_AFTER_SELECTORS = [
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

function isElementHidden(el: HTMLElement): boolean {
  if (el.hidden || el.hasAttribute('hidden')) return true;
  if (el.classList.contains('bpx-state-hidden')) return true;
  if (el.style.display === 'none' || el.style.visibility === 'hidden') return true;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const computed = window.getComputedStyle(el);
    if (computed.display === 'none' || computed.visibility === 'hidden') {
      return true;
    }
  }
  return false;
}

function createBilibiliSubtitleIconSvg(): SVGSVGElement {
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', '0 0 22 22');
  svg.setAttribute('width', '22');
  svg.setAttribute('height', '22');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('bili-autosub-cc-svg');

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
  private syntheticBtn: HTMLElement | null = null;
  private injectedMenu: HTMLElement | null = null;
  private forcedVisibleNativeBtn: HTMLElement | null = null;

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

    if (refs.nativeSubtitleBtn) {
      this.mountIntoNativeButton(refs.nativeSubtitleBtn);
    } else {
      this.mountWithSyntheticButton(refs.controlBarRight);
    }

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
        this.downloadPackBtn.textContent = `点击下载离线翻译包 (${getLanguageLabel(
          needed.sourceLang
        )} -> ${getLanguageLabel(needed.targetLang)})`;
      } else {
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

    // 7. Status badge & meta line
    this.renderStatusBadge(settings, status);

    // 8. Active icon indicator on the host subtitle button
    const hostBtn = this.getHostButton();
    if (hostBtn) {
      const isAutoSubActive = settings.enabled && status.phase !== 'paused';
      hostBtn.classList.toggle('bili-autosub-btn-active', isAutoSubActive);
    }

    // 9. Keep divider state synced if native subtitle tracks exist above panel
    this.syncPanelDivider();

    // 10. Reposition synthetic button if Bilibili inserted volume/setting controls after initial mount
    if (this.syntheticBtn && this.refs?.controlBarRight) {
      this.ensureSyntheticSlotPosition(this.refs.controlBarRight, this.syntheticBtn);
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
    this.detachNativeButtonHooks();
    this.removeDocumentOutsideClickListener();

    if (this.panelEl?.parentElement) {
      this.panelEl.parentElement.removeChild(this.panelEl);
    }
    this.panelEl = null;

    this.removeInjectedMenu();
    this.removeSyntheticButton();
    this.restoreForcedVisibleNativeButton();

    if (this.nativeBtn) {
      this.nativeBtn.classList.remove(
        'bili-autosub-btn-active',
        'bili-autosub-has-injected-menu',
        'bili-autosub-menu-open'
      );
      this.nativeBtn = null;
    }

    this.refs = null;
    this.displayModeButtons.clear();
    this.pendingDownloadPair = null;
  }

  private getHostButton(): HTMLElement | null {
    return this.nativeBtn ?? this.syntheticBtn;
  }

  private mountIntoNativeButton(nativeBtn: HTMLElement): void {
    // Seamless migration from synthetic button -> real native button
    if (this.syntheticBtn) {
      this.removeSyntheticButton();
    }

    // If switching from an older native button element (e.g. player re-created)
    if (this.nativeBtn && this.nativeBtn !== nativeBtn) {
      this.detachNativeButtonHooks();
      this.removeInjectedMenu();
      this.restoreForcedVisibleNativeButton();
      this.nativeBtn.classList.remove(
        'bili-autosub-btn-active',
        'bili-autosub-has-injected-menu',
        'bili-autosub-menu-open'
      );
    }

    const isNewNativeBtn = this.nativeBtn !== nativeBtn;
    this.nativeBtn = nativeBtn;

    // Scenario B: Native button exists in DOM but is hidden -> force visible non-destructively
    if (isElementHidden(nativeBtn)) {
      nativeBtn.classList.add('bili-autosub-force-visible');
      this.forcedVisibleNativeBtn = nativeBtn;
    }

    // Locate Bilibili's native menu container without altering existing items
    const menuContainer = this.resolveOrCreateNativeMenuContainer(nativeBtn);
    if (this.panelEl && this.panelEl.parentElement !== menuContainer) {
      menuContainer.appendChild(this.panelEl);
    }

    if (isNewNativeBtn) {
      this.attachNativeButtonHooks(nativeBtn);
    }

    this.syncPanelDivider();
  }

  private resolveOrCreateNativeMenuContainer(nativeBtn: HTMLElement): HTMLElement {
    const nativeMenu = nativeBtn.querySelector<HTMLElement>(
      '.bpx-player-ctrl-subtitle-menu:not(.bili-autosub-injected-menu)'
    );
    if (nativeMenu) {
      // If we previously created an injected shell and Bilibili later mounted its real menu, clean up ours
      if (this.injectedMenu) {
        this.removeInjectedMenu();
        nativeBtn.classList.remove('bili-autosub-has-injected-menu');
      }
      const nativeContent = nativeMenu.querySelector<HTMLElement>(
        '.bpx-player-ctrl-subtitle-menu-content'
      );
      return nativeContent ?? nativeMenu;
    }

    if (this.injectedMenu && this.injectedMenu.parentElement === nativeBtn) {
      const injectedContent = this.injectedMenu.querySelector<HTMLElement>(
        '.bpx-player-ctrl-subtitle-menu-content'
      );
      if (injectedContent) return injectedContent;
    }

    // Native button shell exists without any menu DOM: inject a clean non-destructive menu wrapper
    const menu = document.createElement('div');
    menu.className = 'bpx-player-ctrl-subtitle-menu bili-autosub-injected-menu';

    const content = document.createElement('div');
    content.className = 'bpx-player-ctrl-subtitle-menu-content';
    menu.appendChild(content);

    nativeBtn.appendChild(menu);
    nativeBtn.classList.add('bili-autosub-has-injected-menu');
    this.injectedMenu = menu;

    return content;
  }

  private mountWithSyntheticButton(controlBarRight: HTMLElement): void {
    // Switching from native -> synthetic (e.g. SPA navigated to video player without native button)
    if (this.nativeBtn) {
      this.detachNativeButtonHooks();
      this.removeInjectedMenu();
      this.restoreForcedVisibleNativeButton();
      this.nativeBtn.classList.remove(
        'bili-autosub-btn-active',
        'bili-autosub-has-injected-menu',
        'bili-autosub-menu-open'
      );
      this.nativeBtn = null;
    }

    if (!this.syntheticBtn) {
      this.syntheticBtn = this.createSyntheticButton();
    }

    if (this.syntheticBtn.parentElement !== controlBarRight) {
      this.insertAtSubtitleSlot(controlBarRight, this.syntheticBtn);
    } else {
      this.ensureSyntheticSlotPosition(controlBarRight, this.syntheticBtn);
    }

    const menuContent = this.syntheticBtn.querySelector<HTMLElement>(
      '.bpx-player-ctrl-subtitle-menu-content'
    );
    if (menuContent && this.panelEl && this.panelEl.parentElement !== menuContent) {
      menuContent.appendChild(this.panelEl);
    }

    this.syncPanelDivider();
  }

  private createSyntheticButton(): HTMLElement {
    const btn = document.createElement('div');
    btn.className =
      'bpx-player-ctrl-btn bpx-player-ctrl-subtitle bili-autosub-synthetic';
    btn.setAttribute('role', 'button');
    btn.setAttribute('tabindex', '0');
    btn.setAttribute('aria-label', '字幕');

    const iconWrap = document.createElement('div');
    iconWrap.className = 'bpx-player-ctrl-btn-icon';

    const svgSpan = document.createElement('span');
    svgSpan.className = 'bpx-common-svg-icon';
    svgSpan.appendChild(createBilibiliSubtitleIconSvg());
    iconWrap.appendChild(svgSpan);

    const menu = document.createElement('div');
    menu.className = 'bpx-player-ctrl-subtitle-menu';

    const menuContent = document.createElement('div');
    menuContent.className = 'bpx-player-ctrl-subtitle-menu-content';
    menu.appendChild(menuContent);

    btn.appendChild(iconWrap);
    btn.appendChild(menu);

    btn.addEventListener('click', this.handleSyntheticBtnClick);
    btn.addEventListener('keydown', this.handleSyntheticBtnKeydown);
    btn.addEventListener('mouseenter', this.handleHostMenuPositionSync);
    btn.addEventListener('focusin', this.handleHostMenuPositionSync);

    return btn;
  }

  private findSubtitleSlotAnchor(controlBarRight: HTMLElement): HTMLElement | null {
    for (const selector of SUBTITLE_SLOT_AFTER_SELECTORS) {
      const anchor = controlBarRight.querySelector<HTMLElement>(selector);
      if (anchor && anchor.parentElement === controlBarRight) {
        return anchor;
      }
    }
    return null;
  }

  private ensureSyntheticSlotPosition(
    controlBarRight: HTMLElement,
    syntheticBtn: HTMLElement
  ): void {
    const anchor = this.findSubtitleSlotAnchor(controlBarRight);
    if (anchor && syntheticBtn.nextElementSibling !== anchor) {
      controlBarRight.insertBefore(syntheticBtn, anchor);
    }
  }

  private insertAtSubtitleSlot(
    controlBarRight: HTMLElement,
    syntheticBtn: HTMLElement
  ): void {
    const anchor = this.findSubtitleSlotAnchor(controlBarRight);
    if (anchor) {
      controlBarRight.insertBefore(syntheticBtn, anchor);
      return;
    }
    controlBarRight.prepend(syntheticBtn);
  }

  private removeSyntheticButton(): void {
    if (!this.syntheticBtn) return;
    this.syntheticBtn.removeEventListener('click', this.handleSyntheticBtnClick);
    this.syntheticBtn.removeEventListener('keydown', this.handleSyntheticBtnKeydown);
    this.syntheticBtn.removeEventListener('mouseenter', this.handleHostMenuPositionSync);
    this.syntheticBtn.removeEventListener('focusin', this.handleHostMenuPositionSync);
    if (this.syntheticBtn.parentElement) {
      this.syntheticBtn.parentElement.removeChild(this.syntheticBtn);
    }
    this.syntheticBtn = null;
  }

  private removeInjectedMenu(): void {
    if (!this.injectedMenu) return;
    if (this.injectedMenu.parentElement) {
      this.injectedMenu.parentElement.removeChild(this.injectedMenu);
    }
    this.injectedMenu = null;
  }

  private restoreForcedVisibleNativeButton(): void {
    if (!this.forcedVisibleNativeBtn) return;
    this.forcedVisibleNativeBtn.classList.remove('bili-autosub-force-visible');
    this.forcedVisibleNativeBtn = null;
  }

  private attachNativeButtonHooks(nativeBtn: HTMLElement): void {
    this.prevNativeActive = this.isNativeSubtitleActive();
    nativeBtn.addEventListener('click', this.handleNativeContainerClick);
    nativeBtn.addEventListener('mouseenter', this.handleHostMenuPositionSync);
    nativeBtn.addEventListener('focusin', this.handleHostMenuPositionSync);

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

  private detachNativeButtonHooks(): void {
    if (this.nativeBtn) {
      this.nativeBtn.removeEventListener('click', this.handleNativeContainerClick);
      this.nativeBtn.removeEventListener('mouseenter', this.handleHostMenuPositionSync);
      this.nativeBtn.removeEventListener('focusin', this.handleHostMenuPositionSync);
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

    // Ignore clicks inside our own panel
    if (target.closest('.bili-autosub-panel')) return;

    // Toggle menu on icon click when native button was forced visible without native tracks or has an injected menu
    if (
      this.nativeBtn &&
      (this.nativeBtn.classList.contains('bili-autosub-has-injected-menu') ||
        (this.nativeBtn.classList.contains('bili-autosub-force-visible') &&
          !this.refs?.hasNativeSubtitle)) &&
      !target.closest('.bpx-player-ctrl-subtitle-menu')
    ) {
      this.nativeBtn.classList.toggle('bili-autosub-menu-open');
      this.clampMenuWithinPlayer();
      return;
    }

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

  private readonly handleSyntheticBtnClick = (event: MouseEvent): void => {
    const target = event.target;
    if (target instanceof Element && target.closest('.bili-autosub-panel')) {
      return;
    }
    event.stopPropagation();
    this.syntheticBtn?.classList.toggle('bili-autosub-menu-open');
    this.clampMenuWithinPlayer();
  };

  private readonly handleHostMenuPositionSync = (): void => {
    this.clampMenuWithinPlayer();
  };

  /**
   * Keeps the expanded subtitle menu horizontally inside the player container
   * even on narrow windows where the CC button sits near the right edge.
   */
  private clampMenuWithinPlayer(allowDeferredRetry = true): void {
    const hostBtn = this.getHostButton();
    const container = this.refs?.container;
    if (!hostBtn || !container) return;

    const box = hostBtn.querySelector<HTMLElement>('.bpx-player-ctrl-subtitle-box');
    const menu = hostBtn.querySelector<HTMLElement>('.bpx-player-ctrl-subtitle-menu');
    if (!menu) return;

    const shiftTarget = box ?? menu;
    shiftTarget.style.setProperty('--bili-autosub-menu-shift-x', '0px');
    menu.style.setProperty('--bili-autosub-menu-shift-x', '0px');

    const containerRect = container.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    if (containerRect.width <= 0 || menuRect.width <= 0) {
      // Native Bilibili menus may become display:block after a short hover delay
      if (allowDeferredRetry && typeof window !== 'undefined') {
        if (typeof window.requestAnimationFrame === 'function') {
          window.requestAnimationFrame(() => {
            this.clampMenuWithinPlayer(false);
          });
        }
        setTimeout(() => {
          this.clampMenuWithinPlayer(false);
        }, 180);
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
      const shiftVal = `${Math.round(shiftX)}px`;
      shiftTarget.style.setProperty('--bili-autosub-menu-shift-x', shiftVal);
      if (shiftTarget !== menu) {
        menu.style.setProperty('--bili-autosub-menu-shift-x', shiftVal);
      }
    }
  }

  private readonly handleSyntheticBtnKeydown = (event: KeyboardEvent): void => {
    const target = event.target;
    if (target instanceof Element && target.closest('.bili-autosub-panel')) {
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      this.syntheticBtn?.classList.toggle('bili-autosub-menu-open');
    } else if (event.key === 'Escape') {
      this.syntheticBtn?.classList.remove('bili-autosub-menu-open');
    }
  };

  private readonly handleDocumentOutsideClick = (event: MouseEvent): void => {
    const hostBtn = this.getHostButton();
    if (!hostBtn || !hostBtn.classList.contains('bili-autosub-menu-open')) return;
    const target = event.target;
    if (target instanceof Node && !hostBtn.contains(target)) {
      hostBtn.classList.remove('bili-autosub-menu-open');
    }
  };

  private attachDocumentOutsideClickListener(): void {
    if (typeof document !== 'undefined') {
      document.removeEventListener('click', this.handleDocumentOutsideClick);
      document.addEventListener('click', this.handleDocumentOutsideClick);
    }
  }

  private removeDocumentOutsideClickListener(): void {
    if (typeof document !== 'undefined') {
      document.removeEventListener('click', this.handleDocumentOutsideClick);
    }
  }

  private syncPanelDivider(): void {
    if (!this.panelEl || !this.panelEl.parentElement) return;
    const hasSiblingBefore = Array.from(this.panelEl.parentElement.children).some(
      (child) => child !== this.panelEl
    );
    this.panelEl.classList.toggle('bili-autosub-has-divider', hasSiblingBefore);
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
    meta.hidden = true;
    meta.textContent = '';

    if (!settings.enabled) {
      badge.textContent = '未开启';
      badge.classList.add('is-idle');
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
          meta.textContent = `引擎: ${status.backend.toUpperCase()}`;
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

        if (detected !== 'unknown' && detected !== 'auto') {
          if (settings.translationEnabled && detected !== effectiveTarget) {
            badge.textContent = `${getLanguageLabel(detected)} -> ${getLanguageLabel(
              effectiveTarget
            )}`;
          } else {
            badge.textContent = getLanguageLabel(detected);
          }

          if (
            typeof status.bufferedUntilSec === 'number' &&
            status.bufferedUntilSec > 0
          ) {
            meta.className = 'bili-autosub-status-meta';
            meta.textContent = `已缓冲 ${formatDurationMmSs(status.bufferedUntilSec)}`;
            meta.hidden = false;
          }
        } else if (
          typeof status.bufferedUntilSec === 'number' &&
          status.bufferedUntilSec > 0
        ) {
          badge.textContent = `已缓冲 ${formatDurationMmSs(status.bufferedUntilSec)}`;
        } else {
          badge.textContent = '识别中...';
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
      opt.textContent = `${item.label} (~${item.approxSizeMb}MB)`;
      modelSelect.appendChild(opt);
    }

    modelSelect.addEventListener('change', () => {
      this.callbacks.onSelectModel(modelSelect.value as AsrModelId);
    });
    this.modelSelect = modelSelect;

    modelRow.appendChild(modelLabel);
    modelRow.appendChild(modelSelect);
    advBody.appendChild(modelRow);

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
