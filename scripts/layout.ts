// Usage: tsx scripts/layout.ts <project dir> [--segments s1,s2] [--cues l3,l4] [--frames 30,90] [--json] [--keep-frames]
//
// Deterministic layout check, no images for the model: renders frames in headless Chrome, measures the DOM
// (src/runtime/layoutProbe.tsx), and reports text that is clipped by its container, spills out of the box
// it sits in, runs off its scene area, sits under the speaker's camera (pip), or collides with other text,
// plus issues components report themselves (a CodePanel whose lines can't fit even at its minimum size).
//
// Frames sampled: each segment's first settled frame (after its transition in) and its last frame, plus
// each script line's cue moment: the frame its cue's quoted word is spoken, plus SETTLE frames so entrance
// animations have landed. --segments / --cues narrow that; --frames adds frames.
// Frames render in parallel tabs of one browser on one bundle. With --keep-frames, each frame is also
// saved as .render/frames/<frame>.jpg (960px) for review_frames.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {renderStill} from '@remotion/renderer';
import {wordTime} from '../src/runtime/script';
import {cameraRect, segmentAt} from '../src/runtime/timeline';
import {PROBE_MARK, type Box, type ProbeResult, type ProbeText} from '../src/runtime/layoutProbe';
import {prepare} from './bundle';

/** A quoted word in a cue: quotes that aren't apostrophes inside words ("test's", "don't"). */
const QUOTED = /(?<![\p{L}\p{N}])['‘“"]([^'’”"]+?)['’”"](?![\p{L}\p{N}])/gu;
const SETTLE = 15;
const [project, ...rest] = process.argv.slice(2);
const opt = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};
const list = (name: string) => (opt(name) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
if (!project) {
  console.error('Usage: layout.ts <project dir> [--segments s1,s2] [--cues l3,l4] [--frames 30,90] [--json] [--keep-frames]');
  process.exit(2);
}

export type Finding = {
  segment: string;
  cue?: string;
  frame: number;
  frames: number[];
  element: string;
  problem: 'clipped' | 'overflows-box' | 'off-frame' | 'under-camera' | 'text-collision' | 'component';
  px: number;
  detail: string;
  fix: string;
};

const started = Date.now();
const {dir, timeline, timing, serveUrl, browser, composition, segments} = await prepare(project);
const fps = timeline.fps;
const last = composition.durationInFrames - 1;
const clamp = (f: number) => Math.max(0, Math.min(last, Math.round(f)));

// Which frames to look at, and why.
type Sample = {frame: number; why: string; cue?: string};
const samples = new Map<number, Sample>();
const add = (s: Sample) => samples.has(s.frame) || samples.set(s.frame, s);
const onlySegments = new Set(list('segments'));
const onlyCues = new Set(list('cues'));
const narrowed = onlySegments.size > 0 || onlyCues.size > 0 || list('frames').length > 0;
for (const [i, s] of segments.entries()) {
  if (narrowed && !onlySegments.has(s.id)) continue;
  // Settled frames: after this segment's transition in, before the next one's transition starts.
  const next = segments[i + 1];
  const end = Math.min(s.from + s.durationInFrames - 2, next ? next.from - 1 : Infinity);
  add({frame: clamp(s.from + s.transitionFrames + 2), why: `${s.id} first frame`});
  add({frame: clamp(Math.max(s.from + s.transitionFrames + 2, end)), why: `${s.id} last frame`});
}
for (const line of timing?.lines ?? []) {
  const seg = segments.find((s) => s.panelId === line.panelId);
  if (narrowed && !onlyCues.has(line.id) && !(seg && onlySegments.has(seg.id))) continue;
  const quoted = new RegExp(QUOTED.source, 'u').exec(line.cue ?? '')?.[1]?.trim().split(/\s+/)[0];
  let t = line.start;
  try {
    if (quoted) t = wordTime(timing!, line.id, quoted);
  } catch {
    // check_project reports cue words that aren't in their line
  }
  add({frame: clamp(t * fps + SETTLE), why: `${line.id}${quoted ? ` "${quoted}"` : ''} cue`, cue: line.id});
}
for (const f of list('frames')) if (Number.isFinite(Number(f))) add({frame: clamp(Number(f)), why: `frame ${f}`});
const frames = [...samples.values()].sort((a, b) => a.frame - b.frame);

// Render every frame with the probe on, a few tabs at a time.
const keep = rest.includes('--keep-frames');
const outDir = path.join(dir, '.render', 'frames');
await fs.mkdir(outDir, {recursive: true});
const results = new Map<number, ProbeResult>();
const failures: string[] = [];
const workers = Math.max(1, Math.min(6, os.cpus().length, frames.length));
let next = 0;
await Promise.all(
  Array.from({length: workers}, async () => {
    while (next < frames.length) {
      const {frame} = frames[next++];
      try {
        await renderStill({
          composition,
          serveUrl,
          frame,
          inputProps: {layoutProbe: true},
          output: path.join(outDir, `${frame}.jpg`),
          imageFormat: 'jpeg',
          jpegQuality: 70,
          scale: keep ? 0.5 : 0.25,
          puppeteerInstance: browser,
          overwrite: true,
          onBrowserLog: (log) => {
            if (log.text.startsWith(PROBE_MARK)) results.set(frame, JSON.parse(log.text.slice(PROBE_MARK.length)) as ProbeResult);
          },
        });
      } catch (e) {
        failures.push(`frame ${frame}: ${(e as Error).message.split('\n')[0]}`);
      }
    }
  }),
);
await browser.close({silent: true});
if (!keep) await fs.rm(outDir, {recursive: true, force: true});

// Findings.
const raw: Finding[] = [];
const overlap = (a: Box, b: Box) => ({w: Math.round(Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)), h: Math.round(Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))});
const excess = (inner: Box, outer: Box) =>
  Math.max(outer.x - inner.x, outer.y - inner.y, inner.x + inner.w - (outer.x + outer.w), inner.y + inner.h - (outer.y + outer.h), 0);
