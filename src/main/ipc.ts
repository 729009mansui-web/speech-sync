import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { app, dialog, ipcMain, protocol, utilityProcess, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { CHUNK_SAMPLES, SAMPLE_RATE, StopState, type CaptureSettings, type FlushResult, type PCMChunk, type ProbeStatus,
  type SessionInfo, type Timeline } from '../shared/types';
import { normalizeRecognition, normalizeScript } from '../shared/aligner/normalizer';
import { StreamingAligner } from '../shared/aligner/streamingAligner';
import { RefineManager } from './refineManager';
import { AsrQueue } from './asrQueue';
import { MAX_SAMPLES, WavWriter } from './wavWriter';

interface Recording {
  info: SessionInfo;
  script: string;
  aligner: StreamingAligner;
  asr?: AsrQueue;
  writer: WavWriter;
  nextSeq: number;
  pending?: Promise<void>;
  closing?: Promise<SessionInfo>;
}

const validId = (id: string) => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);

export function registerIpc(getWindow: () => BrowserWindow | undefined): void {
  const root = join(app.getPath('userData'), 'recordings');
  let active: Recording | undefined;
  let opening = false;
  let probing = false;
  const playback = new Map<string, string>();
  const modelRoot = app.isPackaged ? join(process.resourcesPath, 'models') : join(app.getAppPath(), 'resources', 'models');
  const refine = new RefineManager(join(__dirname, 'offline.cjs'), modelRoot, (update) => {
    const contents = getWindow()?.webContents;
    if (contents && !contents.isDestroyed()) contents.send('session:refinement', update);
  });

  function allow(event: IpcMainInvokeEvent): void {
    const contents = getWindow()?.webContents;
    if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame) {
      throw new Error('无权访问录音会话');
    }
  }

  function current(sessionId: string): Recording {
    if (!active || active.info.sessionId !== sessionId) throw new Error('录音会话已关闭');
    return active;
  }

  function snapshot(recording: Recording): SessionInfo {
    return { ...recording.info, sampleCount: recording.writer.sampleCount, gaps: recording.writer.gaps };
  }

  function publish(recording: Recording): void {
    const contents = getWindow()?.webContents;
    if (!contents || contents.isDestroyed()) return;
    contents.send('session:follow', {
      sessionId: recording.info.sessionId, state: recording.info.state,
      follow: recording.aligner.state, degraded: recording.info.degraded === true,
    });
  }

  function finish(recording: Recording, reason?: string, flush?: FlushResult): Promise<SessionInfo> {
    if (recording.closing) return recording.closing;
    recording.info.state = StopState.DrainingWav;
    recording.closing = (async () => {
      try {
        await recording.pending;
        if (flush) await recording.writer.padTo(flush.totalSamples);
      } catch (error) {
        reason = String(error);
      }
      try {
        await recording.writer.finish();
      } catch (error) {
        reason = String(error);
      }
      recording.info.state = StopState.FinalizingPass1;
      publish(recording);
      if (recording.asr) {
        await recording.asr.finish();
        if (!recording.asr.finalized) recording.info.degraded = true;
      }
      recording.info.state = reason ? StopState.Interrupted : StopState.Ready;
      if (reason) recording.info.error = reason;
      const info = snapshot(recording);
      const directory = join(root, info.sessionId);
      try {
        await writeFile(join(directory, 'script.txt'), recording.script, 'utf8');
        const duration = info.sampleCount / SAMPLE_RATE;
        const timeline: Timeline = { version: 1, timelineVersion: 1, pass: 'pass1', anchors: recording.aligner.timeline
          .filter((anchor) => anchor.time.startSec <= duration)
          .map((anchor) => ({ ...anchor, time: { ...anchor.time, endSec: Math.min(duration, anchor.time.endSec) } })) };
        await writeFile(join(directory, 'timeline.json'), JSON.stringify(timeline));
        await writeFile(join(directory, 'session.tmp'), JSON.stringify(info));
        await rename(join(directory, 'session.tmp'), join(directory, 'session.json'));
        if (!reason && info.sampleCount && recording.script.trim()) {
          // Publish the ready Pass 1 session before starting the offline child.
          setImmediate(() => {
            if (!active && !opening && !probing && !waitingForQuit) {
              refine.start(info.sessionId, directory, 2, info.gaps);
            }
          });
        }
        return info;
      } finally {
        active = undefined;
      }
    })();
    return recording.closing;
  }

  ipcMain.handle('session:start', async (event, capture: CaptureSettings, script = '') => {
    allow(event);
    if (opening || active || probing) throw new Error('请等待当前录音或探针结束');
    if (!capture || !Number.isFinite(capture.sampleRate) || capture.sampleRate < 16000) {
      throw new Error('不支持当前采样率');
    }
    if (typeof script !== 'string' || script.length > 100000) throw new Error('讲稿上限为 100,000 个 UTF-16 单元');
    opening = true;
    try {
      await refine.cancel();
      const sessionId = randomUUID();
      const directory = join(root, sessionId);
      await mkdir(directory, { recursive: true });
      const tokens = normalizeScript(script);
      const writer = await WavWriter.create(join(directory, 'audio.wav'));
      const info: SessionInfo = {
        sessionId, state: StopState.Recording, sampleCount: 0, gaps: [],
        capture: {
          sampleRate: capture.sampleRate,
          autoGainControl: capture.autoGainControl === true,
          noiseSuppression: capture.noiseSuppression === true,
          echoCancellation: capture.echoCancellation === true,
        },
      };
      const recording: Recording = { info, writer, nextSeq: 0, script, aligner: new StreamingAligner(tokens) };
      active = recording;
      if (tokens.length) {
        try {
          recording.asr = new AsrQueue(join(__dirname, 'asr.cjs'), modelRoot, (message) => {
            if (message.type === 'error' || message.type === 'gap') {
              info.degraded = true;
              publish(recording);
            }
            if (message.type === 'snapshot') {
              const { fields, origin, segment, final } = message;
              const times = fields.timestamps?.map((time) => time + origin / SAMPLE_RATE);
              const input = normalizeRecognition(fields.tokens ?? [], times, fields.durations ?? []);
              recording.aligner.update(input, segment, final);
              publish(recording);
            }
          });
        } catch {
          info.degraded = true;
        }
      }
      if (event.sender.isDestroyed()) await finish(active, '录音窗口已关闭');
      return info;
    } finally {
      opening = false;
    }
  });

  ipcMain.handle('session:append', async (event, chunk: PCMChunk) => {
    allow(event);
    const recording = current(chunk.sessionId);
    if (recording.closing || recording.pending) throw new Error('写盘通道忙或已关闭');
    if (!Number.isSafeInteger(chunk.seq) || chunk.seq < recording.nextSeq ||
        !Number.isSafeInteger(chunk.startSample) || chunk.startSample !== chunk.seq * CHUNK_SAMPLES ||
        !(chunk.pcm instanceof Float32Array) || chunk.sampleCount !== chunk.pcm.length ||
        chunk.sampleCount < 1 || chunk.sampleCount > CHUNK_SAMPLES) {
      throw new Error('PCM 序号、位置或长度不合法');
    }
    recording.pending = recording.writer.append(chunk.startSample, chunk.pcm);
    if (recording.asr && !recording.asr.offer(chunk)) recording.info.degraded = true;
    try {
      await recording.pending;
      recording.nextSeq = chunk.seq + 1;
      return snapshot(recording);
    } catch (error) {
      await finish(recording, String(error));
      throw error;
    } finally {
      recording.pending = undefined;
    }
  });

  ipcMain.handle('session:calibrate', (event, id: string, tokenIndex: number) => {
    allow(event);
    const recording = current(id);
    if (recording.info.state !== StopState.Recording) throw new Error('当前无法校准');
    recording.aligner.manualCalibrate(tokenIndex, recording.writer.sampleCount);
    publish(recording);
  });

  ipcMain.handle('session:flushing', (event, id: string) => {
    allow(event);
    const recording = current(id);
    if (recording.closing) throw new Error('录音已结束');
    recording.info.state = StopState.FlushingWorklet;
    return snapshot(recording);
  });

  ipcMain.handle('session:stop', (event, id: string, flush: FlushResult) => {
    allow(event);
    const recording = current(id);
    if (recording.closing) return recording.closing;
    if (recording.info.state !== StopState.FlushingWorklet || recording.pending ||
        !Number.isSafeInteger(flush.totalSamples) || flush.totalSamples > MAX_SAMPLES ||
        flush.totalSamples < recording.writer.sampleCount ||
        flush.lastSeq !== Math.ceil(flush.totalSamples / CHUNK_SAMPLES) - 1 ||
        flush.lastSeq < recording.nextSeq - 1) {
      return finish(recording, '停录确认与已写入的 PCM 不一致');
    }
    return finish(recording, undefined, flush);
  });

  ipcMain.handle('session:interrupt', (event, id: string, reason: string) => {
    allow(event);
    return finish(current(id), typeof reason === 'string' ? reason.slice(0, 500) : '采集异常');
  });

  async function readSession(id: string): Promise<SessionInfo> {
    if (!validId(id)) throw new Error('会话 ID 无效');
    return JSON.parse(await readFile(join(root, id, 'session.json'), 'utf8')) as SessionInfo;
  }

  ipcMain.handle('session:list', async (event) => {
    allow(event);
    await mkdir(root, { recursive: true });
    const ids = (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory());
    const entries = await Promise.allSettled(ids.map((entry) => readSession(entry.name)));
    return entries.flatMap((entry) => entry.status === 'fulfilled' ? [entry.value] : []);
  });

  ipcMain.handle('session:reopen', async (event, id: string) => {
    allow(event);
    const info = await readSession(id);
    const token = randomUUID();
    playback.clear();
    playback.set(token, id);
    const optional = async (file: string) => {
      try { return await readFile(join(root, id, file), 'utf8'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return undefined; }
    };
    const [script, timeline] = await Promise.all([optional('script.txt'), optional('timeline.json')]);
    return { info, script: script ?? '', timeline: timeline ? JSON.parse(timeline) as Timeline : { version: 1, anchors: [] }, url: `speechsync-audio://local/${token}` };
  });

  protocol.handle('speechsync-audio', async (request) => {
    const url = new URL(request.url);
    const id = playback.get(url.pathname.slice(1));
    if (url.hostname !== 'local' || !id) return new Response(null, { status: 404 });
    const path = join(root, id, 'audio.wav');
    try {
      const { size } = await stat(path);
      const range = request.headers.get('range');
      const match = range && /^bytes=(\d+)-(\d*)$/.exec(range);
      const start = match ? Number(match[1]) : 0;
      const end = match?.[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
      if ((range && !match) || start > end) {
        return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
      }
      const headers: Record<string, string> = {
        'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1),
      };
      if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      const stream = createReadStream(path, { start, end, signal: request.signal });
      return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { headers, status: range ? 206 : 200 });
    } catch {
      return new Response(null, { status: 404 });
    }
  });

  ipcMain.handle('session:refinement', (event) => {
    allow(event);
    return refine.state;
  });
  ipcMain.handle('session:cancel-refinement', async (event, id: string, version: number) => {
    allow(event);
    await refine.cancel(id, version);
  });

  ipcMain.handle('session:waveform', async (event, id: string, rawBuckets = 480) => {
    allow(event);
    if (!validId(id)) throw new Error('会话 ID 无效');
    const buckets = Math.max(32, Math.min(1200, Math.floor(Number(rawBuckets) || 480)));
    const wavPath = join(root, id, 'audio.wav');
    const handle = await open(wavPath, 'r');
    try {
      const info = await handle.stat();
      const dataBytes = Math.max(0, info.size - 44);
      const totalSamples = Math.floor(dataBytes / 2);
      if (totalSamples === 0) return { peaks: [], durationSec: 0 };
      const peaks = new Array<number>(buckets).fill(0);
      const chunkBytes = 65536;
      const buf = Buffer.allocUnsafe(chunkBytes);
      let samplePos = 0;
      let fileOffset = 44;
      while (samplePos < totalSamples) {
        const toRead = Math.min(chunkBytes, (totalSamples - samplePos) * 2);
        const { bytesRead } = await handle.read(buf, 0, toRead, fileOffset);
        if (bytesRead <= 0) break;
        const count = Math.floor(bytesRead / 2);
        for (let i = 0; i < count; i++) {
          const amp = Math.abs(buf.readInt16LE(i * 2)) / 32768;
          const bucket = Math.min(buckets - 1, Math.floor(((samplePos + i) * buckets) / totalSamples));
          if (amp > peaks[bucket]) peaks[bucket] = amp;
        }
        samplePos += count;
        fileOffset += count * 2;
      }
      return { peaks, durationSec: totalSamples / SAMPLE_RATE };
    } finally {
      await handle.close();
    }
  });

  ipcMain.handle('session:read-slice', async (event, id: string, startSec: number, endSec: number) => {
    allow(event);
    if (!validId(id)) throw new Error('会话 ID 无效');
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) {
      throw new Error('试听区间无效');
    }
    const maxSliceSeconds = 120;
    const clampedEnd = Math.min(endSec, startSec + maxSliceSeconds);
    const wavPath = join(root, id, 'audio.wav');
    const handle = await open(wavPath, 'r');
    try {
      const info = await handle.stat();
      const totalSamples = Math.max(0, Math.floor((info.size - 44) / 2));
      const startSample = Math.max(0, Math.min(totalSamples, Math.floor(startSec * SAMPLE_RATE)));
      const endSample = Math.max(startSample, Math.min(totalSamples, Math.ceil(clampedEnd * SAMPLE_RATE)));
      const count = endSample - startSample;
      const samples = new Float32Array(count);
      if (count > 0) {
        const buf = Buffer.allocUnsafe(count * 2);
        const { bytesRead } = await handle.read(buf, 0, count * 2, 44 + startSample * 2);
        const readCount = Math.floor(bytesRead / 2);
        for (let i = 0; i < readCount; i++) {
          samples[i] = buf.readInt16LE(i * 2) / 32768;
        }
      }
      return { samples, sampleRate: SAMPLE_RATE };
    } finally {
      await handle.close();
    }
  });

  ipcMain.handle('session:export-report', async (event, id: string, format: 'md' | 'csv', content: string) => {
    allow(event);
    if (!validId(id)) throw new Error('会话 ID 无效');
    if (format !== 'md' && format !== 'csv') throw new Error('不支持的导出格式');
    if (typeof content !== 'string' || content.length > 2_000_000) throw new Error('报告内容超出限制');
    const win = getWindow();
    const save = await dialog.showSaveDialog(win ?? ({} as BrowserWindow), {
      title: format === 'md' ? '导出 Markdown 耗时报告' : '导出 CSV 耗时报告',
      defaultPath: `speech-sync-${id.slice(0, 8)}.${format}`,
      filters: format === 'md'
        ? [{ name: 'Markdown', extensions: ['md'] }]
        : [{ name: 'CSV 表格', extensions: ['csv'] }],
    });
    if (save.canceled || !save.filePath) return { saved: false };
    await writeFile(save.filePath, content, 'utf8');
    return { saved: true, path: save.filePath };
  });

  ipcMain.handle('probe:run', async (event, models: boolean): Promise<ProbeStatus> => {
    allow(event);
    if (probing || opening || active || refine.state?.status === 'running') return { ok: false, error: '请等待录音、精修或当前探针结束' };
    probing = true;
    try {
      const base = app.isPackaged ? process.resourcesPath : app.getAppPath();
      const modelRoot = app.isPackaged ? join(base, 'models') : join(base, 'resources', 'models');
      const runCase = (index?: number) => new Promise<ProbeStatus>((resolve) => {
        const child = utilityProcess.fork(join(base, 'probes', 'model-probe.mjs'),
          [index === undefined ? '--native' : '--case', modelRoot, app.getAppPath(), String(index)],
          { stdio: 'ignore' });
        let result: ProbeStatus | undefined;
        const timeout = setTimeout(() => {
          result = { ok: false, error: '探针超时' };
          child.kill();
        }, 120000);
        child.on('message', (message: ProbeStatus) => { result ??= message; });
        child.once('exit', (code) => {
          clearTimeout(timeout);
          resolve(code === 0 && result ? result : {
            ok: false, error: result && !result.ok ? result.error : `探针子进程退出 (${code})`,
          });
        });
      });
      if (models !== true) return await runCase();
      const measurements = [];
      for (let index = 0; index < 3; index++) {
        const result = await runCase(index);
        if (!result.ok) return result;
        measurements.push(...result.measurements);
      }
      return { ok: true, models: true, measurements };
    } catch (error) {
      return { ok: false, error: String(error) };
    } finally {
      probing = false;
    }
  });

  app.on('render-process-gone', (_event, contents) => {
    if (contents === getWindow()?.webContents && active) {
      void finish(active, '录音窗口异常退出').catch(console.error);
    }
  });
  app.on('web-contents-created', (_event, contents) => {
    contents.once('destroyed', () => {
      playback.clear();
      if (active) void finish(active, '录音窗口已关闭').catch(console.error);
    });
  });
  let waitingForQuit = false;
  let quitReady = false;
  app.on('before-quit', (event) => {
    if (quitReady) return;
    event.preventDefault();
    if (waitingForQuit) return;
    waitingForQuit = true;
    void Promise.all([
      active ? finish(active, '应用退出') : undefined,
      refine.cancel(),
    ]).catch(console.error).finally(() => {
      quitReady = true;
      app.quit();
    });
  });
}
