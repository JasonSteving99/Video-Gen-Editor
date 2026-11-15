import {scriptStart, speakerTakes} from './media';
import type {Script, ScriptLine, Storyboard, Take} from './types';

// Script timing: the single clock the teleprompter, the scenes (via at()), and the timeline share.
// Times are seconds from script time 0. Before recording it is planned from the script's pace (and is the
// teleprompter's clock, where time 0 is the end of the countdown); once takes are aligned it follows them.

export interface TimedWord {
  text: string;
  start: number;
  end: number;
}

export interface TimedLine extends ScriptLine {
  start: number;
  end: number;
  words: TimedWord[];
}

/** A stretch of the script played from one teleprompter take: script time = take time + offsetSec. */
export interface TakeSpan {
  takeId: string;
  panelIds: string[];
  /** Script time of the span's first line. */
  from: number;
  offsetSec: number;
}

export interface ScriptTiming {
  lines: TimedLine[];
  /** End of the last line plus its pause. */
  duration: number;
  /** Where aligned takes play. Empty while the timing is planned. */
  spans: TakeSpan[];
}

export const DEFAULT_WPM = 150;
export const DEFAULT_PAUSE = 0.3;
/** Breath between the end of the countdown and the first word. */
export const DEFAULT_LEAD_IN = 0.5;

export const bare = (word: string) => word.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');

/**
 * Times the script. With takes, lines spoken in an aligned teleprompter take get the times they were actually
 * said, and later lines move to follow them, so the video adapts to the speaker's pace.
 */
export function timeScript(script: Script, takes: Take[] = []): ScriptTiming {
  const planned = planScript(script);
  return takes.some((t) => t.alignment?.status === 'done') ? followTakes(planned, takes) : planned;
}

function planScript(script: Script): ScriptTiming {
  const wpm = script.wordsPerMinute || DEFAULT_WPM;
  let t = script.leadInSec ?? DEFAULT_LEAD_IN;
  const lines = script.lines.map((line) => {
    const tokens = line.text.trim().split(/\s+/).filter(Boolean);
    const duration = line.durationSec ?? Math.max(0.4, (tokens.length * 60) / wpm);
    // Longer words take longer to say, and punctuation adds a small breath after the word.
    const weights = tokens.map((w) => bare(w).length + 2 + (/[.!?]["')]*$/.test(w) ? 5 : /[,;:—–-]["')]*$/.test(w) ? 3 : 0));
    const total = weights.reduce((a, b) => a + b, 0) || 1;
    let acc = 0;
    const words = tokens.map((text, i) => {
      const start = t + (duration * acc) / total;
      acc += weights[i];
      return {text, start, end: t + (duration * acc) / total};
    });
    const timed: TimedLine = {...line, start: t, end: t + duration, words};
    t += duration + (line.pauseAfterSec ?? DEFAULT_PAUSE);
    return timed;
  });
  return {lines, duration: t, spans: []};
}

const shiftLine = (line: TimedLine, by: number): TimedLine => ({
  ...line,
  start: line.start + by,
  end: line.end + by,
  words: line.words.map((w) => ({...w, start: w.start + by, end: w.end + by})),
});

/**
 * Splits the script into runs of lines played from the same take (the newest teleprompter take covering
 * their panel, or none). An aligned take's lines keep the gaps the speaker left; lines it did not catch, and
 * lines no take covers, keep their planned length. Each run starts one pause after the previous run ends.
 */
function followTakes(planned: ScriptTiming, takes: Take[]): ScriptTiming {
  const takeFor = speakerTakes(takes);
  const source = (line: TimedLine) => (line.panelId ? takeFor(line.panelId) : undefined);
  const lines: TimedLine[] = [];
  const spans: TakeSpan[] = [];
  let cursor = 0;
  for (let i = 0; i < planned.lines.length; ) {
    const take = source(planned.lines[i]);
    let j = i + 1;
    while (j < planned.lines.length && source(planned.lines[j]) === take) j++;
    const aligned = take?.alignment?.status === 'done' ? new Map(take.alignment.lines?.map((l) => [l.id, l])) : undefined;
    // The run's own clock: the take's time if it has a take, else script time.
    const timed: TimedLine[] = [];
    for (const line of planned.lines.slice(i, j)) {
      const heard = aligned?.get(line.id);
      const prev = timed[timed.length - 1];
      if (heard && heard.text === line.text && heard.words.length === line.words.length && heard.words.length) {
        timed.push({...line, start: heard.words[0].start, end: heard.words[heard.words.length - 1].end, words: line.words.map((w, k) => ({text: w.text, ...heard.words[k]}))});
      } else {
        timed.push(shiftLine(line, prev ? prev.end + (prev.pauseAfterSec ?? DEFAULT_PAUSE) - line.start : -(take ? scriptStart(take) ?? 0 : 0)));
      }
    }
    // The first run keeps the take's own start (a whole-script take starts at script time 0).
    const offset = i === 0 ? (take ? scriptStart(take) ?? 0 : 0) : cursor - timed[0].start;
    const placed = timed.map((l) => shiftLine(l, offset));
    lines.push(...placed);
    const last = placed[placed.length - 1];
    cursor = last.end + (last.pauseAfterSec ?? DEFAULT_PAUSE);
    if (take) spans.push({takeId: take.id, panelIds: [...new Set(placed.map((l) => l.panelId!))], from: placed[0].start, offsetSec: offset});
    i = j;
  }
  return {lines, duration: cursor, spans};
}

/** When a word is spoken, in seconds. word is the word itself (first match) or its index; omitted means the first word. */
export function wordTime(timing: ScriptTiming, lineId: string, word?: string | number): number {
  const line = timing.lines.find((l) => l.id === lineId);
  if (!line) throw new Error(`at(): no script line "${lineId}"`);
  if (word === undefined) return line.start;
  if (typeof word === 'number') {
    const w = line.words[word];
    if (!w) throw new Error(`at(): line "${lineId}" has no word ${word}`);
    return w.start;
  }
  const target = bare(word);
  const w = line.words.find((x) => bare(x.text) === target) ?? line.words.find((x) => bare(x.text).startsWith(target));
  if (!w) throw new Error(`at(): line "${lineId}" has no word "${word}"`);
  return w.start;
}

/** The line being spoken at time t: the last line that has started. -1 before the first line. */
export function lineAt(timing: ScriptTiming, t: number): number {
  let index = -1;
  timing.lines.forEach((l, i) => {
    if (l.start <= t) index = i;
  });
  return index;
}

/**
 * The storyboard with each scripted panel's narration and durationSec taken from the script (and the
 * recorded takes' timing), so nobody has to keep them in sync by hand. Panels without lines keep theirs.
 */
export function syncPanels(storyboard: Storyboard, script: Script | null, takes: Take[] = []): Storyboard {
  if (!script?.lines.length) return storyboard;
  const timing = timeScript(script, takes);
  return {
    ...storyboard,
    panels: storyboard.panels.map((panel) => {
      const lines = timing.lines.filter((l) => l.panelId === panel.id);
      if (!lines.length) return panel;
      const last = lines[lines.length - 1];
      const seconds = last.end + (last.pauseAfterSec ?? DEFAULT_PAUSE) - lines[0].start;
      return {...panel, narration: lines.map((l) => l.text).join(' '), durationSec: Math.round(seconds * 10) / 10};
    }),
  };
}
