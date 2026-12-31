import { describe, expect, it } from 'vitest';
import {
  cleanRecognizedText,
  computeRmsEnergy,
  isLikelyHallucination,
  mixChannelsToMono,
  resampleTo16kMono,
  segmentSpeechWithVad,
} from '@/audio/resampler-vad';

function generateSineWave(
  freqHz: number,
  sampleRate: number,
  durationSec: number,
  amplitude = 0.5
): Float32Array {
  const len = Math.round(sampleRate * durationSec);
  const out = new Float32Array(len);
  const omega = (2 * Math.PI * freqHz) / sampleRate;
  for (let i = 0; i < len; i++) {
    out[i] = amplitude * Math.sin(omega * i);
  }
  return out;
}

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return normA > 0 && normB > 0 ? dot / Math.sqrt(normA * normB) : 0;
}

function estimateFrequencyHz(samples: Float32Array, sampleRate: number): number {
  let crossings = 0;
  for (let i = 1; i < samples.length; i++) {
    if (
      (samples[i] >= 0 && samples[i - 1] < 0) ||
      (samples[i] < 0 && samples[i - 1] >= 0)
    ) {
      crossings++;
    }
  }
  const durationSec = samples.length / sampleRate;
  return crossings / (2 * durationSec);
}

describe('mixChannelsToMono', () => {
  it('handles empty, mono, stereo, and unequal-length multi-channel buffers', () => {
    expect(mixChannelsToMono([]).length).toBe(0);

    const mono = new Float32Array([0.2, -0.4, 0.8]);
    const monoCopy = mixChannelsToMono([mono]);
    expect(Array.from(monoCopy)).toEqual(Array.from(mono));
    monoCopy[0] = 0;
    expect(mono[0]).toBeCloseTo(0.2, 6);

    const left = new Float32Array([1.0, 0.0, -0.5, 0.4]);
    const right = new Float32Array([0.0, 1.0, -0.5]);
    const mixed = mixChannelsToMono([left, right]);
    expect(mixed.length).toBe(3);
    expect(mixed[0]).toBeCloseTo(0.5, 6);
    expect(mixed[1]).toBeCloseTo(0.5, 6);
    expect(mixed[2]).toBeCloseTo(-0.5, 6);
  });
});

