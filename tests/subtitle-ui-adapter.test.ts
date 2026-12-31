// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BilibiliObserver,
  extractBilibiliVideoKey,
  type BilibiliPlayerRefs,
} from '../src/content/bilibili-observer';
import {
  SubtitleUIAdapter,
  type SubtitleUICallbacks,
} from '../src/content/subtitle-ui-adapter';
import { SubtitleOverlay } from '../src/content/subtitle-overlay';
import {
  ASR_BACKEND_OPTIONS,
  ASR_PRECISION_OPTIONS,
  TRANSLATION_ENGINE_OPTIONS,
} from '../src/shared/asr-precision';
import { DEFAULT_SETTINGS, mergeSettings } from '../src/shared/settings';
import {
  ASR_MODEL_CATALOG,
  type EngineStatus,
  type ExtensionSettings,
  type SubtitleCue,
} from '../src/shared/types';
import { SUPPORTED_LANGUAGES } from '../src/shared/languages';

function createCallbacks(): SubtitleUICallbacks {
  return {
    onToggleEnabled: vi.fn(),
    onToggleTranslation: vi.fn(),
    onSelectTargetLanguage: vi.fn(),
    onSelectDisplayMode: vi.fn(),
    onSelectSourceLanguage: vi.fn(),
    onSelectModel: vi.fn(),
    onSelectPrecision: vi.fn(),
    onSelectBackend: vi.fn(),
    onSelectTranslationEngine: vi.fn(),
    onRequestTranslationPackDownload: vi.fn(),
    onExportSrt: vi.fn(),
    onOpenOptions: vi.fn(),
    onNativeSubtitleActivated: vi.fn(),
  };
}

interface MockPlayerDom {
  container: HTMLElement;
  videoArea: HTMLElement;
  controlBarRight: HTMLElement;
  nativeSubtitleBtn: HTMLElement | null;
  video: HTMLVideoElement;
  refs: BilibiliPlayerRefs;
}

function buildMockBilibiliPlayer(options: {
  nativeMode: 'visible' | 'hidden-attr' | 'hidden-class' | 'hidden-style' | 'absent';
  withNativeTracks?: boolean;
  nativeTrackInitiallyActive?: boolean;
  videoKey?: string;
}): MockPlayerDom {
  document.body.innerHTML = '';

  const container = document.createElement('div');
  container.className = 'bpx-player-container';

  const videoArea = document.createElement('div');
  videoArea.className = 'bpx-player-video-area';
  const video = document.createElement('video');
  videoArea.appendChild(video);

  const controlBarRight = document.createElement('div');
  controlBarRight.className = 'bpx-player-control-bottom-right';

  const qualityBtn = document.createElement('div');
  qualityBtn.className = 'bpx-player-ctrl-btn bpx-player-ctrl-quality';
  controlBarRight.appendChild(qualityBtn);

  let nativeSubtitleBtn: HTMLElement | null = null;
  if (options.nativeMode !== 'absent') {
    nativeSubtitleBtn = document.createElement('div');
    nativeSubtitleBtn.className = 'bpx-player-ctrl-btn bpx-player-ctrl-subtitle';

    if (options.nativeMode === 'hidden-attr') {
      nativeSubtitleBtn.setAttribute('hidden', '');
    } else if (options.nativeMode === 'hidden-class') {
      nativeSubtitleBtn.classList.add('bpx-state-hidden');
    } else if (options.nativeMode === 'hidden-style') {
      nativeSubtitleBtn.style.display = 'none';
    }

    const icon = document.createElement('div');
    icon.className = 'bpx-player-ctrl-btn-icon';
    nativeSubtitleBtn.appendChild(icon);

    const menu = document.createElement('div');
    menu.className = 'bpx-player-ctrl-subtitle-menu';
    const menuContent = document.createElement('div');
    menuContent.className = 'bpx-player-ctrl-subtitle-menu-content';

    if (options.withNativeTracks) {
      const zhItem = document.createElement('div');
      zhItem.className = 'bpx-player-ctrl-subtitle-language-item';
      if (options.nativeTrackInitiallyActive) {
        zhItem.classList.add('bpx-state-active');
      }
      zhItem.dataset.lan = 'zh-CN';
      zhItem.textContent = '中文（自动生成）';

      const enItem = document.createElement('div');
      enItem.className = 'bpx-player-ctrl-subtitle-language-item';
      enItem.dataset.lan = 'en-US';
      enItem.textContent = 'English';

      const closeSwitch = document.createElement('div');
      closeSwitch.className =
        'bpx-player-ctrl-subtitle-language-item bpx-player-ctrl-subtitle-close-switch';
      closeSwitch.dataset.lan = 'off';
      closeSwitch.textContent = '关闭字幕';

      menuContent.appendChild(zhItem);
      menuContent.appendChild(enItem);
      menuContent.appendChild(closeSwitch);
    }

    menu.appendChild(menuContent);
    nativeSubtitleBtn.appendChild(menu);
    controlBarRight.appendChild(nativeSubtitleBtn);
  }

  const volumeBtn = document.createElement('div');
  volumeBtn.className = 'bpx-player-ctrl-btn bpx-player-ctrl-volume';
  const fullBtn = document.createElement('div');
  fullBtn.className = 'bpx-player-ctrl-btn bpx-player-ctrl-full';
  controlBarRight.appendChild(volumeBtn);
  controlBarRight.appendChild(fullBtn);

  container.appendChild(videoArea);
  container.appendChild(controlBarRight);
  document.body.appendChild(container);

  const refs: BilibiliPlayerRefs = {
    container,
    videoArea,
    controlBarRight,
    nativeSubtitleBtn,
    video,
    videoKey: options.videoKey ?? 'video:BV1xx411c7mD:p1',
    hasNativeSubtitle: Boolean(options.withNativeTracks && nativeSubtitleBtn),
  };

  return {
    container,
    videoArea,
    controlBarRight,
    nativeSubtitleBtn,
    video,
    refs,
  };
}

