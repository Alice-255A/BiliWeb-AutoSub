import {
  AutoProcessor,
  LogitsProcessor,
  LogitsProcessorList,
  WhisperForConditionalGeneration,
  env,
  type PretrainedModelOptions,
  type ProgressInfo,
  type Tensor,
  type WhisperTokenizer,
} from '@huggingface/transformers';
import { cleanRecognizedText, isLikelyHallucination } from '@/audio/resampler-vad';
import { resolveAsrDtypePlan } from '@/shared/asr-precision';
import {
  getLanguageEntry,
  normalizeLanguageCode,
  stabilizeDetectedLanguage,
  toWhisperLanguageName,
} from '@/shared/languages';
import { readLocalModelFile } from '@/shared/opfs-models';
import { resolveModelHostUrls } from '@/shared/settings';
import type { AsrModelId, ExtensionSettings } from '@/shared/types';

export interface AsrSpeechChunkInput {
  startTimeSec: number;
  endTimeSec: number;
  audio: Float32Array;
}

export interface AsrRecognizedCue {
  startTime: number;
  endTime: number;
  text: string;
  detectedLang: string;
}

export type AsrWorkerRequest =
  | {
      type: 'INIT';
      requestId: string;
      ortBaseUrl: string;
    }
  | {
      type: 'LOAD_MODEL';
      requestId: string;
      modelId: AsrModelId;
      settings: ExtensionSettings;
      ortBaseUrl?: string;
    }
  | {
      type: 'TRANSCRIBE';
      requestId: string;
      videoKey: string;
      chunks: AsrSpeechChunkInput[];
      settings: ExtensionSettings;
      ortBaseUrl?: string;
    }
  | {
      type: 'RESET_VIDEO';
      requestId?: string;
      videoKey?: string;
    }
  | {
      type: 'UNLOAD';
      requestId?: string;
    };

export type AsrWorkerResponse =
  | {
      type: 'PROGRESS';
      requestId?: string;
      modelId: string;
      file?: string;
      progress: number;
      status: string;
    }
  | {
      type: 'RESULT';
      requestId: string;
      ok: true;
      backend?: 'webgpu' | 'wasm';
      dtypeLabel?: string;
      modelId?: AsrModelId;
      cues?: AsrRecognizedCue[];
      detectedLanguage?: string;
      inferenceMs?: number;
    }
  | {
      type: 'RESULT';
      requestId: string;
      ok: false;
      error: string;
    };

interface WhisperGenConfigLike {
  is_multilingual?: boolean;
  decoder_start_token_id?: number;
  lang_to_id?: Record<string, number> | null;
  task_to_id?: Record<string, number> | null;
  no_timestamps_token_id?: number;
}

interface DecodedAsrChunk {
  language: string | null;
  timestamp: Array<number | null>;
  text: string;
}

type OpfsCustomCache = NonNullable<typeof env.customCache>;

const SAMPLE_RATE = 16000;
const MAX_WHISPER_WINDOW_SEC = 29;
const MAX_WHISPER_WINDOW_SAMPLES = SAMPLE_RATE * MAX_WHISPER_WINDOW_SEC;
const OPFS_LOCAL_PREFIX = 'opfs-local/';
const ORIGINAL_FETCH = globalThis.fetch.bind(globalThis);
const FETCH_HEADER_TIMEOUT_MS = 15000;

function createHeaderTimeoutFetch(timeoutMs = FETCH_HEADER_TIMEOUT_MS): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const controller = new AbortController();
    const externalSignal = init?.signal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);

    try {
      const response = await ORIGINAL_FETCH(input, {
        ...init,
        signal: controller.signal,
      });
      // Headers received — clear timeout so large ONNX body streaming never gets aborted
      clearTimeout(timer);
      return response;
    } catch (err) {
      clearTimeout(timer);
      throw err;
    } finally {
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  };
}

const TIMED_FETCH = createHeaderTimeoutFetch();

let savedOrtBaseUrl = '';
let loadedModelId: AsrModelId | null = null;
let loadedBackend: 'webgpu' | 'wasm' | null = null;
let loadedDtypeLabel: string | null = null;
let loadedHostMode: string | null = null;
let loadedProcessor: Awaited<ReturnType<typeof AutoProcessor.from_pretrained>> | null = null;
let loadedModel: WhisperForConditionalGeneration | null = null;
let activeLoadPromise: Promise<void> | null = null;

// Rolling language stabilization history keyed by videoKey
const videoLangHistories = new Map<string, string[]>();

/**
 * Masks every logit except valid Whisper language tokens so a single-step
 * `generate()` call starting from `[<|startoftranscript|>]` deterministically
 * returns the highest-probability language token `<|xx|>`.
 */
