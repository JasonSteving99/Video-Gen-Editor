// Usage: tsx scripts/summary.ts <project dir>
//
// A compact summary of the project for the director, sent with each of its turns so it doesn't re-read
// every file to find out where things stand: panels, script lines (with ids), segments, scenes, takes and
// their alignment, open comments, renders.
import fs from 'node:fs/promises';
import path from 'node:path';
import {syncPanels, timeScript} from '../src/runtime/script';
import type {Comment, Script, Storyboard, Take, Timeline} from '../src/runtime/types';

const dir = path.resolve(process.argv[2] ?? '.');
const read = async <T,>(file: string): Promise<T | null> => {
  try {
    return JSON.parse(await fs.readFile(path.join(dir, file), 'utf8')) as T;
  } catch {
    return null;
  }
};
const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
const clip = (text: string, n: number) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

const rawBoard = await read<Storyboard>('storyboard.json');
const script = await read<Script>('script.json');
const takes = (await read<Take[]>('media/takes.json')) ?? [];
const timeline = await read<Timeline>('timeline.json');
const comments = (await read<Comment[]>('comments.json')) ?? [];
const scenes = (await fs.readdir(path.join(dir, 'scenes')).catch(() => [] as string[])).filter((f) => /^[^.].*\.(tsx|jsx)$/.test(f));
const renders = (await fs.readdir(path.join(dir, 'renders')).catch(() => [] as string[])).filter((f) => f.endsWith('.mp4'));
const repo = await fs.access(path.join(dir, 'repo', '.git')).then(() => true, () => false);
const board = rawBoard?.panels ? syncPanels(rawBoard, script, takes) : rawBoard;

const out: string[] = [];
if (board?.panels?.length) {
  out.push(`storyboard.json "${board.title ?? ''}": ${board.panels.length} panels`);
  if (board.style) out.push(`  style: ${clip(board.style, 300)}`);
  for (const [i, p] of board.panels.entries()) {
    out.push(`  ${i + 1}. ${p.id} "${p.title}" ${p.layout}, ${p.durationSec ?? '?'}s${p.image ? '' : ', no image yet'}${p.media?.length ? `, media ${p.media.join(' ')}` : ''}`);
    // What each panel shows, so building scenes doesn't start by re-reading the storyboard.
    if (p.visual) out.push(`     visual: ${clip(p.visual, 260)}`);
    if (p.motion) out.push(`     motion: ${clip(p.motion, 160)}`);
  }
} else out.push('storyboard.json: not written yet');

if (script?.lines?.length) {
  const timing = timeScript(script, takes);
  const aligned = takes.some((t) => t.alignment?.status === 'done');
  out.push(`script.json: ${script.lines.length} lines, ${fmt(timing.duration)} read aloud (${aligned ? 'timed to recorded takes' : 'planned timing'}). id [panel] @start text | cue`);
  for (const l of timing.lines) {
    out.push(`  ${l.id} [${l.panelId ?? '-'}] @${l.start.toFixed(1)}s ${clip(l.text, 140)}${l.cue ? ` | cue: ${clip(l.cue, 180)}` : ''}`);
  }
} else out.push('script.json: not written yet');

if (timeline?.segments?.length) {
  out.push(`timeline.json: ${timeline.segments.length} segments${timeline.syncToScript ? ', synced to the script' : ''}`);
  out.push(`  ${timeline.segments.map((s) => `${s.id}(${s.panelId ?? '-'} ${s.layout}${s.scene ? ` ${s.scene}` : ''}${s.screen ? ` screen ${s.screen}` : ''})`).join(' ')}`);
} else out.push('timeline.json: not written yet');
out.push(`scenes/: ${scenes.length ? scenes.join(', ') : 'none'}`);

const speakerTakes = takes.filter((t) => t.kind !== 'screen');
const screens = takes.filter((t) => t.kind === 'screen');
if (takes.length) {
  out.push(`media/takes.json: ${speakerTakes.length} speaker take${speakerTakes.length === 1 ? '' : 's'}, ${screens.length} screen clip${screens.length === 1 ? '' : 's'}`);
  for (const t of takes) {
    const a = t.alignment;
    const alignment = a ? `, alignment ${a.status}${a.status === 'done' ? ` (${Math.round((a.matched ?? 0) * 100)}% heard)` : ''}` : '';
    out.push(`  ${t.id} ${t.kind} "${t.label ?? t.file}" ${t.durationSec}s${t.panelIds ? ` panels ${t.panelIds.join(' ')}` : ''}${alignment}${t.note ? ` — ${clip(t.note, 80)}` : ''}`);
  }
} else out.push('media/takes.json: no recordings yet');

const open = comments.filter((c) => !c.resolved);
if (open.length) {
  out.push(`comments.json: ${open.length} open`);
  for (const c of open) out.push(`  [${c.id}] ${JSON.stringify(c.target)}: ${clip(c.text, 300)}`);
}
if (renders.length) out.push(`renders/: ${renders.sort().reverse().slice(0, 3).join(', ')}`);
if (repo) out.push('repo/: the attached codebase (see repo.md)');
console.log(out.join('\n'));