describe('extractBilibiliVideoKey & BilibiliObserver', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it('extracts canonical video keys across video, bangumi, list, cheese, and fallback URLs', () => {
    expect(
      extractBilibiliVideoKey('https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=333')
    ).toBe('video:BV1xx411c7mD:p1');
    expect(
      extractBilibiliVideoKey('https://www.bilibili.com/s/video/BV1xx411c7mD/?vd_source=abc')
    ).toBe('video:BV1xx411c7mD:p1');
    expect(
      extractBilibiliVideoKey('https://www.bilibili.com/video/BV1xx411c7mD?p=3&t=42')
    ).toBe('video:BV1xx411c7mD:p3');
    expect(
      extractBilibiliVideoKey('https://www.bilibili.com/bangumi/play/ep123456?from=search')
    ).toBe('bangumi:ep123456');
    expect(
      extractBilibiliVideoKey('https://www.bilibili.com/bangumi/play/ss98765')
    ).toBe('bangumi:ss98765');
    expect(
      extractBilibiliVideoKey('https://www.bilibili.com/list/watchlater?bvid=BV1abc123&p=2')
    ).toBe('list:BV1abc123:p2');
    expect(
      extractBilibiliVideoKey('https://www.bilibili.com/medialist/play/ml123?bvid=BV1ml999')
    ).toBe('list:BV1ml999:p1');
    expect(
      extractBilibiliVideoKey('https://www.bilibili.com/cheese/play/ep777')
    ).toBe('cheese:ep777');
    expect(
      extractBilibiliVideoKey('https://www.bilibili.com/festival/2026?id=99')
    ).toBe('/festival/2026?id=99');
  });

  it('detects player refs, hasNativeSubtitle (excluding close switches), and SPA navigation', () => {
    vi.useFakeTimers();
    let currentUrl = 'https://www.bilibili.com/video/BV1first?p=1';

    buildMockBilibiliPlayer({
      nativeMode: 'visible',
      withNativeTracks: true,
    });

    const onPlayerUpdate = vi.fn();
    const onVideoChanged = vi.fn();

    const observer = new BilibiliObserver(
      { onPlayerUpdate, onVideoChanged },
      { pollIntervalMs: 100, debounceMs: 20, getHref: () => currentUrl }
    );
    observer.start();

    expect(onPlayerUpdate).toHaveBeenCalledTimes(1);
    const firstRefs = onPlayerUpdate.mock.calls[0][0] as BilibiliPlayerRefs;
    expect(firstRefs.videoKey).toBe('video:BV1first:p1');
    expect(firstRefs.hasNativeSubtitle).toBe(true);
    expect(firstRefs.nativeSubtitleBtn).not.toBeNull();

    // Simulate SPA history.pushState change
    currentUrl = 'https://www.bilibili.com/video/BV1second?p=2';
    vi.advanceTimersByTime(150);

    expect(onVideoChanged).toHaveBeenCalledTimes(1);
    expect(onVideoChanged.mock.calls[0][0]).toBe('video:BV1second:p2');

    // Verify a button containing ONLY [data-lan="off"] does not count as hasNativeSubtitle
    document
      .querySelectorAll('.bpx-player-ctrl-subtitle-language-item:not([data-lan="off"])')
      .forEach((el) => el.remove());
    const rescanned = observer.scanNow();
    expect(rescanned?.hasNativeSubtitle).toBe(false);

    // Verify instant SPA navigation via URL_CHANGED bridge message without waiting for poll timer
    currentUrl = 'https://www.bilibili.com/video/BV1instant?p=1';
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          source: 'bili-autosub-bridge',
          direction: 'main-to-content',
          type: 'URL_CHANGED',
          href: currentUrl,
        },
      })
    );
    expect(onVideoChanged).toHaveBeenCalledTimes(2);
    expect(onVideoChanged.mock.calls[1][0]).toBe('video:BV1instant:p1');

    observer.destroy();
  });
});