class LanguageOnlyLogitsProcessor extends LogitsProcessor {
  private readonly allowedTokenIds: Set<number>;

  constructor(allowedTokenIds: Set<number>) {
    super();
    this.allowedTokenIds = allowedTokenIds;
  }

  override _call(_inputIds: bigint[][], logits: Tensor): Tensor {
    const data = logits.data as Float32Array;
    const vocabSize = logits.dims[logits.dims.length - 1] ?? data.length;
    const batchSize = Math.floor(data.length / vocabSize);
    for (let b = 0; b < batchSize; b++) {
      const base = b * vocabSize;
      for (let tokenId = 0; tokenId < vocabSize; tokenId++) {
        if (!this.allowedTokenIds.has(tokenId)) {
          data[base + tokenId] = -Infinity;
        }
      }
    }
    return logits;
  }
}

function guessContentType(relPath: string): string {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8';
  if (lower.endsWith('.txt')) return 'text/plain; charset=utf-8';
  if (lower.endsWith('.onnx') || lower.endsWith('.onnx_data')) {
    return 'application/octet-stream';
  }
  return 'application/octet-stream';
}

function stripUrlQueryAndHash(raw: string): string {
  const qIdx = raw.indexOf('?');
  const hIdx = raw.indexOf('#');
  let end = raw.length;
  if (qIdx >= 0 && qIdx < end) end = qIdx;
  if (hIdx >= 0 && hIdx < end) end = hIdx;
  return raw.slice(0, end);
}

function parseOpfsModelAndRelPath(
  cacheKey: string,
  expectedModelId: string
): { modelId: string; relPath: string } | null {
  const cleaned = stripUrlQueryAndHash(cacheKey).replace(/\\/g, '/');

  // Pattern 1: Remote hub URL `https://host/<org>/<repo>/resolve/<rev>/<relPath>`
  const resolveMatch = cleaned.match(/^https?:\/\/[^/]+\/(.+?)\/resolve\/[^/]+\/(.+)$/);
  if (resolveMatch) {
    return {
      modelId: decodeURIComponent(resolveMatch[1]),
      relPath: decodeURIComponent(resolveMatch[2]),
    };
  }

  // Pattern 2: Local model path `opfs-local/<modelId>/<relPath>`
  const normalizedLocal = cleaned.replace(/^\/+/, '');
  const withoutPrefix = normalizedLocal.startsWith(OPFS_LOCAL_PREFIX)
    ? normalizedLocal.slice(OPFS_LOCAL_PREFIX.length)
    : normalizedLocal;

  if (withoutPrefix.startsWith(`${expectedModelId}/`)) {
    return {
      modelId: expectedModelId,
      relPath: withoutPrefix.slice(expectedModelId.length + 1),
    };
  }

  const parts = withoutPrefix.split('/').filter(Boolean);
  if (parts.length >= 3) {
    return {
      modelId: `${parts[0]}/${parts[1]}`,
      relPath: parts.slice(2).join('/'),
    };
  }

  return null;
}

function createOpfsCustomCache(expectedModelId: string): OpfsCustomCache {
  return {
    async match(request: string): Promise<Response | undefined> {
      const parsed = parseOpfsModelAndRelPath(request, expectedModelId);
      if (!parsed || !parsed.relPath) return undefined;

      const bytes =
        (await readLocalModelFile(parsed.modelId, parsed.relPath)) ??
        (parsed.modelId !== expectedModelId
          ? await readLocalModelFile(expectedModelId, parsed.relPath)
          : null);

      if (!bytes) return undefined;

      return new Response(bytes.slice().buffer, {
        status: 200,
        headers: {
          'content-length': String(bytes.byteLength),
          'content-type': guessContentType(parsed.relPath),
        },
      });
    },
    async put(): Promise<void> {
      // OPFS mode is strictly read-only offline storage.
    },
  };
}

function configureOrtRuntime(ortBaseUrl?: string): void {
  if (ortBaseUrl) {
    savedOrtBaseUrl = ortBaseUrl.endsWith('/') ? ortBaseUrl : `${ortBaseUrl}/`;
  }
  if (savedOrtBaseUrl && env.backends.onnx.wasm) {
    env.backends.onnx.wasm.wasmPaths = savedOrtBaseUrl;
  }
  if (env.backends.onnx.wasm) {
    env.backends.onnx.wasm.numThreads = 1;
    env.backends.onnx.wasm.proxy = false;
  }
  env.useWasmCache = false;
  env.useFS = false;
  env.useFSCache = false;
}

