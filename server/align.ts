import {execFile} from 'node:child_process';
import path from 'node:path';
import {promisify} from 'node:util';
import {bare, timeScript, type TimedLine} from '../src/runtime/script';
import {scriptStart} from '../src/runtime/media';
import type {Script, Take, TakeAlignment} from '../src/runtime/types';
import {PROJECT, editTakes, loadState} from './store';

// Aligns teleprompter takes to the script: transcribes the take with word timestamps (Whisper, run locally)
// and matches the heard words to the script's words, so the video follows the speaker's real pace.

const run = promisify(execFile);
export const ASR_MODEL = 'onnx-community/whisper-base.en_timestamped';

type Heard = {text: string; start: number; end: number};
type Recognizer = (
  audio: Float32Array,
  options: object,
) => Promise<{chunks?: {text: string; timestamp: [number, number | null]}[]}>;

let recognizer: Promise<Recognizer> | null = null;
function loadRecognizer(): Promise<Recognizer> {
  recognizer ??= import('@huggingface/transformers')
    .then(({pipeline}) => pipeline('automatic-speech-recognition', ASR_MODEL, {dtype: 'q8'}) as unknown as Promise<Recognizer>)
    .catch((error) => {
      recognizer = null;
      throw error;
    });
  return recognizer;
}

const isPrompterSpeaker = (t: Take) => (t.kind === 'camera' || t.kind === 'voice') && scriptStart(t) !== undefined;

// One take at a time: transcription is CPU heavy.
let queue: Promise<unknown> = Promise.resolve();
export function alignTake(takeId: string): void {
  queue = queue.then(() => align(takeId)).catch(() => {});
}

/** Aligns teleprompter takes that were never aligned or whose alignment a restart cut off. */
export async function resumeAlignments(): Promise<void> {
  const {takes} = await loadState().catch(() => ({takes: [] as Take[]}));
  for (const t of takes) if (isPrompterSpeaker(t) && (!t.alignment || t.alignment.status === 'running')) alignTake(t.id);
}

const setAlignment = (takeId: string, alignment: TakeAlignment) =>
  editTakes((all) => all.map((t) => (t.id === takeId ? {...t, alignment} : t)));

async function align(takeId: string): Promise<void> {
  const {script, takes} = await loadState();
  const take = takes.find((t) => t.id === takeId);
  if (!take) return;
  try {
    if (!script?.lines.length) throw new Error('There is no script to align the take to.');
    if (take.alignment?.status !== 'running') await setAlignment(takeId, {status: 'running'});
    const heard = await transcribe(path.join(PROJECT, 'media', take.file));
    await setAlignment(takeId, matchScript(script, take, heard));
  } catch (error) {
    await setAlignment(takeId, {status: 'failed', error: (error as Error).message});
  }
}

export async function transcribe(file: string): Promise<Heard[]> {
  const {stdout} = await run('ffmpeg', ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', '-'], {
    encoding: 'buffer',
    maxBuffer: 1 << 30,
  });
  const audio = new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.byteLength));
  const asr = await loadRecognizer();
  const out = await asr(audio, {return_timestamps: 'word', chunk_length_s: 30, stride_length_s: 5});
  return (out.chunks ?? []).flatMap((c) => {
    const [start, end] = c.timestamp;
    return c.text.trim() ? [{text: c.text.trim(), start, end: end ?? start + 0.3}] : [];
  });
}

const NUMBERS = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'.split(' ');
const TENS: Record<string, number> = {thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100, thousand: 1000};
/** Whisper writes "10" where the script says "ten" (and the other way around), so compare numbers as digits. */
function norm(word: string): string {
  const b = bare(word);
  const n = NUMBERS.indexOf(b);
  return n >= 0 ? String(n) : TENS[b] !== undefined ? String(TENS[b]) : b;
}

function distance(a: string, b: string): number {
  const row = Array.from({length: b.length + 1}, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return row[b.length];
}

/** 2 for the same word, 1 for a near miss ("cache" heard as "cash", "teams ship" heard as "teamship"), else 0. */
function similarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 2;
  if (Math.min(a.length, b.length) >= 3 && (a.startsWith(b) || b.startsWith(a))) return 1;
  return distance(a, b) <= Math.max(1, Math.floor(Math.max(a.length, b.length) / 4)) ? 1 : 0;
}

/** Below this share of matched words, the take probably is not this script; keep the planned timing. */
const MIN_MATCHED = 0.3;

/**
 * Matches the take's words to the script lines it covers with a best-score sequence alignment, so skipped,
 * repeated, or misheard words do not shift everything after them. Unmatched words get times between their
 * matched neighbours in the same line; lines with no matched word are left out and keep their planned spacing.
 */
