import { join } from 'node:path';
import { SAMPLE_RATE, type PCMChunk, type ProbeFields } from '../shared/types';

export type AsrRequest =
  | { type: 'pcm'; chunk: PCMChunk }
  | { type: 'finish' };

export type AsrResponse =
  | { type: 'ready' | 'ack' | 'done' | 'gap' }
  | { type: 'error'; message: string }
  | { type: 'snapshot'; fields: ProbeFields; origin: number; segment: number; final: boolean };

interface OnlineStream {
  acceptWaveform(input: { sampleRate: number; samples: Float32Array }): void;
  inputFinished(): void;
}
interface Recognizer {
  createStream(): OnlineStream;
  isReady(stream: OnlineStream): boolean;
  decode(stream: OnlineStream): void;
  getResult(stream: OnlineStream): Partial<ProbeFields>;
  isEndpoint(stream: OnlineStream): boolean;
}

const port = process.parentPort;
if (!port) throw new Error('ASR requires an Electron utility process');
const parent = port;
const send = (message: AsrResponse) => parent.postMessage(message);

try {
  const directory = join(process.argv[2], 'sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20');
  const addon = require('sherpa-onnx-node') as { OnlineRecognizer: new (config: unknown) => Recognizer };
  const recognizer = new addon.OnlineRecognizer({
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: join(directory, 'encoder-epoch-99-avg-1.int8.onnx'),
        decoder: join(directory, 'decoder-epoch-99-avg-1.onnx'),
        joiner: join(directory, 'joiner-epoch-99-avg-1.int8.onnx'),
      },
      tokens: join(directory, 'tokens.txt'), numThreads: 1, provider: 'cpu', debug: false,
    },
    decodingMethod: 'greedy_search',
    enableEndpoint: true,
    rule1MinTrailingSilence: 2.4,
    rule2MinTrailingSilence: 1.1,
    rule3MinUtteranceLength: 25,
  });
  let stream: OnlineStream | undefined;
  let segment = 0;
  let origin = 0;
  let end = 0;

  function decode(): boolean {
    let changed = false;
    while (stream && recognizer.isReady(stream)) { recognizer.decode(stream); changed = true; }
    return changed;
  }

  function publish(final: boolean): void {
    if (!stream) return;
    const result = recognizer.getResult(stream);
    send({ type: 'snapshot', origin, segment, final, fields: {
      text: result.text ?? null, tokens: result.tokens ?? null,
      timestamps: result.timestamps ?? null, durations: result.durations ?? null,
    } });
  }

  function finishStream(): void {
    if (!stream) return;
    stream.inputFinished();
    decode();
    publish(true);
    stream = undefined;
    segment++;
  }

  parent.on('message', ({ data }: { data: AsrRequest }) => {
    try {
      if (data.type === 'finish') {
        finishStream();
        send({ type: 'done' });
        return;
      }
      const { chunk } = data;
      if (chunk.startSample !== end) {
        finishStream();
        send({ type: 'gap' });
      }
      if (!stream) {
        stream = recognizer.createStream();
        origin = chunk.startSample;
      }
      stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples: chunk.pcm });
      end = chunk.startSample + chunk.sampleCount;
      const changed = decode();
      if (recognizer.isEndpoint(stream)) finishStream();
      else if (changed) publish(false);
      send({ type: 'ack' });
    } catch (error) {
      send({ type: 'error', message: String(error) });
    }
  });
  send({ type: 'ready' });
} catch (error) {
  send({ type: 'error', message: String(error) });
}