function applyModelHostEnv(
  settings: ExtensionSettings,
  modelId: string,
  remoteHostUrl?: string
): void {
  if (settings.modelHost === 'local-opfs') {
    env.useCustomCache = true;
    env.customCache = createOpfsCustomCache(modelId);
    env.useBrowserCache = false;
    // Transformers.js v4 requires allowLocalModels=true when allowRemoteModels=false,
    // while our offline fetch immediately returns 404 for missing optional files.
    env.allowLocalModels = true;
    env.allowRemoteModels = false;
    env.localModelPath = OPFS_LOCAL_PREFIX;
    env.fetch = async () =>
      new Response(null, { status: 404, statusText: 'Not Found in Local OPFS' });
    return;
  }

  env.useCustomCache = false;
  env.customCache = null;
  env.useBrowserCache = true;
  env.allowLocalModels = false;
  env.allowRemoteModels = true;
  env.fetch = TIMED_FETCH;
  if (remoteHostUrl) {
    env.remoteHost = remoteHostUrl;
  }
}

interface WebGpuCapabilities {
  available: boolean;
  hasF16: boolean;
  maxBufferSize: number;
}

async function probeWebGpuCapabilities(): Promise<WebGpuCapabilities> {
  try {
    const nav = navigator as unknown as {
      gpu?: {
        requestAdapter(): Promise<{
          features?: { has(name: string): boolean };
          limits?: { maxBufferSize?: number };
        } | null>;
      };
    };
    if (!nav?.gpu?.requestAdapter) {
      return { available: false, hasF16: false, maxBufferSize: 0 };
    }
    const adapter = await nav.gpu.requestAdapter();
    if (!adapter) {
      return { available: false, hasF16: false, maxBufferSize: 0 };
    }
    return {
      available: true,
      hasF16: Boolean(adapter.features?.has?.('shader-f16')),
      maxBufferSize: Number(adapter.limits?.maxBufferSize ?? 0),
    };
  } catch {
    return { available: false, hasF16: false, maxBufferSize: 0 };
  }
}

function createProgressEmitter(requestId: string | undefined, modelId: string) {
  const fileTotals = new Map<string, { loaded: number; total: number }>();
  let lastPercent = -1;
  let lastTotalBytes = 0;
  let lastStatus = '';
  let lastEmitAt = 0;

  return (info: ProgressInfo): void => {
    const status = info.status;
    const file = 'file' in info ? info.file : undefined;
    const now = Date.now();

    if (status === 'ready') {
      lastStatus = 'ready';
      lastPercent = 100;
      lastEmitAt = now;
      self.postMessage({
        type: 'PROGRESS',
        requestId,
        modelId,
        file,
        progress: 100,
        status: 'ready',
      } satisfies AsrWorkerResponse);
      return;
    }

    // Ignore progress emissions during tiny JSON metadata loads (< 1 MB)
    // so the UI doesn't flash 99% -> 0% before the actual .onnx weights start streaming.
    if (file && !/\.(onnx|onnx_data)$/i.test(file)) {
      return;
    }

    if (file) {
      const prev = fileTotals.get(file) ?? { loaded: 0, total: 0 };
      if (status === 'progress' && 'loaded' in info && 'total' in info) {
        const loaded = typeof info.loaded === 'number' ? info.loaded : prev.loaded;
        const total = typeof info.total === 'number' && info.total > 0 ? info.total : prev.total;
        fileTotals.set(file, { loaded, total });
      } else if (status === 'done') {
        const total = prev.total > 0 ? prev.total : Math.max(1, prev.loaded);
        fileTotals.set(file, { loaded: total, total });
      }
    }

    let sumLoaded = 0;
    let sumTotal = 0;
    for (const entry of fileTotals.values()) {
      if (entry.total > 0) {
        sumLoaded += Math.min(entry.loaded, entry.total);
        sumTotal += entry.total;
      }
    }

    // Reset monotonic progress floor when large ONNX weights start downloading after small JSON files
    if (sumTotal > 0 && lastTotalBytes > 0 && sumTotal > lastTotalBytes * 2) {
      lastPercent = -1;
    }
    if (sumTotal > lastTotalBytes) {
      lastTotalBytes = sumTotal;
    }

    let progress = lastPercent >= 0 ? lastPercent : 0;
    if (status === 'progress_total' && 'progress' in info && typeof info.progress === 'number') {
      progress = Math.max(0, Math.min(99, Math.round(info.progress)));
    } else if (sumTotal > 0) {
      progress = Math.max(0, Math.min(99, Math.round((sumLoaded / sumTotal) * 100)));
    } else if (status === 'progress' && 'progress' in info && typeof info.progress === 'number') {
      progress = Math.max(0, Math.min(99, Math.round(info.progress)));
    }

    // Keep overall download progress monotonic within a weight-download pass
    if (lastPercent >= 0 && progress < lastPercent) {
      progress = lastPercent;
    }

    const isMajorTransition = lastStatus === '' || (status === 'done' && Boolean(file?.match(/\.onnx/i)));
    if (!isMajorTransition && progress === lastPercent) {
      return;
    }
    if (!isMajorTransition && now - lastEmitAt < 150) {
      return;
    }

    lastStatus = status;
    lastPercent = progress;
    lastEmitAt = now;

    self.postMessage({
      type: 'PROGRESS',
      requestId,
      modelId,
      file,
      progress,
      status: status === 'done' ? 'progress' : status,
    } satisfies AsrWorkerResponse);
  };
}

