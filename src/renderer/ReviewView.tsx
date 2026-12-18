import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ScriptToken } from '../shared/aligner/normalizer';
import {
  findTokenAtTime,
  formatReportCsv,
  formatReportMarkdown,
  formatTime,
  querySelection,
  summarizeParagraphs,
} from '../shared/review/selectionStats';
import { SAMPLE_RATE, type FollowState, type SessionInfo, type Timeline } from '../shared/types';
import { AudioWaveformBar } from './AudioWaveformBar';
import { Teleprompter } from './Teleprompter';

interface ReviewViewProps {
  session: SessionInfo;
  script: string;
  tokens: ScriptToken[];
  timeline: Timeline;
  audioUrl: string;
  fontSize: number;
  onFontSizeChange: (size: number) => void;
  onError: (message: string) => void;
}

export function ReviewView({
  session,
  script,
  tokens,
  timeline,
  audioUrl,
  fontSize,
  onFontSizeChange,
  onError,
}: ReviewViewProps) {
  const api = window.speechSync;
  const totalDurationSec = session.sampleCount / SAMPLE_RATE;

  const [range, setRange] = useState<{ start: number; end: number }>();
  const [speedMode, setSpeedMode] = useState<'wall' | 'voiced'>('wall');
  const [peaks, setPeaks] = useState<number[]>([]);
  const [waveDuration, setWaveDuration] = useState(totalDurationSec);
  const [currentTimeSec, setCurrentTimeSec] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [activeTake, setActiveTake] = useState(0);
  const [lookupLabel, setLookupLabel] = useState<string>();
  const [playheadToken, setPlayheadToken] = useState(-1);
  const [exportNotice, setExportNotice] = useState('');

  // Playback concurrency & atomic timeline refresh isolation
  const audioCtxRef = useRef<AudioContext | null>(null);
  const sourceRef = useRef<AudioBufferSourceNode | null>(null);
  const rafRef = useRef<number>(0);
  const playRequestIdRef = useRef(0);
  const activeBoundaryRef = useRef<{ startSec: number; endSec: number; timelineVersion: number } | null>(null);

  const stopPlayback = useCallback(() => {
    playRequestIdRef.current++;
    cancelAnimationFrame(rafRef.current);
    if (sourceRef.current) {
      try { sourceRef.current.stop(); } catch { /* already stopped */ }
      sourceRef.current.disconnect();
      sourceRef.current = null;
    }
    activeBoundaryRef.current = null;
    setPlaying(false);
  }, []);

  useEffect(() => () => {
    stopPlayback();
    void audioCtxRef.current?.close();
    audioCtxRef.current = null;
  }, [stopPlayback]);

  useEffect(() => {
    let cancelled = false;
    setRange(undefined);
    setActiveTake(0);
    setPlayheadToken(-1);
    setLookupLabel(undefined);
    setExportNotice('');
    stopPlayback();
    void api.waveform(session.sessionId, 560).then((res) => {
      if (cancelled) return;
      setPeaks(res.peaks);
      if (res.durationSec > 0) setWaveDuration(res.durationSec);
    }).catch((err: unknown) => {
      if (!cancelled) onError(String(err));
    });
    return () => { cancelled = true; };
  }, [api, session.sessionId, stopPlayback, onError]);

  const effectiveDuration = Math.max(totalDurationSec, waveDuration);
  const paragraphs = useMemo(
    () => summarizeParagraphs(script, tokens, timeline, effectiveDuration),
    [script, tokens, timeline, effectiveDuration],
  );
  const stats = useMemo(
    () => range ? querySelection(script, tokens, timeline, range.start, range.end, effectiveDuration) : undefined,
    [script, tokens, timeline, range, effectiveDuration],
  );

  const selectedTake = stats?.status === 'ok'
    ? (stats.takes[activeTake] ?? stats.takes[0])
    : undefined;

  const playSlice = useCallback(async (startSec: number, endSec: number) => {
    const clampedStart = Math.max(0, startSec);
    const clampedEnd = Math.min(effectiveDuration, Math.max(clampedStart + 0.05, endSec));
    stopPlayback();
    const reqId = ++playRequestIdRef.current;
    const boundVersion = timeline.timelineVersion ?? 1;
    activeBoundaryRef.current = { startSec: clampedStart, endSec: clampedEnd, timelineVersion: boundVersion };
    try {
      const slice = await api.readSlice(session.sessionId, clampedStart, clampedEnd);
      if (reqId !== playRequestIdRef.current) return;
      if (!slice.samples.length) return;
      const ctx = audioCtxRef.current ?? new AudioContext();
      audioCtxRef.current = ctx;
      if (ctx.state === 'suspended') await ctx.resume();
      if (reqId !== playRequestIdRef.current) return;

      const buffer = ctx.createBuffer(1, slice.samples.length, slice.sampleRate);
      buffer.copyToChannel(slice.samples, 0);
      const node = ctx.createBufferSource();
      node.buffer = buffer;
      node.connect(ctx.destination);
      const startedAt = ctx.currentTime;
      const sliceDur = slice.samples.length / slice.sampleRate;
      sourceRef.current = node;
      setPlaying(true);

      node.onended = () => {
        if (reqId !== playRequestIdRef.current) return;
        cancelAnimationFrame(rafRef.current);
        sourceRef.current = null;
        activeBoundaryRef.current = null;
        setPlaying(false);
        setCurrentTimeSec(clampedStart + sliceDur);
      };
      node.start(0);

      const tick = () => {
        if (reqId !== playRequestIdRef.current) return;
        const pos = Math.min(clampedStart + sliceDur, clampedStart + (ctx.currentTime - startedAt));
        setCurrentTimeSec(pos);
        const hit = findTokenAtTime(tokens, timeline, pos);
        if (hit) setPlayheadToken(hit.tokenIndex);
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    } catch (err: unknown) {
      if (reqId === playRequestIdRef.current) {
        stopPlayback();
        onError(String(err));
      }
    }
  }, [api, effectiveDuration, onError, session.sessionId, stopPlayback, timeline, tokens]);

  const handleInspect = useCallback((start: number, end: number) => {
    setRange({ start, end });
    setActiveTake(0);
  }, []);

  const handleSeekTime = useCallback((timeSec: number) => {
    setCurrentTimeSec(timeSec);
    const hit = findTokenAtTime(tokens, timeline, timeSec);
    if (hit) {
      setPlayheadToken(hit.tokenIndex);
      setLookupLabel(`定位到第 ${hit.paragraphId + 1} 段：「${hit.text}」`);
    } else {
      setPlayheadToken(-1);
      setLookupLabel('当前位置为停顿或非讲稿内容');
    }
    const end = Math.min(effectiveDuration, timeSec + 8);
    if (end > timeSec + 0.05) void playSlice(timeSec, end);
  }, [effectiveDuration, playSlice, timeline, tokens]);

  async function handleExport(format: 'md' | 'csv') {
    setExportNotice('');
    try {
      const content = format === 'md'
        ? formatReportMarkdown(session.sessionId, effectiveDuration, timeline.pass, paragraphs)
        : formatReportCsv(paragraphs);
      const res = await api.exportReport(session.sessionId, format, content);
      if (res.saved && res.path) setExportNotice(`已导出至 ${res.path}`);
    } catch (err: unknown) {
      onError(String(err));
    }
  }

  const followForReview: FollowState = useMemo(
    () => ({ cursor: playheadToken, maxReachedCursor: -1, ambiguous: false }),
    [playheadToken],
  );

  const highlightRange = activeBoundaryRef.current ?? (selectedTake
    ? { startSec: selectedTake.startSec, endSec: selectedTake.endSec }
    : undefined);

  return (
    <div className="review-layout">
      <div className="review-main">
        <div className="review-toolbar">
          <span className={`badge ${timeline.pass === 'pass2' ? 'badge-pass2' : 'badge-pass1'}`}>
            {timeline.pass === 'pass2' ? 'Pass 2 离线精修时间轴' : 'Pass 1 实时初版时间轴'}
          </span>
          <label className="inline-control">
            字号
            <input type="range" min={18} max={48} value={fontSize}
              onChange={(e) => onFontSizeChange(Number(e.target.value))} />
          </label>
          <label className="inline-control">
            语速口径
            <select value={speedMode} onChange={(e) => setSpeedMode(e.target.value as 'wall' | 'voiced')}>
              <option value="wall">墙钟跨度（含停顿）</option>
              <option value="voiced">有效发声（剔除 VAD 静音）</option>
            </select>
          </label>
        </div>

        {stats && (
          <div className="stats-card" aria-live="polite">
            {stats.status === 'no_time' ? (
              <p className="stats-empty">{stats.reason}</p>
            ) : (
              <>
                <div className="stats-header">
                  <strong>
                    {formatTime(selectedTake?.startSec ?? stats.startSec)} → {formatTime(selectedTake?.endSec ?? stats.endSec)}
                  </strong>
                  <span>耗时 <b>{((selectedTake ? selectedTake.endSec - selectedTake.startSec : stats.spanDurationSec)).toFixed(2)}s</b></span>
                  <span>占比 <b>{stats.sharePercent.toFixed(1)}%</b></span>
                  <span>
                    语速 <b>{Math.round(speedMode === 'wall' ? stats.wallWpm : stats.voicedWpm)}</b> 字词/分
                    （{stats.unitCount} 有效字词）
                  </span>
                  {selectedTake && (
                    <button
                      type="button"
                      className="btn-primary"
                      onClick={() => void playSlice(selectedTake.startSec, selectedTake.endSec)}
                    >
                      ▶ 试听此段
                    </button>
                  )}
                </div>
                {stats.takes.length > 1 && (
                  <div className="takes-row">
                    <span>检测到重复朗读：</span>
                    {stats.takes.map((take, idx) => (
                      <button
                        key={idx}
                        type="button"
                        className={idx === activeTake ? 'btn-chip active' : 'btn-chip'}
                        onClick={() => {
                          setActiveTake(idx);
                          void playSlice(take.startSec, take.endSec);
                        }}
                      >
                        {take.label} ({formatTime(take.startSec)}–{formatTime(take.endSec)})
                      </button>
                    ))}
                  </div>
                )}
                <div className="stats-notes">
                  {stats.snapped && <span className="note-pill">已自动吸附完整词/数字：「{stats.snappedText.slice(0, 20)}」</span>}
                  {stats.hasEstimatedBound && <span className="note-pill">终点含同段估计值</span>}
                  {stats.skippedCount > 0 && <span className="note-pill warn">漏读 {stats.skippedCount} 字（已剔除语速与回放）</span>}
                  {stats.ambiguousCount > 0 && <span className="note-pill warn">待确认 {stats.ambiguousCount} 字</span>}
                  <span className="note-muted">跨度耗时含区间内停顿与插话</span>
                </div>
              </>
            )}
          </div>
        )}

        <p className="hint-text">提示：在下方讲稿中鼠标任意划词，或点击右侧段落，即可查看精确时间并一键试听。</p>
        <Teleprompter
          script={script}
          tokens={tokens}
          follow={followForReview}
          fontSize={fontSize}
          inspect={handleInspect}
          refined={timeline.pass === 'pass2'}
        />

        <AudioWaveformBar
          peaks={peaks}
          durationSec={effectiveDuration}
          currentTimeSec={currentTimeSec}
          highlightStart={highlightRange?.startSec}
          highlightEnd={highlightRange?.endSec}
          playing={playing}
          lookupLabel={lookupLabel}
          onSeekTime={handleSeekTime}
          onStop={stopPlayback}
        />

        {audioUrl && (
          <details className="raw-audio">
            <summary>完整录音播放器</summary>
            <audio key={audioUrl} controls preload="metadata" src={audioUrl} onError={() => onError('WAV 回放失败')} />
          </details>
        )}
      </div>

      <aside className="review-sidebar">
        <div className="sidebar-header">
          <h3>段落耗时大纲</h3>
          <div className="export-actions">
            <button type="button" onClick={() => void handleExport('md')}>导出 MD</button>
            <button type="button" onClick={() => void handleExport('csv')}>导出 CSV</button>
          </div>
        </div>
        {exportNotice && <p className="export-notice" role="status">{exportNotice}</p>}
        <ul className="outline-list">
          {paragraphs.map((p) => {
            const active = range && range.start === p.origStart && range.end === p.origEnd;
            const ok = p.stats.status === 'ok';
            return (
              <li
                key={p.paragraphId}
                className={active ? 'outline-item active' : 'outline-item'}
                onClick={() => {
                  handleInspect(p.origStart, p.origEnd);
                  if (ok && p.stats.takes[0]) {
                    void playSlice(p.stats.takes[0].startSec, p.stats.takes[0].endSec);
                  }
                }}
              >
                <div className="outline-title">
                  <span>第 {p.paragraphId + 1} 段</span>
                  <span>{ok ? `${p.stats.spanDurationSec.toFixed(2)}s` : '无时间'}</span>
                </div>
                <div className="outline-snippet">{p.snippet}</div>
                {ok && (
                  <>
                    <div className="outline-bar-track">
                      <div className="outline-bar-fill" style={{ width: `${Math.max(3, p.stats.sharePercent)}%` }} />
                    </div>
                    <div className="outline-sub">
                      <span>{formatTime(p.stats.startSec)}–{formatTime(p.stats.endSec)}</span>
                      <span>{Math.round(speedMode === 'wall' ? p.stats.wallWpm : p.stats.voicedWpm)} 词/分</span>
                    </div>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      </aside>
    </div>
  );
}
