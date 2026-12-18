import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SAMPLE_RATE, StopState, type FollowState, type ProbeStatus, type RefineUpdate, type SessionInfo, type Timeline } from '../shared/types';
import { startRecorder } from './audio/recorder';
import { normalizeRecognition, normalizeScript } from '../shared/aligner/normalizer';
import { StreamingAligner } from '../shared/aligner/streamingAligner';
import { Teleprompter } from './Teleprompter';
import { ReviewView } from './ReviewView';

type AppMode = 'prepare' | 'live' | 'review';

const EMPTY_FOLLOW: FollowState = { cursor: -1, maxReachedCursor: -1, ambiguous: false };
const SAMPLE_SCRIPT = '欢迎大家，今天介绍 React。\n\n这里是一段用来演示跳读的内容。' +
  '\n\n二零二六年，我们继续讨论跨段重定位。';

export function App() {
  const api = window.speechSync;
  const recorder = useRef<Awaited<ReturnType<typeof startRecorder>> | null>(null);
  const [mode, setMode] = useState<AppMode>('prepare');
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
  const [fontSize, setFontSize] = useState(32);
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
      ? {
          ...previous,
          degraded: previous.degraded || event.degraded,
          state: event.state === StopState.FinalizingPass1 ? event.state : previous.state,
        }
      : previous);
  }), [api]);

  useEffect(() => () => clearInterval(simulation.current), []);

  const calibrate = useCallback((index: number) => {
    if (simulationAligner.current) setFollow(simulationAligner.current.manualCalibrate(index, simulationSample.current));
    else if (activeId.current) void api.calibrate(activeId.current, index).catch((err: unknown) => setError(String(err)));
  }, [api]);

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
    setFollow(EMPTY_FOLLOW);
    setSimulating(true);
    setMode('live');
    let count = 0;
    simulation.current = setInterval(() => {
      const final = count > spoken.length;
      const parts = spoken.slice(0, count).map((token) => token.kind === 'han' ? token.text : ' ' + token.text);
      const times = parts.map((_, index) => index * 0.23);
      simulationSample.current = Math.round(count * 0.23 * SAMPLE_RATE);
      setFollow(aligner.update(normalizeRecognition(parts, times), 0, final));
      count++;
      if (final) {
        setTimeline({ version: 1, timelineVersion: 1, pass: 'pass1', anchors: [...aligner.timeline] });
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
    setUrl(saved.url);
    setMode('review');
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
  const canReview = Boolean(info && timeline && tokens.length > 0 && !recording && !simulating);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <h1>SpeechSync</h1>
          <span>离线语音同步提词 · 演讲时间轴分析</span>
        </div>
        <nav className="mode-tabs" aria-label="工作模式">
          <button type="button" className={mode === 'prepare' ? 'tab active' : 'tab'}
            disabled={recording || simulating} onClick={() => setMode('prepare')}>1. 准备讲稿</button>
          <button type="button" className={mode === 'live' ? 'tab active' : 'tab'}
            onClick={() => setMode('live')}>2. 实时提词</button>
          <button type="button" className={mode === 'review' ? 'tab active' : 'tab'}
            disabled={!canReview} onClick={() => setMode('review')}>3. 复盘分析</button>
        </nav>
        <div className="session-picker">
          <select aria-label="已保存会话" value={selection} disabled={locked}
            onChange={(event) => setSelection(event.target.value)}>
            <option value="">历史会话 ({sessions.length})</option>
            {sessions.map((item) => (
              <option key={item.sessionId} value={item.sessionId}>
                {item.sessionId.slice(0, 8)} · {(item.sampleCount / SAMPLE_RATE).toFixed(1)}s · {item.state}
              </option>
            ))}
          </select>
          <button type="button" disabled={!selection || locked}
            onClick={() => void action(() => reopen(selection))}>打开</button>
        </div>
      </header>

      <main className="workspace">
        {error && <div className="banner error" role="alert">{error}</div>}

        {refinement?.status === 'running' && (
          <div className="banner info" aria-label="后台精修">
            <span>Pass 2 离线精修中… {Math.floor(refinement.progress * 100)}%</span>
            <progress aria-label="精修进度" max={1} value={refinement.progress} />
            <button type="button" onClick={() => void api.cancelRefinement(refinement.sessionId, refinement.timelineVersion)
              .catch((err: unknown) => setError(String(err)))}>取消精修</button>
          </div>
        )}
        {refinement?.sessionId === info?.sessionId && refinement?.status === 'failed' && (
          <div className="banner error" role="alert">精修失败，已保留初版时间轴：{refinement.error}</div>
        )}
        {refinement?.sessionId === info?.sessionId && refinement?.status === 'cancelled' && (
          <div className="banner muted" role="status">精修已取消，已保留初版时间轴。</div>
        )}

        {mode === 'prepare' && (
          <div className="prepare-grid">
            <section className="card">
              <h2>导入或粘贴讲稿</h2>
              <div className="row-actions">
                <input type="file" accept=".txt,.md,text/plain,text/markdown" aria-label="上传讲稿" disabled={locked}
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = '';
                    if (file) void action(async () => {
                      if (!/\.(txt|md)$/i.test(file.name) || file.size > 400000) throw new Error('请选择有效的 TXT 或 MD 讲稿');
                      setDraft(await file.text());
                    });
                  }} />
                <button type="button" disabled={locked} onClick={() => setDraft(SAMPLE_SCRIPT)}>填入示例讲稿</button>
              </div>
              <textarea value={draft} disabled={locked} maxLength={100000} aria-label="讲稿"
                placeholder="粘贴讲稿，按空行或 Markdown 标题（# / ##）自动分段…"
                onChange={(event) => setDraft(event.target.value)} />
              <div className="row-actions">
                <button type="button" className="btn-primary" disabled={locked || probing} onClick={() => void action(async () => {
                  if (!normalizeScript(draft).length) throw new Error('请先导入或粘贴讲稿');
                  reopenRequest.current++;
                  reviewId.current = '';
                  setScript(draft);
                  setFollow(EMPTY_FOLLOW);
                  setTimeline(undefined);
                  setUrl('');
                  setMode('live');
                  recorder.current = await startRecorder(draft, update, (err) => {
                    recorder.current = null;
                    setError(String(err));
                    setInfo((previous) => previous && { ...previous, state: StopState.Interrupted });
                    void api.list().then(setSessions).catch(() => undefined);
                  });
                })}>开始录音并实时跟读</button>
                <button type="button" disabled={busy || recording || probing} onClick={simulate}>
                  {simulating ? '停止模拟' : '无麦模拟演讲流'}
                </button>
              </div>
            </section>

            <section className="card">
              <h2>本地引擎诊断</h2>
              <p className="hint-text">检测 `sherpa-onnx-node` 原生库与本地 Zipformer / Silero VAD / SenseVoice 模型状态。</p>
              <div className="row-actions">
                {[false, true].map((models) => (
                  <button type="button" key={String(models)} disabled={locked || probing}
                    onClick={() => {
                      setProbing(true);
                      setProbe(undefined);
                      void api.probe(models).then(setProbe).catch((err: unknown) => setError(String(err)))
                        .finally(() => setProbing(false));
                    }}>{models ? '加载双模型并解码测试' : '检测原生模块'}</button>
                ))}
              </div>
              {probing && <p role="status">正在检测…</p>}
              {probe && (probe.ok ? (
                <>
                  <p>{probe.models ? '原生模块与双模型解码通过' : '原生模块加载通过'}</p>
                  {probe.measurements.length > 0 && (
                    <details><summary>查看实测探针数据</summary>
                      <pre>{JSON.stringify(probe.measurements, null, 2)}</pre>
                    </details>
                  )}
                </>
              ) : <p role="alert">{probe.error}</p>)}
            </section>
          </div>
        )}

        {mode === 'live' && (
          <section className="card">
            <div className="live-header">
              <div>
                <h2>{recording ? '录音与实时提词中' : simulating ? '模拟演讲流跟读中' : '实时提词预览'}</h2>
                <p className="live-meta" aria-live="polite">
                  状态：{info?.state ?? (simulating ? 'SIMULATING' : '就绪')}
                  {info && ` · ${(info.sampleCount / SAMPLE_RATE).toFixed(1)}s · 缺口 ${info.gaps.length}`}
                  {tokens.length > 0 && ` · 进度 ${Math.round((follow.maxReachedCursor + 1) * 100 / tokens.length)}%`}
                  {follow.ambiguous && ' · 重复段落待确认'}
                  {info?.degraded && !simulating && ' · 实时跟随已降级'}
                </p>
              </div>
              <div className="row-actions">
                <label className="inline-control">
                  字号 <input type="range" min={20} max={64} value={fontSize}
                    onChange={(event) => setFontSize(Number(event.target.value))} />
                </label>
                {simulating ? (
                  <button type="button" className="btn-danger" onClick={stopSimulation}>停止模拟</button>
                ) : (
                  <button type="button" className="btn-danger" disabled={busy || !recording} onClick={() => void action(async () => {
                    await recorder.current?.stop(() => setInfo((previous) => previous && {
                      ...previous, state: StopState.DrainingWav,
                    }));
                  })}>停止并进入复盘</button>
                )}
              </div>
            </div>
            {tokens.length > 0 ? (
              <Teleprompter script={script} tokens={tokens} follow={follow} fontSize={fontSize}
                calibrate={recording || simulating ? calibrate : undefined} />
            ) : (
              <p className="hint-text">请先在“1. 准备讲稿”中导入或粘贴讲稿。</p>
            )}
          </section>
        )}

        {mode === 'review' && canReview && info && timeline && (
          <ReviewView
            session={info}
            script={script}
            tokens={tokens}
            timeline={timeline}
            audioUrl={url}
            fontSize={fontSize}
            onFontSizeChange={setFontSize}
            onError={setError}
          />
        )}
      </main>
    </div>
  );
}
