import workletUrl from './pcmProcessor.worklet.ts?worker&url';
import type { FlushResult, PCMChunk, SessionInfo, SpeechSyncApi } from '../../shared/types';

declare global {
  interface Window { speechSync: SpeechSyncApi }
}

type WorkletMessage =
  | { type: 'pcm'; chunk: PCMChunk }
  | ({ type: 'flushed' } & FlushResult)
  | { type: 'interrupted'; reason: string };

export async function startRecorder(script: string, update: (info: SessionInfo) => void, fail: (error: unknown) => void) {
  const api = window.speechSync;
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, autoGainControl: false, noiseSuppression: false, echoCancellation: false },
  });
  let context: AudioContext | undefined;
  try {
    const audio = context = new AudioContext();
    await audio.resume();
    await audio.audioWorklet.addModule(workletUrl);
    const input = audio.createMediaStreamSource(stream);
    const worklet = new AudioWorkletNode(audio, 'speechsync-pcm', { numberOfOutputs: 1 });
    const mute = audio.createGain();
    mute.gain.value = 0;
    const track = stream.getAudioTracks()[0];
    const settings = track.getSettings();
    const initial = await api.start({ ...settings, sampleRate: audio.sampleRate }, script);
    const id = initial.sessionId;
    let queue = Promise.resolve();
    let writeError: unknown;
    let closed = false;
    let stopping = false;
    let interruption: string | undefined;
    let interrupting: Promise<void> | undefined;
    let flushReceived: ((result: FlushResult) => void) | undefined;
    let flushRejected: ((error: Error) => void) | undefined;

    function cleanup(): void {
      closed = true;
      worklet.port.close();
      stream.getTracks().forEach((item) => item.stop());
      void audio.close().catch(fail);
    }

    function interrupt(reason: string): void {
      if (closed || interruption) return;
      interruption = reason;
      input.disconnect();
      flushRejected?.(new Error(reason));
      if (!stopping) {
        interrupting = queue.then(() => api.interrupt(id, reason)).then(update).catch(fail).finally(cleanup);
      }
    }

    worklet.port.onmessage = ({ data }: MessageEvent<WorkletMessage>) => {
      if (data.type === 'pcm' && !interruption) {
        queue = queue.then(async () => {
          if (writeError) return;
          try {
            update(await api.append(data.chunk));
            worklet.port.postMessage({ type: 'credit' });
          } catch (error) {
            writeError = error;
            interrupt(String(error));
          }
        });
      }
      if (data.type === 'flushed') flushReceived?.(data);
      if (data.type === 'interrupted') interrupt(data.reason);
    };
    worklet.onprocessorerror = () => interrupt('AudioWorklet 执行失败');
    track.addEventListener('ended', () => interrupt('麦克风已断开'));
    audio.onstatechange = () => {
      if (audio.state !== 'running') interrupt(`音频上下文状态为 ${audio.state}`);
    };
    input.connect(worklet).connect(mute).connect(audio.destination);
    worklet.port.postMessage({ type: 'start', sessionId: id });
    update(initial);
    if (track.readyState === 'ended' || audio.state !== 'running') interrupt('麦克风采集已中断');

    return {
      async stop(onDraining: () => void): Promise<void> {
        if (closed || stopping) return;
        if (interrupting) return interrupting;
        stopping = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          update(await api.flushing(id));
          if (interruption) throw new Error(interruption);
          const flush = await new Promise<FlushResult>((resolve, reject) => {
            flushReceived = resolve;
            flushRejected = reject;
            timer = setTimeout(() => reject(new Error('等待 Worklet 尾包超时')), 3000);
            worklet.port.postMessage({ type: 'flush' });
          });
          clearTimeout(timer);
          input.disconnect();
          onDraining();
          await queue;
          if (interruption || writeError) throw new Error(interruption ?? String(writeError));
          update(await api.stop(id, flush));
        } catch (error) {
          await queue;
          try {
            update(await api.interrupt(id, String(error)));
          } catch {
            fail(error);
          }
        } finally {
          clearTimeout(timer);
          cleanup();
        }
      },
    };
  } catch (error) {
    stream.getTracks().forEach((track) => track.stop());
    if (context) await context.close();
    throw error;
  }
}
