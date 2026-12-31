import {
  ASR_BACKEND_OPTIONS,
  ASR_PRECISION_OPTIONS,
  TRANSLATION_ENGINE_OPTIONS,
} from '@/shared/asr-precision';
import {
  SUPPORTED_LANGUAGES,
  getLanguageLabel,
  resolveTargetLanguage,
} from '@/shared/languages';
import { onSettingsChanged } from '@/shared/settings';
import {
  ASR_MODEL_CATALOG,
  type ActiveTabState,
  type AsrBackendPref,
  type AsrModelId,
  type AsrPrecisionPref,
  type EngineStatus,
  type ExtensionSettings,
  type RuntimeMessage,
  type SubtitleDisplayMode,
  type TranslationEnginePref,
} from '@/shared/types';

const elBackendBadge = document.getElementById('backendBadge') as HTMLSpanElement;
const elVideoTitle = document.getElementById('videoTitle') as HTMLSpanElement;
const elPhaseBadge = document.getElementById('phaseBadge') as HTMLSpanElement;
const elStatusMeta = document.getElementById('statusMeta') as HTMLDivElement;
const elProgressWrap = document.getElementById('progressWrap') as HTMLDivElement;
const elProgressFill = document.getElementById('progressFill') as HTMLDivElement;
const elProgressText = document.getElementById('progressText') as HTMLSpanElement;

const elToggleEnabled = document.getElementById('toggleEnabled') as HTMLInputElement;
const elToggleTranslation = document.getElementById('toggleTranslation') as HTMLInputElement;
const elSelectTargetLang = document.getElementById('selectTargetLang') as HTMLSelectElement;
const elDisplayModeGroup = document.getElementById('displayModeGroup') as HTMLDivElement;
const elSelectModel = document.getElementById('selectModel') as HTMLSelectElement;
const elSelectPrecision = document.getElementById('selectPrecision') as HTMLSelectElement;
const elSelectBackend = document.getElementById('selectBackend') as HTMLSelectElement;
const elSelectTranslationEngine = document.getElementById(
  'selectTranslationEngine'
) as HTMLSelectElement;
const elBtnExportSrt = document.getElementById('btnExportSrt') as HTMLButtonElement;
const elBtnOpenOptions = document.getElementById('btnOpenOptions') as HTMLButtonElement;

let currentState: ActiveTabState | null = null;

function formatTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function populateSelects(browserLanguage: string): void {
  elSelectTargetLang.innerHTML = '';
  const autoOpt = document.createElement('option');
  autoOpt.value = 'auto';
  autoOpt.textContent = `跟随浏览器 (${getLanguageLabel(browserLanguage)})`;
  elSelectTargetLang.appendChild(autoOpt);

  for (const lang of SUPPORTED_LANGUAGES) {
    const opt = document.createElement('option');
    opt.value = lang.code;
    opt.textContent = `${lang.label} (${lang.nativeLabel})`;
    elSelectTargetLang.appendChild(opt);
  }

  elSelectModel.innerHTML = '';
  for (const model of ASR_MODEL_CATALOG) {
    const opt = document.createElement('option');
    opt.value = model.id;
    const shortName = model.label
      .replace(/\s*\([^)]*\)/, '')
      .replace(/^Whisper\s+/i, '');
    opt.textContent = `${shortName} (~${model.approxSizeMb}MB)`;
    elSelectModel.appendChild(opt);
  }

  elSelectPrecision.innerHTML = '';
  for (const item of ASR_PRECISION_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = item.value;
    opt.textContent = item.shortLabel;
    elSelectPrecision.appendChild(opt);
  }

  elSelectBackend.innerHTML = '';
  for (const item of ASR_BACKEND_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = item.value;
    opt.textContent = item.shortLabel;
    elSelectBackend.appendChild(opt);
  }

  elSelectTranslationEngine.innerHTML = '';
  for (const item of TRANSLATION_ENGINE_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = item.value;
    opt.textContent = item.shortLabel;
    elSelectTranslationEngine.appendChild(opt);
  }
}

