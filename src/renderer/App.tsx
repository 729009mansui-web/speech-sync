import { useEffect, useRef, useState } from 'react';
import { SAMPLE_RATE, StopState, type ProbeStatus, type SessionInfo } from '../shared/types';
import { startRecorder } from './audio/recorder';

export function App() {
  const api = window.speechSync;
  const recorder = useRef<Awaited<ReturnType<typeof startRecorder>> | null>(null);
  const [info, setInfo] = useState<SessionInfo>();
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [selection, setSelection] = useState('');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [probe, setProbe] = useState<ProbeStatus>();
  const [probing, setProbing] = useState(false);

  useEffect(() => { void api.list().then(setSessions).catch((err: unknown) => setError(String(err))); }, [api]);

  function update(session: SessionInfo): void {
    setInfo((previous) => previous?.sessionId === session.sessionId &&
      previous.state === StopState.DrainingWav && session.state === StopState.FlushingWorklet ? {
        ...session, state: StopState.DrainingWav,
      } : session);
    if (session.state === StopState.Ready || session.state === StopState.Interrupted) {
      recorder.current = null;
      setSelection(session.sessionId);
      setSessions((previous) => [session, ...previous.filter((item) => item.sessionId !== session.sessionId)]);
    }
  }

  async function action(task: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError('');
    try { await task(); } catch (err) { setError(String(err)); }
    finally { setBusy(false); }
  }

  const recording = info?.state === StopState.Recording || info?.state === StopState.FlushingWorklet;
  return (
    <main>
      <h1>SpeechSync</h1>
      <p>阶段 0 · 录音与模型验证</p>
      {error && <p role="alert">{error}</p>}
      <section>
        <h2>录音</h2>
        <button disabled={busy || recording || probing} onClick={() => void action(async () => {
          setUrl('');
          recorder.current = await startRecorder(update, (err) => {
            recorder.current = null;
            setError(String(err));
            setInfo((previous) => previous && { ...previous, state: StopState.Interrupted });
            void api.list().then(setSessions).catch(() => undefined);
          });
        })}>开始录音</button>
        <button disabled={busy || !recording} onClick={() => void action(async () => {
          await recorder.current?.stop(() => setInfo((previous) => previous && {
            ...previous, state: StopState.DrainingWav,
          }));
        })}>停止并保存</button>
        <p aria-live="polite">{info?.state ?? '等待录音'}</p>
        {info && <>
          <p>{info.sampleCount.toLocaleString()} 样本 · {(info.sampleCount / SAMPLE_RATE).toFixed(2)} 秒 · {info.gaps.length} 处缺口</p>
          {info.gaps.length > 0 && <details><summary>补静音记录</summary>
            <ul>{info.gaps.map((gap) => <li key={gap.startSample}>
              样本 {gap.startSample} 起，补静音 {gap.sampleCount} 样本
            </li>)}</ul>
          </details>}
          {info.error && <p role="alert">{info.error}</p>}
        </>}
      </section>
      <section>
        <h2>会话回放</h2>
        <select aria-label="已保存会话" value={selection} onChange={(event) => setSelection(event.target.value)}>
          <option value="">选择会话</option>
          {sessions.map((item) => <option key={item.sessionId} value={item.sessionId}>
            {item.sessionId.slice(0, 8)} · {(item.sampleCount / SAMPLE_RATE).toFixed(2)} 秒 · {item.state}
          </option>)}
        </select>
        <button disabled={!selection || busy || recording} onClick={() => void action(async () => {
          const saved = await api.reopen(selection);
          setInfo(saved.info);
          setUrl(saved.url);
        })}>重开会话</button>
        {url && <audio key={url} controls preload="metadata" src={url} onError={() => setError('WAV 回放失败')} />}
      </section>
      <section>
        <h2>本地模型</h2>
        {[false, true].map((models) => <button key={String(models)} disabled={busy || recording || probing}
          onClick={() => {
            setProbing(true);
            setProbe(undefined);
            void api.probe(models).then(setProbe).catch((err: unknown) => setError(String(err)))
              .finally(() => setProbing(false));
          }}>{models ? '加载模型并解码' : '检测原生模块'}</button>)}
        {probing && <p role="status">正在检测…</p>}
        {probe && (probe.ok ? <>
          <p>{probe.models ? '原生模块和模型检测通过' : '原生模块加载通过'}</p>
          {probe.measurements.length > 0 && <details><summary>探针结果</summary>
            <pre>{JSON.stringify(probe.measurements, null, 2)}</pre>
          </details>}
        </> : <p role="alert">{probe.error}</p>)}
      </section>
    </main>
  );
}
