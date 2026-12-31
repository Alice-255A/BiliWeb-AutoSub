import type {
  AsrBackendPref,
  AsrModelId,
  AsrPrecisionPref,
  TranslationEnginePref,
} from './types';

export type AsrSingleDtype = 'fp32' | 'fp16' | 'q4' | 'q8';

export type AsrModelDtype =
  | AsrSingleDtype
  | {
      encoder_model: AsrSingleDtype;
      decoder_model_merged: AsrSingleDtype;
    };

export interface AsrDtypeCandidate {
  dtype: AsrModelDtype;
  label: string;
}

export interface SelectOptionMeta<T extends string> {
  value: T;
  label: string;
  shortLabel: string;
}

export const LARGE_V3_TURBO_MODEL_ID: AsrModelId =
  'onnx-community/whisper-large-v3-turbo';

/**
 * onnx-community/whisper-large-v3-turbo fp32 encoder_model.onnx_data is ~2.43 GB,
 * which exceeds Chrome WebGPU's 2048 MB maxBufferSize limit.
 */
export const LARGE_V3_TURBO_FP32_ENCODER_BYTES = 2_550_000_000;

export const ASR_PRECISION_OPTIONS: ReadonlyArray<SelectOptionMeta<AsrPrecisionPref>> = [
  {
    value: 'auto',
    label: '自动推荐 (大模型用 FP16+Q4，中小模型用 FP32+Q4)',
    shortLabel: '自动推荐',
  },
  {
    value: 'fp16-q4',
    label: 'FP16 + Q4 混合 (编码器 FP16 + 解码器 Q4，大模型推荐)',
    shortLabel: 'FP16+Q4 (推荐)',
  },
  {
    value: 'fp16',
    label: '全 FP16 半精度 (最高精度与速度，需显卡支持 FP16)',
    shortLabel: '全 FP16 (高精度)',
  },
  {
    value: 'q4',
    label: '全 Q4 量化 (最低显存占用与最快下载)',
    shortLabel: '全 Q4 (省显存)',
  },
  {
    value: 'fp32-q4',
    label: 'FP32 + Q4 混合 (编码器 FP32，仅适合 Small 及以下)',
    shortLabel: 'FP32+Q4',
  },
  {
    value: 'q8',
    label: '全 Q8 量化 (通用 8-bit，自动模式优先使用 CPU/WASM 避免 GPU 回退慢算子)',
    shortLabel: '全 Q8 (CPU/WASM 优先)',
  },
];

export const ASR_BACKEND_OPTIONS: ReadonlyArray<SelectOptionMeta<AsrBackendPref>> = [
  {
    value: 'auto',
    label: '自动 (优先 WebGPU，不支持时回退 WASM)',
    shortLabel: '自动 (优先 GPU)',
  },
  {
    value: 'webgpu',
    label: '优先 WebGPU (显卡加速)',
    shortLabel: 'WebGPU 显卡',
  },
  {
    value: 'wasm',
    label: '仅 CPU (WebAssembly)',
    shortLabel: '仅 CPU (WASM)',
  },
];

export const TRANSLATION_ENGINE_OPTIONS: ReadonlyArray<
  SelectOptionMeta<TranslationEnginePref>
> = [
  {
    value: 'auto',
    label: '自动 (优先 Chrome 内置离线翻译，回退本地 NLLB-200)',
    shortLabel: '自动 (优先内置)',
  },
  {
    value: 'chrome-builtin',
    label: '仅 Chrome 内置离线翻译 API',
    shortLabel: 'Chrome 内置',
  },
  {
    value: 'local-nllb',
    label: '仅本地 NLLB-200 ONNX 模型',
    shortLabel: '本地 NLLB-200',
  },
];

const CANDIDATE_FP16: AsrDtypeCandidate = {
  dtype: 'fp16',
  label: 'FP16',
};

const CANDIDATE_FP16_Q4: AsrDtypeCandidate = {
  dtype: { encoder_model: 'fp16', decoder_model_merged: 'q4' },
  label: 'FP16+Q4',
};

const CANDIDATE_FP32_Q4: AsrDtypeCandidate = {
  dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' },
  label: 'FP32+Q4',
};

