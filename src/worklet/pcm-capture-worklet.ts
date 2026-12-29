declare const sampleRate: number;

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor();
  process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>
  ): boolean;
}

declare function registerProcessor(
  name: string,
  processorCtor: new () => AudioWorkletProcessor
): void;

const TARGET_SAMPLE_RATE = 16000;
const TARGET_BUFFER_SAMPLES = 8000; // 0.5 seconds at 16 kHz

class PcmCaptureWorkletProcessor extends AudioWorkletProcessor {
  private outBuffer: Int16Array = new Int16Array(TARGET_BUFFER_SAMPLES);
  private outIndex = 0;
  private sumSq = 0;

  // State for continuous streaming downsampling (box integrate-and-dump)
  private accum = 0;
  private accumWeight = 0;

  // State for rare upsampling case (inputSampleRate < 16000)
  private prevSample = 0;
  private upPhase = 0;

  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent) => {
      const data = event.data as { type?: string } | null | undefined;
      if (data?.type === 'reset') {
        this.resetState();
      } else if (data?.type === 'flush') {
        this.flushBuffer();
      }
    };
  }

  private resetState(): void {
    this.outIndex = 0;
    this.sumSq = 0;
    this.accum = 0;
    this.accumWeight = 0;
    this.prevSample = 0;
    this.upPhase = 0;
  }

  private pushSample(sample: number): void {
    const clamped = sample > 1 ? 1 : sample < -1 ? -1 : sample;
    const i16 =
      clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);

    this.outBuffer[this.outIndex++] = i16;
    this.sumSq += clamped * clamped;

    if (this.outIndex >= TARGET_BUFFER_SAMPLES) {
      this.flushBuffer();
    }
  }

  private flushBuffer(): void {
    if (this.outIndex === 0) return;

    const count = this.outIndex;
    const rms = Math.sqrt(this.sumSq / count);
    const payload =
      count === TARGET_BUFFER_SAMPLES
        ? this.outBuffer
        : this.outBuffer.slice(0, count);

    this.outBuffer = new Int16Array(TARGET_BUFFER_SAMPLES);
    this.outIndex = 0;
    this.sumSq = 0;

    this.port.postMessage(
      {
        pcm16: payload.buffer,
        rms,
        sampleRate: TARGET_SAMPLE_RATE,
        durationSec: count / TARGET_SAMPLE_RATE,
      },
      [payload.buffer]
    );
  }

  process(inputs: Float32Array[][]): boolean {
    const input = inputs[0];
    if (!input || input.length === 0) {
      return true;
    }

    const numChannels = input.length;
    const firstChannel = input[0];
    if (!firstChannel || firstChannel.length === 0) {
      return true;
    }

    const frameLength = firstChannel.length;
    const inputRate =
      typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : 48000;
    const step = inputRate / TARGET_SAMPLE_RATE;
    const invChannels = 1 / numChannels;

    if (step >= 1) {
      // Continuous box-averaging downsampler (exact for 48k/44.1k/32k/16k -> 16k)
      for (let i = 0; i < frameLength; i++) {
        let mono = 0;
        for (let c = 0; c < numChannels; c++) {
          const ch = input[c];
          if (ch && i < ch.length) {
            mono += ch[i];
          }
        }
        mono *= invChannels;

        if (step === 1) {
          this.pushSample(mono);
          continue;
        }

        let remaining = 1;
        while (remaining > 0) {
          const needed = step - this.accumWeight;
          if (remaining >= needed - 1e-9) {
            this.accum += mono * needed;
            this.pushSample(this.accum / step);
            remaining -= needed;
            if (remaining < 1e-9) remaining = 0;
            this.accum = 0;
            this.accumWeight = 0;
          } else {
            this.accum += mono * remaining;
            this.accumWeight += remaining;
            remaining = 0;
          }
        }
      }
    } else {
      // Linear interpolation upsampling (rare inputRate < 16kHz)
      for (let i = 0; i < frameLength; i++) {
        let mono = 0;
        for (let c = 0; c < numChannels; c++) {
          const ch = input[c];
          if (ch && i < ch.length) {
            mono += ch[i];
          }
        }
        mono *= invChannels;

        while (this.upPhase < 1) {
          const interp =
            this.prevSample + (mono - this.prevSample) * this.upPhase;
          this.pushSample(interp);
          this.upPhase += step;
        }
        this.upPhase -= 1;
        this.prevSample = mono;
      }
    }

    return true;
  }
}

registerProcessor('bili-autosub-pcm-processor', PcmCaptureWorkletProcessor);

export {};