function hostSignature(settings: ExtensionSettings): string {
  return `${settings.modelHost}|${settings.customModelHostUrl}|${settings.asrBackend}|${settings.asrPrecision}`;
}

async function disposeLoadedModel(): Promise<void> {
  const prevModel = loadedModel;
  loadedModel = null;
  loadedProcessor = null;
  loadedModelId = null;
  loadedBackend = null;
  loadedDtypeLabel = null;
  loadedHostMode = null;

  if (prevModel && typeof prevModel.dispose === 'function') {
    try {
      await prevModel.dispose();
    } catch {
      // Ignore disposal errors
    }
  }
}

async function loadWhisperModel(
  modelId: AsrModelId,
  settings: ExtensionSettings,
  requestId?: string
): Promise<void> {
  const sig = hostSignature(settings);
  if (
    loadedModel &&
    loadedProcessor &&
    loadedModelId === modelId &&
    loadedHostMode === sig
  ) {
    return;
  }

  if (activeLoadPromise) {
    await activeLoadPromise;
    if (
      loadedModel &&
      loadedProcessor &&
      loadedModelId === modelId &&
      loadedHostMode === sig
    ) {
      return;
    }
  }

  activeLoadPromise = (async () => {
    configureOrtRuntime();
    await disposeLoadedModel();

    const progressCallback = createProgressEmitter(requestId, modelId);
    const isOpfs = settings.modelHost === 'local-opfs';
    const hostCandidates = isOpfs
      ? ['local-opfs']
      : resolveModelHostUrls(settings);

    if (hostCandidates.length === 0) {
      throw new Error('未配置可用的模型下载镜像源');
    }

    // Step 1: Load AutoProcessor trying primary host first, then automatic mirror fallback.
    // Omit progress_callback here so tiny metadata JSONs don't flash the progress bar 0% -> 99% -> 0%.
    let processor: Awaited<ReturnType<typeof AutoProcessor.from_pretrained>> | null = null;
    let workingHost = hostCandidates[0];
    let lastProcErr: unknown = null;

    for (const host of hostCandidates) {
      try {
        applyModelHostEnv(settings, modelId, isOpfs ? undefined : host);
        processor = await AutoProcessor.from_pretrained(modelId);
        workingHost = host;
        break;
      } catch (err) {
        lastProcErr = err;
      }
    }

    if (!processor) {
      const detail = lastProcErr instanceof Error ? lastProcErr.message : String(lastProcErr);
      throw new Error(
        isOpfs
          ? `本地 OPFS 中未找到完整模型文件 (${modelId})：${detail}`
          : `加载 Whisper 处理器失败 (${modelId})：${detail}`
      );
    }

    // Reorder hosts so the verified working host is tried first for weights.
    const orderedHosts = [
      workingHost,
      ...hostCandidates.filter((h) => h !== workingHost),
    ];

    // Step 2: Hardware backend & precision selection (WebGPU with automatic fallback to WASM).
    const gpuCaps =
      settings.asrBackend === 'wasm'
        ? { available: false, hasF16: false, maxBufferSize: 0 }
        : await probeWebGpuCapabilities();

    const devicesToTry: Array<'webgpu' | 'wasm'> = [];
    if (settings.asrBackend === 'wasm') {
      devicesToTry.push('wasm');
    } else if (settings.asrBackend === 'webgpu') {
      devicesToTry.push('webgpu', 'wasm');
    } else if (settings.asrPrecision === 'q8') {
      // ONNX Runtime WebGPU falls back to slow host-synced kernels for Q8 integer ops;
      // route auto+q8 to WASM first (faster than WebGPU Q8 in real-browser benchmarks).
      devicesToTry.push('wasm', ...(gpuCaps.available ? (['webgpu'] as const) : []));
    } else if (gpuCaps.available) {
      devicesToTry.push('webgpu', 'wasm');
    } else {
      devicesToTry.push('wasm');
    }

    let model: WhisperForConditionalGeneration | null = null;
    let chosenBackend: 'webgpu' | 'wasm' = 'wasm';
    let chosenDtypeLabel = 'Q8';
    let lastModelErr: unknown = null;

    for (const device of devicesToTry) {
      const dtypeCandidates = resolveAsrDtypePlan({
        modelId,
        device,
        precision: settings.asrPrecision ?? 'auto',
        hasF16: gpuCaps.hasF16,
        maxBufferSize: gpuCaps.maxBufferSize,
        includeOpfsFallback: isOpfs,
      });

      for (const candidate of dtypeCandidates) {
        for (const host of orderedHosts) {
          const attemptProgress = createProgressEmitter(requestId, modelId);
          try {
            applyModelHostEnv(settings, modelId, isOpfs ? undefined : host);
            model = (await WhisperForConditionalGeneration.from_pretrained(modelId, {
              device,
              dtype: candidate.dtype as PretrainedModelOptions['dtype'],
              progress_callback: attemptProgress,
            })) as WhisperForConditionalGeneration;
            chosenBackend = device;
            chosenDtypeLabel = candidate.label;
            break;
          } catch (err) {
            lastModelErr = err;
          }
        }

        if (model) break;
      }

      if (model) break;
    }

    if (!model) {
      const detail = lastModelErr instanceof Error ? lastModelErr.message : String(lastModelErr);
      throw new Error(`加载 Whisper 模型失败 (${modelId})：${detail}`);
    }

    loadedProcessor = processor;
    loadedModel = model;
    loadedModelId = modelId;
    loadedBackend = chosenBackend;
    loadedDtypeLabel = chosenDtypeLabel;
    loadedHostMode = sig;

    progressCallback({ status: 'ready', task: 'automatic-speech-recognition', model: modelId });
  })();

  try {
    await activeLoadPromise;
  } finally {
    activeLoadPromise = null;
  }
}

