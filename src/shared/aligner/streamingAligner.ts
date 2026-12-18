import { nearPinyin, type RecognitionToken, type ScriptToken } from './normalizer.ts';
import { SAMPLE_RATE, type FollowState, type TimelineAnchor } from '../types.ts';

const WINDOW = 22;
const CONTEXT = 18;

function editDistanceOne(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  if (a.length > b.length) [a, b] = [b, a];
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.length === b.length ? a.slice(i + 1) === b.slice(i + 1) : a.slice(i) === b.slice(i + 1);
}

interface Match { index: number; from: number; to: number; score: number }

function score(token: ScriptToken, input: readonly RecognitionToken[], end: number): { count: number; value: number }[] {
  const word = input[end - 1];
  if (token.norm === word.norm) return [{ count: 1, value: 3 }];
  const readings = token.readings?.filter((reading) => reading.length <= end &&
    reading.every((unit, i) => unit === input[end - reading.length + i].norm));
  if (readings?.length) return readings.map((reading) => ({ count: reading.length, value: 3 }));
  if (token.pinyin && word.pinyin) {
    if (token.pinyin === word.pinyin) return [{ count: 1, value: 1.5 }];
    if (nearPinyin(token.pinyin) === nearPinyin(word.pinyin)) return [{ count: 1, value: 0.8 }];
  }
  if (token.kind === 'word' && token.norm.length >= 4 && editDistanceOne(token.norm, word.norm)) {
    return [{ count: 1, value: 0.8 }];
  }
  return [];
}

function local(script: readonly ScriptToken[], start: number, input: readonly RecognitionToken[]): Match[] {
  const width = Math.min(WINDOW, script.length - start);
  if (width <= 0 || !input.length) return [];
  const matrix = Array.from({ length: input.length + 1 }, () =>
    Array.from({ length: width + 1 }, () => ({ value: 0, di: 0, dj: 0, score: 0 })));
  for (let i = 1; i <= input.length; i++) matrix[i][0] = { value: -i, di: 1, dj: 0, score: 0 };
  for (let j = 1; j <= width; j++) matrix[0][j] = { value: -1.55 * j, di: 0, dj: 1, score: 0 };
  let best = 0;
  let bestI = 0;
  let bestJ = 0;
  for (let i = 1; i <= input.length; i++) {
    for (let j = 1; j <= width; j++) {
      let cell = { value: matrix[i - 1][j].value - 1, di: 1, dj: 0, score: 0 };
      const skip = matrix[i][j - 1].value - 1.55;
      if (skip > cell.value) cell = { value: skip, di: 0, dj: 1, score: 0 };
      for (const { count, value } of score(script[start + j - 1], input, i)) {
        const candidate = matrix[i - count][j - 1].value + value;
        if (candidate > cell.value) cell = { value: candidate, di: count, dj: 1, score: value };
      }
      matrix[i][j] = cell;
      if (cell.score && cell.value > best) {
        best = cell.value; bestI = i; bestJ = j;
      }
    }
  }
  const matches: Match[] = [];
  while (bestI && bestJ) {
    const { di, dj, score } = matrix[bestI][bestJ];
    if (score) matches.push({ index: start + bestJ - 1, from: bestI - di, to: bestI, score });
    bestI -= di;
    bestJ -= dj;
  }
  return matches.reverse();
}

export class StreamingAligner {
  private cursor = -1;
  private maxReachedCursor = -1;
  private committedCursor = -1;
  private nextScript = 0;
  private consumed = 0;
  private committedEndPoint?: number;
  private segment = 0;
  private manualFloor = 0;
  private previous: readonly RecognitionToken[] = [];
  private anchors: TimelineAnchor[] = [];
  private misses = 0;
  private candidate?: { start: number; rounds: number };
  private ambiguous = false;
  private readonly phrases = new Map<string, number[]>();

  constructor(private readonly script: readonly ScriptToken[]) {
    for (let i = 0; i + 2 < script.length; i++) {
      const key = script.slice(i, i + 3).map((word) => word.norm).join(' ');
      const hits = this.phrases.get(key) ?? [];
      hits.push(i);
      this.phrases.set(key, hits);
    }
  }

  get state(): FollowState {
    return { cursor: this.cursor, maxReachedCursor: this.maxReachedCursor, ambiguous: this.ambiguous };
  }

  get timeline(): readonly TimelineAnchor[] { return this.anchors; }

  manualCalibrate(tokenIndex: number, sampleOffset: number): FollowState {
    if (!Number.isInteger(tokenIndex) || tokenIndex < 0 || tokenIndex >= this.script.length ||
      !Number.isSafeInteger(sampleOffset) || sampleOffset < 0) throw new RangeError('无效的校准位置');
    this.cursor = this.committedCursor = tokenIndex;
    this.maxReachedCursor = Math.max(this.maxReachedCursor, tokenIndex);
    this.nextScript = tokenIndex;
    this.manualFloor = sampleOffset / SAMPLE_RATE;
    this.consumed = this.previous.length;
    this.committedEndPoint = undefined;
    this.misses = 0;
    this.ambiguous = false;
    this.candidate = undefined;
    this.anchors.push({ tokenIndex, time: {
      startSec: this.manualFloor, endSec: this.manualFloor,
      startSource: 'interpolated_visual_only', endSource: 'interpolated_visual_only', confidence: 'ambiguous',
    } });
    return this.state;
  }

