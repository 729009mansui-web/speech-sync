import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeScript } from '../src/shared/aligner/normalizer.ts';
import {
  findTokenAtTime,
  formatReportCsv,
  formatReportMarkdown,
  querySelection,
  summarizeParagraphs,
} from '../src/shared/review/selectionStats.ts';
import { SAMPLE_RATE } from '../src/shared/types.ts';

function makeAnchor(tokenIndex, startSec, endSec, opts = {}) {
  return {
    tokenIndex,
    time: {
      startSec,
      endSec,
      startSource: opts.startSource ?? 'ctc_point',
      endSource: opts.endSource ?? 'estimated_bound',
      confidence: opts.confidence ?? 'high',
    },
  };
}

test('半选英文单词或数字跨度时自动吸附到完整可定位组', () => {
  const script = '今天介绍 React 与 2026 年计划';
  const tokens = normalizeScript(script);
  const timeline = {
    version: 1,
    timelineVersion: 2,
    pass: 'pass2',
    anchors: tokens.map((_, i) => makeAnchor(i, i * 0.4, i * 0.4 + 0.3)),
  };
  // Select only "ea" inside "React"
  const reactPos = script.indexOf('React');
  const stats = querySelection(script, tokens, timeline, reactPos + 1, reactPos + 3, 10);
  assert.equal(stats.status, 'ok');
  assert.equal(stats.snapped, true);
  assert.equal(stats.snappedText, 'React');
  assert.equal(stats.unitCount, 1);

  // Select only "02" inside "2026"
  const numPos = script.indexOf('2026');
  const numStats = querySelection(script, tokens, timeline, numPos + 1, numPos + 3, 10);
  assert.equal(numStats.status, 'ok');
  assert.equal(numStats.snapped, true);
  assert.equal(numStats.snappedText, '2026');
});

test('纯标点与全漏读选区返回 no_time，不伪造耗时', () => {
  const script = '你好，世界！';
  const tokens = normalizeScript(script);
  const timeline = {
    version: 1,
    timelineVersion: 2,
    pass: 'pass2',
    anchors: [
      makeAnchor(0, 0.2, 0.4),
      makeAnchor(1, 0.4, 0.6),
      makeAnchor(2, 0.6, 0.8, { startSource: 'interpolated_visual_only', endSource: 'interpolated_visual_only', confidence: 'skipped' }),
      makeAnchor(3, 0.8, 1.0, { startSource: 'interpolated_visual_only', endSource: 'interpolated_visual_only', confidence: 'skipped' }),
    ],
  };

  // Pure punctuation "，"
  const commaPos = script.indexOf('，');
  const punctStats = querySelection(script, tokens, timeline, commaPos, commaPos + 1, 2);
  assert.equal(punctStats.status, 'no_time');

  // All skipped "世界"
  const skippedPos = script.indexOf('世界');
  const skipStats = querySelection(script, tokens, timeline, skippedPos, skippedPos + 2, 2);
  assert.equal(skipStats.status, 'no_time');
  assert.equal(skipStats.skippedCount, 2);
  assert.equal(skipStats.unitCount, 0);
});

test('重复朗读保留多区间，且语速区分墙钟跨度与剔除 VAD 静音的有效发声时长', () => {
  const script = '重点内容';
  const tokens = normalizeScript(script);
  const timeline = {
    version: 1,
    timelineVersion: 2,
    pass: 'pass2',
    anchors: [
      makeAnchor(0, 1.0, 1.3),
      makeAnchor(1, 1.3, 1.6),
      makeAnchor(2, 4.0, 4.3),
      makeAnchor(3, 4.3, 4.6),
    ],
    repetitions: [
      {
        tokenIndex: 0,
        intervals: [makeAnchor(0, 1.0, 1.3).time, makeAnchor(0, 8.0, 8.3).time],
        primaryIndex: 0,
        primaryReason: 'monotonic_anchor',
      },
      {
        tokenIndex: 1,
        intervals: [makeAnchor(1, 1.3, 1.6).time, makeAnchor(1, 8.3, 8.6).time],
        primaryIndex: 0,
        primaryReason: 'monotonic_anchor',
      },
    ],
    vadSegments: [
      { startSample: 1.0 * SAMPLE_RATE, endSample: 1.6 * SAMPLE_RATE },
      { startSample: 4.0 * SAMPLE_RATE, endSample: 4.6 * SAMPLE_RATE },
    ],
  };

  const stats = querySelection(script, tokens, timeline, 0, script.length, 10);
  assert.equal(stats.status, 'ok');
  assert.ok(stats.takes.length >= 2);
  assert.ok(Math.abs(stats.spanDurationSec - 3.6) < 1e-6);
  assert.ok(Math.abs(stats.voicedDurationSec - 1.2) < 1e-6);
  assert.ok(stats.voicedWpm > stats.wallWpm * 2.5);
});

test('波形时间反查命中对应字，静音区间返回 null', () => {
  const script = '开始\n\n结束';
  const tokens = normalizeScript(script);
  const timeline = {
    version: 1,
    timelineVersion: 2,
    pass: 'pass2',
    anchors: [
      makeAnchor(0, 0.5, 0.8),
      makeAnchor(1, 0.8, 1.1),
      makeAnchor(2, 5.0, 5.4),
      makeAnchor(3, 5.4, 5.8),
    ],
  };
  const hit = findTokenAtTime(tokens, timeline, 0.9);
  assert.ok(hit);
  assert.equal(hit.text, '始');
  assert.equal(hit.paragraphId, 0);

  const silence = findTokenAtTime(tokens, timeline, 3.0);
  assert.equal(silence, null);
});

test('段落汇总与 Markdown / CSV 导出正确处理转义与 BOM', () => {
  const script = '第一段，含"引号"和,逗号\n\n第二段全部漏读';
  const tokens = normalizeScript(script);
  const timeline = {
    version: 1,
    timelineVersion: 2,
    pass: 'pass2',
    anchors: [
      ...tokens.filter((t) => t.paragraphId === 0).map((_, i) => makeAnchor(i, i * 0.3, i * 0.3 + 0.25)),
      ...tokens.filter((t) => t.paragraphId === 1).map((_, i, arr) => {
        const idx = tokens.length - arr.length + i;
        return makeAnchor(idx, 5 + i * 0.2, 5.2 + i * 0.2, {
          startSource: 'interpolated_visual_only',
          endSource: 'interpolated_visual_only',
          confidence: 'skipped',
        });
      }),
    ],
  };
  const paragraphs = summarizeParagraphs(script, tokens, timeline, 10);
  assert.equal(paragraphs.length, 2);
  assert.equal(paragraphs[0].stats.status, 'ok');
  assert.equal(paragraphs[1].stats.status, 'no_time');

  const md = formatReportMarkdown('12345678-test', 10, 'pass2', paragraphs);
  assert.match(md, /Pass 2 离线精修/);
  assert.match(md, /第 1 段/);
  assert.match(md, /第 2 段/);

  const csv = formatReportCsv(paragraphs);
  assert.equal(csv.startsWith('\uFEFF'), true);
  assert.match(csv, /""引号""/);
});
