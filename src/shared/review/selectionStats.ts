import type { ScriptToken } from '../aligner/normalizer.ts';
import { isPlayableTime, SAMPLE_RATE, type Timeline, type TokenSpanTime, type VadInterval } from '../types.ts';

export interface PlaybackRange {
  startSec: number;
  endSec: number;
  label: string;
}

export interface SelectionStats {
  status: 'ok' | 'no_time';
  reason?: string;
  origStart: number;
  origEnd: number;
  snapped: boolean;
  snappedStart: number;
  snappedEnd: number;
  snappedText: string;
  startSec: number;
  endSec: number;
  spanDurationSec: number;
  voicedDurationSec: number;
  sharePercent: number;
  unitCount: number;
  wallWpm: number;
  voicedWpm: number;
  skippedCount: number;
  ambiguousCount: number;
  hasEstimatedBound: boolean;
  takes: PlaybackRange[];
}

export interface ParagraphSummary {
  paragraphId: number;
  origStart: number;
  origEnd: number;
  snippet: string;
  stats: SelectionStats;
}

export interface TimeLookupHit {
  tokenIndex: number;
  origStart: number;
  origEnd: number;
  paragraphId: number;
  text: string;
}

export function formatTime(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const mins = Math.floor(safe / 60);
  const rem = safe - mins * 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(2).padStart(5, '0')}`;
}

function overlapDuration(startSec: number, endSec: number, vadSegments?: readonly VadInterval[]): number {
  const span = Math.max(0, endSec - startSec);
  if (!vadSegments?.length || span <= 0) return span;
  let voiced = 0;
  for (const seg of vadSegments) {
    const segStart = seg.startSample / SAMPLE_RATE;
    const segEnd = seg.endSample / SAMPLE_RATE;
    const lo = Math.max(startSec, segStart);
    const hi = Math.min(endSec, segEnd);
    if (hi > lo) voiced += hi - lo;
  }
  return voiced > 0 ? voiced : span;
}

function isUsableAnchor(time: TokenSpanTime, pass?: 'pass1' | 'pass2'): boolean {
  return isPlayableTime(time) && (pass !== 'pass2' || time.confidence === 'high');
}

function buildTakes(
  selectedIndexes: readonly number[],
  timeline: Timeline,
): PlaybackRange[] {
  const indexSet = new Set(selectedIndexes);
  const repMap = new Map<number, TokenSpanTime[]>();
  for (const rep of timeline.repetitions ?? []) {
    if (indexSet.has(rep.tokenIndex)) {
      const valid = rep.intervals.filter((interval) => isUsableAnchor(interval, timeline.pass));
      if (valid.length) repMap.set(rep.tokenIndex, valid);
    }
  }

  const events: { tokenIndex: number; time: TokenSpanTime }[] = [];
  for (const anchor of timeline.anchors) {
    if (!indexSet.has(anchor.tokenIndex)) continue;
    const reps = repMap.get(anchor.tokenIndex);
    if (reps) {
      for (const interval of reps) events.push({ tokenIndex: anchor.tokenIndex, time: interval });
    } else if (isUsableAnchor(anchor.time, timeline.pass)) {
      events.push({ tokenIndex: anchor.tokenIndex, time: anchor.time });
    }
  }

  events.sort((a, b) => a.time.startSec - b.time.startSec || a.tokenIndex - b.tokenIndex);

  const runs: { startSec: number; endSec: number; lastToken: number }[] = [];
  for (const ev of events) {
    const prev = runs[runs.length - 1];
    if (prev && ev.tokenIndex > prev.lastToken && ev.time.startSec >= prev.startSec && ev.time.startSec - prev.endSec <= 2.5) {
      prev.endSec = Math.max(prev.endSec, ev.time.endSec);
      prev.lastToken = ev.tokenIndex;
    } else if (prev && ev.tokenIndex === prev.lastToken && Math.abs(ev.time.startSec - prev.startSec) < 0.05) {
      prev.endSec = Math.max(prev.endSec, ev.time.endSec);
    } else {
      runs.push({ startSec: ev.time.startSec, endSec: ev.time.endSec, lastToken: ev.tokenIndex });
    }
  }

  return runs.map((run, idx) => ({
    startSec: run.startSec,
    endSec: run.endSec,
    label: runs.length > 1 ? `第 ${idx + 1} 次` : '主区间',
  }));
}

export function querySelection(
  script: string,
  tokens: readonly ScriptToken[],
  timeline: Timeline,
  rawStart: number,
  rawEnd: number,
  totalDurationSec: number,
): SelectionStats {
  const origStart = Math.max(0, Math.min(rawStart, rawEnd));
  const origEnd = Math.min(script.length, Math.max(rawStart, rawEnd));

  const matchedIndexes: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].origStart < origEnd && tokens[i].origEnd > origStart) {
      matchedIndexes.push(i);
    }
  }

  if (!matchedIndexes.length) {
    return {
      status: 'no_time',
      reason: '选区仅包含标点或空白，无可用时间',
      origStart,
      origEnd,
      snapped: false,
      snappedStart: origStart,
      snappedEnd: origEnd,
      snappedText: script.slice(origStart, origEnd),
      startSec: 0,
      endSec: 0,
      spanDurationSec: 0,
      voicedDurationSec: 0,
      sharePercent: 0,
      unitCount: 0,
      wallWpm: 0,
      voicedWpm: 0,
      skippedCount: 0,
      ambiguousCount: 0,
      hasEstimatedBound: false,
      takes: [],
    };
  }

  const firstToken = tokens[matchedIndexes[0]];
  const lastToken = tokens[matchedIndexes[matchedIndexes.length - 1]];
  const snappedStart = Math.min(origStart, firstToken.origStart);
  const snappedEnd = Math.max(origEnd, lastToken.origEnd);
  const snapped = snappedStart !== origStart || snappedEnd !== origEnd;
  const snappedText = script.slice(snappedStart, snappedEnd);

  const anchorByToken = new Map<number, TokenSpanTime>();
  for (const anchor of timeline.anchors) {
    const prev = anchorByToken.get(anchor.tokenIndex);
    if (!prev || (!isUsableAnchor(prev, timeline.pass) && isUsableAnchor(anchor.time, timeline.pass))) {
      anchorByToken.set(anchor.tokenIndex, anchor.time);
    }
  }
  const ambiguousSet = new Set(timeline.ambiguous ?? []);

  let skippedCount = 0;
  let ambiguousCount = 0;
  let hasEstimatedBound = false;
  const playable: { tokenIndex: number; time: TokenSpanTime }[] = [];

  for (const idx of matchedIndexes) {
    const time = anchorByToken.get(idx);
    if (ambiguousSet.has(idx) || time?.confidence === 'ambiguous') {
      ambiguousCount++;
    }
    if (!time || time.confidence === 'skipped' || time.startSource === 'interpolated_visual_only' || time.endSource === 'interpolated_visual_only') {
      if (time?.confidence === 'skipped' || time?.startSource === 'interpolated_visual_only') skippedCount++;
      continue;
    }
    if (isUsableAnchor(time, timeline.pass)) {
      playable.push({ tokenIndex: idx, time });
      if (time.endSource === 'estimated_bound') hasEstimatedBound = true;
    }
  }

  if (!playable.length) {
    return {
      status: 'no_time',
      reason: skippedCount > 0 ? '所选文字全部漏读，暂无可用时间' : '所选文字无可信时间锚点',
      origStart,
      origEnd,
      snapped,
      snappedStart,
      snappedEnd,
      snappedText,
      startSec: 0,
      endSec: 0,
      spanDurationSec: 0,
      voicedDurationSec: 0,
      sharePercent: 0,
      unitCount: 0,
      wallWpm: 0,
      voicedWpm: 0,
      skippedCount,
      ambiguousCount,
      hasEstimatedBound: false,
      takes: [],
    };
  }

  const startSec = Math.min(...playable.map((p) => p.time.startSec));
  const endSec = Math.max(...playable.map((p) => p.time.endSec));
  const spanDurationSec = Math.max(0, endSec - startSec);
  const voicedDurationSec = overlapDuration(startSec, endSec, timeline.vadSegments);
  const unitCount = playable.length;
  const wallWpm = spanDurationSec > 0 ? (unitCount / spanDurationSec) * 60 : 0;
  const voicedWpm = voicedDurationSec > 0 ? (unitCount / voicedDurationSec) * 60 : 0;
  const sharePercent = totalDurationSec > 0 ? Math.min(100, (spanDurationSec / totalDurationSec) * 100) : 0;
  const takes = buildTakes(matchedIndexes, timeline);

  return {
    status: 'ok',
    origStart,
    origEnd,
    snapped,
    snappedStart,
    snappedEnd,
    snappedText,
    startSec,
    endSec,
    spanDurationSec,
    voicedDurationSec,
    sharePercent,
    unitCount,
    wallWpm,
    voicedWpm,
    skippedCount,
    ambiguousCount,
    hasEstimatedBound,
    takes,
  };
}

export function summarizeParagraphs(
  script: string,
  tokens: readonly ScriptToken[],
  timeline: Timeline,
  totalDurationSec: number,
): ParagraphSummary[] {
  const groups: { id: number; origStart: number; origEnd: number }[] = [];
  for (const token of tokens) {
    const last = groups[groups.length - 1];
    if (!last || last.id !== token.paragraphId) {
      groups.push({ id: token.paragraphId, origStart: token.origStart, origEnd: token.origEnd });
    } else {
      last.origEnd = token.origEnd;
    }
  }
  return groups.map((group) => {
    const raw = script.slice(group.origStart, group.origEnd).replace(/\s+/g, ' ').trim();
    const snippet = raw.length > 26 ? `${raw.slice(0, 26)}…` : raw;
    return {
      paragraphId: group.id,
      origStart: group.origStart,
      origEnd: group.origEnd,
      snippet,
      stats: querySelection(script, tokens, timeline, group.origStart, group.origEnd, totalDurationSec),
    };
  });
}

export function findTokenAtTime(
  tokens: readonly ScriptToken[],
  timeline: Timeline,
  timeSec: number,
): TimeLookupHit | null {
  const candidates: { tokenIndex: number; startSec: number; endSec: number }[] = [];
  for (const anchor of timeline.anchors) {
    if (isUsableAnchor(anchor.time, timeline.pass)) {
      candidates.push({ tokenIndex: anchor.tokenIndex, startSec: anchor.time.startSec, endSec: anchor.time.endSec });
    }
  }
  for (const rep of timeline.repetitions ?? []) {
    for (const interval of rep.intervals) {
      if (isUsableAnchor(interval, timeline.pass)) {
        candidates.push({ tokenIndex: rep.tokenIndex, startSec: interval.startSec, endSec: interval.endSec });
      }
    }
  }
  candidates.sort((a, b) => a.startSec - b.startSec);

  let lo = 0;
  let hi = candidates.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (candidates[mid].startSec <= timeSec) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  for (let i = best; i >= Math.max(0, best - 4); i--) {
    if (i < 0) break;
    const item = candidates[i];
    if (timeSec >= item.startSec && timeSec <= item.endSec) {
      const token = tokens[item.tokenIndex];
      if (!token) continue;
      return {
        tokenIndex: item.tokenIndex,
        origStart: token.origStart,
        origEnd: token.origEnd,
        paragraphId: token.paragraphId,
        text: token.text,
      };
    }
  }
  return null;
}

export function formatReportMarkdown(
  sessionId: string,
  totalDurationSec: number,
  pass: 'pass1' | 'pass2' | undefined,
  paragraphs: readonly ParagraphSummary[],
): string {
  const lines = [
    `# SpeechSync 演讲耗时分析报告`,
    ``,
    `- **会话 ID**：\`${sessionId}\``,
    `- **总录音时长**：${formatTime(totalDurationSec)}（${totalDurationSec.toFixed(2)} 秒）`,
    `- **时间轴来源**：${pass === 'pass2' ? 'Pass 2 离线精修（VAD + SenseVoice）' : 'Pass 1 实时流式初版'}`,
    ``,
    `| 段落 | 摘要 | 起止时间 | 跨度耗时(秒) | 占比 | 有效字词 | 墙钟语速(词/分) | 发声语速(词/分) | 备注 |`,
    `| :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |`,
  ];
  for (const p of paragraphs) {
    const s = p.stats;
    const escaped = p.snippet.replace(/\|/g, '\\|');
    if (s.status === 'no_time') {
      lines.push(`| 第 ${p.paragraphId + 1} 段 | ${escaped} | - | - | - | 0 | - | - | ${s.reason ?? '无可用时间'} |`);
    } else {
      const notes: string[] = [];
      if (s.takes.length > 1) notes.push(`重复 ${s.takes.length} 次`);
      if (s.skippedCount > 0) notes.push(`漏读 ${s.skippedCount}`);
      if (s.ambiguousCount > 0) notes.push(`待确认 ${s.ambiguousCount}`);
      lines.push(
        `| 第 ${p.paragraphId + 1} 段 | ${escaped} | ${formatTime(s.startSec)}–${formatTime(s.endSec)} ` +
        `| ${s.spanDurationSec.toFixed(2)} | ${s.sharePercent.toFixed(1)}% | ${s.unitCount} ` +
        `| ${Math.round(s.wallWpm)} | ${Math.round(s.voicedWpm)} | ${notes.join('；') || '正常'} |`,
      );
    }
  }
  return lines.join('\n') + '\n';
}

