import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { app, ipcMain, protocol, utilityProcess, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { CHUNK_SAMPLES, StopState, type CaptureSettings, type FlushResult, type PCMChunk, type ProbeStatus,
  type SessionInfo } from '../shared/types';
import { MAX_SAMPLES, WavWriter } from './wavWriter';

interface Recording {
  info: SessionInfo;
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
      recording.info.state = reason ? StopState.Interrupted : StopState.Ready;
      if (reason) recording.info.error = reason;
      const info = snapshot(recording);
      const directory = join(root, info.sessionId);
      try {
        await writeFile(join(directory, 'session.tmp'), JSON.stringify(info));
        await rename(join(directory, 'session.tmp'), join(directory, 'session.json'));
        return info;
      } finally {
        active = undefined;
      }
    })();
    return recording.closing;
  }

  ipcMain.handle('session:start', async (event, capture: CaptureSettings) => {
    allow(event);
    if (opening || active || probing) throw new Error('请等待当前录音或探针结束');
    if (!capture || !Number.isFinite(capture.sampleRate) || capture.sampleRate < 16000) {
      throw new Error('不支持当前采样率');
    }
    opening = true;
    try {
      const sessionId = randomUUID();
      const directory = join(root, sessionId);
      await mkdir(directory, { recursive: true });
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
      active = { info, writer, nextSeq: 0 };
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
    return { info, url: `speechsync-audio://local/${token}` };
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

  ipcMain.handle('probe:run', async (event, models: boolean): Promise<ProbeStatus> => {
    allow(event);
    if (probing || opening || active) return { ok: false, error: '请等待录音或当前探针结束' };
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
  app.on('before-quit', (event) => {
    if (!active) return;
    event.preventDefault();
    if (waitingForQuit) return;
    waitingForQuit = true;
    void finish(active, '应用退出').catch(console.error).finally(() => app.quit());
  });
}
