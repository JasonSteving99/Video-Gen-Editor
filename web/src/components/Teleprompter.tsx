import React, {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {fileUrl} from '../api';
import {lineAt, type ScriptTiming} from '@studio/runtime/script';
import {KaraokeLine} from '@studio/ui/KaraokeLine';
import type {StoryboardPanel} from '@studio/runtime/types';

export {KaraokeLine};

export const COUNTDOWN_SEC = 3;
/** Recording starts this long before a range's first word, so a cut into the take is never mid-breath. */
export const PREROLL_SEC = 1;

/** The lines of a range of panels and the script times a teleprompter take of them spans. */
export function scriptRange(timing: ScriptTiming, panelIds: string[]) {
  const first = timing.lines.findIndex((l) => l.panelId && panelIds.includes(l.panelId));
  let last = first;
  timing.lines.forEach((l, i) => {
    if (l.panelId && panelIds.includes(l.panelId)) last = i;
  });
  if (first < 0) return null;
  const end = timing.lines[last];
  return {
    first,
    last,
    from: Math.max(0, timing.lines[first].start - PREROLL_SEC),
    until: last === timing.lines.length - 1 ? timing.duration : end.end + (end.pauseAfterSec ?? 0.3),
  };
}

/**
 * Full-screen karaoke teleprompter for lines first..last. Script time `range.from` is reached at `zero`
 * (a performance.now() timestamp); before it a countdown runs. The current line sits at the very top of the screen, right under the camera, and a ball
 * lands on each word when it should be said.
 */
export const Teleprompter: React.FC<{
  timing: ScriptTiming;
  panels: StoryboardPanel[];
  range: {first: number; last: number; from: number; until: number};
  zero: number;
  /** Behind the prompter, such as the live camera. */
  background?: React.ReactNode;
  /** Top-left status, such as a REC badge. */
  badge?: React.ReactNode;
  onEnd: () => void;
  onCancel: () => void;
  cancelLabel: string;
}> = ({timing, panels, range, zero, background, badge, onEnd, onCancel, cancelLabel}) => {
  const [t, setT] = useState(range.from - COUNTDOWN_SEC);
  const ended = useRef(false);

  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const now = range.from + (performance.now() - zero) / 1000;
      setT(now);
      if (now > range.until + 1 && !ended.current) {
        ended.current = true;
        onEnd();
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [zero, range.from, range.until, onEnd]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onCancel();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);

  const index = Math.min(range.last, Math.max(range.first, lineAt(timing, t)));
  const line = timing.lines[index];
  const next = index < range.last ? timing.lines[index + 1] : undefined;
  const panelIndex = panels.findIndex((p) => p.id === line?.panelId);
  const panel = panels[panelIndex];
  const upcoming = timing.lines.slice(index + 1, range.last + 1).find((l) => l.panelId && l.panelId !== line?.panelId);
  const upcomingPanel = panels.find((p) => p.id === upcoming?.panelId);

  return (
    <div className="prompter">
      <div className="prompter-bg">{background}</div>
      <div className="prompter-top">
        {line && <KaraokeLine key={line.id} words={line.words} t={t} />}
        {next && <div className="prompter-next">{next.text}</div>}
      </div>
      {t < range.from && <div className="prompter-count">{Math.ceil(range.from - t)}</div>}
      <div className="prompter-side">
        {panel && (
          <div className="prompter-card">
            <div className="label">
              Now: {panelIndex + 1}. {panel.title}
              {line?.kind === 'transition' && ' (transition)'}
            </div>
            {line?.cue && <div className="prompter-cue">{line.cue}</div>}
          </div>
        )}
        {upcomingPanel && upcoming && (
          <div className="prompter-card">
            <div className="label">
              Next in {Math.max(0, upcoming.start - t).toFixed(1)}s: {upcomingPanel.title}
            </div>
            {upcomingPanel.image && <img src={fileUrl(upcomingPanel.image)} alt="" />}
          </div>
        )}
      </div>
      <div className="prompter-foot">
        {badge}
        <div className="prompter-progress">
          <div style={{width: `${Math.max(0, Math.min(1, (t - range.from) / (range.until - range.from))) * 100}%`}} />
        </div>
        <span className="mono">
          {Math.max(0, t - range.from).toFixed(1)}s / {(range.until - range.from).toFixed(1)}s
        </span>
        <button onClick={onCancel}>{cancelLabel}</button>
      </div>
    </div>
  );
};
