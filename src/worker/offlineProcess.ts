import { open, readFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { alignOffline, type OfflineToken } from '../shared/aligner/globalAligner';
import { normalizeRecognition, normalizeScript } from '../shared/aligner/normalizer';
import { SAMPLE_RATE, type SampleRange, type Timeline, type VadInterval } from '../shared/types';

export type OfflineRequest = { type: 'cancel' };
export type OfflineResponse =
  | { type: 'progress'; progress: number }
  | { type: 'result'; timeline: Timeline }
  | { type: 'cancelled' }
  | { type: 'error'; message: string };

const FRAME = 512;
const PAD = 3200;
const MAX_SEGMENT = 25 * SAMPLE_RATE;
const OVERLAP = 2400;
interface Wave { file: FileHandle; offset: number; total: number }
interface Vad {
  acceptWaveform(samples: Float32Array): void;
  flush(): void;
  isEmpty(): boolean;
  front(): { start: number; samples: Float32Array };
  pop(): void;
}
interface OfflineStream {
  acceptWaveform(input: { sampleRate: number; samples: Float32Array }): void;
}
interface Recognizer {
  createStream(): OfflineStream;
  decode(stream: OfflineStream): void;
  getResult(stream: OfflineStream): { tokens?: string[]; timestamps?: number[] };
}
interface Window extends VadInterval { ownedStart: number; ownedEnd: number }
const cancelled = new Error('Pass 2 cancelled');

async function bytes(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const result = await file.read(buffer, read, length - read, position + read);
    if (!result.bytesRead) throw new Error('WAV 数据提前结束');
    read += result.bytesRead;
  }
  return buffer;
}

async function openWave(path: string): Promise<Wave> {
  const file = await open(path, 'r');
  try {
    const size = (await file.stat()).size;
    const header = await bytes(file, 0, 12);
    if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8) !== 'WAVE') {
      throw new Error('无效的 WAV 文件');
    }
    const end = Math.min(size, header.readUInt32LE(4) + 8);
    let format = false;
    let data: { offset: number; total: number } | undefined;
    for (let offset = 12; offset + 8 <= end;) {
      const chunk = await bytes(file, offset, 8);
      const name = chunk.toString('ascii', 0, 4), length = chunk.readUInt32LE(4);
      const body = offset + 8;
      if (body + length > end) throw new Error('WAV 分块超过文件边界');
      if (name === 'fmt ' && length >= 16) {
        const fmt = await bytes(file, body, 16);
        format = fmt.readUInt16LE(0) === 1 && fmt.readUInt16LE(2) === 1 &&
          fmt.readUInt32LE(4) === SAMPLE_RATE && fmt.readUInt16LE(12) === 2 && fmt.readUInt16LE(14) === 16;
      }
      if (name === 'data' && length % 2 === 0) data = { offset: body, total: length / 2 };
      if (format && data) return { file, ...data };
      offset = body + length + (length % 2);
    }
    throw new Error('精修需要 16 kHz 单声道 PCM16 WAV');
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function samples(wave: Wave, start: number, end: number): Promise<Float32Array> {
  const pcm = await bytes(wave.file, wave.offset + start * 2, (end - start) * 2);
  const result = new Float32Array(end - start);
  for (let i = 0; i < result.length; i++) result[i] = pcm.readInt16LE(i * 2) / 32768;
  return result;
}

async function scanVad(wave: Wave, vad: Vad, check: () => void, progress: (value: number) => void) {
  const intervals: VadInterval[] = [];
  function drain() {
    while (!vad.isEmpty()) {
      const segment = vad.front();
      const startSample = Math.max(0, segment.start);
      const endSample = Math.min(wave.total, segment.start + segment.samples.length);
      if (endSample > startSample) intervals.push({ startSample, endSample });
      vad.pop();
    }
  }
  const batch = FRAME * 32;
  for (let offset = 0; offset < wave.total; offset += batch) {
    check();
    const input = await samples(wave, offset, Math.min(wave.total, offset + batch));
    for (let i = 0; i < input.length; i += FRAME) {
      const frame = input.subarray(i, i + FRAME);
      if (frame.length === FRAME) vad.acceptWaveform(frame);
      else {
        const padded = new Float32Array(FRAME);
        padded.set(frame);
        vad.acceptWaveform(padded);
      }
      drain();
    }
    if (offset % (batch * 8) === 0) progress(0.25 * (offset + input.length) / wave.total);
  }
  vad.flush();
  drain();
  return intervals;
}

async function windows(wave: Wave, intervals: readonly VadInterval[], check: () => void): Promise<Window[]> {
  const padded: VadInterval[] = [];
  for (const interval of intervals) {
    const startSample = Math.max(0, interval.startSample - PAD);
    const endSample = Math.min(wave.total, interval.endSample + PAD);
    const last = padded.at(-1);
    if (last && startSample <= last.endSample) last.endSample = Math.max(last.endSample, endSample);
    else padded.push({ startSample, endSample });
  }
  const result: Window[] = [];
  for (const interval of padded) {
    let cursor = interval.startSample;
    let leading = 0;
    while (interval.endSample - cursor + leading > MAX_SEGMENT) {
      check();
      const upper = cursor + MAX_SEGMENT - leading - OVERLAP;
      const lower = upper - 2 * SAMPLE_RATE;
      const data = await samples(wave, lower, upper);
      let best = Infinity;
      let cut = upper;
      const width = 320;
      for (let i = 0; i + width <= data.length; i += width) {
        let energy = 0;
        for (let j = i; j < i + width; j++) energy += data[j] ** 2;
        if (energy < best) { best = energy; cut = lower + i + width / 2; }
      }
      const extra = best / width < 0.0001 ? 0 : OVERLAP;
      result.push({ startSample: cursor - leading, endSample: cut + extra, ownedStart: cursor, ownedEnd: cut });
      cursor = cut;
      leading = extra;
    }
    result.push({ startSample: cursor - leading, endSample: interval.endSample,
      ownedStart: cursor, ownedEnd: interval.endSample });
  }
  return result;
}