describe('resampleTo16kMono & computeRmsEnergy', () => {
  it('computes RMS energy accurately', () => {
    expect(computeRmsEnergy(new Float32Array(0))).toBe(0);
    expect(computeRmsEnergy(new Float32Array(100))).toBe(0);
    expect(computeRmsEnergy(new Float32Array([0.5, 0.5, 0.5, 0.5]))).toBeCloseTo(0.5, 6);

    const sine = generateSineWave(440, 16000, 1.0, 0.8);
    expect(computeRmsEnergy(sine)).toBeCloseTo(0.8 / Math.SQRT2, 3);
  });

  it('downsamples 48kHz and 44.1kHz audio to 16kHz preserving frequency and amplitude', () => {
    const ref16 = generateSineWave(440, 16000, 1.0, 0.5);

    const sine48 = generateSineWave(440, 48000, 1.0, 0.5);
    const resampled48 = resampleTo16kMono(sine48, 48000);
    expect(resampled48.length).toBe(16000);
    expect(Math.abs(estimateFrequencyHz(resampled48, 16000) - 440)).toBeLessThanOrEqual(1);
    expect(cosineSimilarity(resampled48, ref16)).toBeGreaterThan(0.999);
    expect(computeRmsEnergy(resampled48)).toBeGreaterThan(0.33); // 0.5/sqrt(2) ~= 0.3535

    const sine441 = generateSineWave(440, 44100, 1.0, 0.5);
    const resampled441 = resampleTo16kMono(sine441, 44100);
    expect(resampled441.length).toBe(16000);
    expect(Math.abs(estimateFrequencyHz(resampled441, 16000) - 440)).toBeLessThanOrEqual(1);
    expect(cosineSimilarity(resampled441, ref16)).toBeGreaterThan(0.999);
    expect(computeRmsEnergy(resampled441)).toBeGreaterThan(0.33);

    // Exact DC preservation
    const dc = new Float32Array(4800).fill(0.75);
    const dc16 = resampleTo16kMono(dc, 48000);
    expect(dc16.length).toBe(1600);
    expect(dc16[800]).toBeCloseTo(0.75, 5);
  });

  it('attenuates high-frequency aliasing tones when downsampling and supports upsampling / 16kHz passthrough', () => {
    // A 16kHz tone inside 48kHz audio would alias directly to DC without low-pass prefiltering
    const aliasTone = generateSineWave(16000, 48000, 0.5, 0.8);
    const downsampled = resampleTo16kMono(aliasTone, 48000);
    expect(computeRmsEnergy(downsampled)).toBeLessThan(0.05);

    // Upsampling 8kHz -> 16kHz
    const ref16Half = generateSineWave(440, 16000, 0.5, 0.5);
    const sine8k = generateSineWave(440, 8000, 0.5, 0.5);
    const upsampled = resampleTo16kMono(sine8k, 8000);
    expect(upsampled.length).toBe(8000);
    expect(Math.abs(estimateFrequencyHz(upsampled, 16000) - 440)).toBeLessThanOrEqual(1.5);
    expect(cosineSimilarity(upsampled, ref16Half)).toBeGreaterThan(0.995);

    // 16kHz passthrough returns a copy
    const passthrough = resampleTo16kMono(new Float32Array([0.1, 0.2]), 16000);
    expect(Array.from(passthrough)).toEqual([
      expect.closeTo(0.1, 6),
      expect.closeTo(0.2, 6),
    ]);

    // Invalid inputs
    expect(resampleTo16kMono(new Float32Array(0), 48000).length).toBe(0);
    expect(resampleTo16kMono(new Float32Array(10), 0).length).toBe(0);
  });
});

describe('segmentSpeechWithVad', () => {
  it('returns empty array for pure silence, very quiet noise, and pure DC offset', () => {
    const silence = new Float32Array(16000 * 3);
    expect(segmentSpeechWithVad(silence, 0)).toEqual([]);

    const tinyNoise = new Float32Array(16000 * 2);
    for (let i = 0; i < tinyNoise.length; i++) {
      tinyNoise[i] = ((i % 7) - 3) * 0.0005;
    }
    expect(segmentSpeechWithVad(tinyNoise, 0)).toEqual([]);

    const dcOffset = new Float32Array(16000 * 2).fill(0.4);
    expect(segmentSpeechWithVad(dcOffset, 0)).toEqual([]);
  });

  it('segments multiple speech bursts with accurate timestamps and bridges short pauses', () => {
    const sr = 16000;
    // Timeline: 0..1s silence, 1..2.5s speech A1, 2.5..2.7s short pause (bridged),
    // 2.7..3.5s speech A2, 3.5..5.0s long silence, 5.0..6.5s speech B, 6.5..7.5s silence
    const buf = new Float32Array(sr * 7.5);
    const toneA = generateSineWave(350, sr, 2.5, 0.2);
    const toneB = generateSineWave(420, sr, 1.5, 0.25);

    buf.set(toneA.subarray(0, Math.round(sr * 1.5)), Math.round(sr * 1.0));
    buf.set(toneA.subarray(0, Math.round(sr * 0.8)), Math.round(sr * 2.7));
    buf.set(toneB, Math.round(sr * 5.0));

    const segments = segmentSpeechWithVad(buf, 10.0, {
      minSilenceSec: 0.45,
      minSpeechSec: 0.25,
      padSec: 0.12,
    });

    expect(segments.length).toBe(2);
    expect(segments[0].startTimeSec).toBeGreaterThanOrEqual(10.8);
    expect(segments[0].startTimeSec).toBeLessThanOrEqual(11.05);
    expect(segments[0].endTimeSec).toBeGreaterThanOrEqual(13.45);
    expect(segments[0].endTimeSec).toBeLessThanOrEqual(13.75);

    expect(segments[1].startTimeSec).toBeGreaterThanOrEqual(14.8);
    expect(segments[1].startTimeSec).toBeLessThanOrEqual(15.05);
    expect(segments[1].endTimeSec).toBeGreaterThanOrEqual(16.45);
    expect(segments[1].endTimeSec).toBeLessThanOrEqual(16.75);
  });

  it('splits long continuous speech (> maxChunkSec) at the lowest-energy local dip', () => {
    const sr = 16000;
    const totalSec = 15;
    const buf = generateSineWave(320, sr, totalSec, 0.25);

    // Create a quiet natural dip (still above threshold so it remains one region) around 7.5s
    const dipStart = Math.round(7.35 * sr);
    const dipEnd = Math.round(7.65 * sr);
    for (let i = dipStart; i < dipEnd; i++) {
      buf[i] *= 0.12; // RMS ~ 0.021 > 0.012, lowest energy in [5s..10s] window
    }

    const segments = segmentSpeechWithVad(buf, 0, {
      maxChunkSec: 10,
      padSec: 0,
    });

    expect(segments.length).toBe(2);
    // First segment should cut right near the 7.5s dip
    expect(segments[0].endTimeSec).toBeGreaterThanOrEqual(7.2);
    expect(segments[0].endTimeSec).toBeLessThanOrEqual(7.8);
    expect(segments[1].startTimeSec).toBeCloseTo(segments[0].endTimeSec, 5);
    expect(segments[1].endTimeSec - segments[1].startTimeSec).toBeLessThanOrEqual(10);
  });
});

