import {
  env,
  pipeline,
  type DataType,
  type ProgressInfo,
  type TranslationPipeline,
} from '@huggingface/transformers';
import { toFlores200Code } from '@/shared/languages';
import { readLocalModelFile } from '@/shared/opfs-models';
import { resolveModelHostUrls } from '@/shared/settings';
import { NLLB_TRANSLATION_MODEL_ID, type ExtensionSettings } from '@/shared/types';

export type TranslateWorkerRequest =
  | {
      type: 'INIT';
      id: string;
      ortBaseUrl: string;
    }
  | {
      type: 'PRELOAD';
      id: string;
      settings: ExtensionSettings;
      ortBaseUrl?: string;
    }
  | {
      type: 'TRANSLATE';
      id: string;
      text: string;
      sourceLang: string;
      targetLang: string;
      settings: ExtensionSettings;
      ortBaseUrl?: string;
    }
  | {
      type: 'UNLOAD';
      id?: string;
    };

export type TranslateWorkerResponse =
  | {
      type: 'PROGRESS';
      id?: string;
      modelId: string;
      file?: string;
      progress: number;
      status: string;
    }
  | {
      type: 'RESULT';
      id: string;
      ok: true;
      translatedText?: string;
      backend?: 'webgpu' | 'wasm';
    }
  | {
      type: 'RESULT';
      id: string;
      ok: false;
      error: string;
    };

type OpfsCustomCache = NonNullable<typeof env.customCache>;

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
let loadedPipeline: TranslationPipeline | null = null;
let loadedHostKey: string | null = null;
let loadedBackend: 'webgpu' | 'wasm' | null = null;
let activeLoadPromise: Promise<void> | null = null;

function stripUrlQueryAndHash(raw: string): string {
  const qIdx = raw.indexOf('?');
  const hIdx = raw.indexOf('#');
  let end = raw.length;
  if (qIdx >= 0 && qIdx < end) end = qIdx;
  if (hIdx >= 0 && hIdx < end) end = hIdx;
  return raw.slice(0, end);
}

function parseOpfsPath(
  cacheKey: string,
  expectedModelId: string
): { modelId: string; relPath: string } | null {
  const cleaned = stripUrlQueryAndHash(cacheKey).replace(/\\/g, '/');

  const resolveMatch = cleaned.match(/^https?:\/\/[^/]+\/(.+?)\/resolve\/[^/]+\/(.+)$/);
  if (resolveMatch) {
    return {
      modelId: decodeURIComponent(resolveMatch[1]),
      relPath: decodeURIComponent(resolveMatch[2]),
    };
  }

  const normalized = cleaned.replace(/^\/+/, '');
  const withoutPrefix = normalized.startsWith(OPFS_LOCAL_PREFIX)
    ? normalized.slice(OPFS_LOCAL_PREFIX.length)
    : normalized;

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
      const parsed = parseOpfsPath(request, expectedModelId);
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
          'content-type': parsed.relPath.endsWith('.json')
            ? 'application/json; charset=utf-8'
            : 'application/octet-stream',
        },
      });
    },
    async put(): Promise<void> {
      // Offline read-only cache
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

function applyModelHostEnv(settings: ExtensionSettings, remoteHostUrl?: string): void {
  if (settings.modelHost === 'local-opfs') {
    env.useCustomCache = true;
    env.customCache = createOpfsCustomCache(NLLB_TRANSLATION_MODEL_ID);
    env.useBrowserCache = false;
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

async function isWebGpuAdapterAvailable(): Promise<boolean> {
  try {
    const nav = navigator as unknown as {
      gpu?: { requestAdapter(): Promise<unknown> };
    };
    if (!nav?.gpu?.requestAdapter) return false;
    const adapter = await nav.gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

function createProgressEmitter(id?: string) {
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
        id,
        modelId: NLLB_TRANSLATION_MODEL_ID,
        file,
        progress: 100,
        status: 'ready',
      } satisfies TranslateWorkerResponse);
      return;
    }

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

    // When a large weight file (.onnx) joins after tiny metadata files (.json),
    // reset monotonic floor so the real 0..99% weight download progress streams cleanly.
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

    if (lastPercent >= 0 && progress < lastPercent) {
      progress = lastPercent;
    }

    const isMajorTransition = lastStatus === '' || (status === 'done' && file?.endsWith('.onnx'));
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
      id,
      modelId: NLLB_TRANSLATION_MODEL_ID,
      file,
      progress,
      status: status === 'done' ? 'progress' : status,
    } satisfies TranslateWorkerResponse);
  };
}

async function disposeTranslator(): Promise<void> {
  const prev = loadedPipeline;
  loadedPipeline = null;
  loadedHostKey = null;
  loadedBackend = null;

  if (prev && typeof prev.dispose === 'function') {
    try {
      await prev.dispose();
    } catch {
      // Ignore disposal errors
    }
  }
}

