export interface SpeechSegment {
  startTimeSec: number;
  endTimeSec: number;
  audio: Float32Array;
}

export interface VadOptions {
  sampleRate?: number;
  energyThreshold?: number;
  minSpeechSec?: number;
  minSilenceSec?: number;
  maxChunkSec?: number;
  padSec?: number;
}

const TARGET_SAMPLE_RATE = 16000;

/**
 * Mixes arbitrary multi-channel planar audio into a single mono Float32Array.
 */
export function mixChannelsToMono(channels: Float32Array[]): Float32Array {
  if (!channels || channels.length === 0) {
    return new Float32Array(0);
  }
  if (channels.length === 1) {
    return new Float32Array(channels[0]);
  }

  let length = channels[0].length;
  for (let c = 1; c < channels.length; c++) {
    if (channels[c].length < length) {
      length = channels[c].length;
    }
  }

  const out = new Float32Array(length);
  const scale = 1 / channels.length;
  for (let c = 0; c < channels.length; c++) {
    const ch = channels[c];
    for (let i = 0; i < length; i++) {
      out[i] += ch[i] * scale;
    }
  }
  return out;
}

/**
 * Resamples mono PCM audio to 16 kHz.
 * Applies a triangular low-pass prefilter when downsampling (e.g., 44.1/48 kHz -> 16 kHz)
 * to suppress aliasing while preserving speech-band clarity, and linear interpolation otherwise.
 */
export function resampleTo16kMono(
  input: Float32Array,
  inputSampleRate: number
): Float32Array {
  if (!input || input.length === 0 || !Number.isFinite(inputSampleRate) || inputSampleRate <= 0) {
    return new Float32Array(0);
  }

  if (inputSampleRate === TARGET_SAMPLE_RATE) {
    return new Float32Array(input);
  }

  const ratio = inputSampleRate / TARGET_SAMPLE_RATE;
  const outLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLength);
  const lastIndex = input.length - 1;

  if (ratio > 1.05) {
    // Downsampling: triangular low-pass kernel centered at each fractional source position
    const radius = ratio;
    for (let i = 0; i < outLength; i++) {
      const center = i * ratio;
      const start = Math.max(0, Math.floor(center - radius));
      const end = Math.min(lastIndex, Math.ceil(center + radius));
      let weightedSum = 0;
      let weightTotal = 0;

      for (let j = start; j <= end; j++) {
        const weight = 1 - Math.abs(j - center) / radius;
        if (weight > 0) {
          weightedSum += input[j] * weight;
          weightTotal += weight;
        }
      }

      if (weightTotal > 0) {
        out[i] = weightedSum / weightTotal;
      } else {
        const nearest = Math.min(lastIndex, Math.max(0, Math.round(center)));
        out[i] = input[nearest];
      }
    }
  } else {
    // Upsampling or near-unity rate: linear interpolation
    for (let i = 0; i < outLength; i++) {
      const srcPos = i * ratio;
      const idx0 = Math.floor(srcPos);
      const idx1 = Math.min(lastIndex, idx0 + 1);
      const frac = srcPos - idx0;
      out[i] = input[idx0] * (1 - frac) + input[idx1] * frac;
    }
  }

  return out;
}

/**
 * Computes root-mean-square energy of a PCM buffer.
 */
export function computeRmsEnergy(samples: Float32Array): number {
  if (!samples || samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples.length);
}

function computeFrameMetrics(
  samples: Float32Array,
  start: number,
  end: number
): { rms: number; zcr: number } {
  const len = end - start;
  if (len <= 0) return { rms: 0, zcr: 0 };

  let sumSq = 0;
  let crossings = 0;
  let prev = samples[start];
  sumSq += prev * prev;

  for (let i = start + 1; i < end; i++) {
    const cur = samples[i];
    sumSq += cur * cur;
    if ((cur >= 0 && prev < 0) || (cur < 0 && prev >= 0)) {
      crossings++;
    }
    prev = cur;
  }

  const rms = Math.sqrt(sumSq / len);
  const zcr = len > 1 ? crossings / (len - 1) : 0;
  return { rms, zcr };
}