function extractSequenceTokenIds(output: unknown): bigint[] {
  const tensor =
    output && typeof output === 'object' && 'sequences' in output
      ? (output as { sequences: Tensor }).sequences
      : (output as Tensor);
  const raw = tensor.tolist() as unknown;
  const firstRow = Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : (raw as unknown[]);
  return firstRow.map((id) => (typeof id === 'bigint' ? id : BigInt(Number(id))));
}

function isCjkHeavy(text: string): boolean {
  let cjk = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp >= 0x3040 && cp <= 0x30ff) ||
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0xac00 && cp <= 0xd7af)
    ) {
      cjk++;
    }
  }
  return cjk >= text.length * 0.3;
}

/**
 * Splits overly long recognized subtitle lines into readable timed cues
 * anchored proportionally across [startTime, endTime].
 */
function splitLongCueText(
  text: string,
  startTime: number,
  endTime: number
): Array<{ startTime: number; endTime: number; text: string }> {
  const cleaned = cleanRecognizedText(text);
  if (!cleaned) return [];

  const maxChars = isCjkHeavy(cleaned) ? 38 : 84;
  if (cleaned.length <= maxChars) {
    return [{ startTime, endTime, text: cleaned }];
  }

  // Split at natural sentence / clause boundaries first
  const rawPieces = cleaned
    .split(/(?<=[。！？!?；;，,、])\s*|\s+(?=[A-Za-z0-9])/u)
    .map((p: string) => p.trim())
    .filter(Boolean);

  const grouped: string[] = [];
  let current = '';
  const joiner = isCjkHeavy(cleaned) ? '' : ' ';

  for (const piece of rawPieces) {
    if (!current) {
      current = piece;
    } else if (current.length + joiner.length + piece.length <= maxChars) {
      current = `${current}${joiner}${piece}`;
    } else {
      grouped.push(current);
      current = piece;
    }
  }
  if (current) grouped.push(current);

  if (grouped.length <= 1) {
    return [{ startTime, endTime, text: cleaned }];
  }

  const totalChars = grouped.reduce((sum, s) => sum + Math.max(1, s.length), 0);
  const totalDur = Math.max(0.4, endTime - startTime);
  const cues: Array<{ startTime: number; endTime: number; text: string }> = [];
  let cursor = startTime;

  for (let i = 0; i < grouped.length; i++) {
    const segText = grouped[i];
    const ratio = Math.max(1, segText.length) / totalChars;
    const segEnd = i === grouped.length - 1 ? endTime : Math.min(endTime, cursor + totalDur * ratio);
    cues.push({
      startTime: Number(cursor.toFixed(2)),
      endTime: Number(Math.max(cursor + 0.3, segEnd).toFixed(2)),
      text: segText,
    });
    cursor = segEnd;
  }

  return cues;
}

