import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = process.env.SPEECHSYNC_MODELS_DIR || fileURLToPath(new URL('../resources/models/', import.meta.url));
const hfBase = process.env.HF_ENDPOINT || 'https://hf-mirror.com';
const githubBase = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models';

const zipformer = 'sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20';
const senseVoice = 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17';
const senseVoiceRepo = 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17';

const models = [
  {
    name: zipformer,
    source: `${hfBase}/csukuangfj/${zipformer}`,
    files: [
      { rel: `${zipformer}/encoder-epoch-99-avg-1.int8.onnx`, url: `${hfBase}/csukuangfj/${zipformer}/resolve/main/encoder-epoch-99-avg-1.int8.onnx` },
      { rel: `${zipformer}/decoder-epoch-99-avg-1.onnx`, url: `${hfBase}/csukuangfj/${zipformer}/resolve/main/decoder-epoch-99-avg-1.onnx` },
      { rel: `${zipformer}/joiner-epoch-99-avg-1.int8.onnx`, url: `${hfBase}/csukuangfj/${zipformer}/resolve/main/joiner-epoch-99-avg-1.int8.onnx` },
      { rel: `${zipformer}/tokens.txt`, url: `${hfBase}/csukuangfj/${zipformer}/resolve/main/tokens.txt` },
      { rel: `${zipformer}/test_wavs/0.wav`, url: `${hfBase}/csukuangfj/${zipformer}/resolve/main/test_wavs/0.wav` },
      { rel: `${zipformer}/test_wavs/1.wav`, url: `${hfBase}/csukuangfj/${zipformer}/resolve/main/test_wavs/1.wav` },
    ],
  },
  {
    name: 'silero_vad.onnx',
    source: `${githubBase}/silero_vad.onnx`,
    files: [
      { rel: 'silero_vad.onnx', url: `${githubBase}/silero_vad.onnx` },
    ],
  },
  {
    name: senseVoice,
    source: `${hfBase}/csukuangfj/${senseVoiceRepo}`,
    files: [
      { rel: `${senseVoice}/model.int8.onnx`, url: `${hfBase}/csukuangfj/${senseVoiceRepo}/resolve/main/model.int8.onnx` },
      { rel: `${senseVoice}/tokens.txt`, url: `${hfBase}/csukuangfj/${senseVoiceRepo}/resolve/main/tokens.txt` },
      { rel: `${senseVoice}/test_wavs/zh.wav`, url: `${hfBase}/csukuangfj/${senseVoiceRepo}/resolve/main/test_wavs/zh.wav` },
    ],
  },
];

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code, signal) => (code === 0 ? resolve() : reject(
      Object.assign(new Error(`${command} ended with ${code ?? signal}`), { exitCode: code }),
    )));
  });
}

async function exists(path) {
  try { return await stat(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function downloadFile(url, destination) {
  const existing = await exists(destination);
  if (existing?.size > 0) {
    console.log(`已有 ${destination}`);
    return;
  }
  await mkdir(dirname(destination), { recursive: true });
  const partial = `${destination}.part`;
  const baseArgs = ['--fail', '--location', '--retry', '3', '--output', partial];
  console.log(`下载 ${url} -> ${destination}`);
  if ((await exists(partial))?.size > 0) {
    try {
      await run('curl', [...baseArgs, '--continue-at', '-', url]);
    } catch (error) {
      if (![22, 33, 36].includes(error.exitCode)) throw error;
      await run('curl', [...baseArgs, url]);
    }
  } else {
    await run('curl', [...baseArgs, url]);
  }
  if (!((await exists(partial))?.size > 0)) throw new Error(`下载文件为空: ${url}`);
  await rename(partial, destination);
}

async function hashFile(path, rel) {
  const entry = await stat(path);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { path: rel, size: entry.size, sha256: hash.digest('hex') };
}

await mkdir(root, { recursive: true });
const manifest = { version: 1, models: [] };

for (const model of models) {
  const fileEntries = [];
  for (const file of model.files) {
    const dest = join(root, file.rel);
    await downloadFile(file.url, dest);
    fileEntries.push(await hashFile(dest, file.rel));
  }
  manifest.models.push({ name: model.name, source: model.source, files: fileEntries });
}

await writeFile(join(root, 'manifest.json.tmp'), JSON.stringify(manifest, null, 2) + '\n');
await rename(join(root, 'manifest.json.tmp'), join(root, 'manifest.json'));
console.log(`模型清单已生成: ${join(root, 'manifest.json')}`);
