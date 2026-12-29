import {
  mixChannelsToMono,
  resampleTo16kMono,
  segmentSpeechWithVad,
} from '@/audio/resampler-vad';
import { base64ToUint8Array, int16ToFloat32 } from '@/shared/base64';

export interface VadSegmentOptions {
  sampleRate?: number;
  energyThreshold?: number;
  minSpeechSec?: number;
  minSilenceSec?: number;
  maxChunkSec?: number;
  padSec?: number;
}

export interface DecodedSpeechChunk {
  startTimeSec: number;
  endTimeSec: number;
  audio: Float32Array;
}

type AudioContextCtor = new (contextOptions?: AudioContextOptions) => AudioContext;

function getAudioContextCtor(): AudioContextCtor {
  const g = globalThis as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  const ctor = g.AudioContext ?? g.webkitAudioContext;
  if (!ctor) {
    throw new Error('Web Audio API (AudioContext) is unavailable in this environment.');
  }
  return ctor;
}

/**
 * Decodes base64-encoded signed 16-bit little-endian mono PCM into 16 kHz mono Float32Array.
 */
export function decodePcm16Base64To16k(
  pcm16Base64: string,
  sampleRate: number
): Float32Array {
  if (!pcm16Base64) return new Float32Array(0);
  const bytes = base64ToUint8Array(pcm16Base64);
  const sampleCount = Math.floor(bytes.byteLength / 2);
  if (sampleCount <= 0) return new Float32Array(0);

  const pcm16 = new Int16Array(bytes.buffer, bytes.byteOffset, sampleCount);
  const float32 = int16ToFloat32(pcm16);
  const safeRate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 16000;
  return resampleTo16kMono(float32, safeRate);
}

/**
 * Offscreen audio decoder that lazily reuses a single AudioContext to decode fMP4
 * segments (and PCM16 AudioWorklet fallback buffers) into 16 kHz mono VAD-segmented
 * speech chunks ready for Whisper inference.
 */
export class OffscreenAudioDecoder {
  private audioContext: AudioContext | null = null;

  private getAudioContext(): AudioContext {
    if (!this.audioContext || this.audioContext.state === 'closed') {
      const Ctor = getAudioContextCtor();
      this.audioContext = new Ctor();
    }
    return this.audioContext;
  }

  /**
   * Decodes a complete fMP4 buffer (init + media segment) into 16 kHz mono Float32Array.
   */
  async decodeFmp4To16kMono(fmp4Bytes: Uint8Array): Promise<Float32Array> {
    if (fmp4Bytes.byteLength === 0) {
      return new Float32Array(0);
    }

    const ctx = this.getAudioContext();
    // Copy into an isolated ArrayBuffer because decodeAudioData detaches its input buffer.
    const isolatedBuffer = fmp4Bytes.slice().buffer;
    const audioBuffer = await ctx.decodeAudioData(isolatedBuffer);

    if (audioBuffer.length === 0 || audioBuffer.numberOfChannels === 0) {
      return new Float32Array(0);
    }

    const channels: Float32Array[] = [];
    for (let ch = 0; ch < audioBuffer.numberOfChannels; ch++) {
      channels.push(audioBuffer.getChannelData(ch));
    }

    const mono = mixChannelsToMono(channels);
    return resampleTo16kMono(mono, audioBuffer.sampleRate);
  }

  async decodeFmp4Base64To16kMono(fmp4Base64: string): Promise<Float32Array> {
    if (!fmp4Base64) return new Float32Array(0);
    const bytes = base64ToUint8Array(fmp4Base64);
    return this.decodeFmp4To16kMono(bytes);
  }

  decodePcm16Base64To16k(pcm16Base64: string, sampleRate: number): Float32Array {
    return decodePcm16Base64To16k(pcm16Base64, sampleRate);
  }

  /**
   * Segments 16 kHz mono PCM into VAD speech chunks anchored to `baseStartSec`.
   */
  segmentSpeech(
    pcm16k: Float32Array,
    baseStartSec: number,
    options?: VadSegmentOptions
  ): DecodedSpeechChunk[] {
    if (pcm16k.length === 0) return [];
    return segmentSpeechWithVad(pcm16k, baseStartSec, {
      sampleRate: 16000,
      ...options,
    });
  }

  async decodeFmp4AndSegment(
    fmp4Bytes: Uint8Array,
    baseStartSec: number,
    options?: VadSegmentOptions
  ): Promise<DecodedSpeechChunk[]> {
    const pcm16k = await this.decodeFmp4To16kMono(fmp4Bytes);
    return this.segmentSpeech(pcm16k, baseStartSec, options);
  }

  async close(): Promise<void> {
    if (this.audioContext && this.audioContext.state !== 'closed') {
      try {
        await this.audioContext.close();
      } catch {
        // Ignore close failures on teardown
      }
    }
    this.audioContext = null;
  }
}

const defaultDecoder = new OffscreenAudioDecoder();

export function decodeFmp4To16kMono(fmp4Bytes: Uint8Array): Promise<Float32Array> {
  return defaultDecoder.decodeFmp4To16kMono(fmp4Bytes);
}

export function decodeFmp4AndSegment(
  fmp4Bytes: Uint8Array,
  baseStartSec: number,
  options?: VadSegmentOptions
): Promise<DecodedSpeechChunk[]> {
  return defaultDecoder.decodeFmp4AndSegment(fmp4Bytes, baseStartSec, options);
}
