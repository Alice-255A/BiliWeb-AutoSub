import { describe, expect, it, vi } from 'vitest';
import {
  LocalTranslationCoordinator,
  type ChromeTranslatorApi,
  type NllbTranslateBackend,
} from '@/offscreen/translator';
import { mergeSettings } from '@/shared/settings';

describe('LocalTranslationCoordinator', () => {
  it('skips translation immediately when translationEnabled is false', async () => {
    const availability = vi.fn();
    const create = vi.fn();
    const createNllbBackend = vi.fn();

    const coordinator = new LocalTranslationCoordinator({
      getChromeTranslator: () => ({ availability, create }),
      createNllbBackend,
    });

    const settings = mergeSettings({ translationEnabled: false });
    const res = await coordinator.translate({
      text: 'Hello everyone',
      sourceLang: 'en',
      targetLang: 'zh-Hans',
      settings,
    });

    expect(res).toEqual({
      translatedText: undefined,
      engine: 'none',
      skipped: true,
    });
    expect(availability).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(createNllbBackend).not.toHaveBeenCalled();
  });

  it('skips translation when source language equals resolved target language', async () => {
    const availability = vi.fn();
    const create = vi.fn();
    const createNllbBackend = vi.fn();

    const coordinator = new LocalTranslationCoordinator({
      getChromeTranslator: () => ({ availability, create }),
      createNllbBackend,
    });

    const settings = mergeSettings({ translationEnabled: true });

    const zhSame = await coordinator.translate({
      text: '欢迎来到哔哩哔哩',
      sourceLang: 'zh-CN',
      targetLang: 'zh-Hans',
      settings,
    });
    expect(zhSame.skipped).toBe(true);
    expect(zhSame.engine).toBe('none');
    expect(zhSame.translatedText).toBeUndefined();

    const enSame = await coordinator.translate({
      text: 'Hello world',
      sourceLang: 'en-US',
      targetLang: 'en',
      settings,
    });
    expect(enSame.skipped).toBe(true);
    expect(enSame.engine).toBe('none');

    expect(availability).not.toHaveBeenCalled();
    expect(createNllbBackend).not.toHaveBeenCalled();
  });

  it('uses Chrome Built-in Translator (Tier 1) when available, caches LRU results, and never spawns NLLB', async () => {
    const translateFn = vi.fn(async (text: string) => `中文:${text}`);
    const chromeApi: ChromeTranslatorApi = {
      availability: vi.fn<ChromeTranslatorApi['availability']>(async () => 'available'),
      create: vi.fn<ChromeTranslatorApi['create']>(async () => ({ translate: translateFn })),
    };
    const createNllbBackend = vi.fn();

    const coordinator = new LocalTranslationCoordinator({
      getChromeTranslator: () => chromeApi,
      createNllbBackend,
    });

    const settings = mergeSettings({
      translationEnabled: true,
      translationEngine: 'auto',
    });

    const first = await coordinator.translate({
      text: 'Good morning',
      sourceLang: 'en',
      targetLang: 'zh-Hans',
      settings,
    });

    expect(first.skipped).toBe(false);
    expect(first.fromCache).toBe(false);
    expect(first.engine).toBe('chrome-builtin');
    expect(first.translatedText).toBe('中文:Good morning');
    expect(chromeApi.availability).toHaveBeenCalledWith({
      sourceLanguage: 'en',
      targetLanguage: 'zh',
    });
    expect(chromeApi.create).toHaveBeenCalledTimes(1);
    expect(translateFn).toHaveBeenCalledTimes(1);
    expect(createNllbBackend).not.toHaveBeenCalled();

    // Repeat identical subtitle line -> served from LRU cache
    const second = await coordinator.translate({
      text: 'Good morning',
      sourceLang: 'en',
      targetLang: 'zh-Hans',
      settings,
    });

    expect(second.skipped).toBe(false);
    expect(second.fromCache).toBe(true);
    expect(second.engine).toBe('chrome-builtin');
    expect(second.translatedText).toBe('中文:Good morning');
    expect(translateFn).toHaveBeenCalledTimes(1);

    // Different line same language pair -> reuses cached Chrome Translator instance
    const third = await coordinator.translate({
      text: 'Good evening',
      sourceLang: 'en',
      targetLang: 'zh-Hans',
      settings,
    });
    expect(third.translatedText).toBe('中文:Good evening');
    expect(chromeApi.create).toHaveBeenCalledTimes(1);
    expect(translateFn).toHaveBeenCalledTimes(2);
    expect(createNllbBackend).not.toHaveBeenCalled();
  });

  it('falls back cleanly to Local NLLB Worker (Tier 2) when Chrome Translator is unavailable', async () => {
    const chromeApi: ChromeTranslatorApi = {
      availability: vi.fn<ChromeTranslatorApi['availability']>(async () => 'unavailable'),
      create: vi.fn<ChromeTranslatorApi['create']>(),
    };
    const nllbTranslate = vi.fn(async ({ text }: { text: string }) => `NLLB译文:${text.length}`);
    const nllbBackend: NllbTranslateBackend = {
      translate: nllbTranslate,
    };
    const createNllbBackend = vi.fn(() => nllbBackend);

    const coordinator = new LocalTranslationCoordinator({
      getChromeTranslator: () => chromeApi,
      createNllbBackend,
    });

    const settings = mergeSettings({
      translationEnabled: true,
      translationEngine: 'auto',
    });

    const res = await coordinator.translate({
      text: '今日はいい天気ですね',
      sourceLang: 'ja',
      targetLang: 'zh-Hans',
      settings,
    });

    expect(res.skipped).toBe(false);
    expect(res.engine).toBe('local-nllb');
    expect(res.translatedText).toBe('NLLB译文:10');
    expect(chromeApi.create).not.toHaveBeenCalled();
    expect(createNllbBackend).toHaveBeenCalledTimes(1);
    expect(nllbTranslate).toHaveBeenCalledTimes(1);
  });

  it('reports downloadNeeded when Chrome Translator is downloadable in chrome-builtin mode without calling NLLB', async () => {
    const chromeApi: ChromeTranslatorApi = {
      availability: vi.fn<ChromeTranslatorApi['availability']>(async () => 'downloadable'),
      create: vi.fn<ChromeTranslatorApi['create']>(),
    };
    const createNllbBackend = vi.fn();

    const coordinator = new LocalTranslationCoordinator({
      getChromeTranslator: () => chromeApi,
      createNllbBackend,
    });

    const settings = mergeSettings({
      translationEnabled: true,
      translationEngine: 'chrome-builtin',
    });

    const res = await coordinator.translate({
      text: 'Bonjour tout le monde',
      sourceLang: 'fr',
      targetLang: 'zh-Hans',
      settings,
    });

    expect(res.skipped).toBe(false);
    expect(res.engine).toBe('none');
    expect(res.translatedText).toBeUndefined();
    expect(res.downloadNeeded).toEqual({
      sourceLang: 'fr',
      targetLang: 'zh-Hans',
    });
    expect(createNllbBackend).not.toHaveBeenCalled();
  });

  it('uses page bridge when Chrome Translator is downloadable, or falls back to NLLB in auto mode while surfacing downloadNeeded', async () => {
    const chromeApi: ChromeTranslatorApi = {
      availability: vi.fn<ChromeTranslatorApi['availability']>(async () => 'downloadable'),
      create: vi.fn<ChromeTranslatorApi['create']>(),
    };

    // Case A: Page bridge succeeds
    const pageBridgeSuccess = vi.fn(async () => ({
      ok: true,
      translatedText: '桥接译文',
    }));
    const createNllbUnused = vi.fn();

    const bridgeCoordinator = new LocalTranslationCoordinator({
      getChromeTranslator: () => chromeApi,
      pageBridgeTranslate: pageBridgeSuccess,
      createNllbBackend: createNllbUnused,
    });

    const autoSettings = mergeSettings({
      translationEnabled: true,
      translationEngine: 'auto',
    });

    const bridgeRes = await bridgeCoordinator.translate({
      text: 'Hello from bridge',
      sourceLang: 'en',
      targetLang: 'zh-Hans',
      settings: autoSettings,
      tabId: 42,
    });

    expect(bridgeRes.engine).toBe('chrome-builtin');
    expect(bridgeRes.translatedText).toBe('桥接译文');
    expect(bridgeRes.downloadNeeded).toBeNull();
    expect(createNllbUnused).not.toHaveBeenCalled();
    // Page bridge must receive Chrome Translator BCP-47 tag ('zh', not 'zh-Hans')
    expect(pageBridgeSuccess).toHaveBeenCalledWith({
      tabId: 42,
      sourceLang: 'en',
      targetLang: 'zh',
      text: 'Hello from bridge',
    });
    // Synchronous cache peek returns the cached translation
    expect(
      bridgeCoordinator.getCachedTranslation('en', 'zh-Hans', 'Hello from bridge')
    ).toEqual({
      translatedText: '桥接译文',
      engine: 'chrome-builtin',
    });
    expect(await bridgeCoordinator.checkChromeAvailability('en', 'zh-Hans')).toBe(
      'downloadable'
    );

    // Case B: Page bridge unavailable -> auto mode seamlessly falls back to NLLB AND reports downloadNeeded
    const nllbTranslate = vi.fn(async () => '本地NLLB译文');
    const fallbackCoordinator = new LocalTranslationCoordinator({
      getChromeTranslator: () => chromeApi,
      pageBridgeTranslate: vi.fn(async () => ({ ok: false })),
      createNllbBackend: () => ({ translate: nllbTranslate }),
    });

    const fallbackRes = await fallbackCoordinator.translate({
      text: 'Fallback test',
      sourceLang: 'en',
      targetLang: 'zh-Hans',
      settings: autoSettings,
      tabId: 42,
    });

    expect(fallbackRes.engine).toBe('local-nllb');
    expect(fallbackRes.translatedText).toBe('本地NLLB译文');
    expect(fallbackRes.downloadNeeded).toEqual({
      sourceLang: 'en',
      targetLang: 'zh-Hans',
    });
    expect(nllbTranslate).toHaveBeenCalledTimes(1);
  });

  it('honors manual local-nllb engine preference even when Chrome Built-in Translator is available', async () => {
    const chromeApi: ChromeTranslatorApi = {
      availability: vi.fn<ChromeTranslatorApi['availability']>(async () => 'available'),
      create: vi.fn<ChromeTranslatorApi['create']>(),
    };
    const nllbTranslate = vi.fn(async ({ text }: { text: string }) => `NLLB-MANUAL:${text}`);

    const coordinator = new LocalTranslationCoordinator({
      getChromeTranslator: () => chromeApi,
      createNllbBackend: () => ({ translate: nllbTranslate }),
    });

    const settings = mergeSettings({
      translationEnabled: true,
      translationEngine: 'local-nllb',
    });

    const res = await coordinator.translate({
      text: 'Manual preference',
      sourceLang: 'en',
      targetLang: 'zh-Hans',
      settings,
    });

    expect(res.engine).toBe('local-nllb');
    expect(res.translatedText).toBe('NLLB-MANUAL:Manual preference');
    expect(chromeApi.availability).not.toHaveBeenCalled();
    expect(chromeApi.create).not.toHaveBeenCalled();
    expect(nllbTranslate).toHaveBeenCalledTimes(1);
  });

  it('enforces bounded LRU cache eviction and tracks cache stats & clearing', async () => {
    const translateFn = vi.fn(async ({ text }: { text: string }) => `T:${text}`);
    const coordinator = new LocalTranslationCoordinator({
      cacheCapacity: 2,
      getChromeTranslator: () => null,
      createNllbBackend: () => ({ translate: translateFn }),
    });

    const settings = mergeSettings({
      translationEnabled: true,
      translationEngine: 'local-nllb',
    });

    // Insert A and B (cache: [A, B])
    await coordinator.translate({ text: 'A', sourceLang: 'en', targetLang: 'zh-Hans', settings });
    await coordinator.translate({ text: 'B', sourceLang: 'en', targetLang: 'zh-Hans', settings });
    expect(translateFn).toHaveBeenCalledTimes(2);
    expect(coordinator.getCacheStats()).toEqual({
      size: 2,
      capacity: 2,
      hits: 0,
      misses: 2,
    });

    // Touch A -> cache hit, promotes A to MRU (cache: [B, A])
    const hitA = await coordinator.translate({
      text: 'A',
      sourceLang: 'en',
      targetLang: 'zh-Hans',
      settings,
    });
    expect(hitA.fromCache).toBe(true);
    expect(hitA.translatedText).toBe('T:A');
    expect(translateFn).toHaveBeenCalledTimes(2);

    // Insert C -> evicts LRU item B (cache: [A, C])
    await coordinator.translate({ text: 'C', sourceLang: 'en', targetLang: 'zh-Hans', settings });
    expect(translateFn).toHaveBeenCalledTimes(3);
    expect(coordinator.getCacheStats().size).toBe(2);

    // A is still cached (hit)
    const stillHitA = await coordinator.translate({
      text: 'A',
      sourceLang: 'en',
      targetLang: 'zh-Hans',
      settings,
    });
    expect(stillHitA.fromCache).toBe(true);
    expect(translateFn).toHaveBeenCalledTimes(3);

    // B was evicted -> must re-translate (miss)
    const missB = await coordinator.translate({
      text: 'B',
      sourceLang: 'en',
      targetLang: 'zh-Hans',
      settings,
    });
    expect(missB.fromCache).toBe(false);
    expect(translateFn).toHaveBeenCalledTimes(4);

    // Clear cache resets size and counters
    coordinator.clearCache();
    expect(coordinator.getCacheStats()).toEqual({
      size: 0,
      capacity: 2,
      hits: 0,
      misses: 0,
    });
  });

  it('normalizes Traditional Chinese characters to Simplified Chinese when target is zh-Hans across all engines', async () => {
    const chromeApi: ChromeTranslatorApi = {
      availability: vi.fn<ChromeTranslatorApi['availability']>(async () => 'available'),
      create: vi.fn<ChromeTranslatorApi['create']>(async () => ({
        translate: vi.fn(async () => '這是一個實際體驗與學習問題，請聯繫我們。'),
      })),
    };
    const nllbTranslate = vi.fn(async () => '這個動畫與經濟歷史的翻譯非常準確，衞生與頭髮乾淨。');

    const coordinator = new LocalTranslationCoordinator({
      getChromeTranslator: () => chromeApi,
      createNllbBackend: () => ({ translate: nllbTranslate }),
    });

    // Chrome Built-in output normalized to pure Simplified Chinese
    const chromeRes = await coordinator.translate({
      text: 'This is a real experience',
      sourceLang: 'en',
      targetLang: 'zh-Hans',
      settings: mergeSettings({ translationEnabled: true, translationEngine: 'auto' }),
    });
    expect(chromeRes.translatedText).toBe('这是一个实际体验与学习问题，请联系我们。');

    // NLLB-200 output normalized to pure Simplified Chinese
    const nllbRes = await coordinator.translate({
      text: 'Accurate translation',
      sourceLang: 'ja',
      targetLang: 'zh-Hans',
      settings: mergeSettings({ translationEnabled: true, translationEngine: 'local-nllb' }),
    });
    expect(nllbRes.translatedText).toBe('这个动画与经济历史的翻译非常准确，卫生与头发干净。');

    // Target zh-Hant must preserve Traditional Chinese untouched
    const hantRes = await coordinator.translate({
      text: 'Keep Traditional',
      sourceLang: 'en',
      targetLang: 'zh-Hant',
      settings: mergeSettings({ translationEnabled: true, translationEngine: 'auto' }),
    });
    expect(hantRes.translatedText).toBe('這是一個實際體驗與學習問題，請聯繫我們。');

    // Fast local zh-Hant -> zh-Hans conversion without calling external translation models
    const localConvert = await coordinator.translate({
      text: '你們打算說什麼？開啟快樂生活',
      sourceLang: 'zh-Hant',
      targetLang: 'zh-Hans',
      settings: mergeSettings({ translationEnabled: true, translationEngine: 'auto' }),
    });
    expect(localConvert.translatedText).toBe('你们打算说什么？开启快乐生活');

    // Fast local zh-Hans -> zh-Hant conversion without calling external translation models
    const localToTrad = await coordinator.translate({
      text: '欢迎来到哔哩哔哩',
      sourceLang: 'zh-Hans',
      targetLang: 'zh-Hant',
      settings: mergeSettings({ translationEnabled: true, translationEngine: 'auto' }),
    });
    expect(localToTrad.translatedText).toBe('歡迎來到嗶哩嗶哩');
  });

  it('bypasses cached translation from a different engine when explicit engine preference changes', async () => {
    const chromeApi: ChromeTranslatorApi = {
      availability: vi.fn<ChromeTranslatorApi['availability']>(async () => 'available'),
      create: vi.fn<ChromeTranslatorApi['create']>(async () => ({
        translate: vi.fn(async () => '内置译文'),
      })),
    };
    const nllbTranslate = vi.fn(async () => 'NLLB译文');
    const coordinator = new LocalTranslationCoordinator({
      getChromeTranslator: () => chromeApi,
      createNllbBackend: () => ({ translate: nllbTranslate }),
    });

    const first = await coordinator.translate({
      text: 'Engine switch test',
      sourceLang: 'en',
      targetLang: 'zh-Hans',
      settings: mergeSettings({ translationEnabled: true, translationEngine: 'chrome-builtin' }),
    });
    expect(first.engine).toBe('chrome-builtin');
    expect(first.translatedText).toBe('内置译文');

    // Explicit switch to local-nllb must NOT serve cached chrome-builtin result
    expect(
      coordinator.getCachedTranslation('en', 'zh-Hans', 'Engine switch test', 'local-nllb')
    ).toBeUndefined();
    const second = await coordinator.translate({
      text: 'Engine switch test',
      sourceLang: 'en',
      targetLang: 'zh-Hans',
      settings: mergeSettings({ translationEnabled: true, translationEngine: 'local-nllb' }),
    });
    expect(second.engine).toBe('local-nllb');
    expect(second.translatedText).toBe('NLLB译文');
    expect(nllbTranslate).toHaveBeenCalledTimes(1);
  });

  it('evicts broken Chrome Translator instances on error and serves OpenCC fast path across all engine prefs', async () => {
    let callCount = 0;
    const destroySpy = vi.fn();
    const chromeApi: ChromeTranslatorApi = {
      availability: vi.fn<ChromeTranslatorApi['availability']>(async () => 'readily' as unknown as 'available'),
      create: vi.fn<ChromeTranslatorApi['create']>(async () => {
        callCount++;
        const currentCall = callCount;
        return {
          destroy: destroySpy,
          translate: vi.fn(async (text: string) => {
            if (currentCall === 1) {
              throw new Error('Translator session destroyed');
            }
            return `恢复译文:${text}`;
          }),
        };
      }),
    };

    const coordinator = new LocalTranslationCoordinator({
      getChromeTranslator: () => chromeApi,
    });

    // Legacy 'readily' availability normalizes to 'available'
    expect(await coordinator.checkChromeAvailability('en', 'zh-Hans')).toBe('available');

    // First call hits broken session -> fails & evicts instance
    const failed = await coordinator.translate({
      text: 'Hello recovery',
      sourceLang: 'en',
      targetLang: 'zh-Hans',
      settings: mergeSettings({ translationEnabled: true, translationEngine: 'chrome-builtin' }),
    });
    expect(failed.translatedText).toBeUndefined();
    expect(destroySpy).toHaveBeenCalledTimes(1);

    // Second call recreates fresh instance and succeeds!
    const recovered = await coordinator.translate({
      text: 'Hello recovery',
      sourceLang: 'en',
      targetLang: 'zh-Hans',
      settings: mergeSettings({ translationEnabled: true, translationEngine: 'chrome-builtin' }),
    });
    expect(recovered.translatedText).toBe('恢复译文:Hello recovery');
    expect(chromeApi.create).toHaveBeenCalledTimes(2);

    // OpenCC zh-Hant -> zh-Hans fast path hits cache cleanly under local-nllb mode too
    const nllbSettings = mergeSettings({
      translationEnabled: true,
      translationEngine: 'local-nllb',
    });
    const openCcFirst = await coordinator.translate({
      text: '繁體中文測試',
      sourceLang: 'zh-Hant',
      targetLang: 'zh-Hans',
      settings: nllbSettings,
    });
    expect(openCcFirst.translatedText).toBe('繁体中文测试');
    expect(openCcFirst.fromCache).toBe(false);
    const openCcSecond = await coordinator.translate({
      text: '繁體中文測試',
      sourceLang: 'zh-Hant',
      targetLang: 'zh-Hans',
      settings: nllbSettings,
    });
    expect(openCcSecond.translatedText).toBe('繁体中文测试');
    expect(openCcSecond.fromCache).toBe(true);
    expect(
      coordinator.getCachedTranslation('zh-Hant', 'zh-Hans', '繁體中文測試', 'local-nllb')
    ).toBeDefined();
  });
});
