import {
  normalizeSubtitleTextForLanguage,
  toTraditionalChinese,
} from '@/shared/chinese-script';
import {
  normalizeLanguageCode,
  shouldTranslateLanguage,
  toChromeTranslatorCode,
} from '@/shared/languages';
import type {
  ExtensionSettings,
  TranslationEnginePref,
  TranslationEngineUsed,
} from '@/shared/types';
import type {
  TranslateWorkerRequest,
  TranslateWorkerResponse,
} from '@/workers/translate.worker';

export type ChromeTranslatorAvailability =
  | 'available'
  | 'downloadable'
  | 'downloading'
  | 'unavailable';

export interface ChromeTranslatorInstance {
  translate(text: string): Promise<string>;
  destroy?(): void;
}

export interface ChromeTranslatorApi {
  availability(options: {
    sourceLanguage: string;
    targetLanguage: string;
  }): Promise<ChromeTranslatorAvailability>;
  create(options: {
    sourceLanguage: string;
    targetLanguage: string;
    monitor?: (monitor: EventTarget) => void;
  }): Promise<ChromeTranslatorInstance>;
}

export interface PageBridgeTranslateRequest {
  tabId: number;
  sourceLang: string;
  targetLang: string;
  text: string;
}

export interface PageBridgeTranslateResponse {
  ok: boolean;
  translatedText?: string;
  availability?: ChromeTranslatorAvailability;
  error?: string;
}

export type PageBridgeTranslateFn = (
  req: PageBridgeTranslateRequest
) => Promise<PageBridgeTranslateResponse>;

export interface NllbTranslateBackend {
  translate(req: {
    text: string;
    sourceLang: string;
    targetLang: string;
    settings: ExtensionSettings;
  }): Promise<string>;
  preload?(settings: ExtensionSettings): Promise<void>;
  isLoading?(): boolean;
  dispose?(): void;
}

export interface TranslationProgressEvent {
  modelId: string;
  file?: string;
  progress: number;
  status: string;
}

export interface TranslationRequest {
  text: string;
  sourceLang: string;
  targetLang: string;
  settings: ExtensionSettings;
  tabId?: number;
}

export interface TranslationResult {
  translatedText?: string;
  engine: TranslationEngineUsed;
  skipped: boolean;
  fromCache?: boolean;
  downloadNeeded?: { sourceLang: string; targetLang: string } | null;
  error?: string;
}

export interface TranslationCacheStats {
  size: number;
  capacity: number;
  hits: number;
  misses: number;
}

export interface LocalTranslationCoordinatorOptions {
  cacheCapacity?: number;
  getChromeTranslator?: () => ChromeTranslatorApi | null;
  pageBridgeTranslate?: PageBridgeTranslateFn;
  createNllbBackend?: () => NllbTranslateBackend;
}

interface CachedTranslationEntry {
  translatedText: string;
  engine: TranslationEngineUsed;
  isOpenCc?: boolean;
}

function normalizeChromeAvailability(raw?: string): ChromeTranslatorAvailability {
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

/**
 * O(1) bounded LRU cache backed by Map insertion order.
 */
export class BoundedLruCache<K, V> {
  private readonly map = new Map<K, V>();
  readonly capacity: number;
  private hits = 0;
  private misses = 0;

  constructor(capacity = 2000) {
    this.capacity = Math.max(1, Math.floor(capacity));
  }

  get(key: K): V | undefined {
    const val = this.map.get(key);
    if (val === undefined) {
      this.misses++;
      return undefined;
    }
    this.hits++;
    // Refresh recency
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.capacity) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
      }
    }
    this.map.set(key, value);
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  clear(): void {
    this.map.clear();
    this.hits = 0;
    this.misses = 0;
  }

  getStats(): TranslationCacheStats {
    return {
      size: this.map.size,
      capacity: this.capacity,
      hits: this.hits,
      misses: this.misses,
    };
  }
}

export function getDefaultChromeTranslatorApi(): ChromeTranslatorApi | null {
  const g = globalThis as unknown as { Translator?: ChromeTranslatorApi };
  if (
    g.Translator &&
    typeof g.Translator.availability === 'function' &&
    typeof g.Translator.create === 'function'
  ) {
    return g.Translator;
  }
  return null;
}

/**
 * Lazily-spawned Web Worker backend for Tier-2 offline NLLB-200 translation.
 */
