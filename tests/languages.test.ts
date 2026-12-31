import { describe, expect, it } from 'vitest';
import {
  detectScriptLanguageHint,
  normalizeLanguageCode,
  resolveTargetLanguage,
  shouldTranslateLanguage,
  stabilizeDetectedLanguage,
  toChromeTranslatorCode,
  toFlores200Code,
  toWhisperLanguageName,
} from '@/shared/languages';

describe('languages utilities', () => {
  it('normalizes browser UI locales and Whisper language tokens', () => {
    expect(normalizeLanguageCode('zh-CN')).toBe('zh-Hans');
    expect(normalizeLanguageCode('zh_SG')).toBe('zh-Hans');
    expect(normalizeLanguageCode('zh-TW')).toBe('zh-Hant');
    expect(normalizeLanguageCode('zh-HK')).toBe('zh-Hant');
    expect(normalizeLanguageCode('en-US')).toBe('en');
    expect(normalizeLanguageCode('ja-JP')).toBe('ja');
    expect(normalizeLanguageCode('<|ja|>')).toBe('ja');
    expect(normalizeLanguageCode('<|zh|>')).toBe('zh-Hans');
    expect(normalizeLanguageCode('japanese')).toBe('ja');
    expect(normalizeLanguageCode('english')).toBe('en');
    expect(normalizeLanguageCode('')).toBe('unknown');
  });

  it('resolves browser default language vs manual target override', () => {
    expect(resolveTargetLanguage('auto', 'zh-CN')).toBe('zh-Hans');
    expect(resolveTargetLanguage('auto', 'zh-TW')).toBe('zh-Hant');
    expect(resolveTargetLanguage('auto', 'en-US')).toBe('en');
    expect(resolveTargetLanguage('ja', 'zh-CN')).toBe('ja');
    expect(resolveTargetLanguage('en', 'zh-CN')).toBe('en');
  });

  it('decides accurately when translation should run or be skipped', () => {
    // Foreign language -> browser default => translate
    expect(shouldTranslateLanguage('ja', 'zh-Hans', true)).toBe(true);
    expect(shouldTranslateLanguage('en', 'zh-Hans', true)).toBe(true);
    // Same language as browser default => skip
    expect(shouldTranslateLanguage('zh-Hans', 'zh-Hans', true)).toBe(false);
    expect(shouldTranslateLanguage('en', 'en', true)).toBe(false);
    // Manually turned off => skip even when languages differ
    expect(shouldTranslateLanguage('ja', 'zh-Hans', false)).toBe(false);
    // Unknown source => skip
    expect(shouldTranslateLanguage('unknown', 'zh-Hans', true)).toBe(false);
  });

  it('maps canonical codes to Chrome Translator, FLORES-200, and Whisper names', () => {
    expect(toChromeTranslatorCode('zh-Hans')).toBe('zh');
    expect(toChromeTranslatorCode('zh-Hant')).toBe('zh-Hant');
    expect(toChromeTranslatorCode('ja')).toBe('ja');

    expect(toFlores200Code('zh-Hans')).toBe('zho_Hans');
    expect(toFlores200Code('zh-Hant')).toBe('zho_Hant');
    expect(toFlores200Code('en')).toBe('eng_Latn');
    expect(toFlores200Code('ja')).toBe('jpn_Jpan');
    expect(toFlores200Code('ko')).toBe('kor_Hang');

    expect(toWhisperLanguageName('ja')).toBe('japanese');
    expect(toWhisperLanguageName('auto')).toBeUndefined();
  });

  it('detects script hints and stabilizes short ambiguous utterances', () => {
    expect(detectScriptLanguageHint('こんにちは世界')).toBe('ja');
    expect(detectScriptLanguageHint('안녕하세요 반갑습니다')).toBe('ko');
    expect(detectScriptLanguageHint('欢迎来到哔哩哔哩')).toBe('zh-Hans');
    expect(detectScriptLanguageHint('Привет мир')).toBe('ru');

    // Script overrides wrong Whisper tag (Kana text tagged as zh)
    const history: string[] = [];
    expect(stabilizeDetectedLanguage('zh', '今日はいい天気ですね', history)).toBe('ja');

    // Short English interjection inside Japanese speech keeps dominant language
    const jaHistory = ['ja', 'ja', 'ja'];
    expect(stabilizeDetectedLanguage('en', 'OK!', jaHistory)).toBe('ja');

    // Clear long English sentence shifts language naturally
    expect(
      stabilizeDetectedLanguage('en', 'Welcome back to our channel everyone', jaHistory)
    ).toBe('en');

    // Short pure Chinese phrases must NEVER be reverted to English even after English history
    const enHistory = ['en', 'en', 'en'];
    expect(stabilizeDetectedLanguage('en', '大家好', enHistory)).toBe('zh-Hans');
    expect(stabilizeDetectedLanguage('ko', '眼神可以活', enHistory)).toBe('zh-Hans');

    // 2-char Hangul SFX hallucination inside an established Japanese video stays Japanese
    const strongJaHistory = ['ja', 'ja', 'ja', 'ja', 'ja'];
    expect(stabilizeDetectedLanguage('ko', '고기.', strongJaHistory)).toBe('ja');
    // Longer genuine Korean utterance still switches cleanly to Korean
    expect(stabilizeDetectedLanguage('ko', '안녕하세요', strongJaHistory)).toBe('ko');
  });
});