const CANDIDATE_Q4: AsrDtypeCandidate = {
  dtype: 'q4',
  label: 'Q4',
};

const CANDIDATE_Q8: AsrDtypeCandidate = {
  dtype: 'q8',
  label: 'Q8',
};

function pushUnique(list: AsrDtypeCandidate[], item: AsrDtypeCandidate): void {
  if (!list.some((existing) => existing.label === item.label)) {
    list.push(item);
  }
}

export interface ResolveAsrDtypePlanParams {
  modelId: AsrModelId;
  device: 'webgpu' | 'wasm';
  precision: AsrPrecisionPref;
  hasF16: boolean;
  maxBufferSize?: number;
  includeOpfsFallback?: boolean;
}

/**
 * Computes an ordered fallback list of ONNX dtype configurations for the given
 * Whisper model, execution backend, user precision preference, and GPU limits.
 */
export function resolveAsrDtypePlan(
  params: ResolveAsrDtypePlanParams
): AsrDtypeCandidate[] {
  const {
    modelId,
    device,
    precision,
    hasF16,
    maxBufferSize,
    includeOpfsFallback = false,
  } = params;
  const isLargeTurbo = modelId === LARGE_V3_TURBO_MODEL_ID;
  const plan: AsrDtypeCandidate[] = [];

  if (device === 'wasm') {
    if (precision === 'q4') {
      pushUnique(plan, CANDIDATE_Q4);
      pushUnique(plan, CANDIDATE_Q8);
    } else if (precision === 'fp32-q4' && !isLargeTurbo) {
      pushUnique(plan, CANDIDATE_FP32_Q4);
      pushUnique(plan, CANDIDATE_Q8);
    } else if (precision === 'fp32-q4' && isLargeTurbo) {
      // 2.43 GB fp32 encoder exceeds 32-bit WASM linear memory
      pushUnique(plan, CANDIDATE_Q8);
      pushUnique(plan, CANDIDATE_Q4);
    } else {
      pushUnique(plan, CANDIDATE_Q8);
      if (includeOpfsFallback) {
        pushUnique(plan, CANDIDATE_Q4);
      }
    }
    return plan;
  }

  // WebGPU backend
  const fp32ExceedsWebGpuBuffer =
    isLargeTurbo &&
    typeof maxBufferSize === 'number' &&
    maxBufferSize > 0 &&
    maxBufferSize < LARGE_V3_TURBO_FP32_ENCODER_BYTES;

  switch (precision) {
    case 'auto': {
      if (isLargeTurbo) {
        if (hasF16) {
          pushUnique(plan, CANDIDATE_FP16_Q4);
        }
        pushUnique(plan, CANDIDATE_Q4);
      } else {
        pushUnique(plan, CANDIDATE_FP32_Q4);
        pushUnique(plan, CANDIDATE_Q4);
      }
      break;
    }

    case 'fp16': {
      if (hasF16) {
        pushUnique(plan, CANDIDATE_FP16);
        pushUnique(plan, CANDIDATE_FP16_Q4);
        pushUnique(plan, CANDIDATE_Q4);
      } else {
        pushUnique(plan, CANDIDATE_Q4);
        pushUnique(plan, CANDIDATE_Q8);
      }
      break;
    }

    case 'fp16-q4': {
      if (hasF16) {
        pushUnique(plan, CANDIDATE_FP16_Q4);
        pushUnique(plan, CANDIDATE_Q4);
      } else {
        pushUnique(plan, CANDIDATE_Q4);
        pushUnique(plan, CANDIDATE_Q8);
      }
      break;
    }

    case 'q4': {
      pushUnique(plan, CANDIDATE_Q4);
      break;
    }

    case 'fp32-q4': {
      if (!fp32ExceedsWebGpuBuffer) {
        pushUnique(plan, CANDIDATE_FP32_Q4);
      }
      if (hasF16) {
        pushUnique(plan, CANDIDATE_FP16_Q4);
      }
      pushUnique(plan, CANDIDATE_Q4);
      break;
    }

    case 'q8': {
      pushUnique(plan, CANDIDATE_Q8);
      break;
    }
  }

  if (includeOpfsFallback) {
    pushUnique(plan, CANDIDATE_Q8);
    pushUnique(plan, CANDIDATE_Q4);
  }

  return plan;
}
