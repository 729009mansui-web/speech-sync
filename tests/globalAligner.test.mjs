import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeScript, normalizeRecognition } from '../src/shared/aligner/normalizer.ts';
import { alignOffline } from '../src/shared/aligner/globalAligner.ts';
import { isPlayableTime } from '../src/shared/types.ts';

function heard(text, segment = 0, start = 0, end = 30) {
  const parts = text.match(/\p{Script=Han}|[a-z\d-]+/giu) ?? [];
  return normalizeRecognition(parts.map((part) => /^\p{Script=Han}$/u.test(part) ? part : ' ' + part),
    parts.map((_, index) => start + index * 0.2))
    .map((token) => ({ ...token, segment, segmentEndSec: end }));
}

const align = (script, audio, options) => alignOffline(normalizeScript(script), audio, options);
const audible = (result) => result.anchors.filter(({ time }) => isPlayableTime(time));

test('锚点切块可在远小于整篇矩阵的单块预算内完成对齐', () => {
  const text = Array.from({ length: 140 }, (_, i) => `item${i} 中文`).join(' ');
  const result = align(text, heard(text, 0, 0, 100), { maxCells: 24, initialBand: 2 });
  assert.equal(audible(result).length, 420);
  assert.deepEqual(result.ambiguous, []);
});

test('A B B C 保留 B 的两个区间与主区间依据', () => {
  const result = align('A B C', heard('A B B C'));
  assert.deepEqual(audible(result).map((anchor) => anchor.tokenIndex), [0, 1, 1, 2]);
  assert.equal(result.repetitions.length, 1);
  const [repeat] = result.repetitions;
  assert.equal(repeat.tokenIndex, 1);
  assert.equal(repeat.intervals.length, 2);
  assert.equal(repeat.primaryReason, 'monotonic_anchor');
  assert.ok(repeat.intervals[repeat.primaryIndex]);
});

test('A C B 跨段回读保留实际朗读顺序', () => {
  const result = align('A\n\nCUE B\n\nC', [
    ...heard('A', 0, 0, 0.3), ...heard('C', 1, 4, 4.3), ...heard('B', 2, 9, 9.3),
  ]);
  assert.deepEqual(audible(result).map((anchor) => anchor.tokenIndex), [0, 3, 2]);
  assert.deepEqual(result.ambiguous, [1]);
});

test('CTC 起点和估计终点局限于同段，不跨静音借下段起点', () => {
  const result = align('甲 乙', [...heard('甲', 0, 1, 1.12), ...heard('乙', 1, 9, 9.6)]);
  const [first] = audible(result);
  assert.equal(first.time.startSource, 'ctc_point');
  assert.equal(first.time.endSource, 'estimated_bound');
  assert.equal(first.time.endSec, 1.12);
});

test('两侧连续强锚点确认漏读，视觉参考不计入时长或语速', () => {
  const result = align('甲 丙 乙', heard('甲乙'));
  const [skipped] = result.anchors.filter(({ time }) => time.confidence === 'skipped');
  assert.equal(skipped.tokenIndex, 1);
  assert.equal(skipped.time.startSource, 'interpolated_visual_only');
  assert.equal(isPlayableTime({ ...skipped.time, endSec: skipped.time.endSec + 1 }), false);
  const effective = audible(result);
  const duration = effective.reduce((sum, { time }) => sum + time.endSec - time.startSec, 0);
  assert.equal(effective.length, 2);
  assert.ok(Math.abs(duration - 0.4) < 1e-8);
  assert.ok(Math.abs(effective.length * 60 / duration - 300) < 1e-8);
});

test('缺录落在两个锚点之间时，不判定为演讲者漏读', () => {
  const result = align('甲 丙 乙', heard('甲乙'), { gaps: [{ startSample: 800, sampleCount: 800 }] });
  assert.deepEqual(result.ambiguous, [1]);
  assert.equal(result.anchors.some(({ time }) => time.confidence === 'skipped'), false);
});

test('长插话使对齐路径离开窄带，局部扩带恢复；预算不足则降级', () => {
  const script = '甲'.repeat(15) + '乙'.repeat(15);
  const input = heard('口'.repeat(12) + script);
  const recovered = align(script, input, { initialBand: 1, maxCells: 1800 });
  const bounded = align(script, input, { initialBand: 1, maxCells: 55 });
  assert.equal(audible(recovered).length, 30);
  assert.ok(bounded.ambiguous.length > 0);
  assert.ok(audible(bounded).length < 30);
});

for (const reading of ['二零二六', '两千零二十六']) {
  test(`中英混排和数字读法 ${reading}`, () => {
    const result = align('介绍 React 2026 年', heard(`介绍 React ${reading} 年`));
    assert.deepEqual(audible(result).map((anchor) => anchor.tokenIndex), [0, 1, 2, 3, 4]);
    const number = result.anchors.find((anchor) => anchor.tokenIndex === 3);
    assert.ok(number.time.endSec - number.time.startSec > 0.6);
  });
}

test('缺少区分锚点的同文段落不强行归属', () => {
  const result = align('欢迎光临\n\n欢迎光临', heard('欢迎光临'));
  assert.deepEqual(audible(result), []);
  assert.equal(result.ambiguous.length, 8);
});
