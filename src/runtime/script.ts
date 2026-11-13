import type {Script, ScriptLine} from './types';

// Script timing: the single clock the teleprompter, the scenes (via at()), and the timeline share.
// Times are seconds from script time 0, which is the end of the teleprompter countdown.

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

export interface ScriptTiming {
  lines: TimedLine[];
  /** End of the last line plus its pause. */
  duration: number;
}

export const DEFAULT_WPM = 150;
export const DEFAULT_PAUSE = 0.3;
/** Breath between the end of the countdown and the first word. */
export const DEFAULT_LEAD_IN = 0.5;

const bare = (word: string) => word.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');

export function timeScript(script: Script): ScriptTiming {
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
  return {lines, duration: t};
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
