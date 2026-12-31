export type AsrModelId =
  | 'onnx-community/whisper-tiny'
  | 'onnx-community/whisper-base'
  | 'onnx-community/whisper-small'
  | 'onnx-community/whisper-large-v3-turbo';

export type AsrBackendPref = 'auto' | 'webgpu' | 'wasm';
export type AsrPrecisionPref = 'auto' | 'fp16' | 'fp16-q4' | 'q4' | 'fp32-q4' | 'q8';
export type TranslationEnginePref = 'auto' | 'chrome-builtin' | 'local-nllb';
export type TranslationEngineUsed = 'chrome-builtin' | 'local-nllb' | 'none';
export type SubtitleDisplayMode = 'bilingual' | 'translated' | 'original';
export type ModelHostPref = 'hf-mirror' | 'huggingface' | 'custom' | 'local-opfs';
export type AudioCaptureMode = 'auto' | 'mse' | 'stream';

export interface SubtitleStyle {
  fontSize: number;
  bottomOffsetPx: number;
  bgOpacity: number;
}

export interface ExtensionSettings {
  enabled: boolean;
  autoStartWhenNoNativeSubtitle: boolean;
  asrModelId: AsrModelId;
  asrBackend: AsrBackendPref;
  asrPrecision: AsrPrecisionPref;
  sourceLanguage: string; // 'auto' or canonical BCP-47
  translationEnabled: boolean;
  targetLanguage: string; // 'auto' (browser UI language) or canonical BCP-47
  translationEngine: TranslationEnginePref;
  displayMode: SubtitleDisplayMode;
  modelHost: ModelHostPref;
  customModelHostUrl: string;
  audioCaptureMode: AudioCaptureMode;
  subtitleStyle: SubtitleStyle;
}

export interface SubtitleCue {
  id: string;
  videoKey: string;
  startTime: number;
  endTime: number;
  originalText: string;
  detectedLang: string;
  translatedText?: string;
  targetLang?: string;
  translationEngine?: TranslationEngineUsed;
  createdAt: number;
}

export type EnginePhase =
  | 'idle'
  | 'downloading'
  | 'loading'
  | 'running'
  | 'paused'
  | 'error';

export interface EngineStatus {
  phase: EnginePhase;
  backend?: 'webgpu' | 'wasm';
  asrDtypeLabel?: string;
  asrModelId?: AsrModelId;
  downloadKind?: 'asr' | 'translation';
  downloadProgress?: number; // 0..100
  downloadFile?: string;
  translationDownloadProgress?: number; // 0..100 background NLLB download without clobbering running ASR phase
  translationDownloadFile?: string;
  detectedLanguage?: string;
  effectiveTargetLanguage?: string;
  translationEngine?: TranslationEngineUsed;
  translationDownloadNeeded?: {
    sourceLang: string;
    targetLang: string;
  } | null;
  translationPackDownloading?: boolean;
  translationPackProgress?: number; // 0..100
  audioMode?: 'mse' | 'stream' | 'none';
  bufferedUntilSec?: number;
  errorMessage?: string;
}

export interface ModelCacheEntry {
  modelId: string;
  cached: boolean;
  fileCount: number;
  totalBytes: number;
  source: 'browser-cache' | 'opfs' | 'none';
}

export interface ModelCatalogItem {
  id: AsrModelId;
  label: string;
  approxSizeMb: number;
  description: string;
  recommendedBackend: 'webgpu' | 'wasm';
}

export const ASR_MODEL_CATALOG: readonly ModelCatalogItem[] = [
  {
    id: 'onnx-community/whisper-tiny',
    label: 'Whisper Tiny (轻量极速)',
    approxSizeMb: 75,
    description: '体积最小，纯 CPU/WASM 也能流畅运行，适合快速尝鲜。',
    recommendedBackend: 'wasm',
  },
  {
    id: 'onnx-community/whisper-base',
    label: 'Whisper Base (推荐平衡)',
    approxSizeMb: 140,
    description: '速度与多语种准确度均衡，推荐作为默认本地模型。',
    recommendedBackend: 'webgpu',
  },
  {
    id: 'onnx-community/whisper-small',
    label: 'Whisper Small (高精度)',
    approxSizeMb: 260,
    description: '中/英/日/韩识别质量显著更高，建议开启 WebGPU。',
    recommendedBackend: 'webgpu',
  },
  {
    id: 'onnx-community/whisper-large-v3-turbo',
    label: 'Whisper Large V3 Turbo (旗舰)',
    approxSizeMb: 1530,
    description: '最高识别精度；WebGPU 自动模式使用 FP16+Q4 (约 1.5 GB)，切换 Q4 精度可降至约 725 MB。',
    recommendedBackend: 'webgpu',
  },
] as const;