async function ensureTranslatorLoaded(
  settings: ExtensionSettings,
  requestId?: string
): Promise<TranslationPipeline> {
  // NLLB always runs on WASM (except OPFS WebGPU fallback); ignore Whisper's asrBackend changes
  // for remote hosts so switching Whisper WebGPU <-> WASM never reloads the 853MB NLLB model!
  const key =
    settings.modelHost === 'local-opfs'
      ? `${settings.modelHost}|${settings.customModelHostUrl}|${settings.asrBackend}`
      : `${settings.modelHost}|${settings.customModelHostUrl}`;
  if (loadedPipeline && loadedHostKey === key) {
    return loadedPipeline;
  }

  if (activeLoadPromise) {
    await activeLoadPromise;
    if (loadedPipeline && loadedHostKey === key) {
      return loadedPipeline;
    }
  }

  activeLoadPromise = (async () => {
    configureOrtRuntime();
    await disposeTranslator();

    const isOpfs = settings.modelHost === 'local-opfs';
    const hostCandidates = isOpfs ? ['local-opfs'] : resolveModelHostUrls(settings);

    if (hostCandidates.length === 0) {
      throw new Error('未配置可用的模型下载镜像源');
    }

    // For Xenova/nllb-200-distilled-600M:
    // - `q8` (_quantized.onnx) is ~853 MB total (400MB enc + 453MB dec) and runs reliably on WASM
    //   without competing with Whisper ASR for WebGPU VRAM or exceeding GPU buffer limits.
    // - `q4` is 2.22 GB (fp32 embeddings) and causes browser OOM crashes; avoid it.
    const useWebGpu =
      isOpfs && settings.asrBackend !== 'wasm' && (await isWebGpuAdapterAvailable());
    const attempts: Array<{ device: 'webgpu' | 'wasm'; dtype: DataType }> = useWebGpu
      ? [
          { device: 'wasm', dtype: 'q8' },
          { device: 'webgpu', dtype: 'q4f16' },
        ]
      : [{ device: 'wasm', dtype: 'q8' }];

    let instance: TranslationPipeline | null = null;
    let chosenBackend: 'webgpu' | 'wasm' = 'wasm';
    let lastError: unknown = null;

    for (const attempt of attempts) {
      let lastEmitter = createProgressEmitter(requestId);
      for (const host of hostCandidates) {
        const progressCallback = createProgressEmitter(requestId);
        lastEmitter = progressCallback;
        try {
          applyModelHostEnv(settings, isOpfs ? undefined : host);
          instance = await pipeline('translation', NLLB_TRANSLATION_MODEL_ID, {
            device: attempt.device,
            dtype: attempt.dtype,
            progress_callback: progressCallback,
          });
          chosenBackend = attempt.device;
          break;
        } catch (err) {
          lastError = err;
        }
      }
      if (instance) {
        lastEmitter({
          status: 'ready',
          task: 'translation',
          model: NLLB_TRANSLATION_MODEL_ID,
        });
        break;
      }
    }

    if (!instance) {
      const detail = lastError instanceof Error ? lastError.message : String(lastError);
      throw new Error(`加载本地 NLLB-200 翻译模型失败：${detail}`);
    }

    loadedPipeline = instance;
    loadedHostKey = key;
    loadedBackend = chosenBackend;
  })();

  try {
    await activeLoadPromise;
  } finally {
    activeLoadPromise = null;
  }

  if (!loadedPipeline) {
    throw new Error('NLLB-200 翻译管线初始化失败');
  }
  return loadedPipeline;
}

let workerQueue: Promise<void> = Promise.resolve();

self.addEventListener('message', (event: MessageEvent<TranslateWorkerRequest>) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;

  const task = async () => {
    switch (msg.type) {
      case 'INIT': {
        configureOrtRuntime(msg.ortBaseUrl);
        self.postMessage({
          type: 'RESULT',
          id: msg.id,
          ok: true,
        } satisfies TranslateWorkerResponse);
        break;
      }

      case 'PRELOAD': {
        if (msg.ortBaseUrl) {
          configureOrtRuntime(msg.ortBaseUrl);
        }
        await ensureTranslatorLoaded(msg.settings, msg.id);
        self.postMessage({
          type: 'RESULT',
          id: msg.id,
          ok: true,
          backend: loadedBackend ?? 'wasm',
        } satisfies TranslateWorkerResponse);
        break;
      }

      case 'TRANSLATE': {
        if (msg.ortBaseUrl) {
          configureOrtRuntime(msg.ortBaseUrl);
        }
        const srcFlores = toFlores200Code(msg.sourceLang);
        const tgtFlores = toFlores200Code(msg.targetLang);
        if (!srcFlores || !tgtFlores) {
          throw new Error(
            `NLLB-200 不支持的语种映射：${msg.sourceLang} -> ${msg.targetLang}`
          );
        }

        const translator = await ensureTranslatorLoaded(msg.settings, msg.id);
        const output = await translator(msg.text, {
          src_lang: srcFlores,
          tgt_lang: tgtFlores,
          max_new_tokens: 256,
        } as Record<string, unknown>);

        const translatedText = output?.[0]?.translation_text?.trim() ?? '';
        self.postMessage({
          type: 'RESULT',
          id: msg.id,
          ok: true,
          translatedText,
          backend: loadedBackend ?? 'wasm',
        } satisfies TranslateWorkerResponse);
        break;
      }

      case 'UNLOAD': {
        await disposeTranslator();
        if (msg.id) {
          self.postMessage({
            type: 'RESULT',
            id: msg.id,
            ok: true,
          } satisfies TranslateWorkerResponse);
        }
        break;
      }
    }
  };

  workerQueue = workerQueue.then(task, task).catch((err) => {
    const id = 'id' in msg ? msg.id : undefined;
    if (id) {
      self.postMessage({
        type: 'RESULT',
        id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      } satisfies TranslateWorkerResponse);
    }
  });
});