export class WorkerNllbTranslateBackend implements NllbTranslateBackend {
  private worker: Worker | null = null;
  private readonly workerUrl: string;
  private readonly ortBaseUrl: string;
  private readonly onProgress?: (event: TranslationProgressEvent) => void;
  private seq = 0;
  private modelReady = false;
  private loadingCount = 0;
  private pending = new Map<
    string,
    {
      resolve: (res: Extract<TranslateWorkerResponse, { type: 'RESULT' }>) => void;
      reject: (err: Error) => void;
    }
  >();

  constructor(options: {
    workerUrl: string;
    ortBaseUrl: string;
    onProgress?: (event: TranslationProgressEvent) => void;
  }) {
    this.workerUrl = options.workerUrl;
    this.ortBaseUrl = options.ortBaseUrl;
    this.onProgress = options.onProgress;
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;

    const worker = new Worker(this.workerUrl, { type: 'module' });
    worker.addEventListener('message', (ev: MessageEvent<TranslateWorkerResponse>) => {
      const msg = ev.data;
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'PROGRESS') {
        if (msg.status === 'ready') {
          this.modelReady = true;
        }
        this.onProgress?.({
          modelId: msg.modelId,
          file: msg.file,
          progress: msg.progress,
          status: msg.status,
        });
        return;
      }

      if (msg.type === 'RESULT') {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        entry.resolve(msg);
      }
    });

    worker.addEventListener('error', (err) => {
      const error = new Error(err.message || 'NLLB translation worker error');
      for (const [, entry] of this.pending) {
        entry.reject(error);
      }
      this.pending.clear();
      this.worker?.terminate();
      this.worker = null;
      this.modelReady = false;
    });