export const NLLB_TRANSLATION_MODEL_ID = 'Xenova/nllb-200-distilled-600M';

// Window bridge protocol between content-main (MAIN world) and content-ui (ISOLATED world)
export const BILI_AUTOSUB_BRIDGE_SOURCE = 'bili-autosub-bridge';

export type MainToContentMessage =
  | {
      source: typeof BILI_AUTOSUB_BRIDGE_SOURCE;
      direction: 'main-to-content';
      type: 'MSE_READY';
      hasAudioBuffer: boolean;
      mimeType?: string;
    }
  | {
      source: typeof BILI_AUTOSUB_BRIDGE_SOURCE;
      direction: 'main-to-content';
      type: 'MSE_AUDIO_SEGMENT';
      segmentId: string;
      mimeType: string;
      fmp4Buffer: ArrayBuffer;
      startTimeSec: number;
      durationSec: number;
      timescale: number;
      isInit?: boolean;
    }
  | {
      source: typeof BILI_AUTOSUB_BRIDGE_SOURCE;
      direction: 'main-to-content';
      type: 'URL_CHANGED';
      href: string;
    }
  | {
      source: typeof BILI_AUTOSUB_BRIDGE_SOURCE;
      direction: 'main-to-content';
      type: 'PAGE_TRANSLATOR_RESULT';
      requestId: string;
      ok: boolean;
      availability?: 'available' | 'downloadable' | 'downloading' | 'unavailable';
      translatedText?: string;
      detectedLanguage?: string;
      progress?: number;
      error?: string;
    };

export type ContentToMainMessage =
  | {
      source: typeof BILI_AUTOSUB_BRIDGE_SOURCE;
      direction: 'content-to-main';
      type: 'SET_CAPTURE_ACTIVE';
      active: boolean;
      flushBuffered?: boolean;
      minStartTimeSec?: number;
    }
  | {
      source: typeof BILI_AUTOSUB_BRIDGE_SOURCE;
      direction: 'content-to-main';
      type: 'RESET_CAPTURE_BUFFERS';
    }
  | {
      source: typeof BILI_AUTOSUB_BRIDGE_SOURCE;
      direction: 'content-to-main';
      type: 'PAGE_TRANSLATOR_CHECK';
      requestId: string;
      sourceLang: string;
      targetLang: string;
    }
  | {
      source: typeof BILI_AUTOSUB_BRIDGE_SOURCE;
      direction: 'content-to-main';
      type: 'PAGE_TRANSLATOR_PREPARE';
      requestId: string;
      sourceLang: string;
      targetLang: string;
    }
  | {
      source: typeof BILI_AUTOSUB_BRIDGE_SOURCE;
      direction: 'content-to-main';
      type: 'PAGE_TRANSLATOR_RUN';
      requestId: string;
      sourceLang: string;
      targetLang: string;
      text: string;
    }
  | {
      source: typeof BILI_AUTOSUB_BRIDGE_SOURCE;
      direction: 'content-to-main';
      type: 'PAGE_LANG_DETECT';
      requestId: string;
      text: string;
    };

