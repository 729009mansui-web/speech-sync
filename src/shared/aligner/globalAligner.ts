import { nearPinyin, type RecognitionToken, type ScriptToken } from './normalizer.ts';
import { SAMPLE_RATE, type SampleRange, type Timeline, type TimelineAnchor, type TimelineRepetition, type TokenSpanTime } from '../types.ts';

export interface OfflineToken extends RecognitionToken {
  segment: number;
  segmentEndSec: number;
}

interface Hit { script: number; from: number; to: number; score: number; primary: boolean }
interface Options { initialBand?: number; maxCells?: number; gaps?: readonly SampleRange[] }
const EXACT = 4;
const OPEN = 3;
const EXTEND = 0.7;

function indexPhrases(words: readonly { norm: string }[], length: number): Map<string, number[]> {
  const map = new Map<string, number[]>();
  for (let i = 0; i + length <= words.length; i++) {
    const key = words.slice(i, i + length).map((word) => word.norm).join(' ');
    const indexes = map.get(key);
    if (indexes) indexes.push(i);
    else map.set(key, [i]);
  }
  return map;
}

function primarySeeds(script: readonly ScriptToken[], speech: readonly OfflineToken[]): Hit[] {
  const pairs = new Map<number, Hit>();
  for (const length of [3, 1]) {
    const spoken = indexPhrases(speech, length);
    for (const [key, positions] of indexPhrases(script, length)) {
      const occurrences = spoken.get(key);
      if (positions.length !== 1 || occurrences?.length !== 1) continue;
      const [s] = positions;
      const [r] = occurrences;
      if (speech[r].segment !== speech[r + length - 1].segment) continue;
      for (let k = 0; k < length; k++) {
        const old = pairs.get(s + k);
        if (!old) pairs.set(s + k, { script: s + k, from: r + k, to: r + k + 1,
          score: EXACT + (length === 3 ? 1 : 0), primary: true });
        else if (old.from !== r + k) pairs.set(s + k, { ...old, score: 0 });
      }
    }
  }
  // Longest increasing chain of exact anchors. Other anchors are recovered after the block pass.
  const items = [...pairs.values()].filter((item) => item.score > 0).sort((a, b) => a.script - b.script);
  const tails: number[] = [];
  const previous = new Int32Array(items.length).fill(-1);
  items.forEach((item, i) => {
    let lo = 0, hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (items[tails[mid]].from < item.from) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) previous[i] = tails[lo - 1];
    tails[lo] = i;
  });
  const chain: Hit[] = [];
  for (let i = tails.at(-1) ?? -1; i >= 0; i = previous[i]) chain.push(items[i]);
  return chain.reverse();
}

function matches(token: ScriptToken, speech: readonly OfflineToken[], end: number, min: number) {
  const word = speech[end - 1];
  if (token.norm === word.norm) return [{ count: 1, score: EXACT }];
  const readings = token.readings?.filter((reading) => end - reading.length >= min &&
    speech[end - reading.length].segment === word.segment &&
    reading.every((part, i) => part === speech[end - reading.length + i].norm));
  if (readings?.length) return readings.map((reading) => ({ count: reading.length, score: EXACT }));
  if (token.pinyin && word.pinyin && nearPinyin(token.pinyin) === nearPinyin(word.pinyin)) {
    return [{ count: 1, score: token.pinyin === word.pinyin ? 2 : 1 }];
  }
  return [{ count: 1, score: -4 }];
}

interface Row { lo: number; scores: Float32Array; trace: Int16Array }

