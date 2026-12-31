import { ASR_PRECISION_OPTIONS } from '@/shared/asr-precision';
import {
  SUPPORTED_LANGUAGES,
  getLanguageLabel,
  normalizeLanguageCode,
  toChromeTranslatorCode,
} from '@/shared/languages';
import { clearLocalModelDir, saveLocalModelFile } from '@/shared/opfs-models';
import { loadSettings, onSettingsChanged, saveSettings } from '@/shared/settings';
import {
  ASR_MODEL_CATALOG,
  NLLB_TRANSLATION_MODEL_ID,
  type AsrBackendPref,
  type AsrModelId,
  type AsrPrecisionPref,
  type AudioCaptureMode,
  type ExtensionSettings,
  type ModelCacheEntry,
  type ModelHostPref,
  type RuntimeMessage,
  type SubtitleDisplayMode,
  type TranslationEnginePref,
} from '@/shared/types';

interface ChromeTranslatorGlobal {
  availability(opts: {
    sourceLanguage: string;
    targetLanguage: string;
  }): Promise<'available' | 'downloadable' | 'downloading' | 'unavailable'>;
  create(opts: {
    sourceLanguage: string;
    targetLanguage: string;
    monitor?: (monitor: EventTarget) => void;
  }): Promise<{ translate(text: string): Promise<string>; destroy?(): void }>;
}

const elEnvWebGpu = document.getElementById('envWebGpu') as HTMLSpanElement;
const elEnvChromeTranslator = document.getElementById('envChromeTranslator') as HTMLSpanElement;
const elEnvBrowserLang = document.getElementById('envBrowserLang') as HTMLSpanElement;

const elOptAsrBackend = document.getElementById('optAsrBackend') as HTMLSelectElement;
const elOptAsrPrecision = document.getElementById('optAsrPrecision') as HTMLSelectElement;
const elOptSourceLang = document.getElementById('optSourceLang') as HTMLSelectElement;
const elOptModelHost = document.getElementById('optModelHost') as HTMLSelectElement;
const elOptCustomHostUrl = document.getElementById('optCustomHostUrl') as HTMLInputElement;
const elCustomHostField = document.getElementById('customHostField') as HTMLDivElement;

const elModelList = document.getElementById('modelList') as HTMLDivElement;
const elBtnRefreshCache = document.getElementById('btnRefreshCache') as HTMLButtonElement;
const elDownloadCard = document.getElementById('downloadProgressCard') as HTMLDivElement;
const elDownloadFile = document.getElementById('downloadFileLabel') as HTMLSpanElement;
const elDownloadPct = document.getElementById('downloadPctLabel') as HTMLSpanElement;
const elDownloadBar = document.getElementById('downloadProgressBar') as HTMLDivElement;

const elImportTargetModel = document.getElementById('importTargetModel') as HTMLSelectElement;
const elInputLocalModelDir = document.getElementById('inputLocalModelDir') as HTMLInputElement;
const elImportStatus = document.getElementById('importStatus') as HTMLDivElement;

const elOptTranslationEnabled = document.getElementById('optTranslationEnabled') as HTMLInputElement;
const elOptTargetLang = document.getElementById('optTargetLang') as HTMLSelectElement;
const elOptTranslationEngine = document.getElementById('optTranslationEngine') as HTMLSelectElement;
const elPackSourceLang = document.getElementById('packSourceLang') as HTMLSelectElement;
const elPackTargetLang = document.getElementById('packTargetLang') as HTMLSelectElement;
const elBtnPrepareChromePack = document.getElementById('btnPrepareChromePack') as HTMLButtonElement;
const elChromePackStatus = document.getElementById('chromePackStatus') as HTMLSpanElement;
const elNllbCacheStatus = document.getElementById('nllbCacheStatus') as HTMLSpanElement;
const elBtnPreloadNllb = document.getElementById('btnPreloadNllb') as HTMLButtonElement;
const elBtnClearAllCache = document.getElementById('btnClearAllCache') as HTMLButtonElement;