// Runtime messages across Content Script <-> Background Service Worker <-> Offscreen <-> Popup/Options
export type RuntimeMessage =
  | {
      type: 'ENSURE_OFFSCREEN';
    }
  | {
      type: 'GET_BROWSER_LANGUAGE';
    }
  | {
      type: 'CONTENT_HEARTBEAT';
      videoKey: string;
      title: string;
      hasNativeSubtitle: boolean;
      status: EngineStatus;
    }
  | {
      type: 'TRANSCRIBE_FMP4';
      target: 'offscreen';
      jobId: string;
      segmentKey?: string;
      tabId?: number;
      videoKey: string;
      mimeType: string;
      fmp4Base64: string;
      startTimeSec: number;
      durationSec: number;
      playheadSec?: number;
      settings: ExtensionSettings;
      browserLanguage: string;
    }
  | {
      type: 'TRANSCRIBE_PCM16';
      target: 'offscreen';
      jobId: string;
      tabId?: number;
      videoKey: string;
      pcm16Base64: string;
      sampleRate: number;
      startTimeSec: number;
      durationSec: number;
      settings: ExtensionSettings;
      browserLanguage: string;
    }
  | {
      type: 'TRANSLATE_CUES';
      target: 'offscreen';
      jobId: string;
      tabId?: number;
      videoKey: string;
      cues: Array<{ id: string; text: string; sourceLang: string }>;
      targetLang: string;
      settings: ExtensionSettings;
    }
  | {
      type: 'CANCEL_VIDEO_JOBS';
      target: 'offscreen';
      tabId?: number;
      videoKey?: string;
    }
  | {
      type: 'CANCEL_TRANSLATION_JOBS';
      target: 'offscreen';
      tabId?: number;
      videoKey?: string;
      abortNllbDownload?: boolean;
    }
  | {
      type: 'SEEK_VIDEO_JOBS';
      target: 'offscreen';
      tabId?: number;
      videoKey: string;
      currentTimeSec: number;
    }
  | {
      type: 'UPDATE_PLAYHEAD';
      target: 'offscreen';
      tabId?: number;
      videoKey: string;
      currentTimeSec: number;
    }
  | {
      type: 'PRELOAD_MODEL';
      target: 'offscreen';
      modelId: AsrModelId;
      settings: ExtensionSettings;
    }
  | {
      type: 'PRELOAD_TRANSLATOR_MODEL';
      target: 'offscreen';
      settings: ExtensionSettings;
    }
  | {
      type: 'CHROME_TRANSLATION_PACK_READY';
      target: 'offscreen';
      sourceLang: string;
      targetLang: string;
    }
  | {
      type: 'GET_MODEL_CACHE_STATUS';
      target: 'offscreen';
    }
  | {
      type: 'CLEAR_MODEL_CACHE';
      target: 'offscreen';
      modelId?: string;
    }
  | {
      type: 'ENGINE_STATUS_PUSH';
      tabId?: number;
      videoKey?: string;
      status: EngineStatus;
    }
  | {
      type: 'AUDIO_DECODE_FAILED_PUSH';
      tabId?: number;
      videoKey: string;
      mimeType?: string;
      error: string;
    }
  | {
      type: 'MSE_JOB_SETTLED_PUSH';
      tabId?: number;
      videoKey: string;
      jobId: string;
      segmentKey?: string;
      startTimeSec: number;
      durationSec: number;
      outcome: 'done' | 'skipped' | 'cancelled' | 'failed';
      asrDurationMs?: number;
    }
  | {
      type: 'CUES_READY_PUSH';
      tabId?: number;
      videoKey: string;
      cues: SubtitleCue[];
      detectedLanguage: string;
      bufferedUntilSec?: number;
      audioMode?: 'mse' | 'stream';
    }
  | {
      type: 'TRANSLATED_CUES_PUSH';
      tabId?: number;
      videoKey: string;
      translations: Array<{
        id: string;
        translatedText: string;
        targetLang: string;
        engine: TranslationEngineUsed;
      }>;
    }
  | {
      type: 'OFFSCREEN_REQUEST_PAGE_TRANSLATE';
      tabId: number;
      requestId: string;
      sourceLang: string;
      targetLang: string;
      text: string;
    }
  | {
      type: 'CONTENT_TRANSLATE_ON_PAGE';
      requestId: string;
      sourceLang: string;
      targetLang: string;
      text: string;
    }
  | {
      type: 'GET_ACTIVE_TAB_STATE';
    }
  | {
      type: 'POPUP_UPDATE_SETTINGS';
      patch: Partial<ExtensionSettings>;
    }
  | {
      type: 'CONTENT_EXPORT_SRT';
    }
  | {
      type: 'OPEN_OPTIONS_PAGE';
    }
  | {
      type: 'CONTENT_GET_STATE';
    };

export interface ActiveTabState {
  isBilibiliVideo: boolean;
  tabId?: number;
  title?: string;
  videoKey?: string;
  hasNativeSubtitle?: boolean;
  browserLanguage: string;
  status: EngineStatus;
  settings: ExtensionSettings;
}