function solveBlock(script: readonly ScriptToken[], speech: readonly OfflineToken[], s0: number,
  s1: number, r0: number, r1: number, options: Options): Hit[] | undefined {
  const n = s1 - s0, m = r1 - r0;
  if (!n || !m) return [];
  const maxCells = options.maxCells ?? 100000;
  for (let band = Math.max(1, options.initialBand ?? 8); ; band *= 2) {
    const limits = Array.from({ length: n + 1 }, (_, i) => {
      const center = Math.round(i * m / n);
      return { lo: Math.max(0, center - band), hi: Math.min(m, center + band) };
    });
    if (limits.reduce((size, row) => size + row.hi - row.lo + 1, 0) > maxCells) return undefined;
    const rows: Row[] = [];
    let last: Row | undefined;
    const get = (row: Row | undefined, j: number, state: number) =>
      row?.scores[(j - row.lo) * 3 + state] ?? -Infinity;
    for (let i = 0; i <= n; i++) {
      const { lo, hi } = limits[i];
      const row = { lo, scores: new Float32Array((hi - lo + 1) * 3).fill(-Infinity),
        trace: new Int16Array((hi - lo + 1) * 3).fill(-1) };
      rows.push(row);
      for (let j = lo; j <= hi; j++) {
        const cell = (j - lo) * 3;
        if (i === 0 && j === 0) { row.scores[cell] = 0; continue; }
        function offer(state: number, previous: number, count: number, value: number) {
          if (value <= row.scores[cell + state]) return;
          row.scores[cell + state] = value;
          row.trace[cell + state] = count * 3 + previous;
        }
        for (let state = 0; state < 3; state++) {
          if (i) offer(1, state, 0, get(last, j, state) - (state === 1 ? EXTEND : OPEN));
          if (j) offer(2, state, 0, get(row, j - 1, state) - (state === 2 ? EXTEND : OPEN));
        }
        if (i && j) for (const match of matches(script[s0 + i - 1], speech, r0 + j, r0)) {
          for (let state = 0; state < 3; state++) {
            offer(0, state, match.count, get(last, j - match.count, state) + match.score);
          }
        }
      }
      // The traceback is retained, but previous score rows can be released.
      if (last) last.scores = new Float32Array(0);
      last = row;
    }
    let state = [0, 1, 2].reduce((best, value) => get(last, m, value) > get(last, m, best) ? value : best, 0);
    const score = get(last, m, state);
    const hits: Hit[] = [];
    let touches = false;
    let i = n, j = m;
    while ((i || j) && Number.isFinite(score)) {
      const row = rows[i];
      const { lo, hi } = limits[i];
      if ((j === lo && lo > 0) || (j === hi && hi < m)) touches = true;
      const trace = row.trace[(j - lo) * 3 + state];
      if (trace < 0 || trace === undefined) break;
      if (state === 0) {
        const count = Math.floor(trace / 3);
        const match = matches(script[s0 + i - 1], speech, r0 + j, r0).find((item) => item.count === count);
        if (match && match.score > 0) hits.push({ script: s0 + i - 1, from: r0 + j - count,
          to: r0 + j, score: match.score, primary: true });
        i--; j -= count;
      } else if (state === 1) i--;
      else j--;
      state = trace % 3;
    }
    const low = hits.reduce((total, hit) => total + hit.score, 0) < Math.min(n, m) * 1.2;
    if (!i && !j && !touches && !low) return hits.reverse();
    if (band >= m) return !i && !j && !low ? hits.reverse() : undefined;
  }
}

