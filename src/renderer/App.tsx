import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SAMPLE_RATE, StopState, type FollowState, type ProbeStatus, type RefineUpdate, type SessionInfo, type Timeline } from '../shared/types';
import { startRecorder } from './audio/recorder';
import { normalizeRecognition, normalizeScript } from '../shared/aligner/normalizer';
import { StreamingAligner } from '../shared/aligner/streamingAligner';
import { previewSpans, Teleprompter } from './Teleprompter';

const EMPTY_FOLLOW: FollowState = { cursor: -1, maxReachedCursor: -1, ambiguous: false };
const SAMPLE_SCRIPT = '欢迎大家，今天介绍 React。\n\n这里是一段用来演示跳读的内容。' +
  '\n\n二零二六年，我们继续讨论跨段重定位。';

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
  const [draft, setDraft] = useState('');
  const [script, setScript] = useState('');
  const [follow, setFollow] = useState(EMPTY_FOLLOW);
  const [timeline, setTimeline] = useState<Timeline>();
  const [fontSize, setFontSize] = useState(34);
  const [range, setRange] = useState<{ start: number; end: number }>();
  const [refinement, setRefinement] = useState<RefineUpdate>();
  const reviewId = useRef('');
  const latestRefinement = useRef<RefineUpdate | undefined>(undefined);
  const [simulating, setSimulating] = useState(false);
  const simulation = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const simulationAligner = useRef<StreamingAligner | undefined>(undefined);
  const simulationSample = useRef(0);
  const activeId = useRef('');
  const reopenRequest = useRef(0);
  const tokens = useMemo(() => normalizeScript(script), [script]);
  const spans = useMemo(() => timeline && range
    ? previewSpans(tokens, timeline, range.start, range.end) : undefined, [tokens, timeline, range]);

  useEffect(() => {
    let sawEvent = false;
    let mounted = true;
    const update = (event: RefineUpdate) => {
      latestRefinement.current = event;
      setRefinement(event);
      const refined = event.timeline;
      if (event.status === 'complete' && refined && reviewId.current === event.sessionId) {
        setTimeline((previous) => (previous?.timelineVersion ?? 0) < event.timelineVersion ? refined : previous);
      }
    };
    const unsubscribe = api.onRefinement((event) => { sawEvent = true; update(event); });
    void api.refinement().then((event) => { if (mounted && !sawEvent && event) update(event); })
      .catch((err: unknown) => { if (mounted) setError(String(err)); });
    return () => { mounted = false; unsubscribe(); };
  }, [api]);

  useEffect(() => api.onFollow((event) => {
    if (event.sessionId !== activeId.current) return;
    setFollow(event.follow);
    setInfo((previous) => previous?.sessionId === event.sessionId
      ? { ...previous, degraded: previous.degraded || event.degraded,
        state: event.state === StopState.FinalizingPass1 ? event.state : previous.state }
      : previous);
  }), [api]);
  useEffect(() => () => clearInterval(simulation.current), []);

  const calibrate = useCallback((index: number) => {
    if (simulationAligner.current) setFollow(simulationAligner.current.manualCalibrate(index, simulationSample.current));
    else if (activeId.current) void api.calibrate(activeId.current, index).catch((err: unknown) => setError(String(err)));
  }, [api]);
  const inspect = useCallback((start: number, end: number) => setRange({ start, end }), []);

  function stopSimulation(): void {
    clearInterval(simulation.current);
    simulationAligner.current = undefined;
    setSimulating(false);
  }

  function simulate(): void {
    if (simulating) { stopSimulation(); return; }
    reopenRequest.current++;
    reviewId.current = '';
    const source = draft.trim() ? draft : SAMPLE_SCRIPT;
    const words = normalizeScript(source);
    if (!words.length) { setError('讲稿没有可跟读的文字'); return; }
    const thirdParagraph = words.findIndex((token) => token.paragraphId === 2);
    const spoken = !draft.trim() && thirdParagraph >= 0
      ? [...words.filter((token) => token.paragraphId === 0), ...words.slice(thirdParagraph)]
      : words;
    const aligner = new StreamingAligner(words);
    simulationAligner.current = aligner;
    setScript(source);
    setUrl('');
    setTimeline(undefined);
    setRange(undefined);
    setFollow(EMPTY_FOLLOW);
    setSimulating(true);
    let count = 0;
    simulation.current = setInterval(() => {
      const final = count > spoken.length;
      const parts = spoken.slice(0, count).map((token) => token.kind === 'han' ? token.text : ' ' + token.text);
      const times = parts.map((_, index) => index * 0.23);
      simulationSample.current = Math.round(count * 0.23 * SAMPLE_RATE);
      setFollow(aligner.update(normalizeRecognition(parts, times), 0, final));
      count++;
      if (final) {
        setTimeline({ version: 1, anchors: [...aligner.timeline] });
        stopSimulation();
      }
    }, 230);
  }

  async function reopen(id: string): Promise<void> {
    const request = ++reopenRequest.current;
    const saved = await api.reopen(id);
    if (request !== reopenRequest.current) return;
    reviewId.current = id;
    const latest = latestRefinement.current;
    setInfo(saved.info);
    setScript(saved.script);
    setTimeline(latest?.sessionId === id && latest.timeline &&
      latest.timelineVersion > (saved.timeline.timelineVersion ?? 0) ? latest.timeline : saved.timeline);
    setFollow(EMPTY_FOLLOW);
    setRange(undefined);
    setUrl(saved.url);
  }

  useEffect(() => { void api.list().then(setSessions).catch((err: unknown) => setError(String(err))); }, [api]);

  function update(session: SessionInfo): void {
    if (session.state === StopState.Recording) activeId.current = session.sessionId;
    setInfo((previous) => previous?.sessionId === session.sessionId &&
      previous.state === StopState.DrainingWav && session.state === StopState.FlushingWorklet ? {
        ...session, state: StopState.DrainingWav,
      } : session);
    if (session.state === StopState.Ready || session.state === StopState.Interrupted) {
      recorder.current = null;
      activeId.current = '';
      void reopen(session.sessionId).catch((err: unknown) => setError(String(err)));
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
  const locked = busy || recording || simulating;
  return (
    <main>
      <h1>SpeechSync</h1>
      <p>讲稿跟读与录音复盘</p>
      {error && <p role="alert">{error}</p>}
      <section>
        <h2>准备讲稿</h2>
        <input type="file" accept=".txt,.md,text/plain,text/markdown" aria-label="上传讲稿" disabled={locked}
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void action(async () => {
              if (!/\.(txt|md)$/i.test(file.name) || file.size > 400000) throw new Error('请选择有效的 TXT 或 MD 讲稿');
              setDraft(await file.text());
            });
          }} />
        <textarea value={draft} disabled={locked} maxLength={100000} aria-label="讲稿"
          placeholder="粘贴讲稿，按空行或 Markdown 标题分段"
          onChange={(event) => setDraft(event.target.value)} />
        <button disabled={busy || recording || probing} onClick={simulate}>{simulating ? '停止模拟' : '模拟演讲流'}</button>
      </section>
      <section>
        <h2>录音</h2>
        <button disabled={locked || probing} onClick={() => void action(async () => {
          if (!normalizeScript(draft).length) throw new Error('请先导入或粘贴讲稿');
          reopenRequest.current++;
          reviewId.current = '';
          setScript(draft);
          setFollow(EMPTY_FOLLOW);
          setTimeline(undefined);
          setRange(undefined);
          setUrl('');
          recorder.current = await startRecorder(draft, update, (err) => {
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
      {refinement?.status === 'running' && <section aria-label="后台精修">
        <h2>后台精修</h2>
        <progress aria-label="精修进度" max={1} value={refinement.progress} />
        <span> {Math.floor(refinement.progress * 100)}%</span>
        <button onClick={() => void api.cancelRefinement(refinement.sessionId, refinement.timelineVersion)
          .catch((err: unknown) => setError(String(err)))}>取消精修</button>
      </section>}
      {refinement?.sessionId === info?.sessionId && refinement?.status === 'failed' &&
        <p role="alert">精修失败，已保留初版时间轴。{refinement.error}</p>}
      {refinement?.sessionId === info?.sessionId && refinement?.status === 'cancelled' &&
        <p role="status">精修已取消，已保留初版时间轴。</p>}
      {tokens.length > 0 && <section>
        <h2>{recording || simulating ? '实时提词' : '讲稿复盘'}</h2>
        <label>字号 <input type="range" min="20" max="64" value={fontSize}
          onChange={(event) => setFontSize(Number(event.target.value))} /></label>
        {(recording || simulating) && <p>进度 {Math.round((follow.maxReachedCursor + 1) * 100 / tokens.length)}%
          {follow.ambiguous && ' · 重复段落待确认'}
          {info?.degraded && !simulating && ' · 实时跟随已降级'}</p>}
        {timeline && info?.degraded && <p>录音期间实时跟随曾降级，初版时间轴可能有缺口。</p>}
        <Teleprompter script={script} tokens={tokens} follow={follow} fontSize={fontSize}
          calibrate={recording || simulating ? calibrate : undefined}
          inspect={timeline ? inspect : undefined} refined={timeline?.pass === 'pass2'} />
        {spans && <div aria-live="polite">
          {spans.length ? <><p>{timeline?.pass === 'pass2' ? '精修区间' : 'Pass 1 粗略区间'}</p><ul>{spans.map((span, index) =>
            <li key={index}>{span.start.toFixed(2)}–{span.end.toFixed(2)} 秒，耗时 {(span.end - span.start).toFixed(2)} 秒</li>
          )}</ul></> : <p>所选文字暂无可用时间。</p>}
        </div>}
      </section>}
      <section>
        <h2>会话回放</h2>
        <select aria-label="已保存会话" value={selection} onChange={(event) => setSelection(event.target.value)}>
          <option value="">选择会话</option>
          {sessions.map((item) => <option key={item.sessionId} value={item.sessionId}>
            {item.sessionId.slice(0, 8)} · {(item.sampleCount / SAMPLE_RATE).toFixed(2)} 秒 · {item.state}
          </option>)}
        </select>
        <button disabled={!selection || locked} onClick={() => void action(() => reopen(selection))}>重开会话</button>
        {url && <audio key={url} controls preload="metadata" src={url} onError={() => setError('WAV 回放失败')} />}
      </section>
      <section>
        <h2>本地模型</h2>
        {[false, true].map((models) => <button key={String(models)} disabled={locked || probing}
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
