export interface LanguageEntry {
  code: string; // Canonical BCP-47 (e.g. 'zh-Hans', 'zh-Hant', 'en', 'ja')
  label: string; // Chinese UI display name
  nativeLabel: string;
  whisperCode: string; // Whisper ISO code (e.g. 'zh', 'en', 'ja')
  whisperName: string; // Whisper full language name
  chromeCode: string; // Chrome Built-in Translator BCP-47 tag
  floresCode: string; // NLLB-200 FLORES-200 tag
}

export const SUPPORTED_LANGUAGES: readonly LanguageEntry[] = [
  {
    code: 'zh-Hans',
    label: '简体中文',
    nativeLabel: '简体中文',
    whisperCode: 'zh',
    whisperName: 'chinese',
    chromeCode: 'zh',
    floresCode: 'zho_Hans',
  },
  {
    code: 'zh-Hant',
    label: '繁体中文',
    nativeLabel: '繁體中文',
    whisperCode: 'zh',
    whisperName: 'chinese',
    chromeCode: 'zh-Hant',
    floresCode: 'zho_Hant',
  },
  {
    code: 'en',
    label: '英语',
    nativeLabel: 'English',
    whisperCode: 'en',
    whisperName: 'english',
    chromeCode: 'en',
    floresCode: 'eng_Latn',
  },
  {
    code: 'ja',
    label: '日语',
    nativeLabel: '日本語',
    whisperCode: 'ja',
    whisperName: 'japanese',
    chromeCode: 'ja',
    floresCode: 'jpn_Jpan',
  },
  {
    code: 'ko',
    label: '韩语',
    nativeLabel: '한국어',
    whisperCode: 'ko',
    whisperName: 'korean',
    chromeCode: 'ko',
    floresCode: 'kor_Hang',
  },
  {
    code: 'fr',
    label: '法语',
    nativeLabel: 'Français',
    whisperCode: 'fr',
    whisperName: 'french',
    chromeCode: 'fr',
    floresCode: 'fra_Latn',
  },
  {
    code: 'de',
    label: '德语',
    nativeLabel: 'Deutsch',
    whisperCode: 'de',
    whisperName: 'german',
    chromeCode: 'de',
    floresCode: 'deu_Latn',
  },
  {
    code: 'es',
    label: '西班牙语',
    nativeLabel: 'Español',
    whisperCode: 'es',
    whisperName: 'spanish',
    chromeCode: 'es',
    floresCode: 'spa_Latn',
  },
  {
    code: 'ru',
    label: '俄语',
    nativeLabel: 'Русский',
    whisperCode: 'ru',
    whisperName: 'russian',
    chromeCode: 'ru',
    floresCode: 'rus_Cyrl',
  },
  {
    code: 'pt',
    label: '葡萄牙语',
    nativeLabel: 'Português',
    whisperCode: 'pt',
    whisperName: 'portuguese',
    chromeCode: 'pt',
    floresCode: 'por_Latn',
  },
  {
    code: 'it',
    label: '意大利语',
    nativeLabel: 'Italiano',
    whisperCode: 'it',
    whisperName: 'italian',
    chromeCode: 'it',
    floresCode: 'ita_Latn',
  },
  {
    code: 'ar',
    label: '阿拉伯语',
    nativeLabel: 'العربية',
    whisperCode: 'ar',
    whisperName: 'arabic',
    chromeCode: 'ar',
    floresCode: 'arb_Arab',
  },
  {
    code: 'vi',
    label: '越南语',
    nativeLabel: 'Tiếng Việt',
    whisperCode: 'vi',
    whisperName: 'vietnamese',
    chromeCode: 'vi',
    floresCode: 'vie_Latn',
  },
  {
    code: 'th',
    label: '泰语',
    nativeLabel: 'ไทย',
    whisperCode: 'th',
    whisperName: 'thai',
    chromeCode: 'th',
    floresCode: 'tha_Thai',
  },
  {
    code: 'id',
    label: '印尼语',
    nativeLabel: 'Bahasa Indonesia',
    whisperCode: 'id',
    whisperName: 'indonesian',
    chromeCode: 'id',
    floresCode: 'ind_Latn',
  },
  {
    code: 'nl',
    label: '荷兰语',
    nativeLabel: 'Nederlands',
    whisperCode: 'nl',
    whisperName: 'dutch',
    chromeCode: 'nl',
    floresCode: 'nld_Latn',
  },
  {
    code: 'pl',
    label: '波兰语',
    nativeLabel: 'Polski',
    whisperCode: 'pl',
    whisperName: 'polish',
    chromeCode: 'pl',
    floresCode: 'pol_Latn',
  },
  {
    code: 'tr',
    label: '土耳其语',
    nativeLabel: 'Türkçe',
    whisperCode: 'tr',
    whisperName: 'turkish',
    chromeCode: 'tr',
    floresCode: 'tur_Latn',
  },
  {
    code: 'uk',
    label: '乌克兰语',
    nativeLabel: 'Українська',
    whisperCode: 'uk',
    whisperName: 'ukrainian',
    chromeCode: 'uk',
    floresCode: 'ukr_Cyrl',
  },
] as const;

