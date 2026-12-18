import { open, type FileHandle } from 'node:fs/promises';
import { SAMPLE_RATE, type SampleRange } from '../shared/types';

export const MAX_SAMPLES = SAMPLE_RATE * 60 * 60 * 4;

function header(samples: number): Buffer {
  const bytes = samples * 2;
  const out = Buffer.alloc(44);
  out.write('RIFF', 0);
  out.writeUInt32LE(bytes + 36, 4);
  out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(SAMPLE_RATE, 24);
  out.writeUInt32LE(SAMPLE_RATE * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36);
  out.writeUInt32LE(bytes, 40);
  return out;
}

export class WavWriter {
  sampleCount = 0;
  readonly gaps: SampleRange[] = [];
  private closed = false;

  private constructor(private readonly file: FileHandle) {}

  static async create(path: string): Promise<WavWriter> {
    const file = await open(path, 'wx');
    const writer = new WavWriter(file);
    try {
      await writer.write(header(0), 0);
      return writer;
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  // Await each positional write before returning credit to the producer.
  private async write(bytes: Buffer, position: number): Promise<void> {
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesWritten } = await this.file.write(bytes, offset, bytes.length - offset, position + offset);
      if (!bytesWritten) throw new Error('WAV 写入未取得进展');
      offset += bytesWritten;
    }
  }

  async padTo(target: number): Promise<void> {
    if (!Number.isSafeInteger(target) || target < this.sampleCount || target > MAX_SAMPLES) {
      throw new Error('无效的 WAV 样本位置');
    }
    if (target === this.sampleCount) return;
    const gap = { startSample: this.sampleCount, sampleCount: 0 };
    this.gaps.push(gap);
    const silence = Buffer.alloc(32768);
    while (this.sampleCount < target) {
      const count = Math.min(silence.length / 2, target - this.sampleCount);
      await this.write(silence.subarray(0, count * 2), 44 + this.sampleCount * 2);
      this.sampleCount += count;
      gap.sampleCount += count;
    }
  }

  async append(startSample: number, pcm: Float32Array): Promise<void> {
    if (startSample + pcm.length > MAX_SAMPLES) throw new Error('达到最大录音长度');
    await this.padTo(startSample);
    const bytes = Buffer.allocUnsafe(pcm.length * 2);
    for (let i = 0; i < pcm.length; i++) {
      const sample = Number.isFinite(pcm[i]) ? Math.max(-1, Math.min(1, pcm[i])) : 0;
      bytes.writeInt16LE(Math.round(sample * (sample < 0 ? 32768 : 32767)), i * 2);
    }
    await this.write(bytes, 44 + this.sampleCount * 2);
    this.sampleCount += pcm.length;
  }

  async finish(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.file.truncate(44 + this.sampleCount * 2);
      await this.write(header(this.sampleCount), 0);
      await this.file.sync();
    } finally {
      await this.file.close();
    }
  }
}