async function detectWhisperLanguage(
  model: WhisperForConditionalGeneration,
  inputFeatures: Tensor,
  genConfig: WhisperGenConfigLike,
  encoderOutputs?: Tensor
): Promise<{ rawLangToken: string; whisperLangArg?: string }> {
  const langToId = genConfig.lang_to_id;
  if (!langToId || Object.keys(langToId).length === 0) {
    return { rawLangToken: 'unknown' };
  }

  const allowedIds = new Set<number>();
  const idToToken = new Map<number, string>();
  for (const [token, id] of Object.entries(langToId)) {
    if (typeof id === 'number') {
      allowedIds.add(id);
      idToToken.set(id, token);
    }
  }

  const logitsProcessor = new LogitsProcessorList();
  logitsProcessor.push(new LanguageOnlyLogitsProcessor(allowedIds));

  const startTokenId = genConfig.decoder_start_token_id ?? 50258;
  const detectResult = await model.generate({
    inputs: inputFeatures,
    ...(encoderOutputs ? { encoder_outputs: encoderOutputs } : {}),
    decoder_input_ids: [startTokenId],
    max_new_tokens: 1,
    return_timestamps: false,
    return_dict_in_generate: false,
    logits_processor: logitsProcessor,
  } as never);

  const tokens = extractSequenceTokenIds(detectResult);
  const langTokenId = tokens.length >= 2 ? Number(tokens[1]) : -1;
  const rawToken = idToToken.get(langTokenId) ?? 'unknown';
  const normalized = normalizeLanguageCode(rawToken);
  const knownName = toWhisperLanguageName(normalized);
  const fallbackIso = rawToken.replace(/^<\|/, '').replace(/\|>$/, '');

  return {
    rawLangToken: rawToken,
    whisperLangArg: knownName ?? (fallbackIso && fallbackIso !== 'unknown' ? fallbackIso : undefined),
  };
}

