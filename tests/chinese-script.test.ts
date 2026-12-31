import { describe, expect, it } from 'vitest';
import {
  normalizeSubtitleTextForLanguage,
  toSimplifiedChinese,
} from '@/shared/chinese-script';

describe('chinese-script (Traditional -> Simplified normalization)', () => {
  it('converts standard Traditional Chinese and OpenCC context-sensitive phrases accurately', () => {
    expect(toSimplifiedChinese('你們打算說什麼？出探事件比你開啟上。')).toBe(
      '你们打算说什么？出探事件比你开启上。'
    );
    expect(toSimplifiedChinese('我是快樂高的，看難次健康，今天來事天王俊興。')).toBe(
      '我是快乐高的，看难次健康，今天来事天王俊兴。'
    );
    expect(
      toSimplifiedChinese('頭髮乾脆乾淨餅乾皇后以後發現複雜重複聯繫製作裏面之後標準已經為什嗎')
    ).toBe('头发干脆干净饼干皇后以后发现复杂重复联系制作里面之后标准已经为什吗');
    expect(toSimplifiedChinese('臺灣臺北裏邊大眾連線衛生群眾說法')).toBe(
      '台湾台北里边大众连线卫生群众说法'
    );
  });

  it('converts HK/TW variants and leaked Japanese Shinjitai glyphs into Mainland Simplified Chinese', () => {
    expect(toSimplifiedChinese('衞生環境下妳和牠都非常開心')).toBe(
      '卫生环境下你和它都非常开心'
    );
    expect(toSimplifiedChinese('経済と歴史、天気、動画の翻訳、実行、実际、東京駅、黒黙')).toBe(
      '经济と历史、天气、动画の翻译、实行、实际、东京站、黑默'
    );
    expect(toSimplifiedChinese('聽著他說，看著她笑，穿著新衣；这是著名著作与显著成果。')).toBe(
      '听着他说，看着她笑，穿着新衣；这是著名著作与显著成果。'
    );
  });

  it('is idempotent on standard Simplified Chinese and non-CJK text', () => {
    const simplified =
      '这是标准简体中文：软件、硬件、皇后、头发、干燥、饼干、发现、联系、里面、后面、芸豆、芸芸众生。Hello 123!';
    expect(toSimplifiedChinese(simplified)).toBe(simplified);
    expect(toSimplifiedChinese('')).toBe('');
  });

  it('applies simplification only when target language resolves to zh-Hans', () => {
    const trad = '這是一個繁體字幕測試';
    expect(normalizeSubtitleTextForLanguage(trad, 'zh-Hans')).toBe(
      '这是一个繁体字幕测试'
    );
    expect(normalizeSubtitleTextForLanguage(trad, 'zh-CN')).toBe(
      '这是一个繁体字幕测试'
    );
    expect(normalizeSubtitleTextForLanguage(trad, 'zh-Hant')).toBe(trad);
    expect(normalizeSubtitleTextForLanguage('Hello world', 'en')).toBe(
      'Hello world'
    );
  });
});
