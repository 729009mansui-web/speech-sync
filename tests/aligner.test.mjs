import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nearPinyin, normalizeRecognition, normalizeScript } from '../src/shared/aligner/normalizer.ts';
import { StreamingAligner } from '../src/shared/aligner/streamingAligner.ts';

function hear(text) {
  const parts = text.match(/\p{Script=Han}|[a-z\d-]+/giu) ?? [];
  return normalizeRecognition(parts.map((part) => /^\p{Script=Han}$/u.test(part) ? part : ' ' + part),
    parts.map((_, i) => i * 0.2));
}

function prepare(script) {
  const tokens = normalizeScript(script);
  return { tokens, aligner: new StreamingAligner(tokens) };
}

test('mixed script retains UTF-16 spans, headings, contextual pinyin and Zipformer subwords', () => {
  const script = '😀重庆 React GPT-4\r\n\r\n# 下一段\r\n正文';
  const tokens = normalizeScript(script);
  assert.deepEqual(tokens.slice(0, 4).map((token) => token.text), ['重', '庆', 'React', 'GPT-4']);
  assert.equal(tokens[0].pinyin, 'chong');
  assert.equal(tokens[0].origStart, 2);
  for (const token of tokens) assert.equal(script.slice(token.origStart, token.origEnd), token.text);
  assert.deepEqual([...new Set(tokens.map((token) => token.paragraphId))], [0, 1, 2]);
  assert.deepEqual(normalizeRecognition(['你', ' AL', 'WAYS', ' ▁React']).map((token) => token.norm),
    ['你', 'always', 'react']);
  assert.equal(nearPinyin('zhang'), nearPinyin('zan'));
});

test('homophones use adjacent exact evidence and preserve ambiguous anchor quality', () => {
  const { aligner } = prepare('今天天气很好');
  aligner.update(hear('今天天汽很好'), 0, true);
  assert.equal(aligner.state.cursor, 5);
  assert.equal(aligner.timeline.find((anchor) => anchor.tokenIndex === 3)?.time.confidence, 'ambiguous');
});

for (const reading of ['二零二六', '两千零二十六']) {
  test(`2026 aligns as one group when read as ${reading}`, () => {
    const { tokens, aligner } = prepare('欢迎来到2026年');
    aligner.update(hear('欢迎来到' + reading + '年'), 0, true);
    assert.equal(tokens[4].text, '2026');
    assert.equal(tokens[4].readings.length >= 2, true);
    assert.equal(aligner.timeline.filter((anchor) => anchor.tokenIndex === 4).length, 1);
    assert.equal(aligner.state.cursor, 5);
  });
}

test('口癖和漏读可以对齐且不伪造跳过字的时间', () => {
  const { aligner } = prepare('欢迎大家来到会场');
  aligner.update(hear('欢迎嗯嗯大家会场'), 0, true);
  assert.equal(aligner.state.cursor, 7);
  assert.deepEqual(aligner.timeline.map((anchor) => anchor.tokenIndex), [0, 1, 2, 3, 6, 7]);
});

const gap = '春风吹过金色原野白云飘向远山道路通往古老城镇新的旅程即将开始';
const opening = '欢迎各位';
const target = '请关注本次讨论';
function establish(aligner) { aligner.update(hear(opening), 0, true); }

test('跨段重定位需要连续稳定轮次并记录原文位置', () => {
  const { tokens, aligner } = prepare(`${opening}\n\n${gap}\n\n${target}`);
  establish(aligner);
  const speech = hear(opening + target);
  aligner.update(speech);
  assert.equal(aligner.state.cursor, 3);
  aligner.update(speech);
  assert.equal(aligner.state.cursor, 3);
  aligner.update(speech);
  assert.equal(aligner.state.cursor, tokens.length - 1);
  aligner.update(speech, 0, true);
  assert.equal(aligner.state.maxReachedCursor, tokens.length - 1);
});

test('重复段歧义冻结，再用后续唯一上下文重定位', () => {
  const { tokens, aligner } = prepare(`${opening}\n\n${gap}\n\n${target}第一项\n\n${target}第二案`);
  establish(aligner);
  for (let i = 0; i < 4; i++) aligner.update(hear(opening + target));
  assert.equal(aligner.state.ambiguous, true);
  assert.equal(aligner.state.cursor, 3);
  for (let i = 0; i < 3; i++) aligner.update(hear(opening + target + '第二案'));
  assert.equal(aligner.state.ambiguous, false);
  assert.equal(aligner.state.cursor, tokens.length - 1);
});

test('回读会更新当前指针，最大进度保持，保留两次朗读的时间', () => {
  const { tokens, aligner } = prepare(`${opening}\n\n${gap}\n\n${target}`);
  aligner.update(hear(opening + gap.slice(0, 8)), 0, true);
  aligner.manualCalibrate(tokens.length - target.length, 0);
  aligner.update(hear(target), 1, true);
  const maximum = aligner.state.maxReachedCursor;
  for (let i = 0; i < 3; i++) aligner.update(hear(opening), 2);
  aligner.update(hear(opening), 2, true);
  assert.equal(aligner.state.cursor, opening.length - 1);
  assert.equal(aligner.state.maxReachedCursor, maximum);
  assert.equal(aligner.timeline.filter((anchor) => anchor.tokenIndex === 0).length, 2);
});

test('手动校准固定基准和样本位置', () => {
  const { aligner } = prepare('第一句第二句');
  aligner.update(hear('第一句'));
  aligner.manualCalibrate(3, 16000);
  assert.equal(aligner.state.cursor, 3);
  assert.equal(aligner.timeline.at(-1).time.startSec, 1);
  assert.equal(aligner.timeline.at(-1).time.startSource, 'interpolated_visual_only');
  aligner.update(hear('第一句第二句').map((token) => ({ ...token, startSec: token.startSec + 1 })), 0, true);
  assert.equal(aligner.state.cursor, 5);
});

test('快照修订不重复入账或持久化暂定错词', () => {
  const { aligner } = prepare('欢迎大家来到会场');
  aligner.update(hear('欢迎大街'));
  assert.equal(aligner.timeline.length, 0);
  aligner.update(hear('欢迎大家'));
  aligner.update(hear('欢迎大家'));
  aligner.update(hear('欢迎大家来到会场'));
  aligner.update(hear('欢迎大家来到会场'), 0, true);
  assert.deepEqual(aligner.timeline.map((anchor) => anchor.tokenIndex), [0, 1, 2, 3, 4, 5, 6, 7]);
});

test('近形英文单词无法单独推动指针', () => {
  const { aligner } = prepare('from the table');
  for (let i = 0; i < 3; i++) aligner.update(hear('form'));
  assert.equal(aligner.state.cursor, -1);
});

test('重写已提交前缀并插入旧时间点时，按时间基准避免重复入账', () => {
  const { aligner } = prepare('欢迎大家');
  aligner.update(hear('欢迎大'));
  aligner.update(hear('欢迎大'));
  assert.deepEqual(aligner.timeline.map((anchor) => anchor.tokenIndex), [0, 1]);
  const rewritten = [{ norm: '啊', startSec: 0 }, ...hear('欢迎大家')];
  aligner.update(rewritten, 0, true);
  assert.deepEqual(aligner.timeline.map((anchor) => anchor.tokenIndex), [0, 1, 2, 3]);
});

test('英文词和混合词的连字符可跨 Zipformer 子词', () => {
  assert.deepEqual(normalizeRecognition([' GPT', '-', '4', ' RE', '##ACT']).map((word) => word.norm),
    ['gpt-4', 'react']);
});