export function matchScript(script: Script, take: Take, heard: Heard[]): TakeAlignment {
  const covered = timeScript(script).lines.filter((l) => l.panelId && (take.panelIds ? take.panelIds.includes(l.panelId) : take.fullTake));
  const expected = covered.flatMap((l) => l.words.map((w) => norm(w.text)));
  const got = heard.map((h) => norm(h.text));
  const n = expected.length;
  const m = got.length;
  if (!n) throw new Error('The take covers no script lines.');

  const score = new Int32Array((n + 1) * (m + 1));
  const at = (i: number, j: number) => i * (m + 1) + j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const s = similarity(expected[i - 1], got[j - 1]);
      score[at(i, j)] = Math.max(score[at(i - 1, j)], score[at(i, j - 1)], s ? score[at(i - 1, j - 1)] + s : 0);
    }
  }
  const match = new Array<number>(n).fill(-1);
  for (let i = n, j = m; i > 0 && j > 0; ) {
    const s = similarity(expected[i - 1], got[j - 1]);
    if (s && score[at(i, j)] === score[at(i - 1, j - 1)] + s) match[--i] = --j;
    else if (score[at(i, j)] === score[at(i - 1, j)]) i--;
    else j--;
  }

  const matched = match.filter((j) => j >= 0).length / n;
  // A self-paced take knows when each line began (the speaker pressed Space for it). Lines the
  // transcription missed are placed there instead of at their planned time; if it missed most of
  // the take, the marks alone time it.
  const marks = new Map((take.lineMarks ?? []).map((m) => [m.id, m.at]));
  const fromMark = (line: TimedLine, i: number) => {
    const at = marks.get(line.id);
    if (at === undefined) return null;
    const nextAt = covered.slice(i + 1).map((l) => marks.get(l.id)).find((x) => x !== undefined);
    return placeAt(line, at, nextAt);
  };
  const rounded = Math.round(matched * 1000) / 1000;
  if (matched < MIN_MATCHED) {
    if (marks.size) {
      const lines = covered.flatMap((line, i) => {
        const words = fromMark(line, i);
        return words ? [{id: line.id, text: line.text, words}] : [];
      });
      return {status: 'done', matched: rounded, markedLines: lines.length, lines};
    }
    return {status: 'failed', matched, error: `Heard only ${Math.round(matched * 100)}% of the script in this take, so the video keeps the planned timing.`};
  }
  let base = 0;
  let markedLines = 0;
  const lines = covered.flatMap((line, i) => {
    const times = line.words.map((_, k) => {
      const j = match[base + k];
      return j >= 0 ? {start: heard[j].start, end: Math.max(heard[j].start, heard[j].end)} : null;
    });
    base += line.words.length;
    if (times.some(Boolean)) return [{id: line.id, text: line.text, words: fillGaps(line, times)}];
    const words = fromMark(line, i);
    if (!words) return [];
    markedLines++;
    return [{id: line.id, text: line.text, words}];
  });
  return {status: 'done', matched: rounded, ...(markedLines && {markedLines}), lines};
}

/** A line's planned word timing, starting at `at` and squeezed to end before the next line's mark. */
function placeAt(line: TimedLine, at: number, nextAt: number | undefined): Span[] {
  const length = line.end - line.start;
  const room = nextAt !== undefined ? Math.max(0.2, nextAt - at - 0.1) : length;
  const scale = length > room ? room / length : 1;
  return line.words.map((w) => ({start: at + (w.start - line.start) * scale, end: at + (w.end - line.start) * scale}));
}

type Span = {start: number; end: number};

function fillGaps(line: TimedLine, times: (Span | null)[]): Span[] {
  const planned = line.words.map((w) => w.end - w.start);
  const out = [...times];
  for (let a = 0; a < out.length; a++) {
    if (out[a]) continue;
    let b = a;
    while (b < out.length && !out[b]) b++;
    const prev = out[a - 1];
    const next = out[b];
    if (prev && next) {
      // Words Whisper merged into the previous one ("teamship") share its time instead of a sliver after it.
      const squeezed = next.start - prev.end < 0.08 * (b - a);
      const first = squeezed ? a - 1 : a;
      const lo = squeezed ? prev.start : prev.end;
      const hi = Math.max(lo, next.start);
      const total = planned.slice(first, b).reduce((x, y) => x + y, 0) || 1;
      let t = lo;
      for (let k = first; k < b; k++) {
        const d = ((hi - lo) * planned[k]) / total;
        out[k] = {start: t, end: t + d};
        t += d;
      }
    } else if (next) {
      let t = next.start;
      for (let k = b - 1; k >= a; k--) {
        out[k] = {start: Math.max(0, t - planned[k]), end: t};
        t = out[k]!.start;
      }
    } else {
      let t = prev!.end;
      for (let k = a; k < b; k++) {
        out[k] = {start: t, end: t + planned[k]};
        t += planned[k];
      }
    }
    a = b;
  }
  return out.map((s) => ({start: Math.round(s!.start * 1000) / 1000, end: Math.round(s!.end * 1000) / 1000}));
}