/**
 * Energy + zero-crossing-rate Voice Activity Detector operating on 30ms frames.
 * Filters pure silence / DC / non-speech, merges brief intra-speech gaps, and splits
 * long continuous segments (> maxChunkSec) at lowest-energy local dips.
 */
export function segmentSpeechWithVad(
  pcm16k: Float32Array,
  baseStartSec: number,
  options?: VadOptions
): SpeechSegment[] {
  if (!pcm16k || pcm16k.length === 0) {
    return [];
  }

  const sampleRate = options?.sampleRate ?? TARGET_SAMPLE_RATE;
  const energyThreshold = options?.energyThreshold ?? 0.012;
  const minSpeechSec = options?.minSpeechSec ?? 0.25;
  const minSilenceSec = options?.minSilenceSec ?? 0.45;
  const maxChunkSec = options?.maxChunkSec ?? 10;
  const padSec = options?.padSec ?? 0.15;

  const frameSec = 0.03; // 30ms frames
  const frameSamples = Math.max(1, Math.round(sampleRate * frameSec));
  const numFrames = Math.ceil(pcm16k.length / frameSamples);

  const frameRms = new Float32Array(numFrames);
  const frameActive = new Uint8Array(numFrames);

  for (let f = 0; f < numFrames; f++) {
    const start = f * frameSamples;
    const end = Math.min(pcm16k.length, start + frameSamples);
    const { rms, zcr } = computeFrameMetrics(pcm16k, start, end);
    frameRms[f] = rms;

    // Require sufficient RMS energy and plausible speech zero-crossing rate
    // (rejects pure DC offset zcr ~ 0 and pure Nyquist alternation zcr ~ 1).
    if (rms >= energyThreshold && zcr >= 0.002 && zcr <= 0.85) {
      frameActive[f] = 1;
    }
  }

  const minSpeechFrames = Math.max(1, Math.round(minSpeechSec / frameSec));
  const minSilenceFrames = Math.max(1, Math.round(minSilenceSec / frameSec));
  const padFrames = Math.max(0, Math.round(padSec / frameSec));
  const maxChunkFrames = Math.max(1, Math.round(maxChunkSec / frameSec));

  // Group active frames into contiguous regions, bridging silence gaps < minSilenceFrames
  interface FrameInterval {
    start: number;
    end: number; // exclusive
  }

  const rawRegions: FrameInterval[] = [];
  let regionStart = -1;
  let lastActive = -1;
  let silenceRun = 0;

  for (let f = 0; f < numFrames; f++) {
    if (frameActive[f] === 1) {
      if (regionStart === -1) {
        regionStart = f;
      }
      lastActive = f;
      silenceRun = 0;
    } else if (regionStart !== -1) {
      silenceRun++;
      if (silenceRun >= minSilenceFrames) {
        if (lastActive + 1 - regionStart >= minSpeechFrames) {
          rawRegions.push({ start: regionStart, end: lastActive + 1 });
        }
        regionStart = -1;
        lastActive = -1;
        silenceRun = 0;
      }
    }
  }

  if (regionStart !== -1 && lastActive + 1 - regionStart >= minSpeechFrames) {
    rawRegions.push({ start: regionStart, end: lastActive + 1 });
  }

  if (rawRegions.length === 0) {
    return [];
  }

  // Apply padding and merge overlapping padded regions
  const paddedRegions: FrameInterval[] = [];
  for (const reg of rawRegions) {
    const pStart = Math.max(0, reg.start - padFrames);
    const pEnd = Math.min(numFrames, reg.end + padFrames);
    const prev = paddedRegions[paddedRegions.length - 1];
    if (prev && pStart <= prev.end) {
      prev.end = Math.max(prev.end, pEnd);
    } else {
      paddedRegions.push({ start: pStart, end: pEnd });
    }
  }

  // Compute 3-frame smoothed RMS for stable local minimum search
  const smoothedRms = new Float32Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    const prev = f > 0 ? frameRms[f - 1] : frameRms[f];
    const next = f + 1 < numFrames ? frameRms[f + 1] : frameRms[f];
    smoothedRms[f] = (prev + frameRms[f] + next) / 3;
  }

  // Split long segments (> maxChunkFrames) at the lowest-energy dip in the trailing half
  const finalRegions: FrameInterval[] = [];
  for (const reg of paddedRegions) {
    let cursor = reg.start;
    while (reg.end - cursor > maxChunkFrames) {
      const searchStart = Math.min(
        reg.end - 1,
        cursor + Math.max(1, Math.floor(maxChunkFrames * 0.5))
      );
      const searchEnd = Math.min(reg.end - 1, cursor + maxChunkFrames);

      let bestSplit = searchEnd;
      let minEnergy = Number.POSITIVE_INFINITY;
      for (let f = searchStart; f <= searchEnd; f++) {
        if (smoothedRms[f] < minEnergy) {
          minEnergy = smoothedRms[f];
          bestSplit = f;
        }
      }

      // Ensure progress even in degenerate cases
      if (bestSplit <= cursor) {
        bestSplit = Math.min(reg.end, cursor + maxChunkFrames);
      }

      finalRegions.push({ start: cursor, end: bestSplit });
      cursor = bestSplit;
    }

    if (reg.end > cursor) {
      finalRegions.push({ start: cursor, end: reg.end });
    }
  }

  // Slice audio and convert frame indices to timestamps
  const segments: SpeechSegment[] = [];
  for (const reg of finalRegions) {
    const startSample = Math.max(0, reg.start * frameSamples);
    const endSample = Math.min(pcm16k.length, reg.end * frameSamples);
    if (endSample <= startSample) continue;

    segments.push({
      startTimeSec: baseStartSec + startSample / sampleRate,
      endTimeSec: baseStartSec + endSample / sampleRate,
      audio: pcm16k.slice(startSample, endSample),
    });
  }

  return segments;
}

