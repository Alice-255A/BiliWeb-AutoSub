import { afterEach, describe, expect, it } from 'vitest';
import {
  ASR_BACKEND_OPTIONS,
  ASR_PRECISION_OPTIONS,
  LARGE_V3_TURBO_MODEL_ID,
  TRANSLATION_ENGINE_OPTIONS,
  resolveAsrDtypePlan,
} from '../src/shared/asr-precision';
import {
  DEFAULT_SETTINGS,
  SETTINGS_STORAGE_KEY,
  mergeSettings,
  saveSettings,
} from '../src/shared/settings';

const TWO_GB = 2048 * 1024 * 1024;
const FOUR_GB = 4096 * 1024 * 1024;

describe('resolveAsrDtypePlan', () => {
  it('auto-selects FP16+Q4 -> Q4 for whisper-large-v3-turbo on WebGPU with shader-f16', () => {
    const plan = resolveAsrDtypePlan({
      modelId: LARGE_V3_TURBO_MODEL_ID,
      device: 'webgpu',
      precision: 'auto',
      hasF16: true,
      maxBufferSize: TWO_GB,
    });

    expect(plan).toEqual([
      {
        dtype: { encoder_model: 'fp16', decoder_model_merged: 'q4' },
        label: 'FP16+Q4',
      },
      { dtype: 'q4', label: 'Q4' },
    ]);
  });

  it('auto-selects Q4 for whisper-large-v3-turbo on WebGPU without shader-f16', () => {
    const plan = resolveAsrDtypePlan({
      modelId: LARGE_V3_TURBO_MODEL_ID,
      device: 'webgpu',
      precision: 'auto',
      hasF16: false,
      maxBufferSize: TWO_GB,
    });

    expect(plan).toEqual([{ dtype: 'q4', label: 'Q4' }]);
  });

  it('auto-selects FP32+Q4 -> Q4 for small/base/tiny models on WebGPU', () => {
    for (const modelId of [
      'onnx-community/whisper-tiny',
      'onnx-community/whisper-base',
      'onnx-community/whisper-small',
    ] as const) {
      const plan = resolveAsrDtypePlan({
        modelId,
        device: 'webgpu',
        precision: 'auto',
        hasF16: true,
        maxBufferSize: TWO_GB,
      });

      expect(plan).toEqual([
        {
          dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' },
          label: 'FP32+Q4',
        },
        { dtype: 'q4', label: 'Q4' },
      ]);
    }
  });

  it('honors explicit fp16, fp16-q4, q4, and q8 preferences on WebGPU', () => {
    expect(
      resolveAsrDtypePlan({
        modelId: LARGE_V3_TURBO_MODEL_ID,
        device: 'webgpu',
        precision: 'fp16',
        hasF16: true,
        maxBufferSize: TWO_GB,
      }).map((c) => c.label)
    ).toEqual(['FP16', 'FP16+Q4', 'Q4']);

    // Without shader-f16, fp16 & fp16-q4 gracefully fall back to Q4 -> Q8
    expect(
      resolveAsrDtypePlan({
        modelId: 'onnx-community/whisper-small',
        device: 'webgpu',
        precision: 'fp16',
        hasF16: false,
        maxBufferSize: TWO_GB,
      }).map((c) => c.label)
    ).toEqual(['Q4', 'Q8']);

    expect(
      resolveAsrDtypePlan({
        modelId: LARGE_V3_TURBO_MODEL_ID,
        device: 'webgpu',
        precision: 'fp16-q4',
        hasF16: true,
        maxBufferSize: TWO_GB,
      }).map((c) => c.label)
    ).toEqual(['FP16+Q4', 'Q4']);

    expect(
      resolveAsrDtypePlan({
        modelId: LARGE_V3_TURBO_MODEL_ID,
        device: 'webgpu',
        precision: 'q4',
        hasF16: true,
        maxBufferSize: TWO_GB,
      })
    ).toEqual([{ dtype: 'q4', label: 'Q4' }]);

    expect(
      resolveAsrDtypePlan({
        modelId: 'onnx-community/whisper-base',
        device: 'webgpu',
        precision: 'q8',
        hasF16: true,
        maxBufferSize: TWO_GB,
      })
    ).toEqual([{ dtype: 'q8', label: 'Q8' }]);
  });

  it('guards whisper-large-v3-turbo fp32-q4 against 2048 MB WebGPU maxBufferSize limit', () => {
    const guarded = resolveAsrDtypePlan({
      modelId: LARGE_V3_TURBO_MODEL_ID,
      device: 'webgpu',
      precision: 'fp32-q4',
      hasF16: true,
      maxBufferSize: TWO_GB,
    });
    expect(guarded.map((c) => c.label)).toEqual(['FP16+Q4', 'Q4']);

    const largeBuffer = resolveAsrDtypePlan({
      modelId: LARGE_V3_TURBO_MODEL_ID,
      device: 'webgpu',
      precision: 'fp32-q4',
      hasF16: true,
      maxBufferSize: FOUR_GB,
    });
    expect(largeBuffer.map((c) => c.label)).toEqual(['FP32+Q4', 'FP16+Q4', 'Q4']);
  });

  it('resolves safe WASM plans across precisions and model sizes', () => {
    expect(
      resolveAsrDtypePlan({
        modelId: 'onnx-community/whisper-base',
        device: 'wasm',
        precision: 'auto',
        hasF16: true,
      }).map((c) => c.label)
    ).toEqual(['Q8']);

    expect(
      resolveAsrDtypePlan({
        modelId: LARGE_V3_TURBO_MODEL_ID,
        device: 'wasm',
        precision: 'q4',
        hasF16: true,
      }).map((c) => c.label)
    ).toEqual(['Q4', 'Q8']);

    expect(
      resolveAsrDtypePlan({
        modelId: 'onnx-community/whisper-small',
        device: 'wasm',
        precision: 'fp32-q4',
        hasF16: false,
      }).map((c) => c.label)
    ).toEqual(['FP32+Q4', 'Q8']);

    expect(
      resolveAsrDtypePlan({
        modelId: LARGE_V3_TURBO_MODEL_ID,
        device: 'wasm',
        precision: 'fp32-q4',
        hasF16: false,
      }).map((c) => c.label)
    ).toEqual(['Q8', 'Q4']);
  });

  it('appends deduplicated Q8/Q4 fallbacks for local OPFS mode', () => {
    const plan = resolveAsrDtypePlan({
      modelId: 'onnx-community/whisper-small',
      device: 'webgpu',
      precision: 'fp16',
      hasF16: true,
      includeOpfsFallback: true,
    });
    expect(plan.map((c) => c.label)).toEqual(['FP16', 'FP16+Q4', 'Q4', 'Q8']);
  });

  it('provides complete UI option metadata and settings default', () => {
    expect(DEFAULT_SETTINGS.asrPrecision).toBe('auto');
    expect(mergeSettings({ asrPrecision: 'fp16-q4' }).asrPrecision).toBe('fp16-q4');
    expect(mergeSettings({}).asrPrecision).toBe('auto');
    expect(ASR_PRECISION_OPTIONS.map((o) => o.value)).toEqual([
      'auto',
      'fp16-q4',
      'fp16',
      'q4',
      'fp32-q4',
      'q8',
    ]);
    expect(ASR_BACKEND_OPTIONS.map((o) => o.value)).toEqual(['auto', 'webgpu', 'wasm']);
    expect(TRANSLATION_ENGINE_OPTIONS.map((o) => o.value)).toEqual([
      'auto',
      'chrome-builtin',
      'local-nllb',
    ]);
  });

  it('serializes concurrent saveSettings() patches without losing updates', async () => {
    const store: Record<string, unknown> = {
      [SETTINGS_STORAGE_KEY]: mergeSettings({}),
    };
    const origChrome = (globalThis as { chrome?: unknown }).chrome;
    (globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          async get(key: string) {
            await new Promise((r) => setTimeout(r, 5));
            return { [key]: store[key] };
          },
          async set(items: Record<string, unknown>) {
            await new Promise((r) => setTimeout(r, 5));
            Object.assign(store, items);
          },
        },
      },
    };

    try {
      await Promise.all([
        saveSettings({ asrPrecision: 'q4' }),
        saveSettings({ asrBackend: 'webgpu' }),
        saveSettings({ translationEngine: 'local-nllb' }),
      ]);
      const finalSettings = store[SETTINGS_STORAGE_KEY] as ReturnType<typeof mergeSettings>;
      expect(finalSettings.asrPrecision).toBe('q4');
      expect(finalSettings.asrBackend).toBe('webgpu');
      expect(finalSettings.translationEngine).toBe('local-nllb');
    } finally {
      (globalThis as { chrome?: unknown }).chrome = origChrome;
    }
  });
});