describe('SubtitleUIAdapter', () => {
  let adapter: SubtitleUIAdapter;
  let callbacks: SubtitleUICallbacks;
  let baseSettings: ExtensionSettings;
  let idleStatus: EngineStatus;

  beforeEach(() => {
    document.body.innerHTML = '';
    callbacks = createCallbacks();
    adapter = new SubtitleUIAdapter(callbacks);
    baseSettings = mergeSettings(DEFAULT_SETTINGS);
    idleStatus = { phase: 'idle' };
  });

  afterEach(() => {
    adapter.destroy();
    document.body.innerHTML = '';
  });

  it('always mounts a standalone AI subtitle button without modifying visible native subtitle menu or listeners', () => {
    const dom = buildMockBilibiliPlayer({
      nativeMode: 'visible',
      withNativeTracks: true,
    });

    const nativeTrackClickSpy = vi.fn();
    const zhTrack = dom.nativeSubtitleBtn!.querySelector<HTMLElement>(
      '[data-lan="zh-CN"]'
    )!;
    zhTrack.addEventListener('click', nativeTrackClickSpy);

    adapter.mount(dom.refs, baseSettings, idleStatus, 'zh-CN');

    // Dedicated standalone button mounted inside controlBarRight right before native subtitle button
    const actionBtn = dom.controlBarRight.querySelector<HTMLElement>('.bili-autosub-btn');
    expect(actionBtn).not.toBeNull();
    expect(actionBtn?.classList.contains('bpx-player-ctrl-subtitle')).toBe(false);
    expect(actionBtn?.nextElementSibling).toBe(dom.nativeSubtitleBtn);
    expect(actionBtn?.querySelector('.bili-autosub-panel')).not.toBeNull();

    // Native subtitle button DOM & menu remain 100% untouched (zero injected panel/classes)
    expect(dom.nativeSubtitleBtn!.querySelector('.bili-autosub-panel')).toBeNull();
    expect(dom.nativeSubtitleBtn!.classList.contains('bili-autosub-btn-active')).toBe(false);
    expect(dom.nativeSubtitleBtn!.classList.contains('bili-autosub-force-visible')).toBe(false);
    const menuContent = dom.nativeSubtitleBtn!.querySelector(
      '.bpx-player-ctrl-subtitle-menu-content'
    )!;
    expect(menuContent.querySelectorAll('.bpx-player-ctrl-subtitle-language-item')).toHaveLength(3);

    // Clicking native track still fires Bilibili's listener intact AND notifies mutual exclusion
    zhTrack.click();
    expect(nativeTrackClickSpy).toHaveBeenCalledTimes(1);
    expect(callbacks.onNativeSubtitleActivated).toHaveBeenCalledTimes(1);
  });

  it('never forces hidden native subtitle buttons visible and always displays the standalone AI button instead', () => {
    for (const mode of ['hidden-attr', 'hidden-class', 'hidden-style'] as const) {
      const localAdapter = new SubtitleUIAdapter(createCallbacks());
      const dom = buildMockBilibiliPlayer({
        nativeMode: mode,
        withNativeTracks: false,
      });

      localAdapter.mount(dom.refs, baseSettings, idleStatus, 'zh-CN');

      expect(dom.nativeSubtitleBtn!.classList.contains('bili-autosub-force-visible')).toBe(
        false
      );
      expect(dom.nativeSubtitleBtn!.querySelector('.bili-autosub-panel')).toBeNull();

      const actionBtn = dom.controlBarRight.querySelector<HTMLElement>('.bili-autosub-btn');
      expect(actionBtn).not.toBeNull();
      expect(actionBtn?.querySelector('.bili-autosub-panel')).not.toBeNull();

      localAdapter.destroy();
      expect(dom.controlBarRight.querySelector('.bili-autosub-btn')).toBeNull();
    }
  });

  it('keeps standalone AI button mounted cleanly across SPA transitions between absent and present native subtitle buttons', () => {
    const domNoNative = buildMockBilibiliPlayer({
      nativeMode: 'absent',
      withNativeTracks: false,
    });

    adapter.mount(domNoNative.refs, baseSettings, idleStatus, 'zh-CN');

    const actionBtn = domNoNative.controlBarRight.querySelector<HTMLElement>(
      '.bili-autosub-btn'
    );
    expect(actionBtn).not.toBeNull();
    expect(actionBtn?.querySelector('.bili-autosub-panel')).not.toBeNull();

    // Inserted before volume button when native subtitle button is absent
    const volumeBtn = domNoNative.controlBarRight.querySelector(
      '.bpx-player-ctrl-volume'
    );
    expect(actionBtn?.nextElementSibling).toBe(volumeBtn);

    // Now simulate SPA navigation to a video that has a real native subtitle button
    const realNativeBtn = document.createElement('div');
    realNativeBtn.className = 'bpx-player-ctrl-btn bpx-player-ctrl-subtitle';
    realNativeBtn.innerHTML = `
      <div class="bpx-player-ctrl-subtitle-menu">
        <div class="bpx-player-ctrl-subtitle-menu-content">
          <div class="bpx-player-ctrl-subtitle-language-item" data-lan="ja">日本語</div>
          <div class="bpx-player-ctrl-subtitle-language-item bpx-player-ctrl-subtitle-close-switch" data-lan="off">关闭</div>
        </div>
      </div>
    `;
    domNoNative.controlBarRight.insertBefore(realNativeBtn, volumeBtn);

    const migratedRefs: BilibiliPlayerRefs = {
      ...domNoNative.refs,
      nativeSubtitleBtn: realNativeBtn,
      hasNativeSubtitle: true,
      videoKey: 'video:BV1new:p1',
    };

    adapter.mount(migratedRefs, baseSettings, idleStatus, 'zh-CN');

    // Standalone button stays intact right before native subtitle button; native menu stays untouched
    expect(domNoNative.controlBarRight.querySelectorAll('.bili-autosub-btn')).toHaveLength(1);
    expect(actionBtn?.nextElementSibling).toBe(realNativeBtn);
    expect(realNativeBtn.querySelector('.bili-autosub-panel')).toBeNull();
    expect(actionBtn?.querySelector('.bili-autosub-panel')).not.toBeNull();
  });

  it('enforces mutual exclusion on native track click, MutationObserver, and deactivateNativeSubtitleIfActive()', async () => {
    const dom = buildMockBilibiliPlayer({
      nativeMode: 'visible',
      withNativeTracks: true,
      nativeTrackInitiallyActive: false,
    });

    const zhItem = dom.nativeSubtitleBtn!.querySelector<HTMLElement>(
      '[data-lan="zh-CN"]'
    )!;
    const enItem = dom.nativeSubtitleBtn!.querySelector<HTMLElement>(
      '[data-lan="en-US"]'
    )!;
    const closeSwitch = dom.nativeSubtitleBtn!.querySelector<HTMLElement>(
      '[data-lan="off"]'
    )!;

    // Simulate Bilibili's native JS behavior on clicks
    zhItem.addEventListener('click', () => {
      enItem.classList.remove('bpx-state-active');
      zhItem.classList.add('bpx-state-active');
    });
    const closeClickSpy = vi.fn(() => {
      zhItem.classList.remove('bpx-state-active');
      enItem.classList.remove('bpx-state-active');
      closeSwitch.classList.add('bpx-state-active');
    });
    closeSwitch.addEventListener('click', closeClickSpy);

    adapter.mount(dom.refs, baseSettings, idleStatus, 'zh-CN');

    // Initially inactive -> deactivateNativeSubtitleIfActive returns false and does not click close
    expect(adapter.isNativeSubtitleActive()).toBe(false);
    expect(adapter.deactivateNativeSubtitleIfActive()).toBe(false);
    expect(closeClickSpy).not.toHaveBeenCalled();

    // User clicks native zh-CN track -> onNativeSubtitleActivated fires ONCE (no double-fire from MO)
    zhItem.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(adapter.isNativeSubtitleActive()).toBe(true);
    expect(callbacks.onNativeSubtitleActivated).toHaveBeenCalledTimes(1);

    // deactivateNativeSubtitleIfActive() clicks close switch and returns true
    expect(adapter.deactivateNativeSubtitleIfActive()).toBe(true);
    expect(closeClickSpy).toHaveBeenCalledTimes(1);
    expect(adapter.isNativeSubtitleActive()).toBe(false);
    // Close switch having .bpx-state-active must NOT count as active native subtitle
    expect(closeSwitch.classList.contains('bpx-state-active')).toBe(true);
    expect(adapter.isNativeSubtitleActive()).toBe(false);

    // Clicking close switch must NOT trigger onNativeSubtitleActivated
    closeSwitch.click();
    await Promise.resolve();
    expect(callbacks.onNativeSubtitleActivated).toHaveBeenCalledTimes(1);

    // Programmatic native activation (via class mutation) also notifies onNativeSubtitleActivated
    enItem.classList.add('bpx-state-active');
    await Promise.resolve();
    expect(adapter.isNativeSubtitleActive()).toBe(true);
    expect(callbacks.onNativeSubtitleActivated).toHaveBeenCalledTimes(2);
  });

  it('handles switches, target language auto/manual, translation OFF, display mode, pack download, and stopPropagation', () => {
    const dom = buildMockBilibiliPlayer({
      nativeMode: 'visible',
      withNativeTracks: true,
    });

    const containerClickSpy = vi.fn();
    dom.container.addEventListener('click', containerClickSpy);

    adapter.mount(dom.refs, baseSettings, idleStatus, 'zh-CN');

    const actionBtn = dom.controlBarRight.querySelector<HTMLElement>('.bili-autosub-btn')!;
    const panel = actionBtn.querySelector('.bili-autosub-panel')!;
    const toggleEnabled = panel.querySelector<HTMLInputElement>(
      '[data-autosub-role="toggle-enabled"]'
    )!;
    const toggleTranslation = panel.querySelector<HTMLInputElement>(
      '[data-autosub-role="toggle-translation"]'
    )!;
    const targetSelect = panel.querySelector<HTMLSelectElement>(
      '[data-autosub-role="select-target-lang"]'
    )!;
    const sourceSelect = panel.querySelector<HTMLSelectElement>(
      '[data-autosub-role="select-source-lang"]'
    )!;
    const modelSelect = panel.querySelector<HTMLSelectElement>(
      '[data-autosub-role="select-model"]'
    )!;
    const precisionSelect = panel.querySelector<HTMLSelectElement>(
      '[data-autosub-role="select-precision"]'
    )!;
    const backendSelect = panel.querySelector<HTMLSelectElement>(
      '[data-autosub-role="select-backend"]'
    )!;
    const translationEngineSelect = panel.querySelector<HTMLSelectElement>(
      '[data-autosub-role="select-translation-engine"]'
    )!;
    const downloadBtn = panel.querySelector<HTMLButtonElement>(
      '[data-autosub-role="download-pack-btn"]'
    )!;
    const exportBtn = panel.querySelector<HTMLButtonElement>(
      '[data-autosub-role="export-srt"]'
    )!;
    const optionsBtn = panel.querySelector<HTMLButtonElement>(
      '[data-autosub-role="open-options"]'
    )!;
    const statusBadge = panel.querySelector<HTMLElement>(
      '[data-autosub-role="status-badge"]'
    )!;
    const statusMeta = panel.querySelector<HTMLElement>(
      '[data-autosub-role="status-meta"]'
    )!;

    // Auto target option + all SUPPORTED_LANGUAGES
    expect(targetSelect.options[0].value).toBe('auto');
    expect(targetSelect.options[0].textContent).toBe('跟随浏览器 (简体中文)');
    expect(targetSelect.options.length).toBe(1 + SUPPORTED_LANGUAGES.length);
    expect(targetSelect.disabled).toBe(false);

    // Model, precision, backend, translation engine selects contain full option catalogs
    expect(modelSelect.options.length).toBe(ASR_MODEL_CATALOG.length);
    expect(precisionSelect.options.length).toBe(ASR_PRECISION_OPTIONS.length);
    expect(backendSelect.options.length).toBe(ASR_BACKEND_OPTIONS.length);
    expect(translationEngineSelect.options.length).toBe(
      TRANSLATION_ENGINE_OPTIONS.length
    );
    expect(translationEngineSelect.disabled).toBe(false);

    // Toggle AutoSub enabled
    toggleEnabled.checked = true;
    toggleEnabled.dispatchEvent(new Event('change', { bubbles: true }));
    expect(callbacks.onToggleEnabled).toHaveBeenCalledWith(true);

    // Toggle translation OFF -> callback fires; update() disables target select while keeping it visible
    toggleTranslation.checked = false;
    toggleTranslation.dispatchEvent(new Event('change', { bubbles: true }));
    expect(callbacks.onToggleTranslation).toHaveBeenCalledWith(false);

    const updatedNoTrans = mergeSettings({
      ...baseSettings,
      enabled: true,
      translationEnabled: false,
      targetLanguage: 'ja',
    });
    adapter.update(
      updatedNoTrans,
      { phase: 'running', detectedLanguage: 'en', bufferedUntilSec: 85 },
      'en-US'
    );

    expect(targetSelect.disabled).toBe(true);
    expect(translationEngineSelect.disabled).toBe(true);
    expect(targetSelect.value).toBe('ja');
    expect(targetSelect.options[0].textContent).toBe('跟随浏览器 (英语)');
    expect(actionBtn.classList.contains('bili-autosub-btn-active')).toBe(true);
    expect(dom.nativeSubtitleBtn!.classList.contains('bili-autosub-btn-active')).toBe(false);

    // Manual target language override
    targetSelect.disabled = false;
    targetSelect.value = 'fr';
    targetSelect.dispatchEvent(new Event('change', { bubbles: true }));
    expect(callbacks.onSelectTargetLanguage).toHaveBeenCalledWith('fr');

    // Display mode buttons
    const translatedModeBtn = panel.querySelector<HTMLButtonElement>(
      '[data-autosub-role="display-mode"][value="translated"]'
    )!;
    translatedModeBtn.click();
    expect(callbacks.onSelectDisplayMode).toHaveBeenCalledWith('translated');

    // Source language, model, export SRT, options
    sourceSelect.value = 'ja';
    sourceSelect.dispatchEvent(new Event('change', { bubbles: true }));
    expect(callbacks.onSelectSourceLanguage).toHaveBeenCalledWith('ja');

    modelSelect.value = 'onnx-community/whisper-small';
    modelSelect.dispatchEvent(new Event('change', { bubbles: true }));
    expect(callbacks.onSelectModel).toHaveBeenCalledWith(
      'onnx-community/whisper-small'
    );

    precisionSelect.value = 'fp16-q4';
    precisionSelect.dispatchEvent(new Event('change', { bubbles: true }));
    expect(callbacks.onSelectPrecision).toHaveBeenCalledWith('fp16-q4');

    backendSelect.value = 'webgpu';
    backendSelect.dispatchEvent(new Event('change', { bubbles: true }));
    expect(callbacks.onSelectBackend).toHaveBeenCalledWith('webgpu');

    translationEngineSelect.disabled = false;
    translationEngineSelect.value = 'local-nllb';
    translationEngineSelect.dispatchEvent(new Event('change', { bubbles: true }));
    expect(callbacks.onSelectTranslationEngine).toHaveBeenCalledWith('local-nllb');

    exportBtn.click();
    expect(callbacks.onExportSrt).toHaveBeenCalledTimes(1);

    optionsBtn.click();
    expect(callbacks.onOpenOptions).toHaveBeenCalledTimes(1);

    // Status badge transitions & download pack banner
    expect(downloadBtn.parentElement?.hidden).toBe(true);
    adapter.update(
      mergeSettings({ ...baseSettings, enabled: true, translationEnabled: true }),
      {
        phase: 'running',
        backend: 'webgpu',
        asrDtypeLabel: 'FP16+Q4',
        detectedLanguage: 'ja',
        effectiveTargetLanguage: 'zh-Hans',
        bufferedUntilSec: 90,
        translationDownloadNeeded: { sourceLang: 'ja', targetLang: 'zh-Hans' },
      },
      'zh-CN'
    );
    expect(statusBadge.textContent).toBe('日语 -> 简体中文');
    expect(statusMeta.textContent).toContain('WebGPU FP16+Q4');
    expect(statusMeta.hidden).toBe(false);
    expect(downloadBtn.parentElement?.hidden).toBe(false);
    downloadBtn.click();
    expect(callbacks.onRequestTranslationPackDownload).toHaveBeenCalledWith(
      'ja',
      'zh-Hans'
    );

    adapter.update(
      mergeSettings({ ...baseSettings, enabled: true }),
      { phase: 'downloading', downloadKind: 'asr', downloadProgress: 48 },
      'zh-CN'
    );
    expect(statusBadge.textContent).toBe('下载模型 48%');

    adapter.update(
      mergeSettings({ ...baseSettings, enabled: true }),
      { phase: 'downloading', downloadKind: 'translation', downloadProgress: 64 },
      'zh-CN'
    );
    expect(statusBadge.textContent).toBe('下载翻译 64%');

    // Interacting with controls inside panel NEVER propagates clicks to Bilibili player container
    expect(containerClickSpy).not.toHaveBeenCalled();
    expect(callbacks.onNativeSubtitleActivated).not.toHaveBeenCalled();
  });

  it('clamps expanded popup horizontally inside narrow player bounds on open/hover', () => {
    const dom = buildMockBilibiliPlayer({
      nativeMode: 'absent',
      videoKey: 'video:BV1clamp:p1',
    });
    const callbacks = createCallbacks();
    const adapter = new SubtitleUIAdapter(callbacks);

    adapter.mount(
      dom.refs,
      mergeSettings({ enabled: true }),
      { phase: 'running' },
      'zh-CN'
    );

    const actionBtn = dom.controlBarRight.querySelector<HTMLElement>(
      '.bili-autosub-btn'
    )!;
    const menu = actionBtn.querySelector<HTMLElement>('.bili-autosub-menu')!;

    // Simulate a narrow player where the centered 272px menu overflows the right edge by 42px
    vi.spyOn(dom.container, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 400,
      top: 0,
      bottom: 300,
      width: 400,
      height: 300,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(menu, 'getBoundingClientRect').mockReturnValue({
      left: 170,
      right: 442,
      top: 40,
      bottom: 260,
      width: 272,
      height: 220,
      x: 170,
      y: 40,
      toJSON: () => ({}),
    });

    actionBtn.click();
    // 400 - 8 (margin) - 442 = -50px shift left to keep menu completely inside player
    expect(menu.style.getPropertyValue('--bili-autosub-menu-shift-x')).toBe('-50px');
  });

  it('closes menu cleanly on second click and Escape even when focus is inside the panel, and surfaces idle errors', () => {
    const dom = buildMockBilibiliPlayer({
      nativeMode: 'absent',
      videoKey: 'video:BV1esc:p1',
    });
    adapter.mount(dom.refs, baseSettings, idleStatus, 'zh-CN');

    const actionBtn = dom.controlBarRight.querySelector<HTMLElement>('.bili-autosub-btn')!;
    const modeBtn = actionBtn.querySelector<HTMLButtonElement>(
      '[data-autosub-role="display-mode"]'
    )!;
    const metaEl = actionBtn.querySelector<HTMLElement>('[data-autosub-role="status-meta"]')!;

    // Open menu
    actionBtn.click();
    expect(actionBtn.classList.contains('bili-autosub-menu-open')).toBe(true);

    // Focus inside panel, then press Escape -> bubbles up and closes + dismisses hover
    modeBtn.focus();
    modeBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(actionBtn.classList.contains('bili-autosub-menu-open')).toBe(false);
    expect(actionBtn.classList.contains('bili-autosub-menu-dismissed')).toBe(true);

    // Mouseleave clears hover-dismiss guard
    actionBtn.dispatchEvent(new Event('mouseleave'));
    expect(actionBtn.classList.contains('bili-autosub-menu-dismissed')).toBe(false);

    // Second click on button closes menu and dismisses hover
    actionBtn.click();
    expect(actionBtn.classList.contains('bili-autosub-menu-open')).toBe(true);
    actionBtn.click();
    expect(actionBtn.classList.contains('bili-autosub-menu-open')).toBe(false);
    expect(actionBtn.classList.contains('bili-autosub-menu-dismissed')).toBe(true);

    // Idle error message (e.g. export SRT with 0 cues) must be visible in status meta
    adapter.update(
      baseSettings,
      { phase: 'idle', errorMessage: '暂无可导出的本地识别字幕' },
      'zh-CN'
    );
    expect(metaEl.hidden).toBe(false);
    expect(metaEl.textContent).toBe('暂无可导出的本地识别字幕');
    expect(metaEl.classList.contains('is-error')).toBe(true);

    // Transitioning from error to downloading/loading/running must clear .is-error class
    adapter.update(
      mergeSettings({ enabled: true }),
      { phase: 'loading', backend: 'webgpu', asrDtypeLabel: 'FP32+Q4' },
      'zh-CN'
    );
    expect(metaEl.hidden).toBe(false);
    expect(metaEl.classList.contains('is-error')).toBe(false);

    // Running status with background translation download shows non-intrusive progress in meta
    // and download pack button shows live downloading feedback
    adapter.update(
      mergeSettings({ enabled: true }),
      {
        phase: 'running',
        backend: 'webgpu',
        asrDtypeLabel: 'FP32+Q4',
        detectedLanguage: 'ja',
        effectiveTargetLanguage: 'zh-Hans',
        bufferedUntilSec: 45,
        translationDownloadProgress: 38,
        translationDownloadNeeded: { sourceLang: 'ja', targetLang: 'zh-Hans' },
        translationPackDownloading: true,
        translationPackProgress: 62,
      },
      'zh-CN'
    );
    const dlBtn = actionBtn.querySelector<HTMLButtonElement>(
      '[data-autosub-role="download-pack-btn"]'
    )!;
    expect(metaEl.textContent).toContain('翻译模型下载 38%');
    expect(dlBtn.disabled).toBe(true);
    expect(dlBtn.textContent).toContain('正在下载离线翻译包');
    expect(dlBtn.textContent).toContain('62%');
  });

  it('repositions standalone AI button before volume control when Bilibili appends volume after initial mount', () => {
    const dom = buildMockBilibiliPlayer({
      nativeMode: 'absent',
      videoKey: 'video:BV1latevol:p1',
    });
    // Remove volume & full initially so standalone button prepends before quality
    const volumeBtn = dom.controlBarRight.querySelector('.bpx-player-ctrl-volume')!;
    const fullBtn = dom.controlBarRight.querySelector('.bpx-player-ctrl-full')!;
    volumeBtn.remove();
    fullBtn.remove();

    adapter.mount(dom.refs, baseSettings, idleStatus, 'zh-CN');
    const actionBtn = dom.controlBarRight.querySelector('.bili-autosub-btn')!;
    expect(dom.controlBarRight.firstElementChild).toBe(actionBtn);

    // Bilibili later inserts volume & full -> mount() repositions actionBtn right before volume
    dom.controlBarRight.appendChild(volumeBtn);
    dom.controlBarRight.appendChild(fullBtn);
    adapter.mount(dom.refs, baseSettings, idleStatus, 'zh-CN');
    expect(actionBtn.nextElementSibling).toBe(volumeBtn);
  });
});

describe('SubtitleOverlay', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('renders bilingual/translated/original cues safely with textContent and toggles status toast properly', () => {
    const dom = buildMockBilibiliPlayer({ nativeMode: 'absent' });
    const overlay = new SubtitleOverlay();
    overlay.mount(dom.videoArea);
    overlay.applyStyle({ fontSize: 24, bottomOffsetPx: 64, bgOpacity: 0.8 });

    const overlayEl = dom.videoArea.querySelector<HTMLElement>('.bili-autosub-overlay')!;
    expect(overlayEl).not.toBeNull();
    expect(overlayEl.style.getPropertyValue('--bili-autosub-font-size')).toBe('24px');
    expect(overlayEl.style.getPropertyValue('--bili-autosub-bottom-offset')).toBe('64px');

    const toastEl = overlayEl.querySelector<HTMLElement>('.bili-autosub-toast')!;
    overlay.renderStatusToast({ phase: 'downloading', downloadKind: 'asr', downloadProgress: 52 });
    expect(toastEl.hidden).toBe(false);
    expect(toastEl.textContent).toContain('语音模型');
    expect(toastEl.textContent).toContain('52%');

    overlay.renderStatusToast({ phase: 'downloading', downloadKind: 'translation', downloadProgress: 35 });
    expect(toastEl.hidden).toBe(false);
    expect(toastEl.textContent).toContain('翻译模型');
    expect(toastEl.textContent).toContain('35%');

    overlay.renderStatusToast({ phase: 'error', errorMessage: 'WebGPU unavailable' });
    expect(toastEl.hidden).toBe(false);
    expect(toastEl.classList.contains('is-error')).toBe(true);

    overlay.renderStatusToast({ phase: 'running' });
    expect(toastEl.hidden).toBe(true);

    // XSS payload must be rendered strictly via textContent, never injected as HTML elements
    const xssCue: SubtitleCue = {
      id: 'xss-1',
      videoKey: 'video:BV1:p1',
      startTime: 0,
      endTime: 3,
      originalText: '<img src=x onerror=alert(1)> Hello',
      translatedText: '<script>window.__xss=1</script> 你好',
      detectedLang: 'en',
      targetLang: 'zh-Hans',
      createdAt: 100,
    };

    overlay.renderCues([xssCue], mergeSettings({ displayMode: 'bilingual' }));
    expect(overlayEl.querySelector('script')).toBeNull();
    expect(overlayEl.querySelector('img')).toBeNull();
    expect(
      overlayEl.querySelector('.bili-autosub-line-primary')?.textContent
    ).toBe('<script>window.__xss=1</script> 你好');
    expect(
      overlayEl.querySelector('.bili-autosub-line-secondary')?.textContent
    ).toBe('<img src=x onerror=alert(1)> Hello');

    overlay.renderCues([xssCue], mergeSettings({ displayMode: 'translated' }));
    expect(overlayEl.querySelector('.bili-autosub-line-secondary')).toBeNull();
    expect(
      overlayEl.querySelector('.bili-autosub-line-primary')?.textContent
    ).toBe('<script>window.__xss=1</script> 你好');

    overlay.renderCues([xssCue], mergeSettings({ displayMode: 'original' }));
    expect(
      overlayEl.querySelector('.bili-autosub-line-primary')?.textContent
    ).toBe('<img src=x onerror=alert(1)> Hello');

    // Turning translationEnabled OFF suppresses cached translatedText even when displayMode is bilingual
    overlay.renderCues(
      [xssCue],
      mergeSettings({ displayMode: 'bilingual', translationEnabled: false })
    );
    expect(overlayEl.querySelector('.bili-autosub-line-secondary')).toBeNull();
    expect(
      overlayEl.querySelector('.bili-autosub-line-primary')?.textContent
    ).toBe('<img src=x onerror=alert(1)> Hello');

    overlay.setVisible(false);
    expect(overlayEl.hidden).toBe(true);

    overlay.destroy();
    expect(dom.videoArea.querySelector('.bili-autosub-overlay')).toBeNull();
  });
});
