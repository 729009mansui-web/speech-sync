import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism, platform, release } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const defaultRoot = join(project, 'resources', 'models');
const specs = [
  { pass: 'zipformer', numThreads: 1 },
  { pass: 'zipformer', numThreads: 2 },
  { pass: 'sensevoice', numThreads: 2 },
];

function loadAddon(appPath) {
  const require = createRequire(join(appPath, 'package.json'));
  const addon = require('sherpa-onnx-node');
  for (const key of ['OnlineRecognizer', 'OfflineRecognizer', 'Vad', 'readWave']) {
    if (typeof addon[key] !== 'function') throw new Error(`sherpa-onnx-node 缺少导出 ${key}`);
  }
  return addon;
}

function readExample(addon, directory) {
  const folder = join(directory, 'test_wavs');
  const names = readdirSync(folder).filter((file) => file.endsWith('.wav')).sort();
  const name = ['zh.wav', '1.wav'].find((candidate) => names.includes(candidate)) ?? names[0];
  if (!name) throw new Error(`找不到测试 WAV ${folder}`);
  const wave = addon.readWave(join(folder, name));
  if (!(wave.samples instanceof Float32Array) || wave.sampleRate !== 16000 || !wave.samples.length) {
    throw new Error(`测试 WAV 需要包含 16 kHz PCM ${name}`);
  }
  return { ...wave, name };
}

function fields(result) {
  return {
    text: result.text ?? null,
    tokens: result.tokens ?? null,
    timestamps: result.timestamps ?? null,
    durations: result.durations ?? null,
  };
}

function prepareOnline(addon, directory, numThreads) {
  const recognizer = new addon.OnlineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: join(directory, 'encoder-epoch-99-avg-1.int8.onnx'),
        decoder: join(directory, 'decoder-epoch-99-avg-1.onnx'),
        joiner: join(directory, 'joiner-epoch-99-avg-1.int8.onnx'),
      },
      tokens: join(directory, 'tokens.txt'), numThreads, provider: 'cpu', debug: false,
    },
    decodingMethod: 'greedy_search',
    enableEndpoint: false,
  });
  return (wave) => {
    const stream = recognizer.createStream();
    for (let start = 0; start < wave.samples.length; start += 512) {
      stream.acceptWaveform({ sampleRate: wave.sampleRate, samples: wave.samples.subarray(start, start + 512) });
      while (recognizer.isReady(stream)) recognizer.decode(stream);
    }
    stream.inputFinished();
    while (recognizer.isReady(stream)) recognizer.decode(stream);
    return [{ startSample: 0, sampleCount: wave.samples.length, fields: fields(recognizer.getResult(stream)) }];
  };
}

function prepareOffline(addon, directory, root, numThreads) {
  const vad = new addon.Vad({
    sileroVad: {
      model: join(root, 'silero_vad.onnx'), threshold: 0.5, minSilenceDuration: 0.25,
      minSpeechDuration: 0.15, windowSize: 512, maxSpeechDuration: 25,
    },
    sampleRate: 16000, numThreads: 1, provider: 'cpu', debug: false,
  }, 30);
  const recognizer = new addon.OfflineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      senseVoice: { model: join(directory, 'model.int8.onnx'), language: 'auto', useInverseTextNormalization: false },
      tokens: join(directory, 'tokens.txt'), numThreads, provider: 'cpu', debug: false,
    },
    decodingMethod: 'greedy_search',
  });

  return (wave) => {
    const results = [];
    function drain() {
      while (!vad.isEmpty()) {
        const segment = vad.front();
        const stream = recognizer.createStream();
        stream.acceptWaveform({ sampleRate: wave.sampleRate, samples: segment.samples });
        recognizer.decode(stream);
        results.push({
          startSample: segment.start, sampleCount: segment.samples.length, fields: fields(recognizer.getResult(stream)),
        });
        vad.pop();
      }
    }
    for (let start = 0; start < wave.samples.length; start += 512) {
      const input = wave.samples.subarray(start, start + 512);
      if (input.length === 512) vad.acceptWaveform(input);
      else {
        const tail = new Float32Array(512);
        tail.set(input);
        vad.acceptWaveform(tail);
      }
      drain();
    }
    vad.flush();
    drain();
    if (!results.length) throw new Error('Silero VAD 未从测试 WAV 检出语音');
    return results;
  };
}