const elOptAutoStartNoNative = document.getElementById('optAutoStartNoNative') as HTMLInputElement;
const elOptDisplayMode = document.getElementById('optDisplayMode') as HTMLSelectElement;
const elOptAudioMode = document.getElementById('optAudioMode') as HTMLSelectElement;
const elOptFontSize = document.getElementById('optFontSize') as HTMLInputElement;
const elOptBottomOffset = document.getElementById('optBottomOffset') as HTMLInputElement;
const elOptBgOpacity = document.getElementById('optBgOpacity') as HTMLInputElement;
const elFontSizeVal = document.getElementById('fontSizeVal') as HTMLSpanElement;
const elBottomOffsetVal = document.getElementById('bottomOffsetVal') as HTMLSpanElement;
const elBgOpacityVal = document.getElementById('bgOpacityVal') as HTMLSpanElement;
const elStylePreviewPill = document.getElementById('stylePreviewPill') as HTMLDivElement;

let currentSettings: ExtensionSettings;
let cacheEntries = new Map<string, ModelCacheEntry>();
let browserLanguage = 'zh-Hans';

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function normalizeChromeAvailability(
  raw?: string
): 'available' | 'downloadable' | 'downloading' | 'unavailable' {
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

function getChromeTranslatorGlobal(): ChromeTranslatorGlobal | null {
  const win = window as unknown as { Translator?: ChromeTranslatorGlobal };
  return win.Translator ?? null;
}

async function detectEnvironment(): Promise<void> {
  const rawLocale = chrome.i18n?.getUILanguage?.() ?? navigator.language ?? 'zh-CN';
  browserLanguage = normalizeLanguageCode(rawLocale);
  elEnvBrowserLang.textContent = `浏览器默认：${getLanguageLabel(browserLanguage)} (${rawLocale})`;
  elEnvBrowserLang.classList.add('ok');

  const navGpu = (
    navigator as unknown as {
      gpu?: {
        requestAdapter(): Promise<{
          features?: { has(name: string): boolean };
          limits?: { maxBufferSize?: number };
        } | null>;
      };
    }
  ).gpu;
  if (navGpu) {
    try {
      const adapter = await navGpu.requestAdapter();
      if (adapter) {
        const hasF16 = Boolean(adapter.features?.has?.('shader-f16'));
        const maxBufMb = adapter.limits?.maxBufferSize
          ? Math.round(adapter.limits.maxBufferSize / (1024 * 1024))
          : 0;
        const details = [
          hasF16 ? 'FP16' : '无 FP16',
          maxBufMb > 0 ? `${maxBufMb}MB 缓冲` : '',
        ]
          .filter(Boolean)
          .join(' · ');
        elEnvWebGpu.textContent = `WebGPU：可用 (${details})`;
        elEnvWebGpu.classList.add('ok');
      } else {
        elEnvWebGpu.textContent = 'WebGPU：无适配器 (将使用 WASM)';
        elEnvWebGpu.classList.add('warn');
      }
    } catch {
      elEnvWebGpu.textContent = 'WebGPU：不可用 (将使用 WASM)';
      elEnvWebGpu.classList.add('warn');
    }
  } else {
    elEnvWebGpu.textContent = 'WebGPU：不支持 (将使用 WASM)';
    elEnvWebGpu.classList.add('warn');
  }

  if (getChromeTranslatorGlobal()) {
    try {
      const api = getChromeTranslatorGlobal()!;
      const probeSrc = browserLanguage === 'en' ? 'ja' : 'en';
      const avail = normalizeChromeAvailability(
        await api.availability({
          sourceLanguage: probeSrc,
          targetLanguage: toChromeTranslatorCode(browserLanguage),
        })
      );
      if (avail === 'available') {
        elEnvChromeTranslator.textContent = 'Chrome 内置翻译：可用';
        elEnvChromeTranslator.classList.add('ok');
      } else if (avail === 'downloadable' || avail === 'downloading') {
        elEnvChromeTranslator.textContent = 'Chrome 内置翻译：支持 (需下载语言包)';
        elEnvChromeTranslator.classList.add('ok');
      } else {
        elEnvChromeTranslator.textContent = 'Chrome 内置翻译：当前语种不支持 (将回退本地 NLLB)';
        elEnvChromeTranslator.classList.add('warn');
      }
    } catch {
      elEnvChromeTranslator.textContent = 'Chrome 内置翻译：不可用 (将自动回退本地 NLLB)';
      elEnvChromeTranslator.classList.add('warn');
    }
  } else {
    elEnvChromeTranslator.textContent = 'Chrome 内置翻译：不可用 (将自动回退本地 NLLB)';
    elEnvChromeTranslator.classList.add('warn');
  }
}

function populateLanguageSelects(): void {
  elOptAsrPrecision.innerHTML = '';
  for (const item of ASR_PRECISION_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = item.value;
    opt.textContent = item.label;
    elOptAsrPrecision.appendChild(opt);
  }

  elOptSourceLang.innerHTML = '<option value="auto">自动检测视频语言 (推荐)</option>';
  elOptTargetLang.innerHTML = `<option value="auto">跟随浏览器默认 (${getLanguageLabel(browserLanguage)})</option>`;
  elPackSourceLang.innerHTML = '';
  elPackTargetLang.innerHTML = '';

  for (const lang of SUPPORTED_LANGUAGES) {
    const label = `${lang.label} (${lang.nativeLabel})`;

    const sOpt = document.createElement('option');
    sOpt.value = lang.code;
    sOpt.textContent = label;
    elOptSourceLang.appendChild(sOpt);

    const tOpt = document.createElement('option');
    tOpt.value = lang.code;
    tOpt.textContent = label;
    elOptTargetLang.appendChild(tOpt);

    const psOpt = document.createElement('option');
    psOpt.value = lang.code;
    psOpt.textContent = lang.label;
    elPackSourceLang.appendChild(psOpt);

    const ptOpt = document.createElement('option');
    ptOpt.value = lang.code;
    ptOpt.textContent = lang.label;
    elPackTargetLang.appendChild(ptOpt);
  }

  elPackSourceLang.value = browserLanguage === 'en' ? 'ja' : 'en';
  elPackTargetLang.value = browserLanguage;

  elImportTargetModel.innerHTML = '';
  for (const m of ASR_MODEL_CATALOG) {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.label;
    elImportTargetModel.appendChild(opt);
  }
  const nllbOpt = document.createElement('option');
  nllbOpt.value = NLLB_TRANSLATION_MODEL_ID;
  nllbOpt.textContent = 'NLLB-200 离线翻译模型';
  elImportTargetModel.appendChild(nllbOpt);
}

async function ensureOffscreen(): Promise<void> {
  await chrome.runtime.sendMessage({ type: 'ENSURE_OFFSCREEN' } satisfies RuntimeMessage);
}

async function refreshCacheStatus(): Promise<void> {
  try {
    await ensureOffscreen();
    const res = (await chrome.runtime.sendMessage({
      type: 'GET_MODEL_CACHE_STATUS',
      target: 'offscreen',
    } satisfies RuntimeMessage)) as { ok: boolean; entries?: ModelCacheEntry[] };

    cacheEntries.clear();
    for (const entry of res?.entries ?? []) {
      cacheEntries.set(entry.modelId, entry);
    }
  } catch {
    // Keep empty cache map if offscreen not yet ready
  }
  renderModelCatalog();
  renderNllbCacheStatus();
}

function renderNllbCacheStatus(): void {
  const entry = cacheEntries.get(NLLB_TRANSLATION_MODEL_ID);
  if (entry?.cached) {
    elNllbCacheStatus.textContent = `已缓存 (${entry.fileCount} 文件, ${formatBytes(entry.totalBytes)}, ${entry.source === 'opfs' ? '本地 OPFS' : '浏览器缓存'})`;
  } else if (entry && entry.fileCount > 0) {
    elNllbCacheStatus.textContent = `下载未完成 (${entry.fileCount} 文件, ${formatBytes(entry.totalBytes)}，缺少模型权重，可重新预下载或清空缓存)`;
  } else {
    elNllbCacheStatus.textContent = '未下载（仅在 Chrome 内置翻译不可用或手动指定时才需下载）';
  }
}

function renderModelCatalog(): void {
  elModelList.innerHTML = '';
  for (const item of ASR_MODEL_CATALOG) {
    const isSelected = currentSettings.asrModelId === item.id;
    const cache = cacheEntries.get(item.id);

    const card = document.createElement('div');
    card.className = `model-card${isSelected ? ' selected' : ''}`;

    const cacheLabel = cache?.cached
      ? `已本地缓存 (${formatBytes(cache.totalBytes)}${cache.source === 'opfs' ? ' · OPFS' : ''})`
      : cache && cache.fileCount > 0
        ? `下载未完成 (${formatBytes(cache.totalBytes)} · 缺少权重)`
        : `约 ${item.approxSizeMb} MB · 未缓存`;

    card.innerHTML = `
      <div class="model-card-top">
        <span class="model-card-title">${item.label}</span>
        <span class="badge ${cache?.cached ? 'ok' : ''}">${isSelected ? '当前默认' : item.recommendedBackend.toUpperCase()}</span>
      </div>
      <p class="model-card-desc">${item.description}</p>
      <div class="model-card-meta">
        <span>${item.id}</span>
        <span>${cacheLabel}</span>
      </div>
    `;

    const actions = document.createElement('div');
    actions.className = 'model-card-actions';

    const btnUse = document.createElement('button');
    btnUse.type = 'button';
    btnUse.className = isSelected ? 'btn btn-secondary btn-sm' : 'btn btn-primary btn-sm';
    btnUse.textContent = isSelected ? '已选中' : '设为默认';
    btnUse.disabled = isSelected;
    btnUse.addEventListener('click', () => {
      void patchSettings({ asrModelId: item.id });
    });

    const btnPreload = document.createElement('button');
    btnPreload.type = 'button';
    btnPreload.className = 'btn btn-secondary btn-sm';
    btnPreload.textContent = cache?.cached ? '重新校验加载' : '预下载到本地';
    btnPreload.addEventListener('click', async () => {
      await preloadAsrModel(item.id);
    });

    actions.appendChild(btnUse);
    actions.appendChild(btnPreload);

    if (cache?.cached || (cache && cache.fileCount > 0)) {
      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'btn btn-danger btn-sm';
      btnDel.textContent = '删除缓存';
      btnDel.addEventListener('click', async () => {
        btnDel.disabled = true;
        try {
          await ensureOffscreen();
          await chrome.runtime.sendMessage({
            type: 'CLEAR_MODEL_CACHE',
            target: 'offscreen',
            modelId: item.id,
          } satisfies RuntimeMessage);
          await refreshCacheStatus();
        } catch (err) {
          elDownloadFile.textContent = `删除缓存失败：${err instanceof Error ? err.message : String(err)}`;
        } finally {
          btnDel.disabled = false;
        }
      });
      actions.appendChild(btnDel);
    }

    card.appendChild(actions);
    elModelList.appendChild(card);
  }
}

async function preloadAsrModel(modelId: AsrModelId): Promise<void> {
  elDownloadCard.classList.remove('hidden');
  elDownloadFile.textContent = `正在下载/加载 ${modelId} ...`;
  elDownloadPct.textContent = '0%';
  elDownloadBar.style.width = '0%';

  try {
    await ensureOffscreen();
    const res = (await chrome.runtime.sendMessage({
      type: 'PRELOAD_MODEL',
      target: 'offscreen',
      modelId,
      settings: currentSettings,
    } satisfies RuntimeMessage)) as {
      ok: boolean;
      error?: string;
      backend?: string;
      dtypeLabel?: string;
    };

    if (res?.ok) {
      const suffix = [
        res.backend?.toUpperCase() ?? 'LOCAL',
        res.dtypeLabel ?? '',
      ]
        .filter(Boolean)
        .join(' · ');
      elDownloadFile.textContent = `模型已就绪 (${modelId} · ${suffix})`;
      elDownloadPct.textContent = '100%';
      elDownloadBar.style.width = '100%';
      await refreshCacheStatus();
    } else {
      elDownloadFile.textContent = `下载失败：${res?.error ?? '未知错误'}`;
    }
  } catch (err) {
    elDownloadFile.textContent = `下载失败：${err instanceof Error ? err.message : String(err)}`;
  }
}

function renderSettingsForm(s: ExtensionSettings, skipCatalogRender = false): void {
  elOptAsrBackend.value = s.asrBackend;
  elOptAsrPrecision.value = s.asrPrecision;
  elOptSourceLang.value = s.sourceLanguage;
  elOptModelHost.value = s.modelHost;
  elOptCustomHostUrl.value = s.customModelHostUrl;
  elCustomHostField.classList.toggle('hidden', s.modelHost !== 'custom');

  elOptTranslationEnabled.checked = s.translationEnabled;
  elOptTargetLang.value = s.targetLanguage;
  elOptTargetLang.disabled = !s.translationEnabled;
  elOptTranslationEngine.value = s.translationEngine;
  elOptTranslationEngine.disabled = !s.translationEnabled;

  elOptAutoStartNoNative.checked = s.autoStartWhenNoNativeSubtitle;
  elOptDisplayMode.value = s.displayMode;
  elOptAudioMode.value = s.audioCaptureMode;

  elOptFontSize.value = String(s.subtitleStyle.fontSize);
  elOptBottomOffset.value = String(s.subtitleStyle.bottomOffsetPx);
  elOptBgOpacity.value = String(s.subtitleStyle.bgOpacity);

  elFontSizeVal.textContent = `${s.subtitleStyle.fontSize}px`;
  elBottomOffsetVal.textContent = `${s.subtitleStyle.bottomOffsetPx}px`;
  elBgOpacityVal.textContent = `${Math.round(s.subtitleStyle.bgOpacity * 100)}%`;

  elStylePreviewPill.style.fontSize = `${s.subtitleStyle.fontSize}px`;
  elStylePreviewPill.style.background = `rgba(0, 0, 0, ${s.subtitleStyle.bgOpacity})`;

  const sec = elStylePreviewPill.querySelector('.preview-secondary') as HTMLElement | null;
  if (sec) {
    sec.style.display = s.displayMode === 'bilingual' ? 'block' : 'none';
  }

  if (!skipCatalogRender) {
    renderModelCatalog();
  }
}

let patchChain: Promise<void> = Promise.resolve();
let styleDebounceTimer: ReturnType<typeof setTimeout> | null = null;

function patchSettings(
  patch: Partial<ExtensionSettings>,
  skipCatalogRender = false
): Promise<void> {
  const run = async (): Promise<void> => {
    currentSettings = await saveSettings(patch);
    renderSettingsForm(currentSettings, skipCatalogRender);
  };
  const next = patchChain.then(run, run);
  patchChain = next;
  return next;
}

function bindEvents(): void {
  elOptAsrBackend.addEventListener('change', () => {
    void patchSettings({ asrBackend: elOptAsrBackend.value as AsrBackendPref });
  });
  elOptAsrPrecision.addEventListener('change', () => {
    void patchSettings({ asrPrecision: elOptAsrPrecision.value as AsrPrecisionPref });
  });
  elOptSourceLang.addEventListener('change', () => {
    void patchSettings({ sourceLanguage: elOptSourceLang.value });
  });
  elOptModelHost.addEventListener('change', () => {
    void patchSettings({ modelHost: elOptModelHost.value as ModelHostPref });
  });
  elOptCustomHostUrl.addEventListener('change', () => {
    void patchSettings({ customModelHostUrl: elOptCustomHostUrl.value.trim() });
  });

  elOptTranslationEnabled.addEventListener('change', () => {
    void patchSettings({ translationEnabled: elOptTranslationEnabled.checked });
  });
  elOptTargetLang.addEventListener('change', () => {
    void patchSettings({ targetLanguage: elOptTargetLang.value });
  });
  elOptTranslationEngine.addEventListener('change', () => {
    void patchSettings({
      translationEngine: elOptTranslationEngine.value as TranslationEnginePref,
    });
  });

  elOptAutoStartNoNative.addEventListener('change', () => {
    void patchSettings({
      autoStartWhenNoNativeSubtitle: elOptAutoStartNoNative.checked,
    });
  });
  elOptDisplayMode.addEventListener('change', () => {
    void patchSettings({ displayMode: elOptDisplayMode.value as SubtitleDisplayMode });
  });
  elOptAudioMode.addEventListener('change', () => {
    void patchSettings({ audioCaptureMode: elOptAudioMode.value as AudioCaptureMode });
  });

  const updateStyle = () => {
    const nextStyle = {
      fontSize: Number(elOptFontSize.value),
      bottomOffsetPx: Number(elOptBottomOffset.value),
      bgOpacity: Number(elOptBgOpacity.value),
    };
    elFontSizeVal.textContent = `${nextStyle.fontSize}px`;
    elBottomOffsetVal.textContent = `${nextStyle.bottomOffsetPx}px`;
    elBgOpacityVal.textContent = `${Math.round(nextStyle.bgOpacity * 100)}%`;
    elStylePreviewPill.style.fontSize = `${nextStyle.fontSize}px`;
    elStylePreviewPill.style.background = `rgba(0, 0, 0, ${nextStyle.bgOpacity})`;

    if (styleDebounceTimer !== null) {
      clearTimeout(styleDebounceTimer);
    }
    styleDebounceTimer = setTimeout(() => {
      styleDebounceTimer = null;
      void patchSettings({ subtitleStyle: nextStyle }, true);
    }, 120);
  };
  elOptFontSize.addEventListener('input', updateStyle);
  elOptBottomOffset.addEventListener('input', updateStyle);
  elOptBgOpacity.addEventListener('input', updateStyle);

  elBtnRefreshCache.addEventListener('click', () => {
    void refreshCacheStatus();
  });

  // Direct click handler supplies transient user activation required by Chrome Translator.create()
  elBtnPrepareChromePack.addEventListener('click', async () => {
    const translatorApi = getChromeTranslatorGlobal();
    if (!translatorApi) {
      elChromePackStatus.textContent = '当前浏览器不支持 Chrome Built-in Translator API';
      return;
    }
    const src = toChromeTranslatorCode(elPackSourceLang.value);
    const tgt = toChromeTranslatorCode(elPackTargetLang.value);
    if (src === tgt) {
      elChromePackStatus.textContent = '源语言与目标语言相同，无需下载';
      return;
    }

    elBtnPrepareChromePack.disabled = true;
    try {
      const avail = normalizeChromeAvailability(
        await translatorApi.availability({
          sourceLanguage: src,
          targetLanguage: tgt,
        })
      );
      if (avail === 'unavailable') {
        elChromePackStatus.textContent = `Chrome 内置翻译暂不支持 ${src} -> ${tgt}，将自动回退本地 NLLB-200`;
        return;
      }
      elChromePackStatus.textContent =
        avail === 'available' ? '语言包已就绪，验证中...' : '正在下载离线语言包...';
      const instance = await translatorApi.create({
        sourceLanguage: src,
        targetLanguage: tgt,
        monitor(m) {
          m.addEventListener('downloadprogress', (ev: Event) => {
            const prog = ev as unknown as { loaded?: number; total?: number };
            if (typeof prog.loaded === 'number') {
              const pct =
                prog.total && prog.total > 0
                  ? Math.round((prog.loaded / prog.total) * 100)
                  : Math.round(prog.loaded * 100);
              elChromePackStatus.textContent = `下载离线语言包中：${pct}%`;
            }
          });
        },
      });
      instance.destroy?.();
      elChromePackStatus.textContent = `离线语言包 ${src} -> ${tgt} 已就绪`;
      try {
        await ensureOffscreen();
        await chrome.runtime.sendMessage({
          type: 'CHROME_TRANSLATION_PACK_READY',
          target: 'offscreen',
          sourceLang: elPackSourceLang.value,
          targetLang: elPackTargetLang.value,
        } satisfies RuntimeMessage);
      } catch {
        // Ignore if offscreen not active
      }
    } catch (err) {
      elChromePackStatus.textContent = `准备失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      elBtnPrepareChromePack.disabled = false;
    }
  });

  elBtnPreloadNllb.addEventListener('click', async () => {
    elDownloadCard.classList.remove('hidden');
    elDownloadFile.textContent = `正在下载本地翻译模型 ${NLLB_TRANSLATION_MODEL_ID}...`;
    elDownloadPct.textContent = '0%';
    elDownloadBar.style.width = '0%';
    elBtnPreloadNllb.disabled = true;
    try {
      await ensureOffscreen();
      const res = (await chrome.runtime.sendMessage({
        type: 'PRELOAD_TRANSLATOR_MODEL',
        target: 'offscreen',
        settings: currentSettings,
      } satisfies RuntimeMessage)) as { ok: boolean; error?: string };
      if (res?.ok) {
        elDownloadFile.textContent = '本地 NLLB-200 翻译模型已就绪';
        elDownloadPct.textContent = '100%';
        elDownloadBar.style.width = '100%';
        await refreshCacheStatus();
      } else {
        elDownloadFile.textContent = `下载失败：${res?.error ?? '未知错误'}`;
      }
    } catch (err) {
      elDownloadFile.textContent = `下载失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      elBtnPreloadNllb.disabled = false;
    }
  });

  elBtnClearAllCache.addEventListener('click', async () => {
    elBtnClearAllCache.disabled = true;
    try {
      await ensureOffscreen();
      await chrome.runtime.sendMessage({
        type: 'CLEAR_MODEL_CACHE',
        target: 'offscreen',
      } satisfies RuntimeMessage);
      await refreshCacheStatus();
      elImportStatus.textContent = '已清空全部本地缓存模型';
    } catch (err) {
      elImportStatus.textContent = `清空失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      elBtnClearAllCache.disabled = false;
    }
  });

  elInputLocalModelDir.addEventListener('change', async () => {
    const fileList = elInputLocalModelDir.files;
    if (!fileList || fileList.length === 0) return;

    const targetModelId = elImportTargetModel.value;
    elImportStatus.textContent = `正在导入 ${fileList.length} 个文件到 OPFS (${targetModelId})...`;

    try {
      // Stream one file at a time into OPFS to avoid OOM when importing 1.5GB+ models
      await clearLocalModelDir(targetModelId);
      let fileCount = 0;
      let totalBytes = 0;
      for (const file of Array.from(fileList)) {
        const relRaw =
          (file as File & { webkitRelativePath?: string }).webkitRelativePath ||
          file.name;
        const parts = relRaw.replace(/\\/g, '/').split('/');
        const relativePath = parts.length > 1 ? parts.slice(1).join('/') : parts[0];
        const data = await file.arrayBuffer();
        totalBytes += await saveLocalModelFile(targetModelId, relativePath, data);
        fileCount += 1;
        elImportStatus.textContent = `正在导入 ${fileCount}/${fileList.length} (${formatBytes(totalBytes)})...`;
      }

      elImportStatus.textContent = `导入成功：${fileCount} 个文件 (${formatBytes(totalBytes)}) 已存入本地 OPFS`;
      await refreshCacheStatus();
    } catch (err) {
      elImportStatus.textContent = `导入失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      elInputLocalModelDir.value = '';
    }
  });

  chrome.runtime.onMessage.addListener((msg: RuntimeMessage) => {
    if (
      msg?.type === 'ENGINE_STATUS_PUSH' &&
      msg.status.phase === 'downloading' &&
      !msg.videoKey
    ) {
      elDownloadCard.classList.remove('hidden');
      const pct = Math.max(0, Math.min(100, Math.round(msg.status.downloadProgress ?? 0)));
      elDownloadFile.textContent = msg.status.downloadFile
        ? `下载中：${msg.status.downloadFile}`
        : '正在下载本地模型...';
      elDownloadPct.textContent = `${pct}%`;
      elDownloadBar.style.width = `${pct}%`;
    }
  });

  onSettingsChanged((next) => {
    const modelChanged = currentSettings?.asrModelId !== next.asrModelId;
    currentSettings = next;
    renderSettingsForm(next, !modelChanged);
  });
}

async function init(): Promise<void> {
  await detectEnvironment();
  populateLanguageSelects();
  currentSettings = await loadSettings();
  renderSettingsForm(currentSettings);
  bindEvents();
  await refreshCacheStatus();
}

void init();
