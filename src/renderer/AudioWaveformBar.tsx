import { useEffect, useRef } from 'react';
import { formatTime } from '../shared/review/selectionStats';

interface AudioWaveformBarProps {
  peaks: number[];
  durationSec: number;
  currentTimeSec: number;
  highlightStart?: number;
  highlightEnd?: number;
  playing: boolean;
  lookupLabel?: string;
  onSeekTime: (timeSec: number) => void;
  onStop: () => void;
}

export function AudioWaveformBar({
  peaks,
  durationSec,
  currentTimeSec,
  highlightStart,
  highlightEnd,
  playing,
  lookupLabel,
  onSeekTime,
  onStop,
}: AudioWaveformBarProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragging = useRef(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const width = canvas.width;
    const height = canvas.height;
    ctx.clearRect(0, 0, width, height);

    ctx.fillStyle = '#f4f6fa';
    ctx.fillRect(0, 0, width, height);

    if (durationSec > 0 && highlightStart !== undefined && highlightEnd !== undefined && highlightEnd > highlightStart) {
      const x1 = Math.max(0, (highlightStart / durationSec) * width);
      const x2 = Math.min(width, (highlightEnd / durationSec) * width);
      ctx.fillStyle = 'rgba(37, 99, 235, 0.16)';
      ctx.fillRect(x1, 0, Math.max(2, x2 - x1), height);
    }

    if (peaks.length > 0) {
      const barW = width / peaks.length;
      const midY = height / 2;
      for (let i = 0; i < peaks.length; i++) {
        const amp = Math.max(0.03, Math.min(1, peaks[i]));
        const h = amp * (height - 10);
        const x = i * barW;
        const t = durationSec > 0 ? ((i + 0.5) / peaks.length) * durationSec : 0;
        const inSel = highlightStart !== undefined && highlightEnd !== undefined && t >= highlightStart && t <= highlightEnd;
        ctx.fillStyle = inSel ? '#2563eb' : '#94a3b8';
        ctx.fillRect(x, midY - h / 2, Math.max(1, barW - 0.5), h);
      }
    }

    if (durationSec > 0 && currentTimeSec >= 0) {
      const px = Math.min(width - 1, Math.max(0, (currentTimeSec / durationSec) * width));
      ctx.fillStyle = '#dc2626';
      ctx.fillRect(px, 0, 2, height);
    }
  }, [peaks, durationSec, currentTimeSec, highlightStart, highlightEnd]);

  function clientXToTime(clientX: number): number {
    const canvas = canvasRef.current;
    if (!canvas || durationSec <= 0) return 0;
    const rect = canvas.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    return ratio * durationSec;
  }

  return (
    <div className="waveform-bar">
      <div className="waveform-meta">
        <span>波形时间轴 · {formatTime(currentTimeSec)} / {formatTime(durationSec)}</span>
        <span className="waveform-lookup">{lookupLabel ?? '点击或拖动波形可反查对应讲稿文字'}</span>
        {playing && <button type="button" className="btn-secondary" onClick={onStop}>■ 停止试听</button>}
      </div>
      <canvas
        ref={canvasRef}
        width={900}
        height={64}
        className="waveform-canvas"
        onPointerDown={(e) => {
          dragging.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          onSeekTime(clientXToTime(e.clientX));
        }}
        onPointerMove={(e) => {
          if (dragging.current) onSeekTime(clientXToTime(e.clientX));
        }}
        onPointerUp={() => { dragging.current = false; }}
        onPointerCancel={() => { dragging.current = false; }}
      />
    </div>
  );
}