export function alignOffline(script: readonly ScriptToken[], speech: readonly OfflineToken[],
  options: Options = {}): Pick<Timeline, 'anchors' | 'ambiguous' | 'repetitions'> {
  const seeds = primarySeeds(script, speech);
  const hits: Hit[] = [];
  const overBudget = new Uint8Array(script.length);
  let s0 = 0, r0 = 0;
  for (const seed of [...seeds, { script: script.length, from: speech.length, to: speech.length, score: 0, primary: true }]) {
    const block = solveBlock(script, speech, s0, seed.script, r0, seed.from, options);
    if (block) {
      // Without either boundary anchor, the same short utterance can fit multiple
      // script positions equally well. Keep those assignments unresolved.
      if (s0 === 0 && !seed.score) {
        const expected = indexPhrases(script, 1);
        const observed = indexPhrases(speech, 1);
        hits.push(...block.filter((hit) => {
          const word = script[hit.script].norm;
          return (expected.get(word)?.length ?? 0) <= Math.max(1, observed.get(word)?.length ?? 0);
        }));
      } else hits.push(...block);
    } else overBudget.fill(1, s0, seed.script);
    if (seed.score) hits.push(seed);
    s0 = seed.script + 1;
    r0 = seed.to;
  }

  const occupied = new Uint8Array(speech.length);
  const supported = new Uint8Array(script.length);
  for (const hit of hits) {
    occupied.fill(1, hit.from, hit.to);
    supported[hit.script] = 1;
  }
  // Recover exact non-monotonic speech runs independently of the primary chain.
  for (const length of [3, 2, 1]) {
    const phrases = indexPhrases(script, length);
    for (let i = 0; i + length <= speech.length; i++) {
      if (speech[i].segment !== speech[i + length - 1].segment || occupied.subarray(i, i + length).includes(1)) continue;
      const candidates = phrases.get(speech.slice(i, i + length).map((token) => token.norm).join(' '));
      if (candidates?.length !== 1) continue;
      const start = candidates[0];
      if (overBudget.subarray(start, start + length).includes(1)) continue;
      for (let k = 0; k < length; k++) {
        hits.push({ script: start + k, from: i + k, to: i + k + 1, score: EXACT, primary: false });
        occupied[i + k] = 1;
        supported[start + k] = 1;
      }
      i += length - 1;
    }
  }

  const groups = new Map<number, { time: TokenSpanTime; hit: Hit }[]>();
  const anchors: TimelineAnchor[] = [];
  for (const hit of hits.sort((a, b) => a.from - b.from)) {
    const first = speech[hit.from], last = speech[hit.to - 1], next = speech[hit.to];
    if (first.startSec === undefined || last.startSec === undefined || first.segment !== last.segment) continue;
    const bound = script[hit.script].kind === 'word' ? 0.85 : 0.38;
    const end = Math.min(last.segmentEndSec, last.startSec + bound,
      next?.segment === last.segment && next.startSec !== undefined && next.startSec > last.startSec
        ? next.startSec : last.startSec + 0.2);
    if (end <= first.startSec) continue;
    const time: TokenSpanTime = { startSec: first.startSec, endSec: end, startSource: 'ctc_point',
      endSource: 'estimated_bound', confidence: hit.score >= EXACT ? 'high' : 'ambiguous' };
    anchors.push({ tokenIndex: hit.script, time });
    const group = groups.get(hit.script) ?? [];
    group.push({ time, hit });
    groups.set(hit.script, group);
  }

  const repetitions: TimelineRepetition[] = [];
  for (const [tokenIndex, group] of groups) {
    if (group.length < 2) continue;
    const main = group.findIndex(({ hit }) => hit.primary && hit.score >= EXACT);
    const primaryIndex = main >= 0 ? main : group.reduce((best, item, i) =>
      item.hit.score > group[best].hit.score ? i : best, 0);
    repetitions.push({ tokenIndex, intervals: group.map(({ time }) => time), primaryIndex,
      primaryReason: main >= 0 ? 'monotonic_anchor' : 'highest_evidence_then_earliest' });
  }

  // Only consecutive, exact observations can establish a skip between them.
  const skipped = new Set<number>();
  for (let i = 1; i < hits.length; i++) {
    const left = hits[i - 1], right = hits[i];
    const a = speech[left.to - 1], b = speech[right.from];
    if (!left.primary || !right.primary || left.score < EXACT || right.score < EXACT || left.to !== right.from ||
        right.script <= left.script + 1 || a.segment !== b.segment ||
        a.startSec === undefined || b.startSec === undefined || b.startSec - a.startSec > 1.2 ||
        options.gaps?.some((gap) => gap.startSample < b.startSec! * SAMPLE_RATE &&
          gap.startSample + gap.sampleCount > a.startSec! * SAMPLE_RATE)) continue;
    for (let index = left.script + 1; index < right.script; index++) {
      if (supported[index] || overBudget[index]) continue;
      const point = a.startSec + (b.startSec - a.startSec) * (index - left.script) / (right.script - left.script);
      skipped.add(index);
      anchors.push({ tokenIndex: index, time: { startSec: point, endSec: point,
        startSource: 'interpolated_visual_only', endSource: 'interpolated_visual_only', confidence: 'skipped' } });
    }
  }
  const ambiguous = script.flatMap((_, index) => !skipped.has(index) &&
    !groups.get(index)?.some(({ time }) => time.confidence === 'high') ? [index] : []);
  anchors.sort((a, b) => a.time.startSec - b.time.startSec || a.tokenIndex - b.tokenIndex);
  return { anchors, repetitions, ambiguous };
}
