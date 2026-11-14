import React, {useLayoutEffect, useRef, useState} from 'react';

// A line of the script with the word being spoken lit and a ball bouncing word to word.
const BALL_HOP = 26;

export const KaraokeLine: React.FC<{words: {text: string; start: number; end: number}[]; t: number}> = ({words, t}) => {
  const box = useRef<HTMLDivElement>(null);
  const spans = useRef<(HTMLSpanElement | null)[]>([]);
  const [centers, setCenters] = useState<{x: number; y: number}[]>([]);

  useLayoutEffect(() => {
    const measure = () => {
      const base = box.current?.getBoundingClientRect();
      if (!base) return;
      setCenters(
        spans.current.map((s) => {
          const r = s!.getBoundingClientRect();
          return {x: r.left - base.left + r.width / 2, y: r.top - base.top};
        }),
      );
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [words]);

  // The ball lands on word i at its start time and hops to word i + 1, arriving at that word's start.
  let ball: {x: number; y: number} | null = null;
  if (centers.length === words.length && words.length) {
    let i = words.findIndex((w, k) => t < (words[k + 1]?.start ?? Infinity)) ;
    if (t < words[0].start) {
      // Lead-in: drop onto the first word.
      const p = Math.max(0, 1 - (words[0].start - t) / 0.6);
      ball = {x: centers[0].x, y: centers[0].y - BALL_HOP * 2 * (1 - p)};
    } else {
      i = Math.max(0, i);
      const a = centers[i];
      const b = centers[i + 1];
      if (!b) ball = {x: a.x, y: a.y};
      else {
        const p = Math.min(1, (t - words[i].start) / (words[i + 1].start - words[i].start));
        const sameRow = Math.abs(a.y - b.y) < 4;
        // A full hop only on the first row; on a wrapped row it would arc into the text above.
        const hop = Math.abs(a.y - centers[0].y) < 4 ? BALL_HOP : BALL_HOP / 4;
        ball = sameRow ? {x: a.x + (b.x - a.x) * p, y: a.y - 4 * hop * p * (1 - p)} : p < 0.5 ? a : b;
      }
    }
  }

  return (
    <div className="karaoke" ref={box}>
      {words.map((w, i) => (
        <span
          key={i}
          ref={(el) => void (spans.current[i] = el)}
          className={t >= w.start ? (t < (words[i + 1]?.start ?? w.end) ? 'now' : 'said') : ''}
        >
          {w.text}{' '}
        </span>
      ))}
      {ball && <i className="ball" style={{transform: `translate(${ball.x}px, ${ball.y}px)`}} />}
    </div>
  );
};