const name = (t: ProbeText) => (t.component ? `${t.component}: "${t.text}"` : `"${t.text}"`);
for (const {frame, why, cue} of frames) {
  const r = results.get(frame);
  if (!r) continue;
  const segOf = (id?: string) => r.segments.find((s) => s.id === id);
  const base = (segment: string) => ({segment, cue, frame, frames: [frame]});
  for (const issue of r.issues) {
    const [element, ...message] = issue.issue.split(': ');
    raw.push({...base(issue.segment ?? segments[segmentAt(segments, frame)]?.id ?? '?'), element, problem: 'component', px: 0, detail: message.join(': ').replace(/\.$/, ''), fix: 'as the message says'});
  }
  for (const t of r.texts) {
    const seg = segOf(t.segment);
    const placed = segments.find((s) => s.id === t.segment);
    // Clipped: by its clipping ancestor (the scene area when nothing nearer clips).
    const cut = excess(t.rect, t.clip);
    if (cut > 2) {
      const code = t.component?.startsWith('CodePanel');
      raw.push({
        ...base(t.segment),
        element: name(t),
        problem: t.clipIsSegment ? 'off-frame' : 'clipped',
        px: cut,
        detail: t.clipIsSegment
          ? `runs ${cut}px outside the scene area (${seg?.rect.w}×${seg?.rect.h}${placed?.layout === 'split' ? ', the left of a split' : ''})`
          : `${cut}px of it is cut off by its container (${t.clip.w}×${t.clip.h} at ${t.clip.x},${t.clip.y})`,
        fix: code
          ? "Drop the CodePanel's fontSize so it fits its box, show fewer or shorter lines (anchor a smaller piece), or give it a bigger box"
          : t.clipIsSegment
            ? 'Move it inside the frame or shorten the text'
            : 'Widen or heighten the container, shorten the text, or lower its font size',
      });
      continue;
    }
    // Spills out of the painted box it sits in (a card, a pill, a panel), without being clipped.
    // (Text wholly outside its box is placed there on purpose, like a label flying in; skip it.)
    const inBox = t.box ? overlap(t.rect, t.box) : undefined;
    if (t.box && inBox && inBox.w > 0 && inBox.h > 0) {
      const spill = excess(t.rect, t.box);
      if (spill > 4) {
        raw.push({...base(t.segment), element: name(t), problem: 'overflows-box', px: spill, detail: `spills ${spill}px out of its box (${t.box.w}×${t.box.h} at ${t.box.x},${t.box.y}) at ${t.fontSize}px`, fix: 'Make the box bigger, shorten the text, or let it wrap with a set width'});
      }
    }
    // Under the speaker's thumbnail: where this segment puts it (drawn now or once a take is recorded). Not the
    // DOM camera, which glides toward the next segment's layout during a transition.
    if (placed && placed.layout === 'pip') {
      const cam = cameraRect('pip', placed.pipCorner ?? 'bottom-right', timeline.width, timeline.height, placed.pipSize);
      const o = overlap(t.rect, cam);
      if (o.w > 4 && o.h > 4) {
        raw.push({...base(t.segment), element: name(t), problem: 'under-camera', px: Math.min(o.w, o.h), detail: `${o.w}×${o.h}px of it is under the speaker's ${placed.pipCorner ?? 'bottom-right'} thumbnail (${Math.round(cam.w)}×${Math.round(cam.h)} at ${Math.round(cam.x)},${Math.round(cam.y)})`, fix: `Keep text out of the ${placed.pipCorner ?? 'bottom-right'} corner: x < ${Math.round(cam.x) - 24} or y < ${Math.round(cam.y) - 24}`});
      }
    }
  }
  // Text on text: distinct, unnested, clearly visible elements of one segment whose glyph boxes overlap.
  const solid = r.texts.filter((t) => t.opacity >= 0.5);
  for (let i = 0; i < solid.length; i++) {
    for (let j = i + 1; j < solid.length; j++) {
      const a = solid[i];
      const b = solid[j];
      if (a.segment !== b.segment || a.parents.includes(b.id) || b.parents.includes(a.id)) continue;
      const o = overlap(a.rect, b.rect);
      if (o.w <= 4 || o.h <= 4) continue;
      if (o.w * o.h < 0.2 * Math.min(a.rect.w * a.rect.h, b.rect.w * b.rect.h)) continue;
      raw.push({...base(a.segment), element: `${name(a)} / ${name(b)}`, problem: 'text-collision', px: Math.min(o.w, o.h), detail: `overlap ${o.w}×${o.h}px`, fix: 'Move one of them, or show them at different times'});
    }
  }
  void why;
}