const BY_CODE = new Map<string, LanguageEntry>();
const BY_WHISPER_NAME = new Map<string, LanguageEntry>();
const BY_WHISPER_CODE = new Map<string, LanguageEntry>();

for (const entry of SUPPORTED_LANGUAGES) {
  BY_CODE.set(entry.code.toLowerCase(), entry);
  if (!BY_WHISPER_NAME.has(entry.whisperName.toLowerCase())) {
    BY_WHISPER_NAME.set(entry.whisperName.toLowerCase(), entry);
  }
  if (!BY_WHISPER_CODE.has(entry.whisperCode.toLowerCase())) {
    BY_WHISPER_CODE.set(entry.whisperCode.toLowerCase(), entry);
  }
}

/**
 * Normalizes arbitrary locale tags, Whisper tokens (<|ja|>), or language names
 * into canonical language codes (e.g. 'zh-Hans', 'zh-Hant', 'en', 'ja').
 */
export function normalizeLanguageCode(raw?: string | null): string {
  if (!raw) return 'unknown';

  const cleaned = raw
    .trim()
    .replace(/^<\|/, '')
    .replace(/\|>$/, '')
    .replace(/_/g, '-');

  if (!cleaned) return 'unknown';
  const lower = cleaned.toLowerCase();

  if (lower === 'auto' || lower === 'unknown' || lower === 'und') {
    return lower === 'auto' ? 'auto' : 'unknown';
  }

  // Handle Chinese variants explicitly
  if (lower === 'zh' || lower === 'chinese' || lower === 'cmn' || lower === 'yue') {
    return 'zh-Hans';
  }
  if (
    lower.startsWith('zh-tw') ||
    lower.startsWith('zh-hk') ||
    lower.startsWith('zh-mo') ||
    lower.includes('hant')
  ) {
    return 'zh-Hant';
  }
  if (
    lower.startsWith('zh-cn') ||
    lower.startsWith('zh-sg') ||
    lower.includes('hans')
  ) {
    return 'zh-Hans';
  }

  // Exact canonical match
  const exact = BY_CODE.get(lower);
  if (exact) return exact.code;

  // Whisper full name match (e.g. 'japanese', 'english')
  const byName = BY_WHISPER_NAME.get(lower);
  if (byName) return byName.code;

  // Primary subtag match (e.g. 'en-US' -> 'en', 'ja-JP' -> 'ja')
  const primary = lower.split('-')[0];
  if (primary === 'zh') return 'zh-Hans';
  const byPrimary = BY_CODE.get(primary) ?? BY_WHISPER_CODE.get(primary);
  if (byPrimary) return byPrimary.code;

  return primary;
}

export function getLanguageEntry(code: string): LanguageEntry | undefined {
  const normalized = normalizeLanguageCode(code);
  return BY_CODE.get(normalized.toLowerCase());
}

export function getLanguageLabel(code: string): string {
  if (!code || code === 'unknown') return '未识别';
  if (code === 'auto') return '自动检测';
  const entry = getLanguageEntry(code);
  return entry ? entry.label : code;
}

export function resolveTargetLanguage(
  targetPref: string,
  browserUiLang: string
): string {
  if (!targetPref || targetPref === 'auto') {
    const normalizedBrowser = normalizeLanguageCode(browserUiLang);
    return normalizedBrowser === 'unknown' ? 'zh-Hans' : normalizedBrowser;
  }
  const normalized = normalizeLanguageCode(targetPref);
  return normalized === 'unknown' ? 'zh-Hans' : normalized;
}

/**
 * Determines whether translation should run for a given source/target pair.
 */
export function shouldTranslateLanguage(
  sourceLang: string,
  targetLang: string,
  translationEnabled: boolean
): boolean {
  if (!translationEnabled) return false;

  const src = normalizeLanguageCode(sourceLang);
  const tgt = normalizeLanguageCode(targetLang);

  if (src === 'unknown' || src === 'auto' || tgt === 'unknown' || tgt === 'auto') {
    return false;
  }

  if (src === tgt) return false;

  // Whisper cannot reliably distinguish Simplified vs Traditional Chinese audio;
  // both spoken Mandarin tracks normalize to 'zh-Hans' from audio tokens.
  // If browser/target is zh-Hant and source is zh-Hans from audio, allow translation
  // only when explicitly targeting zh-Hant vs zh-Hans? Standard expectation:
  // Chinese audio with Chinese browser UI does not need translation unless scripts differ.
  return true;
}

export function toChromeTranslatorCode(canonical: string): string {
  const entry = getLanguageEntry(canonical);
  if (entry) return entry.chromeCode;
  return normalizeLanguageCode(canonical);
}

export function toFlores200Code(canonical: string): string | null {
  const entry = getLanguageEntry(canonical);
  return entry ? entry.floresCode : null;
}

export function toWhisperLanguageName(canonical: string): string | undefined {
  if (!canonical || canonical === 'auto') return undefined;
  const entry = getLanguageEntry(canonical);
  return entry?.whisperName;
}

/**
 * Lightweight Unicode script detector used to cross-check Whisper's audio language token
 * and prevent hallucinated language labels on CJK/Kana/Hangul/Cyrillic/Arabic text.
 */
