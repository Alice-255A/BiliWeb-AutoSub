import * as OpenCC from 'opencc-js/t2cn';
import * as OpenCC_Cn2t from 'opencc-js/cn2t';
import { normalizeLanguageCode } from './languages';

type ConverterFn = (input: string) => string;

let cachedT2CnConverter: ConverterFn | null = null;
let cachedCn2TConverter: ConverterFn | null = null;

/**
 * Supplemental mappings for HK/TW Traditional variants and Japanese Shinjitai glyphs
 * that OpenCC's base `t -> cn` table leaves unconverted, ensuring translated or
 * Whisper-transcribed Simplified Chinese subtitles never leak Traditional/variant forms.
 * Every key here is strictly non-Mainland-Simplified (never alters valid Simplified Chinese).
 */
const SUPPLEMENTAL_TO_SIMPLIFIED: Readonly<Record<string, string>> = {
  // HK / TW Traditional variants
  衞: '卫',
  妳: '你',
  牠: '它',
  飜: '翻',
  甁: '瓶',
  // Common Japanese Shinjitai bleed-through from ja -> zh translation
  気: '气',
  実: '实',
  発: '发',
  経: '经',
  済: '济',
  歴: '历',
  変: '变',
  検: '检',
  択: '择',
  読: '读',
  売: '卖',
  広: '广',
  戦: '战',
  剣: '剑',
  悪: '恶',
  薬: '药',
  絵: '绘',
  図: '图',
  鉄: '铁',
  帰: '归',
  転: '转',
  軽: '轻',
  遅: '迟',
  雑: '杂',
  頼: '赖',
  騒: '骚',
  闘: '斗',
  黒: '黑',
  黙: '默',
  歯: '齿',
  齢: '龄',
  桜: '樱',
  竜: '龙',
  聴: '听',
  満: '满',
  辺: '边',
  銭: '钱',
  県: '县',
  観: '观',
  焼: '烧',
  獣: '兽',
  脳: '脑',
  臓: '脏',
  訳: '译',
  譲: '让',
  豊: '丰',
  賛: '赞',
  拡: '扩',
  挙: '举',
  撃: '击',
  価: '价',
  仮: '假',
  両: '两',
  児: '儿',
  円: '圆',
  処: '处',
  労: '劳',
  効: '效',
  勧: '劝',
  単: '单',
  厳: '严',
  収: '收',
  営: '营',
  団: '团',
  囲: '围',
  圧: '压',
  塩: '盐',
  増: '增',
  壊: '坏',
  奨: '奖',
  対: '对',
  専: '专',
  巻: '卷',
  帯: '带',
  庁: '厅',
  応: '应',
  廃: '废',
  従: '从',
  徳: '德',
  徴: '征',
  悩: '恼',
  戯: '戏',
  抜: '拔',
  拠: '据',
  挿: '插',
  捜: '搜',
  揺: '摇',
  摂: '摄',
  斉: '齐',
  斎: '斋',
  暁: '晓',
  暦: '历',
  栄: '荣',
  桟: '栈',
  楽: '乐',
  様: '样',
  権: '权',
  歓: '欢',
  歩: '步',
  毎: '每',
  沢: '泽',
  浄: '净',
  涙: '泪',
  渇: '渴',
  渋: '涩',
  渓: '溪',
  滝: '泷',
  瀬: '濑',
  犠: '牺',
  猟: '猎',
  砕: '碎',
  稲: '稻',
  穂: '穗',
  穏: '稳',
  粋: '粹',
  続: '续',
  総: '总',
  縁: '缘',
  縄: '绳',
  縦: '纵',
  繊: '纤',
  粛: '肃',
  舗: '铺',
  荘: '庄',
  薫: '熏',
  蛍: '萤',
  覇: '霸',
  覚: '觉',
  覧: '览',
  逓: '递',
  郷: '乡',
  酔: '醉',
  醸: '酿',
  釈: '释',
  鉱: '矿',
  鋳: '铸',
  関: '关',
  陥: '陷',
  険: '险',
  隠: '隐',
  隣: '邻',
  霊: '灵',
  顕: '显',
  駆: '驱',
  験: '验',
  髪: '发',
  鶏: '鸡',
  麺: '面',
  駅: '站',
};

const SUPPLEMENTAL_REGEX = new RegExp(
  `[${Object.keys(SUPPLEMENTAL_TO_SIMPLIFIED).join('')}]`,
  'gu'
);

// Unambiguous verb + aspect particle `著` -> `着` patterns left unconverted by OpenCC `t2cn`
// (preserves legitimate Mainland `著` nouns like 著名/著作/显著/原著/专著/作者/编著).
const ASPECT_ZHE_REGEX =
  /(?<=[听看穿说写想坐站走拿带留抱等找睡醒学用做笑哭盯跟朝沿靠顺趁凭接连活藏忙急累痛冷饿冻烫伤碰摸望瞧指举扛提抓握踩骑开关放摆挂贴铺盖压挤围绕念记盼瞒宠惯护守陪拉牵扶背搂亲咬吹打喝吃跑跳唱读问帮教玩画算数试滚飘浮飞沉落流洒滴冒闪亮照刮下结融燃烧烤煮蒸煎炒变长躺趴蹲跪])著/gu;

function getT2CnConverter(): ConverterFn {
  if (!cachedT2CnConverter) {
    cachedT2CnConverter = OpenCC.Converter({ from: 't', to: 'cn' });
  }
  return cachedT2CnConverter;
}

function getCn2TConverter(): ConverterFn {
  if (!cachedCn2TConverter) {
    cachedCn2TConverter = OpenCC_Cn2t.Converter({ from: 'cn', to: 't' });
  }
  return cachedCn2TConverter;
}

/**
 * Converts Simplified Chinese into Traditional Chinese (`zh-Hant`) locally via OpenCC.
 */
export function toTraditionalChinese(text: string): string {
  if (!text) return text;
  return getCn2TConverter()(text);
}

/**
 * Converts Traditional Chinese (including HK/TW variants and common Japanese Shinjitai
 * bleed-through) into standard Mainland Simplified Chinese (`zh-Hans`).
 * Safe and idempotent on text that is already Simplified Chinese or non-CJK.
 */
export function toSimplifiedChinese(text: string): string {
  if (!text) return text;
  const converted = getT2CnConverter()(text);
  return converted
    .replace(SUPPLEMENTAL_REGEX, (ch) => SUPPLEMENTAL_TO_SIMPLIFIED[ch] ?? ch)
    .replace(ASPECT_ZHE_REGEX, '着');
}

/**
 * Normalizes output subtitle text according to the target canonical language.
 * When targeting Simplified Chinese (`zh-Hans`), enforces strict Simplified Chinese script.
 */
export function normalizeSubtitleTextForLanguage(
  text: string,
  targetLang: string
): string {
  if (!text) return text;
  if (normalizeLanguageCode(targetLang) === 'zh-Hans') {
    return toSimplifiedChinese(text);
  }
  return text;
}