function renderStatus(status: EngineStatus, state: ActiveTabState): void {
  const phaseLabelMap: Record<EngineStatus['phase'], { text: string; cls: string }> = {
    idle: { text: '待机', cls: 'pill-idle' },
    downloading: { text: '下载模型', cls: 'pill-loading' },
    loading: { text: '加载模型', cls: 'pill-loading' },
    running: { text: '识别中', cls: 'pill-running' },
    paused: { text: '已暂停', cls: 'pill-idle' },
    error: { text: '异常', cls: 'pill-error' },
  };
  const badge = phaseLabelMap[status.phase] ?? phaseLabelMap.idle;
  elPhaseBadge.textContent = badge.text;
  elPhaseBadge.className = `pill ${badge.cls}`;

  if (status.backend) {
    const hw = status.backend === 'webgpu' ? 'WebGPU' : 'WASM';
    elBackendBadge.textContent = status.asrDtypeLabel
      ? `${hw} · ${status.asrDtypeLabel}`
      : `${hw} 本地`;
    elBackendBadge.className = 'pill pill-running';
  } else {
    elBackendBadge.textContent = '纯本地引擎';
    elBackendBadge.className = 'pill pill-muted';
  }

  if (state.isBilibiliVideo) {
    elVideoTitle.textContent = state.title || 'Bilibili 视频页';
    elBtnExportSrt.disabled = false;
  } else {
    elVideoTitle.textContent = '请打开 Bilibili 视频播放页';
    elBtnExportSrt.disabled = true;
  }

  const metaParts: string[] = [];
  if (state.isBilibiliVideo) {
    metaParts.push(state.hasNativeSubtitle ? '原生字幕：可用(互斥兼容)' : '原生字幕：无');
  }
  const targetLang = resolveTargetLanguage(
    state.settings.targetLanguage,
    state.browserLanguage
  );
  if (status.detectedLanguage && status.detectedLanguage !== 'unknown') {
    const srcLabel = getLanguageLabel(status.detectedLanguage);
    if (state.settings.translationEnabled && status.detectedLanguage !== targetLang) {
      metaParts.push(`语种：${srcLabel} -> ${getLanguageLabel(targetLang)}`);
    } else {
      metaParts.push(`语种：${srcLabel}`);
    }
  } else {
    metaParts.push(`默认目标：${getLanguageLabel(targetLang)}`);
  }

  if (typeof status.bufferedUntilSec === 'number' && status.bufferedUntilSec > 0) {
    metaParts.push(`已缓冲至 ${formatTime(status.bufferedUntilSec)}`);
  }
  if (
    typeof status.translationDownloadProgress === 'number' &&
    status.translationDownloadProgress < 100
  ) {
    metaParts.push(`后台翻译模型 ${Math.round(status.translationDownloadProgress)}%`);
  }
  if (status.audioMode && status.audioMode !== 'none') {
    metaParts.push(status.audioMode === 'mse' ? '音频：MSE 预缓冲' : '音频：实时捕获');
  }
  if (status.errorMessage) {
    metaParts.push(`错误：${status.errorMessage}`);
  }
  elStatusMeta.textContent = metaParts.join(' · ');

  if (status.phase === 'downloading' && typeof status.downloadProgress === 'number') {
    const pct = Math.max(0, Math.min(100, Math.round(status.downloadProgress)));
    elProgressWrap.classList.remove('hidden');
    elProgressFill.style.width = `${pct}%`;
    elProgressText.textContent = `${pct}%`;
  } else {
    elProgressWrap.classList.add('hidden');
  }
}

function renderSettings(settings: ExtensionSettings, status?: EngineStatus): void {
  const effectiveEnabled =
    status?.phase === 'paused'
      ? false
      : status?.phase === 'running' || status?.phase === 'loading' || status?.phase === 'downloading'
        ? true
        : settings.enabled;
  elToggleEnabled.checked = effectiveEnabled;
  elToggleTranslation.checked = settings.translationEnabled;
  elSelectTargetLang.value = settings.targetLanguage;
  elSelectTargetLang.disabled = !settings.translationEnabled;
  elSelectModel.value = settings.asrModelId;
  elSelectPrecision.value = settings.asrPrecision;
  elSelectBackend.value = settings.asrBackend;
  elSelectTranslationEngine.value = settings.translationEngine;
  elSelectTranslationEngine.disabled = !settings.translationEnabled;

  const buttons = elDisplayModeGroup.querySelectorAll<HTMLButtonElement>('button[data-mode]');
  for (const btn of buttons) {
    btn.classList.toggle('active', btn.dataset.mode === settings.displayMode);
  }
}

