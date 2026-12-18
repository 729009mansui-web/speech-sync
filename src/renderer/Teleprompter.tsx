import { memo, useEffect, useMemo, useRef, type CSSProperties } from 'react';
import type { ScriptToken } from '../shared/aligner/normalizer';
import { isPlayableTime, type FollowState, type Timeline } from '../shared/types';

interface Paragraph {
  id: number;
  start: number;
  end: number;
  first: number;
  tokens: ScriptToken[];
}

const ParagraphView = memo(function ParagraphView({ paragraph, script, cursor, reached, calibrate, inspect }: {
  paragraph: Paragraph; script: string; cursor: number; reached: number;
  calibrate?: (index: number) => void; inspect?: (start: number, end: number) => void;
}) {
  let offset = paragraph.start;
  return <p data-paragraph={paragraph.id} onClick={() => {
    if (!window.getSelection()?.toString()) inspect?.(paragraph.start, paragraph.end);
  }}>
    {paragraph.tokens.map((token, i) => {
      const index = paragraph.first + i;
      const prefix = script.slice(offset, token.origStart);
      offset = token.origEnd;
      return <span key={index}>{prefix}<span data-token={index} className={
        index === cursor ? 'current' : index <= reached ? 'read' : undefined
      } role={calibrate ? 'button' : undefined} tabIndex={calibrate ? 0 : undefined}
      onKeyDown={(event) => {
        if (calibrate && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault(); calibrate(index);
        }
      }} onClick={() => calibrate?.(index)}>{token.text}</span></span>;
    })}
    {script.slice(offset, paragraph.end)}
  </p>;
});

export function Teleprompter({ script, tokens, follow, fontSize, calibrate, inspect, refined }: {
  script: string; tokens: ScriptToken[]; follow: FollowState; fontSize: number; refined?: boolean;
  calibrate?: (index: number) => void; inspect?: (start: number, end: number) => void;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const paragraphs = useMemo(() => {
    const result: Paragraph[] = [];
    tokens.forEach((token, index) => {
      let group = result[result.length - 1];
      if (!group || group.id !== token.paragraphId) {
        const start = Math.max(script.lastIndexOf('\n', token.origStart - 1),
          script.lastIndexOf('\r', token.origStart - 1)) + 1;
        if (group) group.end = start;
        group = { id: token.paragraphId, start, end: script.length, first: index, tokens: [] };
        result.push(group);
      }
      group.tokens.push(token);
    });
    return result;
  }, [script, tokens]);

  useEffect(() => {
    if (!calibrate || follow.ambiguous) return;
    const view = viewport.current;
    const target = view?.querySelector(`[data-token="${follow.cursor}"]`);
    if (!view || !target) return;
    const box = target.getBoundingClientRect();
    const top = view.getBoundingClientRect().top;
    view.scrollTo({ top: view.scrollTop + box.top - top - (view.clientHeight - box.height) / 2,
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }, [calibrate, follow.cursor, follow.ambiguous]);

  return <>
    {refined && <p role="status"><strong>精修完成</strong></p>}
    <div ref={viewport} className="teleprompter" style={{ '--reading-size': `${fontSize}px` } as CSSProperties}
    onPointerUp={() => {
      const selection = window.getSelection();
      const view = viewport.current;
      if (!inspect || !selection || selection.isCollapsed || !selection.rangeCount || !view) return;
      const range = selection.getRangeAt(0);
      if (!view.contains(range.startContainer) || !view.contains(range.endContainer)) return;
      const locate = (node: Node, offset: number, fallback: number) => {
        const element = node instanceof Element ? node : node.parentElement;
        const paragraph = element?.closest('p[data-paragraph]');
        const group = paragraphs.find((item) => String(item.id) === paragraph?.getAttribute('data-paragraph'));
        if (!paragraph || !group) return fallback;
        const prefix = document.createRange();
        prefix.selectNodeContents(paragraph);
        prefix.setEnd(node, offset);
        return group.start + prefix.toString().length;
      };
      inspect(locate(range.startContainer, range.startOffset, 0),
        locate(range.endContainer, range.endOffset, script.length));
    }}>
    {paragraphs.map((paragraph) => <ParagraphView key={paragraph.id} paragraph={paragraph} script={script}
      cursor={tokens[follow.cursor]?.paragraphId === paragraph.id ? follow.cursor : -1}
      reached={Math.max(-1, Math.min(follow.maxReachedCursor - paragraph.first, paragraph.tokens.length - 1)) + paragraph.first}
      calibrate={calibrate} inspect={inspect} />)}
    </div>
  </>;
}

export function previewSpans(tokens: ScriptToken[], timeline: Timeline, start: number, end: number) {
  const tokensInRange = new Set(tokens.flatMap((token, index) =>
    token.origStart < end && token.origEnd > start ? [index] : []));
  const matches = timeline.anchors.filter(({ tokenIndex, time }) => tokensInRange.has(tokenIndex) &&
    isPlayableTime(time) && (timeline.pass !== 'pass2' || time.confidence === 'high'));
  const spans: { start: number; end: number; lastIndex: number }[] = [];
  for (const { tokenIndex, time } of matches) {
    const last = spans[spans.length - 1];
    if (last && tokenIndex > last.lastIndex && time.startSec >= last.start && time.startSec - last.end <= 2) {
      last.end = Math.max(last.end, time.endSec);
      last.lastIndex = tokenIndex;
    } else spans.push({ start: time.startSec, end: time.endSec, lastIndex: tokenIndex });
  }
  return spans;
}