    this.worker = worker;
    return worker;
  }

  private callWorker(
    request: TranslateWorkerRequest
  ): Promise<Extract<TranslateWorkerResponse, { type: 'RESULT' }>> {
    const worker = this.ensureWorker();
    const id = request.id ?? `tr-${++this.seq}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ ...request, id });
    });
  }

  isLoading(): boolean {
    return !this.modelReady && this.loadingCount > 0;
  }

  async preload(settings: ExtensionSettings): Promise<void> {
    const id = `tr-preload-${++this.seq}`;
    this.loadingCount++;
    try {
      const res = await this.callWorker({
        type: 'PRELOAD',
        id,
        settings,
        ortBaseUrl: this.ortBaseUrl,
      });
      if (!res.ok) {
        throw new Error(res.error);
      }
      this.modelReady = true;
    } finally {
      this.loadingCount = Math.max(0, this.loadingCount - 1);
    }
  }

  async translate(req: {
    text: string;
    sourceLang: string;
    targetLang: string;
    settings: ExtensionSettings;
  }): Promise<string> {
    const id = `tr-run-${++this.seq}`;
    const wasReady = this.modelReady;
    if (!wasReady) this.loadingCount++;
    try {
      const res = await this.callWorker({
        type: 'TRANSLATE',
        id,
        text: req.text,
        sourceLang: req.sourceLang,
        targetLang: req.targetLang,
        settings: req.settings,
        ortBaseUrl: this.ortBaseUrl,
      });
      if (!res.ok) {
        throw new Error(res.error);
      }
      this.modelReady = true;
      return res.translatedText ?? '';
    } finally {
      if (!wasReady) {
        this.loadingCount = Math.max(0, this.loadingCount - 1);
      }
    }
  }

  dispose(): void {
    this.modelReady = false;
    this.loadingCount = 0;
    if (this.worker) {
      try {
        this.worker.postMessage({ type: 'UNLOAD' } satisfies TranslateWorkerRequest);
      } catch {
        // Ignore postMessage failures during shutdown
      }
      this.worker.terminate();
      this.worker = null;
    }
    for (const [, entry] of this.pending) {
      entry.reject(new Error('Translation worker disposed'));
    }
    this.pending.clear();
  }
}

/**
 * Coordinates 100% local two-tier translation:
 * - Tier 1: Chrome Built-in Translator API (zero model download, instant, in-browser).
 * - Tier 2: Lazily-spawned local NLLB-200 Web Worker via Transformers.js v4.
 * Includes bounded LRU caching (default 2000 entries) and language-pair short-circuiting.
 */
export class LocalTranslationCoordinator {
  private readonly cache: BoundedLruCache<string, CachedTranslationEntry>;
  private readonly getChromeTranslator: () => ChromeTranslatorApi | null;
  private readonly pageBridgeTranslate?: PageBridgeTranslateFn;
  private readonly createNllbBackend?: () => NllbTranslateBackend;

  private readonly chromeInstances = new Map<string, ChromeTranslatorInstance>();
  private readonly chromeInstancePromises = new Map<string, Promise<ChromeTranslatorInstance>>();
  private nllbBackend: NllbTranslateBackend | null = null;

  constructor(options: LocalTranslationCoordinatorOptions = {}) {
    this.cache = new BoundedLruCache<string, CachedTranslationEntry>(
      options.cacheCapacity ?? 2000
    );
    this.getChromeTranslator =
      options.getChromeTranslator ?? getDefaultChromeTranslatorApi;
    this.pageBridgeTranslate = options.pageBridgeTranslate;
    this.createNllbBackend = options.createNllbBackend;
  }

  private makeCacheKey(sourceLang: string, targetLang: string, text: string): string {
    return `${sourceLang}|${targetLang}|${text}`;
  }

  private async getOrCreateChromeInstance(
    api: ChromeTranslatorApi,
    chromeSrc: string,
    chromeTgt: string
  ): Promise<ChromeTranslatorInstance> {
    const pairKey = `${chromeSrc}->${chromeTgt}`;
    const existing = this.chromeInstances.get(pairKey);
    if (existing) return existing;

    const pending = this.chromeInstancePromises.get(pairKey);
    if (pending) return pending;

    const promise = api
      .create({
        sourceLanguage: chromeSrc,
        targetLanguage: chromeTgt,
      })
      .then((instance) => {
        this.chromeInstances.set(pairKey, instance);
        this.chromeInstancePromises.delete(pairKey);
        return instance;
      })
      .catch((err) => {
        this.chromeInstancePromises.delete(pairKey);
        throw err;
      });

    this.chromeInstancePromises.set(pairKey, promise);
    return promise;
  }

  private getOrCreateNllbBackend(): NllbTranslateBackend | null {
    if (!this.nllbBackend && this.createNllbBackend) {
      this.nllbBackend = this.createNllbBackend();
    }
    return this.nllbBackend;
  }

  private isCacheEntryCompatible(
    entry: CachedTranslationEntry,
    pref?: TranslationEnginePref
  ): boolean {
    if (entry.isOpenCc) return true;
    if (!pref || pref === 'auto') return true;
    return entry.engine === pref;
  }

  getCachedTranslation(
    sourceLang: string,
    targetLang: string,
    text: string,
    enginePref?: TranslationEnginePref
  ): CachedTranslationEntry | undefined {
    const trimmed = text.trim();
    if (!trimmed) return undefined;
    const src = normalizeLanguageCode(sourceLang);
    const tgt = normalizeLanguageCode(targetLang);
    const entry = this.cache.get(this.makeCacheKey(src, tgt, trimmed));
    if (!entry) return undefined;
    if (!this.isCacheEntryCompatible(entry, enginePref)) {
      return undefined;
    }
    return entry;
  }

  async checkChromeAvailability(
    sourceLang: string,
    targetLang: string
  ): Promise<ChromeTranslatorAvailability> {
    const chromeApi = this.getChromeTranslator();
    if (!chromeApi) return 'unavailable';
    const src = normalizeLanguageCode(sourceLang);
    const tgt = normalizeLanguageCode(targetLang);
    if (src === 'unknown' || tgt === 'unknown' || src === tgt) {
      return 'unavailable';
    }
    try {
      const chromeSrc = toChromeTranslatorCode(src);
      const chromeTgt = toChromeTranslatorCode(tgt);
      const raw = await chromeApi.availability({
        sourceLanguage: chromeSrc,
        targetLanguage: chromeTgt,
      });
      return normalizeChromeAvailability(raw);
    } catch {
      return 'unavailable';
    }
  }

  async preloadNllb(settings: ExtensionSettings): Promise<void> {
    const backend = this.getOrCreateNllbBackend();
    if (!backend?.preload) {
      throw new Error('NLLB translation backend is not configured.');
    }
    await backend.preload(settings);
  }

  async translate(req: TranslationRequest): Promise<TranslationResult> {
    const trimmed = req.text.trim();
    if (!trimmed) {
      return { translatedText: undefined, engine: 'none', skipped: true };
    }

    const src = normalizeLanguageCode(req.sourceLang);
    const tgt = normalizeLanguageCode(req.targetLang);

    if (!shouldTranslateLanguage(src, tgt, req.settings.translationEnabled)) {
      return { translatedText: undefined, engine: 'none', skipped: true };
    }

    const cacheKey = this.makeCacheKey(src, tgt, trimmed);
    const cached = this.cache.get(cacheKey);
    if (cached && this.isCacheEntryCompatible(cached, req.settings.translationEngine)) {
      return {
        translatedText: cached.translatedText,
        engine: cached.engine,
        skipped: false,
        fromCache: true,
        downloadNeeded: null,
      };
    }

    // Fast path: Traditional <-> Simplified Chinese via local OpenCC (0ms, zero model cost)
    const openCcEngine: TranslationEngineUsed =
      req.settings.translationEngine === 'local-nllb' ? 'local-nllb' : 'chrome-builtin';
    if (src === 'zh-Hant' && tgt === 'zh-Hans') {
      const simplified = normalizeSubtitleTextForLanguage(trimmed, 'zh-Hans').trim();
      if (simplified) {
        this.cache.set(cacheKey, {
          translatedText: simplified,
          engine: openCcEngine,
          isOpenCc: true,
        });
        return {
          translatedText: simplified,
          engine: openCcEngine,
          skipped: false,
          fromCache: false,
          downloadNeeded: null,
        };
      }
    }
    if (src === 'zh-Hans' && tgt === 'zh-Hant') {
      const traditional = toTraditionalChinese(trimmed).trim();
      if (traditional) {
        this.cache.set(cacheKey, {
          translatedText: traditional,
          engine: openCcEngine,
          isOpenCc: true,
        });
        return {
          translatedText: traditional,
          engine: openCcEngine,
          skipped: false,
          fromCache: false,
          downloadNeeded: null,
        };
      }
    }

    const enginePref = req.settings.translationEngine;
    let downloadNeeded: { sourceLang: string; targetLang: string } | null = null;
    let tier1Error: string | undefined;

    // Tier 1: Chrome Built-in Translator API (auto or explicit chrome-builtin)
    if (enginePref === 'auto' || enginePref === 'chrome-builtin') {
      const chromeApi = this.getChromeTranslator();
      const chromeSrc = toChromeTranslatorCode(src);
      const chromeTgt = toChromeTranslatorCode(tgt);

      if (chromeApi) {
        try {
          const availability = normalizeChromeAvailability(
            await chromeApi.availability({
              sourceLanguage: chromeSrc,
              targetLanguage: chromeTgt,
            })
          );

          if (availability === 'available') {
            const pairKey = `${chromeSrc}->${chromeTgt}`;
            const instance = await this.getOrCreateChromeInstance(
              chromeApi,
              chromeSrc,
              chromeTgt
            );
            let rawTranslated: string;
            try {
              rawTranslated = (await instance.translate(trimmed)).trim();
            } catch (translateErr) {
              // Evict dead/invalidated Chrome Translator session so next call recreates it cleanly
              this.chromeInstances.delete(pairKey);
              try {
                instance.destroy?.();
              } catch {
                // Ignore destroy failure
              }
              throw translateErr;
            }
            const translatedText = normalizeSubtitleTextForLanguage(rawTranslated, tgt);
            if (translatedText) {
              this.cache.set(cacheKey, {
                translatedText,
                engine: 'chrome-builtin',
              });
              return {
                translatedText,
                engine: 'chrome-builtin',
                skipped: false,
                fromCache: false,
                downloadNeeded: null,
              };
            }
          } else if (
            availability === 'downloadable' ||
            availability === 'downloading'
          ) {
            // Try page-bridge delegate first in case the page already prepared the pack
            if (this.pageBridgeTranslate && typeof req.tabId === 'number') {
              try {
                const bridgeRes = await this.pageBridgeTranslate({
                  tabId: req.tabId,
                  sourceLang: chromeSrc,
                  targetLang: chromeTgt,
                  text: trimmed,
                });
                if (bridgeRes.ok && bridgeRes.translatedText?.trim()) {
                  const translatedText = normalizeSubtitleTextForLanguage(
                    bridgeRes.translatedText.trim(),
                    tgt
                  );
                  this.cache.set(cacheKey, {
                    translatedText,
                    engine: 'chrome-builtin',
                  });
                  return {
                    translatedText,
                    engine: 'chrome-builtin',
                    skipped: false,
                    fromCache: false,
                    downloadNeeded: null,
                  };
                }
              } catch {
                // Fall through to downloadNeeded flag / Tier 2 fallback
              }
            }

            downloadNeeded = { sourceLang: src, targetLang: tgt };
            if (enginePref === 'chrome-builtin') {
              return {
                translatedText: undefined,
                engine: 'none',
                skipped: false,
                fromCache: false,
                downloadNeeded,
              };
            }
          } else {
            // unavailable
            tier1Error = `Chrome Built-in Translator does not support ${chromeSrc} -> ${chromeTgt}`;
            if (enginePref === 'chrome-builtin') {
              return {
                translatedText: undefined,
                engine: 'none',
                skipped: false,
                fromCache: false,
                downloadNeeded: null,
                error: tier1Error,
              };
            }
          }
        } catch (err) {
          tier1Error = err instanceof Error ? err.message : String(err);
          if (enginePref === 'chrome-builtin') {
            return {
              translatedText: undefined,
              engine: 'none',
              skipped: false,
              fromCache: false,
              downloadNeeded,
              error: tier1Error,
            };
          }
        }
      } else {
        // Offscreen lacks global Translator; try page bridge if available
        if (this.pageBridgeTranslate && typeof req.tabId === 'number') {
          try {
            const bridgeRes = await this.pageBridgeTranslate({
              tabId: req.tabId,
              sourceLang: chromeSrc,
              targetLang: chromeTgt,
              text: trimmed,
            });
            if (bridgeRes.ok && bridgeRes.translatedText?.trim()) {
              const translatedText = normalizeSubtitleTextForLanguage(
                bridgeRes.translatedText.trim(),
                tgt
              );
              this.cache.set(cacheKey, {
                translatedText,
                engine: 'chrome-builtin',
              });
              return {
                translatedText,
                engine: 'chrome-builtin',
                skipped: false,
                fromCache: false,
                downloadNeeded: null,
              };
            }
            if (
              bridgeRes.availability === 'downloadable' ||
              bridgeRes.availability === 'downloading'
            ) {
              downloadNeeded = { sourceLang: src, targetLang: tgt };
            }
          } catch {
            // Ignore bridge error and continue to fallback
          }
        }

        if (enginePref === 'chrome-builtin') {
          return {
            translatedText: undefined,
            engine: 'none',
            skipped: false,
            fromCache: false,
            downloadNeeded,
            error: downloadNeeded
              ? undefined
              : 'Chrome Built-in Translator API is unavailable in this browser',
          };
        }
      }
    }

    // Tier 2: Local NLLB-200 Web Worker (explicit local-nllb or auto fallback)
    if (enginePref === 'local-nllb' || enginePref === 'auto') {
      const backend = this.getOrCreateNllbBackend();
      if (!backend) {
        return {
          translatedText: undefined,
          engine: 'none',
          skipped: false,
          fromCache: false,
          downloadNeeded,
          error: tier1Error ?? 'Local NLLB translation backend is unavailable',
        };
      }

      try {
        const rawTranslated = (
          await backend.translate({
            text: trimmed,
            sourceLang: src,
            targetLang: tgt,
            settings: req.settings,
          })
        ).trim();
        const translatedText = normalizeSubtitleTextForLanguage(rawTranslated, tgt);

        if (translatedText) {
          this.cache.set(cacheKey, {
            translatedText,
            engine: 'local-nllb',
          });
        }

        return {
          translatedText: translatedText || undefined,
          engine: translatedText ? 'local-nllb' : 'none',
          skipped: false,
          fromCache: false,
          downloadNeeded,
        };
      } catch (err) {
        return {
          translatedText: undefined,
          engine: 'none',
          skipped: false,
          fromCache: false,
          downloadNeeded,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    return {
      translatedText: undefined,
      engine: 'none',
      skipped: false,
      fromCache: false,
      downloadNeeded,
      error: tier1Error,
    };
  }

  getCacheStats(): TranslationCacheStats {
    return this.cache.getStats();
  }

  clearCache(): void {
    this.cache.clear();
  }

  disposeNllb(): void {
    if (this.nllbBackend) {
      this.nllbBackend.dispose?.();
      this.nllbBackend = null;
    }
  }

  disposeNllbIfLoading(): void {
    if (this.nllbBackend?.isLoading?.()) {
      this.disposeNllb();
    }
  }

  dispose(): void {
    for (const instance of this.chromeInstances.values()) {
      try {
        instance.destroy?.();
      } catch {
        // Ignore
      }
    }
    this.chromeInstances.clear();
    this.chromeInstancePromises.clear();
    this.disposeNllb();
    this.cache.clear();
  }
}