let updateChain: Promise<void> = Promise.resolve();

function updateSettings(patch: Partial<ExtensionSettings>): Promise<void> {
  const run = async (): Promise<void> => {
    const res = (await chrome.runtime.sendMessage({
      type: 'POPUP_UPDATE_SETTINGS',
      patch,
    } satisfies RuntimeMessage)) as { ok: boolean; settings?: ExtensionSettings };
    if (res?.settings && currentState) {
      currentState.settings = res.settings;
      renderSettings(res.settings, currentState.status);
      renderStatus(currentState.status, currentState);
    }
  };
  const next = updateChain.then(run, run);
  updateChain = next;
  return next;
}

async function init(): Promise<void> {
  const state = (await chrome.runtime.sendMessage({
    type: 'GET_ACTIVE_TAB_STATE',
  } satisfies RuntimeMessage)) as ActiveTabState;

  currentState = state;
  populateSelects(state.browserLanguage);
  renderSettings(state.settings, state.status);
  renderStatus(state.status, state);

  elToggleEnabled.addEventListener('change', () => {
    void updateSettings({ enabled: elToggleEnabled.checked });
  });

  elToggleTranslation.addEventListener('change', () => {
    void updateSettings({ translationEnabled: elToggleTranslation.checked });
  });

  elSelectTargetLang.addEventListener('change', () => {
    void updateSettings({ targetLanguage: elSelectTargetLang.value });
  });

  elSelectModel.addEventListener('change', () => {
    void updateSettings({ asrModelId: elSelectModel.value as AsrModelId });
  });

  elSelectPrecision.addEventListener('change', () => {
    void updateSettings({ asrPrecision: elSelectPrecision.value as AsrPrecisionPref });
  });

  elSelectBackend.addEventListener('change', () => {
    void updateSettings({ asrBackend: elSelectBackend.value as AsrBackendPref });
  });

  elSelectTranslationEngine.addEventListener('change', () => {
    void updateSettings({
      translationEngine: elSelectTranslationEngine.value as TranslationEnginePref,
    });
  });

  elDisplayModeGroup.addEventListener('click', (event) => {
    const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-mode]');
    if (!btn || !btn.dataset.mode) return;
    void updateSettings({ displayMode: btn.dataset.mode as SubtitleDisplayMode });
  });

  elBtnExportSrt.addEventListener('click', async () => {
    if (!currentState?.tabId) return;
    try {
      await chrome.tabs.sendMessage(currentState.tabId, {
        type: 'CONTENT_EXPORT_SRT',
      } satisfies RuntimeMessage);
    } catch {
      // Ignore if tab closed
    }
  });

  elBtnOpenOptions.addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });

  onSettingsChanged((next) => {
    if (!currentState) return;
    currentState.settings = next;
    renderSettings(next, currentState.status);
    renderStatus(currentState.status, currentState);
  });

  chrome.runtime.onMessage.addListener((msg: RuntimeMessage, sender) => {
    if (!currentState) return;

    // Follow SPA video transitions reported by the active tab's content script
    if (
      msg?.type === 'CONTENT_HEARTBEAT' &&
      typeof currentState.tabId === 'number' &&
      sender.tab?.id === currentState.tabId
    ) {
      currentState.videoKey = msg.videoKey;
      currentState.title = msg.title;
      currentState.hasNativeSubtitle = msg.hasNativeSubtitle;
      currentState.status = msg.status;
      renderSettings(currentState.settings, currentState.status);
      renderStatus(currentState.status, currentState);
      return;
    }

    if (msg?.type === 'ENGINE_STATUS_PUSH') {
      if (
        typeof currentState.tabId === 'number' &&
        msg.tabId === currentState.tabId
      ) {
        if (
          msg.videoKey &&
          currentState.videoKey &&
          msg.videoKey !== currentState.videoKey
        ) {
          return;
        }
        currentState.status = {
          ...currentState.status,
          ...msg.status,
        };
        renderSettings(currentState.settings, currentState.status);
        renderStatus(currentState.status, currentState);
      }
    }
  });
}

void init();