function csvCell(value: string | number): string {
  const str = String(value);
  return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

export function formatReportCsv(paragraphs: readonly ParagraphSummary[]): string {
  const header = ['段落', '摘要', '开始时间', '结束时间', '跨度耗时(秒)', '占比(%)', '有效字词', '墙钟语速(词/分)', '发声语速(词/分)', '备注'];
  const rows = [header.map(csvCell).join(',')];
  for (const p of paragraphs) {
    const s = p.stats;
    if (s.status === 'no_time') {
      rows.push([`第${p.paragraphId + 1}段`, p.snippet, '', '', '', '', 0, '', '', s.reason ?? '无可用时间'].map(csvCell).join(','));
    } else {
      const notes: string[] = [];
      if (s.takes.length > 1) notes.push(`重复${s.takes.length}次`);
      if (s.skippedCount > 0) notes.push(`漏读${s.skippedCount}`);
      if (s.ambiguousCount > 0) notes.push(`待确认${s.ambiguousCount}`);
      rows.push([
        `第${p.paragraphId + 1}段`,
        p.snippet,
        formatTime(s.startSec),
        formatTime(s.endSec),
        s.spanDurationSec.toFixed(2),
        s.sharePercent.toFixed(1),
        s.unitCount,
        Math.round(s.wallWpm),
        Math.round(s.voicedWpm),
        notes.join(';'),
      ].map(csvCell).join(','));
    }
  }
  return '\uFEFF' + rows.join('\r\n') + '\r\n';
}
