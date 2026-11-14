import React, {useCallback, useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {fileUrl} from '../api';
import {lineAt, type ScriptTiming} from '@studio/runtime/script';
import {KaraokeLine} from '@studio/ui/KaraokeLine';
import type {LineMark, StoryboardPanel} from '@studio/runtime/types';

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
 * How the teleprompter moves through the script:
 * - auto: on the planned clock; the ball lands on each word when it should be said.
 * - manual: at the speaker's pace. The ball runs through the current line as a reading guide, then
 *   waits; Space (or →, Enter, Page Down, a presentation clicker) moves to the next line, ← goes back.
 *   Each line's start is recorded as a line mark, which the alignment uses for lines it doesn't hear.
 */
export type Pace = 'auto' | 'manual';

export const ADVANCE_KEYS = new Set([' ', 'ArrowRight', 'ArrowDown', 'PageDown', 'Enter']);
const BACK_KEYS = new Set(['ArrowLeft', 'ArrowUp', 'PageUp']);
/** In manual mode the ball starts a beat before the line's first word, so the line can be read first. */
const MANUAL_LEAD_SEC = 0.4;

/**
 * Full-screen karaoke teleprompter for lines first..last. Script time `range.from` is reached at `zero`
 * (a performance.now() timestamp), which is also the take's time 0; before it a countdown runs. The
 * current line sits at the very top of the screen, right under the camera.
 */
export const Teleprompter: React.FC<{
  timing: ScriptTiming;
  panels: StoryboardPanel[];
  range: {first: number; last: number; from: number; until: number};
  zero: number;
  pace?: Pace;
  /** Behind the prompter, such as the live camera. */
  background?: React.ReactNode;
  /** Top-left status, such as a REC badge. */
  badge?: React.ReactNode;
  /** The take is over. In manual mode, with when each line began (seconds after `zero`). */
  onEnd: (marks?: LineMark[]) => void;
  onCancel: () => void;
  cancelLabel: string;
}> = ({timing, panels, range, zero, pace = 'auto', background, badge, onEnd, onCancel, cancelLabel}) => {
  const manual = pace === 'manual';
  const [now, setNow] = useState(() => performance.now());
  const ended = useRef(false);
  // Manual mode: the current line, when it was reached, and every line's mark.
  const [index, setIndex] = useState(range.first);
  const [reachedAt, setReachedAt] = useState(zero);
  const marks = useRef(new Map<string, number>());
  const started = now >= zero;

  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const n = performance.now();
      setNow(n);
      if (!manual && range.from + (n - zero) / 1000 > range.until + 1 && !ended.current) {
        ended.current = true;
        onEnd();
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [zero, range.from, range.until, onEnd, manual]);

  const take = (n: number) => Math.max(0, (n - zero) / 1000);
  const go = useCallback(
    (to: number) => {
      const n = performance.now();
      if (n < zero || ended.current) return;
      if (to > range.last) {
        ended.current = true;
        onEnd([...marks.current].map(([id, at]) => ({id, at})));
        return;
      }
      const target = Math.max(range.first, to);
      marks.current.set(timing.lines[target].id, take(n));
      setIndex(target);
      setReachedAt(n);
    },
    [zero, range.first, range.last, timing, onEnd], // eslint-disable-line react-hooks/exhaustive-deps
  );
  // The first line starts when the countdown ends.
  useEffect(() => {
    if (manual && started && !marks.current.size) marks.current.set(timing.lines[range.first].id, 0);
  }, [manual, started, timing, range.first]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') return onCancel();
      if (!manual || e.repeat) return;
      if (ADVANCE_KEYS.has(e.key)) {
        e.preventDefault();
        (document.activeElement as HTMLElement | null)?.blur?.(); // Space must not also press a focused button
        go(index + 1);
      } else if (BACK_KEYS.has(e.key)) {
        e.preventDefault();
        go(index - 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel, manual, go, index]);

  // Script time: the planned clock, or (manual) the current line's own clock since it was reached.
  const planned = range.from + (now - zero) / 1000;
  const current = manual ? index : Math.min(range.last, Math.max(range.first, lineAt(timing, planned)));
  const line = timing.lines[current];
  const t = manual ? (started ? Math.min(line.end + 1, line.start - MANUAL_LEAD_SEC + (now - reachedAt) / 1000) : range.from - COUNTDOWN_SEC) : planned;
  const waiting = manual && started && t >= line.end;
  const next = current < range.last ? timing.lines[current + 1] : undefined;
  const panelIndex = panels.findIndex((p) => p.id === line?.panelId);
  const panel = panels[panelIndex];
  const upcomingIndex = timing.lines.findIndex((l, i) => i > current && i <= range.last && l.panelId && l.panelId !== line?.panelId);
  const upcoming = upcomingIndex >= 0 ? timing.lines[upcomingIndex] : undefined;
  const upcomingPanel = panels.find((p) => p.id === upcoming?.panelId);
  const lines = range.last - range.first + 1;
  const progress = manual ? (current - range.first + (waiting ? 1 : 0.5)) / lines : (planned - range.from) / (range.until - range.from);

  // On document.body, above the whole app: nothing of the studio (top bar, command bar, panels) may
  // cover the script or the camera while recording.
  return createPortal(
    <div className={`prompter ${manual ? 'manual' : ''}`}>
      <div className="prompter-bg">{background}</div>
      <div className="prompter-top">
        {line && <KaraokeLine key={line.id} words={line.words} t={t} />}
        {next ? (
          <div className={`prompter-next ${waiting ? 'waiting' : ''}`}>
            {waiting && <kbd className="prompter-key">Space</kbd>}
            {next.text}
          </div>
        ) : (
          waiting && (
            <div className="prompter-next waiting">
              <kbd className="prompter-key">Space</kbd>
              to finish the take
            </div>
          )
        )}
      </div>
      {!started && <div className="prompter-count">{Math.ceil((zero - now) / 1000)}</div>}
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
              {manual
                ? `Next, in ${upcomingIndex - current} line${upcomingIndex - current > 1 ? 's' : ''}: ${upcomingPanel.title}`
                : `Next in ${Math.max(0, upcoming.start - planned).toFixed(1)}s: ${upcomingPanel.title}`}
            </div>
            {upcomingPanel.image && <img src={fileUrl(upcomingPanel.image)} alt="" />}
          </div>
        )}
      </div>
      <div className="prompter-foot">
        {badge}
        <div className="prompter-progress">
          <div style={{width: `${Math.max(0, Math.min(1, progress)) * 100}%`}} />
        </div>
        {manual ? (
          <>
            <span className="mono">
              line {current - range.first + 1} / {lines} · {take(now).toFixed(1)}s
            </span>
            <span className="prompter-keys">
              <kbd>Space</kbd> next · <kbd>←</kbd> back
            </span>
            <button onClick={() => go(index + 1)} disabled={!started}>
              {current === range.last ? 'Finish' : 'Next line'}
            </button>
          </>
        ) : (
          <span className="mono">
            {Math.max(0, planned - range.from).toFixed(1)}s / {(range.until - range.from).toFixed(1)}s
          </span>
        )}
        <button onClick={onCancel}>{cancelLabel}</button>
      </div>
    </div>,
    document.body,
  );
};
