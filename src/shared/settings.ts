import type { ExtensionSettings } from './types';

export const SETTINGS_STORAGE_KEY = 'bili_autosub_settings_v1';

export const DEFAULT_SETTINGS: ExtensionSettings = {
  enabled: false,
  autoStartWhenNoNativeSubtitle: false,
  asrModelId: 'onnx-community/whisper-base',
  asrBackend: 'auto',
  asrPrecision: 'auto',
  sourceLanguage: 'auto',
  translationEnabled: true,
  targetLanguage: 'auto',
  translationEngine: 'auto',
  displayMode: 'bilingual',
  modelHost: 'hf-mirror',
  customModelHostUrl: '',
  audioCaptureMode: 'auto',
  subtitleStyle: {
    fontSize: 22,
    bottomOffsetPx: 54,
    bgOpacity: 0.72,
  },
};

export function mergeSettings(
  partial?: Partial<ExtensionSettings> | null
): ExtensionSettings {
  if (!partial) {
    return {
      ...DEFAULT_SETTINGS,
      subtitleStyle: { ...DEFAULT_SETTINGS.subtitleStyle },
    };
  }
  return {
    ...DEFAULT_SETTINGS,
    ...partial,
    subtitleStyle: {
      ...DEFAULT_SETTINGS.subtitleStyle,
      ...(partial.subtitleStyle ?? {}),
    },
  };
}

export async function loadSettings(): Promise<ExtensionSettings> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    return mergeSettings();
  }
  const stored = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
  return mergeSettings(stored[SETTINGS_STORAGE_KEY] as Partial<ExtensionSettings> | undefined);
}

let saveSettingsQueue: Promise<ExtensionSettings> = Promise.resolve(mergeSettings());

export function saveSettings(
  patch: Partial<ExtensionSettings>
): Promise<ExtensionSettings> {
  const run = async (): Promise<ExtensionSettings> => {
    const current = await loadSettings();
    const next = mergeSettings({
      ...current,
      ...patch,
      subtitleStyle: {
        ...current.subtitleStyle,
        ...(patch.subtitleStyle ?? {}),
      },
    });

    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: next });
    }
    return next;
  };

  const nextPromise = saveSettingsQueue.then(run, run);
  saveSettingsQueue = nextPromise;
  return nextPromise;
}

export function onSettingsChanged(
  callback: (settings: ExtensionSettings) => void
): () => void {
  if (typeof chrome === 'undefined' || !chrome.storage?.onChanged) {
    return () => {};
  }
  const listener = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string
  ) => {
    if (areaName !== 'local') return;
    const change = changes[SETTINGS_STORAGE_KEY];
    if (change?.newValue) {
      callback(mergeSettings(change.newValue as Partial<ExtensionSettings>));
    }
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}

export function resolveModelHostUrls(settings: ExtensionSettings): string[] {
  const normalizeHost = (url: string): string => {
    const trimmed = url.trim();
    if (!trimmed) return '';
    return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
  };

  if (settings.modelHost === 'local-opfs') {
    return [];
  }

  if (settings.modelHost === 'custom') {
    const custom = normalizeHost(settings.customModelHostUrl);
    if (custom) {
      return [custom, 'https://hf-mirror.com/', 'https://huggingface.co/'];
    }
  }

  if (settings.modelHost === 'huggingface') {
    return ['https://huggingface.co/', 'https://hf-mirror.com/'];
  }

  // Default: hf-mirror first with automatic fallback to huggingface.co
  return ['https://hf-mirror.com/', 'https://huggingface.co/'];
}