const NOISE_MARKER_PATTERN =
  /[\[\(（【]\s*(?:music|applause|laughter|laughing|silence|blank[_\s-]?audio|inaudible|noise|cheering|sigh|cough|bgm|sound|upbeat\s+music|soft\s+music|background\s+music|音乐|音樂|背景音乐|背景音樂|掌声|掌聲|笑声|笑聲|鼓掌|沉默|静音|靜音|雑音|音楽|拍手|笑|笑い|無音|音楽再生|음악|박수|웃음)\s*[\]\)）】]/gi;

/**
 * Cleans Whisper output by removing special tokens (<|...|>) and non-speech
 * noise markers ([Music], (音楽), ♪, etc.).
 */
export function cleanRecognizedText(text: string): string {
  if (!text) return '';

  let cleaned = text
    // Strip Whisper control/timestamp/language tokens
    .replace(/<\|[^|]*\|>/g, ' ')
    // Strip known bracketed sound/music tags
    .replace(NOISE_MARKER_PATTERN, ' ')
    // Collapse whitespace
    .replace(/\s+/g, ' ')
    .trim();

  // If the remaining text consists only of musical notes, brackets, or decorative symbols, drop it
  const withoutMusicSymbols = cleaned
    .replace(/[♪♫♬♩🎵🎶\s.,!?;:…~—\-()[\]（）【】「」『』""''`]+/g, '')
    .trim();
  if (!withoutMusicSymbols) {
    return '';
  }

  // Strip stray leading/trailing musical note markers around actual speech
  cleaned = cleaned.replace(/^[♪♫♬♩🎵🎶\s]+|[♪♫♬♩🎵🎶\s]+$/g, '').trim();

  return cleaned;
}

const SUBSTRING_GHOST_PATTERNS: readonly RegExp[] = [
  /请不吝点赞/,
  /点赞订阅转发/,
  /转发打赏/,
  /字幕由/,
  /由.{0,16}提供字幕/,
  /优优独播剧场/,
  /明镜与点点/,
  /未经作者授权禁止转载/,
  /ご視聴ありがとうございま/,
  /ご覧いただきありがとうございま/,
  /チャンネル登録(?:よろしく|お願い)/,
  /字幕は自動生成/,
  /thanks?\s+for\s+watching/i,
  /thank\s+you\s+for\s+watching/i,
  /thanks?\s+for\s+listening/i,
  /thank\s+you\s+for\s+listening/i,
  /please\s+(?:like\s+and\s+)?subscribe/i,
  /subtitles?\s+by\b/i,
  /captions?\s+by\b/i,
  /transcribed\s+by\b/i,
  /amara\.org/i,
  /mbc\s*뉴스/i,
  /kbs\s*뉴스/i,
  /sbs\s*뉴스/i,
  /시청해주셔서\s*감사합니다/,
  /구독과\s*좋아요/,
];

const EXACT_GHOST_PHRASES = new Set<string>([
  '感谢观看',
  '感谢收看',
  '谢谢观看',
  '谢谢收看',
  '欢迎订阅',
  '请订阅',
  '中文字幕',
  '字幕制作',
  '字幕提供',
  '字幕组',
  'cc字幕',
  'music',
  'applause',
  'laughter',
  'silence',
  'bye',
  'byebye',
  'you',
  'i',
  'thankyou',
  'thanks',
  'thankyousomuch',
  'thankyouverymuch',
  'yourewelcome',
  'imsorry',
  'uh',
  'um',
  'hmm',
  'hm',
  '응',
  '아아아',
]);

function hasAbnormalRepetition(cleaned: string): boolean {
  const compact = cleaned.replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
  if (compact.length === 0) return true;

  // Single non-digit character repeated 6+ times consecutively (e.g. "啊啊啊啊啊啊啊啊")
  if (/([^\d])\1{5,}/u.test(compact)) {
    return true;
  }

  // Repeated substring n-gram (length 2..16) occurring 4+ times consecutively
  if (/(.{2,16})\1{3,}/u.test(compact)) {
    return true;
  }

  // Extremely low character diversity over a long string (e.g. "abababababab")
  if (compact.length >= 10) {
    const unique = new Set(compact);
    if (unique.size <= 2) {
      return true;
    }
  }

  // Word-level repetition loops for space-delimited languages (e.g. "the the the the")
  const words = cleaned
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  if (words.length >= 4) {
    for (let n = 1; n <= Math.min(5, Math.floor(words.length / 4)); n++) {
      let run = 1;
      for (let i = n; i + n <= words.length; i += n) {
        let same = true;
        for (let k = 0; k < n; k++) {
          if (words[i + k] !== words[i - n + k]) {
            same = false;
            break;
          }
        }
        if (same) {
          run++;
          if (run >= 4) {
            return true;
          }
        } else {
          run = 1;
        }
      }
    }
  }

  return false;
}

/**
 * Detects Whisper silence hallucinations, ghost boilerplate phrases (ZH/JA/EN/KO),
 * empty/punctuation-only strings, and degenerate character or n-gram repetition loops.
 */
export function isLikelyHallucination(text: string): boolean {
  const cleaned = cleanRecognizedText(text);
  if (!cleaned) return true;

  // Must contain at least one letter, ideograph, kana, hangul, or digit
  const meaningful = cleaned.replace(/[\s\p{P}\p{S}]+/gu, '');
  if (!meaningful) return true;

  for (const pattern of SUBSTRING_GHOST_PATTERNS) {
    if (pattern.test(cleaned)) {
      return true;
    }
  }

  const normalizedExact = meaningful.toLowerCase();
  if (EXACT_GHOST_PHRASES.has(normalizedExact)) {
    return true;
  }

  if (hasAbnormalRepetition(cleaned)) {
    return true;
  }

  return false;
}
