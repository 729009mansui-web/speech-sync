import { CHUNK_SAMPLES, MAX_IN_FLIGHT, SAMPLE_RATE } from '../../shared/types';

declare const sampleRate: number;
declare class AudioWorkletProcessor { readonly port: MessagePort }
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

const TAPS = 63;

class PcmProcessor extends AudioWorkletProcessor {
  private readonly history = new Float32Array(TAPS);
  private readonly kernel = new Float64Array(TAPS);
  private cursor = 0;
  private phase = 0;
  private previous = 0;
  private block = new Float32Array(CHUNK_SAMPLES);
  private used = 0;
  private seq = 0;
  private credit = MAX_IN_FLIGHT;
  private sessionId = '';
  private stopped = false;

  constructor() {
    super();
    const cutoff = 0.45 * Math.min(1, SAMPLE_RATE / sampleRate);
    let sum = 0;
    for (let i = 0; i < TAPS; i++) {
      const x = i - (TAPS - 1) / 2;
      const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
      this.kernel[i] = sinc * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (TAPS - 1)));
      sum += this.kernel[i];
    }
    for (let i = 0; i < TAPS; i++) this.kernel[i] /= sum;
    this.port.onmessage = ({ data }) => {
      if (data.type === 'start') this.sessionId = data.sessionId;
      if (data.type === 'credit') this.credit++;
      if (data.type === 'flush' && !this.stopped) {
        const totalSamples = this.seq * CHUNK_SAMPLES + this.used;
        if (this.used) this.emit();
        this.stopped = true;
        this.port.postMessage({ type: 'flushed', lastSeq: this.seq - 1, totalSamples });
      }
    };
  }

  private emit(): void {
    const pcm = this.block.subarray(0, this.used);
    if (this.credit > 0) {
      this.credit--;
      this.port.postMessage({
        type: 'pcm', chunk: {
          sessionId: this.sessionId, seq: this.seq, startSample: this.seq * CHUNK_SAMPLES,
          sampleCount: pcm.length, pcm,
        },
      }, [pcm.buffer]);
      this.block = new Float32Array(CHUNK_SAMPLES);
    }
    // Sequence and sample positions advance even if disk backpressure exhausted credit.
    this.seq++;
    this.used = 0;
  }

  process(inputs: Float32Array[][]): boolean {
    if (this.stopped || !this.sessionId) return true;
    const channels = inputs[0];
    if (!channels?.[0]?.length) {
      this.stopped = true;
      this.port.postMessage({ type: 'interrupted', reason: '麦克风输入为空' });
      return true;
    }
    for (let i = 0; i < channels[0].length; i++) {
      let mono = 0;
      for (const channel of channels) mono += channel[i];
      this.history[this.cursor] = mono / channels.length;
      this.cursor = (this.cursor + 1) % TAPS;
      this.phase += SAMPLE_RATE;
      // Only convolve when the next output sample needs the current filtered input.
      if (this.phase >= sampleRate || this.phase + SAMPLE_RATE >= sampleRate) {
        let filtered = 0;
        for (let j = 0; j < TAPS; j++) filtered += this.history[(this.cursor + j) % TAPS] * this.kernel[j];
        if (this.phase >= sampleRate) {
          this.phase -= sampleRate;
          const fraction = 1 - this.phase / SAMPLE_RATE;
          this.block[this.used++] = this.previous + (filtered - this.previous) * fraction;
          if (this.used === CHUNK_SAMPLES) this.emit();
        }
        this.previous = filtered;
      }
    }
    return true;
  }
}
registerProcessor('speechsync-pcm', PcmProcessor);