async function transcribeSingleWindow(
  audio: Float32Array,
  windowStartSec: number,
  windowEndSec: number,
  sourceLanguage: string,
  langHistory: string[]
): Promise<{ cues: AsrRecognizedCue[]; detectedLang: string }> {
  if (!loadedModel || !loadedProcessor) {
    throw new Error('Whisper model is not loaded.');
  }

  const processed = (await loadedProcessor(audio)) as { input_features: Tensor };
  const inputFeatures = processed.input_features;
  const genConfig = (loadedModel as unknown as { generation_config?: WhisperGenConfigLike })
    .generation_config;
  const isMultilingual = Boolean(genConfig?.is_multilingual);
  const explicitSource = sourceLanguage && sourceLanguage !== 'auto';

  let rawDetectedLang = explicitSource ? normalizeLanguageCode(sourceLanguage) : 'unknown';
  let whisperLangArg: string | undefined = explicitSource
    ? toWhisperLanguageName(sourceLanguage)
    : undefined;

  let encoderOutputs: Tensor | undefined;

  try {
    // Prepare encoder_outputs explicitly for both auto-detect and explicit-language modes so
    // the GPU tensor is reused across language detection + transcription AND deterministically
    // disposed in `finally` (avoiding WebGPU VRAM leaks in Transformers.js v4).
    const modelInternal = loadedModel as unknown as {
      _prepare_encoder_decoder_kwargs_for_generation?: (args: {
        inputs_tensor: Tensor;
        model_inputs: Record<string, unknown>;
        model_input_name: string;
        generation_config: Record<string, unknown>;
      }) => Promise<{ encoder_outputs?: Tensor }>;
    };

    if (typeof modelInternal._prepare_encoder_decoder_kwargs_for_generation === 'function') {
      try {
        const encPrepared = await modelInternal._prepare_encoder_decoder_kwargs_for_generation({
          inputs_tensor: inputFeatures,
          model_inputs: { input_features: inputFeatures },
          model_input_name: 'input_features',
          generation_config: { guidance_scale: null },
        });
        encoderOutputs = encPrepared.encoder_outputs;
      } catch {
        encoderOutputs = undefined;
      }
    }

    if (!explicitSource && isMultilingual && genConfig?.lang_to_id) {
      const detected = await detectWhisperLanguage(
        loadedModel,
        inputFeatures,
        genConfig,
        encoderOutputs
      );
      rawDetectedLang = detected.rawLangToken;
      whisperLangArg = detected.whisperLangArg;
    } else if (!isMultilingual) {
      rawDetectedLang = 'en';
    }

    const generateKwargs: Record<string, unknown> = {
      inputs: inputFeatures,
      ...(encoderOutputs ? { encoder_outputs: encoderOutputs } : {}),
      return_timestamps: true,
      max_new_tokens: 256,
      no_repeat_ngram_size: 4,
      repetition_penalty: 1.05,
    };

    if (isMultilingual) {
      generateKwargs.task = 'transcribe';
      if (whisperLangArg) {
        generateKwargs.language = whisperLangArg;
      }
    }

    const generated = await loadedModel.generate(generateKwargs as never);
    const tokenIds = extractSequenceTokenIds(generated);

    const featConfig = (
      loadedProcessor as unknown as {
        feature_extractor?: { config?: { chunk_length?: number } };
      }
    ).feature_extractor?.config;
    const maxSourcePos =
      (loadedModel.config as unknown as { max_source_positions?: number })
        ?.max_source_positions ?? 1500;
    const timePrecision = (featConfig?.chunk_length ?? 30) / maxSourcePos;
    const tokenizer = (loadedProcessor as unknown as { tokenizer: WhisperTokenizer }).tokenizer;

    const decoded = tokenizer._decode_asr(
      [{ tokens: tokenIds, stride: [audio.length / SAMPLE_RATE, 0, 0] }],
      {
        time_precision: timePrecision,
        return_timestamps: true,
        return_language: true,
        force_full_sequences: false,
      }
    );

    const fullText = typeof decoded[0] === 'string' ? decoded[0] : '';
    const optional = decoded[1] as { chunks?: DecodedAsrChunk[] } | undefined;
    const rawChunks = optional?.chunks ?? [];

    const windowDuration = Math.max(0.25, windowEndSec - windowStartSec);
    const cues: AsrRecognizedCue[] = [];
    // Do NOT report unverified/hallucinated rawDetectedLang when no valid speech cue survives filtering.
    let latestLang = explicitSource
      ? normalizeLanguageCode(sourceLanguage)
      : 'unknown';

    const appendCandidate = (
      textRaw: string,
      relStart: number | null | undefined,
      relEnd: number | null | undefined,
      chunkLang: string | null | undefined
    ) => {
      const cleaned = cleanRecognizedText(textRaw);
      if (!cleaned || isLikelyHallucination(cleaned)) return;

      let resolvedLang = explicitSource
        ? normalizeLanguageCode(sourceLanguage)
        : stabilizeDetectedLanguage(
            chunkLang || rawDetectedLang,
            cleaned,
            langHistory
          );
      // Guard against rare unsupported Whisper noise tokens (e.g. 'telugu' on SFX/music)
      // when rolling history already established a supported language.
      if (!explicitSource && resolvedLang !== 'unknown' && !getLanguageEntry(resolvedLang)) {
        const recentSupported = [...langHistory]
          .reverse()
          .find((l) => Boolean(getLanguageEntry(l)));
        resolvedLang = recentSupported ?? 'unknown';
      }
      latestLang = resolvedLang;

      const clampedStart = Math.max(0, Math.min(windowDuration, relStart ?? 0));
      const clampedEnd = Math.max(
        Math.min(windowDuration, clampedStart + 0.3),
        Math.min(windowDuration, relEnd ?? windowDuration)
      );

      const absStart = windowStartSec + clampedStart;
      const absEnd = windowStartSec + clampedEnd;

      for (const split of splitLongCueText(cleaned, absStart, absEnd)) {
        cues.push({
          startTime: split.startTime,
          endTime: split.endTime,
          text: split.text,
          detectedLang: resolvedLang,
        });
      }
    };

    if (rawChunks.length > 0) {
      for (const sub of rawChunks) {
        appendCandidate(sub.text, sub.timestamp?.[0], sub.timestamp?.[1], sub.language);
      }
    } else if (fullText) {
      appendCandidate(fullText, 0, windowDuration, rawDetectedLang);
    }

    return { cues, detectedLang: latestLang };
  } finally {
    if (
      encoderOutputs &&
      (encoderOutputs as unknown as { location?: string }).location === 'gpu-buffer' &&
      typeof encoderOutputs.dispose === 'function'
    ) {
      encoderOutputs.dispose();
    }
    if (
      inputFeatures &&
      (inputFeatures as unknown as { location?: string }).location === 'gpu-buffer' &&
      typeof inputFeatures.dispose === 'function'
    ) {
      inputFeatures.dispose();
    }
  }
}