function transcribe(recognizer: Recognizer, input: Float32Array, window: Window, segment: number): OfflineToken[] {
  const stream = recognizer.createStream();
  stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples: input });
  recognizer.decode(stream);
  const result = recognizer.getResult(stream);
  const origin = window.startSample / SAMPLE_RATE;
  const end = window.endSample / SAMPLE_RATE;
  const timestamps = result.timestamps?.map((time) => Math.min(end, origin + Math.max(0, time)));
  return normalizeRecognition(result.tokens ?? [], timestamps).flatMap((token) =>
    token.startSec !== undefined && token.startSec < end ? [{ ...token, segment, segmentEndSec: end }] : []);
}

export async function refineWave(directory: string, modelRoot: string, timelineVersion: number,
  isCancelled: () => boolean, report: (value: number) => void, gaps: SampleRange[] = []): Promise<Timeline> {
  const check = () => { if (isCancelled()) throw cancelled; };
  const wave = await openWave(join(directory, 'audio.wav'));
  try {
    const script = normalizeScript(await readFile(join(directory, 'script.txt'), 'utf8'));
    check();
    const addon = require('sherpa-onnx-node') as {
      Vad: new (config: unknown, bufferSize: number) => Vad;
      OfflineRecognizer: new (config: unknown) => Recognizer;
    };
    const vad = new addon.Vad({
      sileroVad: { model: join(modelRoot, 'silero_vad.onnx'), threshold: 0.5, minSilenceDuration: 0.25,
        minSpeechDuration: 0.15, windowSize: FRAME, maxSpeechDuration: 25 },
      sampleRate: SAMPLE_RATE, numThreads: 1, provider: 'cpu', debug: false,
    }, 30);
    const vadSegments = await scanVad(wave, vad, check, report);
    const chunks = await windows(wave, vadSegments, check);
    check();
    const model = join(modelRoot, 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17');
    const speech: OfflineToken[] = [];
    let vadIndex = 0;
    let previousSeam: OfflineToken[] = [];
    if (chunks.length) {
      const recognizer = new addon.OfflineRecognizer({
        featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
        modelConfig: {
          senseVoice: { model: join(model, 'model.int8.onnx'), language: 'auto', useInverseTextNormalization: false },
          tokens: join(model, 'tokens.txt'), numThreads: 2, provider: 'cpu', debug: false,
        },
        decodingMethod: 'greedy_search',
      });
      for (const [segment, chunk] of chunks.entries()) {
        check();
        const tokens = transcribe(recognizer, await samples(wave, chunk.startSample, chunk.endSample), chunk, segment);
        // At hard seams each decoder owns a half-open interval. Suppress a duplicate
        // near the seam only if the other decode also observed the same token there.
        const previous = chunks[segment - 1];
        const kept: OfflineToken[] = [];
        for (const token of tokens) {
          const point = token.startSec! * SAMPLE_RATE;
          if (point < chunk.ownedStart || point >= chunk.ownedEnd) continue;
          if (previous &&
            chunk.startSample < chunk.ownedStart && point < chunk.ownedStart + OVERLAP &&
            previousSeam.some((earlier) => earlier.startSec! * SAMPLE_RATE >= chunk.ownedStart - OVERLAP &&
              earlier.norm === token.norm && Math.abs(earlier.startSec! * SAMPLE_RATE - point) <= 960)) continue;
          // Padded, merged decoder windows may span two VAD intervals. Keep their
          // acoustic bounds independent, including in the padding between them.
          while (vadIndex + 1 < vadSegments.length &&
            point >= (vadSegments[vadIndex].endSample + vadSegments[vadIndex + 1].startSample) / 2) vadIndex++;
          const vad = vadSegments[vadIndex];
          const following = vadSegments[vadIndex + 1];
          const paddingEnd = following
            ? Math.min(vad.endSample + PAD, (vad.endSample + following.startSample) / 2)
            : vad.endSample + PAD;
          const bound = point < vad.endSample ? vad.endSample : paddingEnd;
          kept.push({ ...token, segment: vadIndex,
            segmentEndSec: Math.min(token.segmentEndSec, bound / SAMPLE_RATE) });
        }
        speech.push(...kept);
        previousSeam = kept.slice(-8);
        report(0.25 + 0.65 * (segment + 1) / chunks.length);
        await setImmediate();
      }
    }
    check();
    speech.sort((a, b) => a.startSec! - b.startSec!);
    const alignment = alignOffline(script, speech, { gaps });
    check();
    return { version: 1, timelineVersion, pass: 'pass2', vadSegments, ...alignment };
  } finally {
    await wave.file.close();
  }
}

const parent = process.parentPort;
if (parent) {
  const [, , directory, modelRoot, version, rawGaps] = process.argv;
  let stopping = false;
  parent.on('message', ({ data }: { data: OfflineRequest }) => { if (data.type === 'cancel') stopping = true; });
  const send = (message: OfflineResponse) => parent.postMessage(message);
  void refineWave(directory, modelRoot, Number(version), () => stopping,
    (progress) => send({ type: 'progress', progress }), JSON.parse(rawGaps ?? '[]') as SampleRange[])
    .then(
      (timeline) => send(stopping ? { type: 'cancelled' } : { type: 'result', timeline }),
      (error: unknown) => send(error === cancelled || stopping
        ? { type: 'cancelled' } : { type: 'error', message: String(error) }),
    );
}