describe('cleanRecognizedText & isLikelyHallucination', () => {
  it('strips Whisper special tokens and standalone noise markers', () => {
    expect(
      cleanRecognizedText('<|startoftranscript|><|zh|><|0.00|> 你好世界 <|2.40|><|endoftext|>')
    ).toBe('你好世界');
    expect(cleanRecognizedText('[Music]')).toBe('');
    expect(cleanRecognizedText('(音楽)')).toBe('');
    expect(cleanRecognizedText('（背景音乐）')).toBe('');
    expect(cleanRecognizedText('♪')).toBe('');
    expect(cleanRecognizedText('♪ ♪')).toBe('');
    expect(cleanRecognizedText('[BLANK_AUDIO]')).toBe('');
    expect(cleanRecognizedText('[Music] Hello everyone')).toBe('Hello everyone');
    expect(cleanRecognizedText('Hello (my friend)')).toBe('Hello (my friend)');
  });

  it('identifies Whisper hallucinations across ZH/JA/EN/KO and repetition loops', () => {
    const hallucinations = [
      '',
      '   ',
      '...',
      '[Music]',
      '(音楽)',
      '♪',
      '请不吝点赞订阅转发打赏',
      '请不吝点赞 订阅 转发 打赏支持明镜与点点栏目',
      '字幕由某某字幕组提供',
      'ご視聴ありがとうございました。',
      'Thanks for watching!',
      'Thank you for watching.',
      'MBC 뉴스 이덕영입니다.',
      '啊啊啊啊啊啊啊啊',
      '谢谢谢谢谢谢谢谢',
      'hello hello hello hello hello',
      'abababababab',
      'you',
      'I',
      'Thank you.',
      "I'm sorry.",
      '응?',
      '아, 아, 아.',
    ];

    for (const sample of hallucinations) {
      expect(isLikelyHallucination(sample), `expected hallucination: "${sample}"`).toBe(true);
    }
  });

  it('accepts genuine multilingual speech without false positives', () => {
    const validUtterances = [
      '今天我们来聊聊浏览器里的本地语音识别技术。',
      'Welcome back to our TypeScript deep dive.',
      '今日はいい天気ですね、散歩に行きましょう。',
      '안녕하세요, 오늘 영상에서는 새로운 기능을 소개합니다.',
      'The budget reached 1000000 dollars this quarter.',
      '好，我们继续看下一段代码。',
    ];

    for (const sample of validUtterances) {
      expect(isLikelyHallucination(sample), `expected valid: "${sample}"`).toBe(false);
    }
  });
});