  private relocate(input: readonly RecognitionToken[]): Match[] {
    const candidates = new Set<number>();
    for (let i = 0; i + 2 < input.length; i++) {
      const key = input.slice(i, i + 3).map((word) => word.norm).join(' ');
      const hits = this.phrases.get(key) ?? [];
      // A common phrase alone supplies no useful location evidence.
      if (hits.length > 64) { this.ambiguous = true; continue; }
      for (const hit of hits) candidates.add(Math.max(0, hit - i));
    }
    const ranked = [...candidates].map((start) => {
      const matches = local(this.script, start, input);
      const strong = matches.filter((match) => match.score === 3);
      const last = strong.at(-1);
      return { matches, start: strong[0]?.index ?? start, end: last?.index,
        value: strong.length >= 3 && last && last.to >= input.length - 1
          ? matches.reduce((sum, match) => sum + match.score, 0) - (last.to - strong[0].from - strong.length) : 0 };
    }).filter((item) => item.value >= 8).sort((a, b) => b.value - a.value);
    const best = ranked[0];
    const runner = ranked.find((item) => item.end !== best?.end);
    if (!best || (runner && best.value - runner.value < 3)) {
      if (best) this.ambiguous = true;
      this.candidate = undefined;
      return [];
    }
    this.candidate = { start: best.start, rounds: this.candidate?.start === best.start ? this.candidate.rounds + 1 : 1 };
    if (this.candidate.rounds < 2) return [];
    this.ambiguous = false;
    return best.matches;
  }

  update(input: readonly RecognitionToken[], segment = 0, final = false): FollowState {
    if (segment !== this.segment) {
      this.segment = segment;
      this.previous = [];
      this.consumed = 0;
      this.committedEndPoint = undefined;
      this.cursor = this.committedCursor;
      this.misses = 0;
      this.candidate = undefined;
    }
    let stable = 0;
    while (stable < input.length && stable < this.previous.length && input[stable].norm === this.previous[stable].norm) stable++;
    // Rebase indexes after a decoder rewrite before the committed prefix.
    // Previously published anchors remain immutable.
    if (stable < this.consumed && this.committedEndPoint !== undefined) {
      const boundary = this.committedEndPoint;
      const suffix = input.findIndex((word) => word.startSec !== undefined && word.startSec > boundary + 0.0001);
      if (suffix >= 0) this.consumed = suffix;
      else if (input.every((word) => word.startSec !== undefined)) this.consumed = input.length;
    }
    const consumed = Math.min(input.length, this.consumed);
    const from = Math.max(consumed, input.length - CONTEXT);
    const tail = input.slice(from);
    stable = final ? input.length : stable;
    // Keep the last unit provisional while it can still grow (subword or numeric reading).
    if (!final && stable === input.length) stable = Math.max(0, stable - 1);
    // Keep only the prefix immediately before this revision for stability checks.
    this.previous = input;
    if (!tail.length) {
      this.cursor = this.committedCursor;
      return this.state;
    }
    const eligible = tail.findIndex((word) => word.startSec === undefined || word.startSec >= this.manualFloor);
    if (eligible < 0) return this.state;
    const fresh = tail.slice(eligible);
    const base = from + eligible;
    let matches = local(this.script, this.nextScript, fresh);
    const strong = matches.filter((match) => match.score === 3);
    const startsHere = strong.some((match) => match.index === this.nextScript);
    const nearby = startsHere || (strong.length >= 2 && strong[0].index - this.nextScript <= 6);
    const supportedSoft = startsHere || strong.length >= 2;
    matches = nearby ? matches.filter((match) => match.score === 3 ||
      (supportedSoft && strong.some((hit) => Math.abs(hit.index - match.index) <= 1))) : [];

    const latest = matches.at(-1);
    if (!latest || fresh.length - latest.to >= 3 || this.ambiguous || this.candidate) {
      this.misses++;
      if (this.misses >= 2 && fresh.length >= 3) {
        const relocated = this.relocate(fresh);
        if (relocated.length) matches = relocated;
        else if (this.ambiguous || this.candidate) return this.state;
      }
    } else {
      this.misses = 0;
    }
    if (!matches.length) {
      this.cursor = this.committedCursor;
      return this.state;
    }
    const confirmed = matches.filter((match) => base + match.to <= stable);
    for (const match of confirmed) {
      const first = fresh[match.from];
      const last = fresh[match.to - 1];
      if (first.startSec !== undefined && last.startSec !== undefined) {
        this.anchors.push({ tokenIndex: match.index, time: {
          startSec: first.startSec, endSec: Math.max(first.startSec, last.endSec ?? last.startSec + 0.2),
          startSource: 'estimated_bound', endSource: 'estimated_bound',
          confidence: match.score === 3 ? 'high' : 'ambiguous',
        } });
      }
      this.consumed = base + match.to;
      this.committedEndPoint = last.startSec ?? this.committedEndPoint;
      this.nextScript = match.index + 1;
      this.committedCursor = match.index;
      this.maxReachedCursor = Math.max(this.maxReachedCursor, match.index);
    }
    if (confirmed.length) this.candidate = undefined;
    this.cursor = matches[matches.length - 1].index;
    return this.state;
  }
}