function measure(addon, root, spec) {
  const { pass, numThreads } = spec;
  const directory = join(root, pass === 'zipformer'
    ? 'sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20'
    : 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17');
  const wave = readExample(addon, directory);
  const start = performance.now();
  const decode = pass === 'zipformer' ? prepareOnline(addon, directory, numThreads)
    : prepareOffline(addon, directory, root, numThreads);
  const coldStartMs = performance.now() - start;
  const decodeStart = performance.now();
  const results = decode(wave);
  const elapsedMs = performance.now() - decodeStart;
  const audioSeconds = wave.samples.length / wave.sampleRate;
  return {
    ...spec, testWav: wave.name, coldStartMs, elapsedMs, audioSeconds, rtf: elapsedMs / 1000 / audioSeconds,
    peakRssKiB: process.resourceUsage().maxRSS, results,
  };
}

async function verifyManifest(root) {
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  const entries = manifest.models.flatMap((model) => model.files);
  if (manifest.version !== 1 || !entries.length) throw new Error('模型清单无效');
  for (const entry of entries) {
    const path = resolve(root, entry.path);
    const inside = relative(root, path);
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) throw new Error('模型清单路径无效');
    if (statSync(path).size !== entry.size) throw new Error(`模型文件大小不符 ${entry.path}`);
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(path)) hash.update(bytes);
    if (hash.digest('hex') !== entry.sha256) throw new Error(`模型文件 SHA256 不符 ${entry.path}`);
  }
}

const [mode, root = defaultRoot, argument, caseIndex] = process.argv.slice(2);
if (process.parentPort) {
  try {
    const addon = loadAddon(argument);
    const models = mode === '--case';
    if (models && caseIndex === '0') await verifyManifest(root);
    process.parentPort.postMessage({
      ok: true, models, measurements: models ? [measure(addon, root, specs[Number(caseIndex)])] : [],
    });
  } catch (error) {
    process.parentPort.postMessage({ ok: false, error: String(error) });
  }
} else if (mode === '--case') {
  const result = measure(loadAddon(project), root, specs[Number(argument)]);
  process.stdout.write(`\nSPEECHSYNC_PROBE ${JSON.stringify(result)}\n`);
} else {
  const report = {
    timestamp: new Date().toISOString(),
    host: { platform: platform(), release: release(), arch: process.arch, node: process.version,
      availableParallelism: availableParallelism() },
    dependency: JSON.parse(readFileSync(join(project, 'package.json'), 'utf8')).dependencies['sherpa-onnx-node'],
    measurements: [],
    errors: [],
  };
  let manifestValid = false;
  try {
    await verifyManifest(root);
    manifestValid = true;
  } catch (error) {
    report.errors.push({ message: String(error) });
  }
  for (const [i, spec] of (manifestValid ? specs : []).entries()) {
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--case', root, String(i)],
      { encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024 });
    const line = child.stdout?.split('\n').find((item) => item.startsWith('SPEECHSYNC_PROBE '));
    if (child.status === 0 && line) {
      report.measurements.push(JSON.parse(line.slice('SPEECHSYNC_PROBE '.length)));
    } else {
      report.errors.push({ ...spec, exitCode: child.status, signal: child.signal,
        message: child.error?.message || child.stderr?.trim() || '探针子进程未返回结果' });
    }
  }
  const json = JSON.stringify(report, null, 2);
  console.log(json);
  writeFileSync(join(project, 'probes', 'PROBE_REPORT.md'),
    '# 模型探针实测\n\n' +
    '命令行每组在独立进程中运行。冷启动计入模型构造，音频读取在计时前完成。' +
    'Pass 2 的 RTF 含 VAD，时间戳保持模型原值，缺失字段以 null 表示。\n\n' +
    '\x60\x60\x60json\n' + json + '\n\x60\x60\x60\n');
  if (report.errors.length) process.exitCode = 1;
}