async function handleTranscribe(
  req: Extract<AsrWorkerRequest, { type: 'TRANSCRIBE' }>
): Promise<AsrWorkerResponse> {
  if (req.ortBaseUrl) {
    configureOrtRuntime(req.ortBaseUrl);
  }
  await loadWhisperModel(req.settings.asrModelId, req.settings, req.requestId);
  const inferStartMs =
    typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();

  let history = videoLangHistories.get(req.videoKey);
  if (!history) {
    history = [];
    videoLangHistories.set(req.videoKey, history);
  }

  const allCues: AsrRecognizedCue[] = [];
  let lastDetectedLang =
    req.settings.sourceLanguage !== 'auto'
      ? normalizeLanguageCode(req.settings.sourceLanguage)
      : history[history.length - 1] ?? 'unknown';

  for (const chunk of req.chunks) {
    if (!chunk.audio || chunk.audio.length === 0) continue;

    // Guard against chunks exceeding Whisper's 30s receptive field
    if (chunk.audio.length <= MAX_WHISPER_WINDOW_SAMPLES) {
      const res = await transcribeSingleWindow(
        chunk.audio,
        chunk.startTimeSec,
        chunk.endTimeSec,
        req.settings.sourceLanguage,
        history
      );
      allCues.push(...res.cues);
      if (res.detectedLang !== 'unknown') {
        lastDetectedLang = res.detectedLang;
      }
    } else {
      for (let offset = 0; offset < chunk.audio.length; offset += MAX_WHISPER_WINDOW_SAMPLES) {
        const subAudio = chunk.audio.subarray(
          offset,
          Math.min(chunk.audio.length, offset + MAX_WHISPER_WINDOW_SAMPLES)
        );
        const subStart = chunk.startTimeSec + offset / SAMPLE_RATE;
        const subEnd = subStart + subAudio.length / SAMPLE_RATE;
        const res = await transcribeSingleWindow(
          subAudio,
          subStart,
          subEnd,
          req.settings.sourceLanguage,
          history
        );
        allCues.push(...res.cues);
        if (res.detectedLang !== 'unknown') {
          lastDetectedLang = res.detectedLang;
        }
      }
    }
  }

  const inferEndMs =
    typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
  const inferenceMs = Math.max(0, Math.round(inferEndMs - inferStartMs));

  return {
    type: 'RESULT',
    requestId: req.requestId,
    ok: true,
    backend: loadedBackend ?? 'wasm',
    dtypeLabel: loadedDtypeLabel ?? undefined,
    modelId: loadedModelId ?? req.settings.asrModelId,
    cues: allCues,
    detectedLanguage: lastDetectedLang,
    inferenceMs,
  };
}

let asrWorkerQueue: Promise<void> = Promise.resolve();

self.addEventListener('message', (event: MessageEvent<AsrWorkerRequest>) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;

  // Lightweight state reset can execute immediately without waiting behind active inference
  if (msg.type === 'RESET_VIDEO') {
    if (msg.videoKey) {
      videoLangHistories.delete(msg.videoKey);
    } else {
      videoLangHistories.clear();
    }
    if (msg.requestId) {
      self.postMessage({
        type: 'RESULT',
        requestId: msg.requestId,
        ok: true,
      } satisfies AsrWorkerResponse);
    }
    return;
  }

  const task = async () => {
    switch (msg.type) {
      case 'INIT': {
        configureOrtRuntime(msg.ortBaseUrl);
        self.postMessage({
          type: 'RESULT',
          requestId: msg.requestId,
          ok: true,
        } satisfies AsrWorkerResponse);
        break;
      }

      case 'LOAD_MODEL': {
        if (msg.ortBaseUrl) {
          configureOrtRuntime(msg.ortBaseUrl);
        }
        await loadWhisperModel(msg.modelId, msg.settings, msg.requestId);
        self.postMessage({
          type: 'RESULT',
          requestId: msg.requestId,
          ok: true,
          backend: loadedBackend ?? 'wasm',
          dtypeLabel: loadedDtypeLabel ?? undefined,
          modelId: loadedModelId ?? msg.modelId,
        } satisfies AsrWorkerResponse);
        break;
      }

      case 'TRANSCRIBE': {
        const result = await handleTranscribe(msg);
        self.postMessage(result);
        break;
      }

      case 'UNLOAD': {
        await disposeLoadedModel();
        videoLangHistories.clear();
        if (msg.requestId) {
          self.postMessage({
            type: 'RESULT',
            requestId: msg.requestId,
            ok: true,
          } satisfies AsrWorkerResponse);
        }
        break;
      }
    }
  };

  asrWorkerQueue = asrWorkerQueue.then(task, task).catch((err) => {
    const requestId = 'requestId' in msg ? msg.requestId : undefined;
    if (requestId) {
      self.postMessage({
        type: 'RESULT',
        requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      } satisfies AsrWorkerResponse);
    }
  });
});
