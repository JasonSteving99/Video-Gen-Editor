import React, {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {fileUrl} from '../api';
import {lineAt, type ScriptTiming} from '../runtime/script';
import type {StoryboardPanel} from '../runtime/types';

export const COUNTDOWN_SEC = 3;

/**
 * Full-screen karaoke teleprompter. Script time 0 is `zero` (a performance.now() timestamp); before it a
 * countdown runs. The current line sits at the very top of the screen, right under the camera, and a ball
 * lands on each word when it should be said.
 */
export const Teleprompter: React.FC<{
  projectId: string;
  timing: ScriptTiming;
  panels: StoryboardPanel[];
  zero: number;
  /** Behind the prompter, such as the live camera. */
  background?: React.ReactNode;
  /** Top-left status, such as a REC badge. */
  badge?: React.ReactNode;
  onEnd: () => void;
  onCancel: () => void;
  cancelLabel: string;
}> = ({projectId, timing, panels, zero, background, badge, onEnd, onCancel, cancelLabel}) => {
  const [t, setT] = useState(-COUNTDOWN_SEC);
  const ended = useRef(false);

  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const now = (performance.now() - zero) / 1000;
      setT(now);
      if (now > timing.duration + 1 && !ended.current) {
        ended.current = true;
        onEnd();
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [zero, timing.duration, onEnd]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onCancel();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);

  const index = Math.max(0, lineAt(timing, t));
  const line = timing.lines[index];
  const next = timing.lines[index + 1];
  const panelIndex = panels.findIndex((p) => p.id === line?.panelId);
  const panel = panels[panelIndex];
  const upcoming = timing.lines.slice(index + 1).find((l) => l.panelId && l.panelId !== line?.panelId);
  const upcomingPanel = panels.find((p) => p.id === upcoming?.panelId);

  return (
    <div className="prompter">
      <div className="prompter-bg">{background}</div>
      <div className="prompter-top">
        {line && <KaraokeLine key={line.id} words={line.words} t={t} />}
        {next && <div className="prompter-next">{next.text}</div>}
      </div>
      {t < 0 && <div className="prompter-count">{Math.ceil(-t)}</div>}
      <div className="prompter-side">
        {panel && (
          <div className="prompter-card">
            <div className="label">
              Now · {panelIndex + 1}. {panel.title}
              {line?.kind === 'transition' && ' (transition)'}
            </div>
            {line?.cue && <div className="prompter-cue">{line.cue}</div>}
          </div>
        )}
        {upcomingPanel && upcoming && (
          <div className="prompter-card">
            <div className="label">
              Next in {Math.max(0, upcoming.start - t).toFixed(1)}s · {upcomingPanel.title}
            </div>
            {upcomingPanel.image && <img src={fileUrl(projectId, upcomingPanel.image)} alt="" />}
          </div>
        )}
      </div>
      <div className="prompter-foot">
        {badge}
        <div className="prompter-progress">
          <div style={{width: `${Math.max(0, Math.min(1, t / timing.duration)) * 100}%`}} />
        </div>
        <span className="mono">
          {Math.max(0, t).toFixed(1)}s / {timing.duration.toFixed(1)}s
        </span>
        <button onClick={onCancel}>{cancelLabel}</button>
      </div>
    </div>
  );
};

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
        ball = sameRow ? {x: a.x + (b.x - a.x) * p, y: a.y - 4 * BALL_HOP * p * (1 - p)} : p < 0.5 ? a : b;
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