export function detectScriptLanguageHint(text: string): string | null {
  const stripped = text.replace(/[\s\d\p{P}\p{S}]+/gu, '');
  if (stripped.length < 2) return null;

  let kanaCount = 0;
  let hanCount = 0;
  let hangulCount = 0;
  let cyrillicCount = 0;
  let arabicCount = 0;
  let thaiCount = 0;
  let latinCount = 0;

  for (const ch of stripped) {
    const cp = ch.codePointAt(0) ?? 0;
    if ((cp >= 0x3040 && cp <= 0x309f) || (cp >= 0x30a0 && cp <= 0x30ff)) {
      kanaCount++;
    } else if (
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0x3400 && cp <= 0x4dbf)
    ) {
      hanCount++;
    } else if (
      (cp >= 0xac00 && cp <= 0xd7af) ||
      (cp >= 0x1100 && cp <= 0x11ff)
    ) {
      hangulCount++;
    } else if (cp >= 0x0400 && cp <= 0x04ff) {
      cyrillicCount++;
    } else if (cp >= 0x0600 && cp <= 0x06ff) {
      arabicCount++;
    } else if (cp >= 0x0e00 && cp <= 0x0e7f) {
      thaiCount++;
    } else if ((cp >= 0x0041 && cp <= 0x007a) || (cp >= 0x00c0 && cp <= 0x024f)) {
      latinCount++;
    }
  }

  const total = stripped.length;
  if (kanaCount >= 2 || (kanaCount >= 1 && kanaCount + hanCount >= total * 0.5)) {
    return 'ja';
  }
  if (hangulCount >= 2 && hangulCount / total >= 0.35) {
    return 'ko';
  }
  if (hanCount >= 2 && hanCount / total >= 0.45 && kanaCount === 0) {
    return 'zh-Hans';
  }
  if (cyrillicCount >= 3 && cyrillicCount / total >= 0.45) {
    return 'ru';
  }
  if (arabicCount >= 3 && arabicCount / total >= 0.45) {
    return 'ar';
  }
  if (thaiCount >= 3 && thaiCount / total >= 0.45) {
    return 'th';
  }
  if (latinCount >= 4 && latinCount / total >= 0.7) {
    return 'latin';
  }

  return null;
}

/**
 * Combines Whisper language detection token, Unicode script verification,
 * and a rolling majority window so short ambiguous interjections do not flip languages.
 */
export function stabilizeDetectedLanguage(
  whisperRawLang: string | null | undefined,
  text: string,
  history: string[],
  maxWindow = 5
): string {
  const whisperNorm = normalizeLanguageCode(whisperRawLang);
  const scriptHint = detectScriptLanguageHint(text);

  let candidate = whisperNorm;

  // Script overrides clear contradictions (e.g., Kana or pure Han text labeled as English/Korean)
  if (scriptHint === 'ja') {
    candidate = 'ja';
  } else if (scriptHint === 'ko') {
    candidate = 'ko';
  } else if (
    scriptHint === 'zh-Hans' &&
    candidate !== 'zh-Hans' &&
    candidate !== 'zh-Hant' &&
    candidate !== 'ja'
  ) {
    candidate = 'zh-Hans';
  } else if (scriptHint === 'th') {
    candidate = 'th';
  } else if (scriptHint && scriptHint !== 'latin' && candidate === 'unknown') {
    candidate = scriptHint;
  } else if (scriptHint === 'latin' && (candidate === 'unknown' || candidate === 'zh-Hans' || candidate === 'ja' || candidate === 'ko')) {
    // If Whisper emitted pure Latin script while labeling CJK, prefer English or recent Latin history
    const recentLatin = [...history]
      .reverse()
      .find((lang) => !['zh-Hans', 'zh-Hant', 'ja', 'ko', 'ru', 'ar', 'th', 'unknown'].includes(lang));
    candidate = recentLatin ?? 'en';
  }

  if (candidate === 'unknown') {
    if (history.length > 0) {
      return history[history.length - 1];
    }
    return 'unknown';
  }

  // For very short utterances (< 6 non-space chars), resist single-chunk flip
  // unless the recognized text carries an unambiguous non-Latin script (e.g. Hanzi/Kana/Hangul).
  const compactLen = text.replace(/\s+/g, '').length;
  const hasDistinctNonLatinScript = Boolean(scriptHint && scriptHint !== 'latin');
  if (compactLen < 6 && history.length >= 2 && !hasDistinctNonLatinScript) {
    const counts = new Map<string, number>();
    for (const lang of history.slice(-maxWindow)) {
      counts.set(lang, (counts.get(lang) ?? 0) + 1);
    }
    let dominant = candidate;
    let dominantCount = 0;
    for (const [lang, count] of counts) {
      if (count > dominantCount) {
        dominant = lang;
        dominantCount = count;
      }
    }
    if (dominantCount >= 2 && dominant !== candidate) {
      return dominant;
    }
  }

  history.push(candidate);
  if (history.length > maxWindow) {
    history.splice(0, history.length - maxWindow);
  }

  return candidate;
}