// One finding per (problem, segment, element): the worst frame, and every frame it showed up on.
const merged = new Map<string, Finding>();
for (const f of raw) {
  // CodePanel rows are many elements; report the panel once.
  const element = f.element.startsWith('CodePanel') && f.problem !== 'text-collision' ? f.element.replace(/: ".*$/, '') : f.element;
  const key = `${f.problem}|${f.segment}|${element}`;
  const seen = merged.get(key);
  if (!seen) merged.set(key, {...f, element});
  else {
    seen.frames = [...new Set([...seen.frames, f.frame])].sort((a, b) => a - b);
    if (f.px > seen.px) Object.assign(seen, {...f, element, frames: seen.frames});
  }
}
const order = {component: 0, 'off-frame': 1, clipped: 2, 'under-camera': 3, 'overflows-box': 4, 'text-collision': 5};
const findings = [...merged.values()].sort((a, b) => order[a.problem] - order[b.problem] || b.px - a.px);
const report = {
  frames: frames.length,
  measured: results.size,
  seconds: Math.round((Date.now() - started) / 100) / 10,
  workers,
  findings,
  failures,
  sampled: frames.map((s) => ({frame: s.frame, why: s.why, cue: s.cue, segment: segments[segmentAt(segments, s.frame)]?.id, measured: results.has(s.frame)})),
};

if (rest.includes('--json')) console.log(JSON.stringify(report, null, 2));
else {
  const lines = [`Layout: ${findings.length} finding${findings.length === 1 ? '' : 's'} over ${results.size} frames (${frames.length} sampled: segment first/last frames and cue moments).`];
  for (const f of findings.slice(0, 25)) {
    lines.push(`- [${f.problem}] ${f.segment}${f.cue ? ` ${f.cue}` : ''} frame ${f.frame}${f.frames.length > 1 ? ` (also ${f.frames.filter((x) => x !== f.frame).slice(0, 4).join(', ')})` : ''}: ${f.element}: ${f.detail}. Fix: ${f.fix}.`);
  }
  if (findings.length > 25) lines.push(`…and ${findings.length - 25} more.`);
  for (const e of failures) lines.push(`- render failed, ${e}`);
  if (results.size < frames.length - failures.length) lines.push(`- ${frames.length - failures.length - results.size} frames rendered without measurements.`);
  console.log(lines.join('\n'));
}
process.exit(0);
