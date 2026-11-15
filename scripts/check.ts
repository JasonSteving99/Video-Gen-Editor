// Usage: tsx scripts/check.ts <project dir> [--no-types]
//
// Checks the whole project the way the studio reads it, with the studio's own code, and prints a report:
// storyboard and script schema, cue anchors, timing, timeline references, scenes' at() calls and
// CodePanel sources, and a type-check of every scene against the studio runtime. Exit code 1 if any
// error was found (warnings don't fail it).
import {execFile} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {bare, DEFAULT_PAUSE, timeScript, type ScriptTiming} from '../src/runtime/script';
import {placeSegments, syncToScript} from '../src/runtime/timeline';
import {resolveLines, specPieces, type LineSpec} from '../src/runtime/codeLines';
import type {Script, Storyboard, Take, Timeline} from '../src/runtime/types';

const run = promisify(execFile);
/** A quoted word in a cue: quotes that aren't apostrophes inside words ("test's", "don't"). */
const QUOTED = /(?<![\p{L}\p{N}])['‘“"]([^'’”"]+?)['’”"](?![\p{L}\p{N}])/gu;
const ROOT = path.resolve(import.meta.dirname, '..');
const LAYOUTS = ['camera', 'animation', 'pip', 'split'];
const TRANSITIONS = ['cut', 'fade', 'slide', 'wipe', 'zoom', 'morph'];

const [projectArg, ...flags] = process.argv.slice(2);
if (!projectArg) {
  console.error('Usage: check.ts <project dir> [--no-types]');
  process.exit(2);
}
const dir = path.resolve(projectArg);
const errors: string[] = [];
const warnings: string[] = [];
const notes: string[] = [];
const timingLines: string[] = [];
const quotedText: string[] = [];
const clipText = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
const rel = (p: string) => path.relative(dir, p);
/** The source text of a JSX prop's {...} value in a tag, braces balanced; undefined if absent. */
function propExpression(tag: string, prop: string): string | undefined {
  const start = tag.search(new RegExp(`\\b${prop}=\\{`));
  if (start < 0) return undefined;
  let depth = 0;
  for (let i = tag.indexOf('{', start); i < tag.length; i++) {
    if (tag[i] === '{') depth++;
    else if (tag[i] === '}' && --depth === 0) return tag.slice(tag.indexOf('{', start) + 1, i).trim();
  }
  return undefined;
}
const exists = (p: string) => fs.access(path.resolve(dir, p)).then(() => true, () => false);
async function readJson<T>(file: string): Promise<T | null | undefined> {
  const text = await fs.readFile(path.join(dir, file), 'utf8').catch(() => null);
  if (text === null) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch (e) {
    errors.push(`${file}: not valid JSON (${(e as Error).message}).`);
    return null;
  }
}

const storyboard = await readJson<Storyboard>('storyboard.json');
const script = await readJson<Script>('script.json');
const timeline = await readJson<Timeline>('timeline.json');
const takes = (await readJson<Take[]>('media/takes.json')) ?? [];
const panelIds = new Set(storyboard?.panels?.map((p) => p.id) ?? []);

// Storyboard
if (storyboard) {
  const seen = new Set<string>();
  for (const [i, p] of (storyboard.panels ?? []).entries()) {
    const where = `storyboard.json panel ${p.id ?? `#${i + 1}`}`;
    if (!p.id) errors.push(`${where}: missing id.`);
    else if (seen.has(p.id)) errors.push(`${where}: duplicate id.`);
    seen.add(p.id);
    if (!LAYOUTS.includes(p.layout)) errors.push(`${where}: layout "${p.layout}" isn't one of ${LAYOUTS.join(', ')}.`);
    if (p.transition && !TRANSITIONS.includes(p.transition)) errors.push(`${where}: transition "${p.transition}" isn't one of ${TRANSITIONS.join(', ')}.`);
    if (p.image) {
      const svg = await fs.readFile(path.join(dir, p.image), 'utf8').catch(() => null);
      if (svg === null) errors.push(`${where}: image ${p.image} doesn't exist.`);
      else if (p.image.endsWith('.svg') && !/viewBox=["']0 0 1920 1080["']/.test(svg)) warnings.push(`${where}: ${p.image} should have viewBox="0 0 1920 1080".`);
    }
    for (const m of p.media ?? []) if (!takes.some((t) => t.id === m)) errors.push(`${where}: media "${m}" isn't in media/takes.json.`);
  }
  if (!storyboard.panels?.length) warnings.push('storyboard.json has no panels.');
}

// Script
let timing: ScriptTiming | null = null;
const lineIds = new Map<string, string[]>();
if (script) {
  const seen = new Set<string>();
  for (const [i, line] of (script.lines ?? []).entries()) {
    const where = `script.json line ${line.id ?? `#${i + 1}`}`;
    if (!line.id) errors.push(`${where}: missing id.`);
    else if (seen.has(line.id)) errors.push(`${where}: duplicate id.`);
    seen.add(line.id);
    if (!line.text?.trim()) errors.push(`${where}: empty text.`);
    if (!line.panelId) warnings.push(`${where}: no panelId, so it belongs to no frame.`);
    else if (storyboard && !panelIds.has(line.panelId)) errors.push(`${where}: panelId "${line.panelId}" isn't a storyboard panel.`);
    if (line.kind && line.kind !== 'scene' && line.kind !== 'transition') errors.push(`${where}: kind must be "scene" or "transition".`);
    const words = (line.text ?? '').split(/\s+/).filter(Boolean);
    if (words.length > 16) warnings.push(`${where}: ${words.length} words; teleprompter lines read best at 4 to 14.`);
    lineIds.set(line.id, words.map(bare));
    // Cues name the word an animation lands on, in quotes: "bars grow on 'ten'".
    for (const m of (line.cue ?? '').matchAll(QUOTED)) {
      const anchor = m[1].trim().split(/\s+/).map(bare);
      const ws = words.map(bare);
      const found = ws.some((_, k) => anchor.every((a, j) => ws[k + j] === a));
      if (found) continue;
      // A quoted phrase that isn't spoken is usually on-screen text ("stamp 'NO NEW OPTION'"), not the cue's
      // word; don't push anyone to rewrite an approved script over it.
      if (anchor.length > 2 || /[^\p{L}\p{N}\s'’-]/u.test(m[1])) quotedText.push(`${line.id} "${clipText(m[1], 40)}"`);
      else errors.push(`${where}: its cue lands on "${m[1]}", which isn't in the line ("${line.text}").`);
    }
  }
  if (script.lines?.length) {
    timing = timeScript(script, takes);
    const t = timing;
    const aligned = takes.some((tk) => tk.alignment?.status === 'done');
    const words = (text: string) => text.split(/\s+/).filter(Boolean).length;
    const totalWords = script.lines.reduce((n, l) => n + words(l.text ?? ''), 0);
    timingLines.push(
      `Timing (${aligned ? 'timed to the recorded takes' : `planned, ${script.wordsPerMinute || 150} wpm`}; the studio's own clock, so don't recompute it): ` +
        `${t.duration.toFixed(1)}s total, ${script.lines.length} lines, ${totalWords} words.`,
    );
    // Per panel: its lines' span (first word to the end of the last line's pause), as syncPanels measures it.
    const order = [...new Set(t.lines.map((l) => l.panelId).filter(Boolean))] as string[];
    for (const id of order) {
      const ls = t.lines.filter((l) => l.panelId === id);
      const last = ls[ls.length - 1];
      const secs = last.end + (last.pauseAfterSec ?? DEFAULT_PAUSE) - ls[0].start;
      const planned = storyboard?.panels?.find((p) => p.id === id)?.durationSec;
      const diff = planned ? ` (storyboard ${planned}s, ${secs - planned >= 0 ? '+' : ''}${(secs - planned).toFixed(1)}s)` : '';
      timingLines.push(
        `  ${id}: ${secs.toFixed(1)}s at ${ls[0].start.toFixed(1)}–${(last.end + (last.pauseAfterSec ?? DEFAULT_PAUSE)).toFixed(1)}s${diff}; ` +
          `${ls[0].id}–${last.id}, ${ls.length} lines, ${ls.reduce((n, l) => n + l.words.length, 0)} words`,
      );
    }
    if (storyboard) {
      const unscripted = storyboard.panels.filter((p) => !script.lines.some((l) => l.panelId === p.id));
      if (unscripted.length) warnings.push(`Panels with no script lines: ${unscripted.map((p) => p.id).join(', ')}.`);
    }
  }
}

// Timeline
const sceneFiles = (await fs.readdir(path.join(dir, 'scenes')).catch(() => [] as string[])).filter((f) => /^[^.].*\.(tsx|jsx)$/.test(f));
const sceneNames = new Set(sceneFiles.map((f) => f.replace(/\.\w+$/, '')));
if (timeline) {
  const seen = new Set<string>();
  for (const [i, s] of (timeline.segments ?? []).entries()) {
    const where = `timeline.json segment ${s.id ?? `#${i + 1}`}`;
    if (!s.id) errors.push(`${where}: missing id.`);
    else if (seen.has(s.id)) errors.push(`${where}: duplicate id.`);
    seen.add(s.id);
    if (!LAYOUTS.includes(s.layout)) errors.push(`${where}: layout "${s.layout}" isn't one of ${LAYOUTS.join(', ')}.`);
    if (s.panelId && storyboard && !panelIds.has(s.panelId)) errors.push(`${where}: panelId "${s.panelId}" isn't a storyboard panel.`);
    if (timeline.syncToScript && !s.panelId) warnings.push(`${where}: no panelId, so syncToScript can't size it from the script.`);
    if (s.scene && !sceneNames.has(s.scene)) errors.push(`${where}: scene "${s.scene}" has no file in scenes/.`);
    if (s.layout !== 'camera' && !s.scene && !s.screen) errors.push(`${where}: a "${s.layout}" segment needs a scene, a screen, or both.`);
    if (s.take && s.take !== 'auto' && !takes.some((t) => t.id === s.take)) errors.push(`${where}: take "${s.take}" isn't in media/takes.json.`);
    if (s.screen && !takes.some((t) => t.id === s.screen && t.kind === 'screen')) errors.push(`${where}: screen "${s.screen}" isn't a screen take in media/takes.json.`);
    if (s.transition && !TRANSITIONS.includes(s.transition.type)) errors.push(`${where}: transition "${s.transition.type}" isn't one of ${TRANSITIONS.join(', ')}.`);
  }
  if (script?.lines?.length && !timeline.syncToScript) warnings.push('timeline.json: set "syncToScript": true so segments follow the script and the recorded takes.');
  const used = new Set(timeline.segments?.map((s) => s.scene).filter(Boolean));
  const unused = [...sceneNames].filter((n) => !used.has(n));
  if (unused.length) notes.push(`Scenes no segment uses: ${unused.join(', ')}.`);
}

if (timeline?.segments?.length) {
  try {
    const placed = placeSegments(syncToScript(timeline, timing));
    const fps = timeline.fps || 30;
    timingLines.push(
      `Segments (timeline frames${timeline.syncToScript ? ', synced to the script' : ''}): ` +
        placed.map((s) => `${s.id} ${s.from}–${s.from + s.durationInFrames - 1} (${(s.durationInFrames / fps).toFixed(1)}s)`).join(', '),
    );
  } catch (e) {
    errors.push(`timeline.json: can't place segments (${(e as Error).message}).`);
  }
}

// Scenes: at() references, CodePanel sources and line ranges.
for (const file of sceneFiles) {
  const where = `scenes/${file}`;
  const code = await fs.readFile(path.join(dir, 'scenes', file), 'utf8');
  if (!/export\s+default\b/.test(code)) errors.push(`${where}: needs a default export (the scene component).`);
  for (const m of code.matchAll(/\bat\(\s*['"]([^'"]+)['"]\s*(?:,\s*(?:['"]([^'"]*)['"]|(\d+)))?\s*\)/g)) {
    const [, id, word, index] = m;
    const words = lineIds.get(id);
    if (!words) errors.push(`${where}: at('${id}') — there's no script line "${id}".`);
    else if (word !== undefined && !words.includes(bare(word))) errors.push(`${where}: at('${id}', '${word}') — "${word}" isn't a word of ${id} (${words.join(' ')}).`);
    else if (index !== undefined && Number(index) >= words.length) errors.push(`${where}: at('${id}', ${index}) — ${id} has only ${words.length} words.`);
  }
  const raws = new Map<string, string>();
  for (const m of code.matchAll(/import\s+(\w+)\s+from\s+['"]([^'"]+)\?raw['"]/g)) {
    const target = path.resolve(dir, 'scenes', m[2]);
    const text = await fs.readFile(target, 'utf8').catch(() => null);
    if (text === null) errors.push(`${where}: imports ${m[2]}?raw, which doesn't exist (${rel(target)}).`);
    else raws.set(m[1], text);
  }
  for (const m of code.matchAll(/<CodePanel\b[\s\S]*?\/>/g)) {
    const tag = m[0];
    const source = /source=\{(\w+)\}/.exec(tag)?.[1];
    const text = source ? raws.get(source) : undefined;
    if (source && !raws.has(source) && !code.includes(`${source} =`)) warnings.push(`${where}: CodePanel source={${source}} isn't a ?raw import; import the file so the code can't drift from it.`);
    const expr = propExpression(tag, 'lines');
    if (!text || !expr) continue;
    const file = /file=["']([^"']+)["']/.exec(tag)?.[1] ?? source;
    const count = text.split('\n').length;
    // A literal resolves exactly as the panel will; an expression (e.g. a ternary on the frame) gets each
    // anchor and range in it checked on its own.
    let specs: LineSpec[] = [];
    try {
      specs = specPieces(Function(`"use strict"; return (${expr});`)() as LineSpec | LineSpec[]);
    } catch {
      for (const a of expr.matchAll(/symbol:\s*(['"`])((?:(?!\1).)+)\1/g)) specs.push({symbol: a[2]});
      for (const a of expr.matchAll(/match:\s*(['"`])((?:(?!\1).)+)\1/g)) specs.push({match: a[2]});
      for (const a of expr.matchAll(/\[\s*(\d+)\s*,\s*(\d+)\s*\]/g)) specs.push([Number(a[1]), Number(a[2])]);
    }
    for (const spec of specs) {
      try {
        for (const [a, b] of resolveLines(text, spec)) {
          if (a < 1 || b > count || a > b) errors.push(`${where}: CodePanel ${file} lines ${a}-${b} are outside the file (${count} lines).`);
          else if (b - a + 1 > 18) warnings.push(`${where}: CodePanel ${file} ${JSON.stringify(spec)} shows ${b - a + 1} lines; about 12 read well on screen (add count, or anchor a smaller piece).`);
        }
      } catch (e) {
        errors.push(`${where}: CodePanel ${file} anchor ${JSON.stringify(spec, (_, v) => (v instanceof RegExp ? String(v) : v))} doesn't resolve: ${(e as Error).message}.`);
      }
    }
  }
}

// Type-check the scenes against the studio runtime, the way the renderer compiles them.
if (sceneFiles.length && !flags.includes('--no-types')) {
  const config = path.join(dir, '.render', 'tsconfig.check.json');
  await fs.mkdir(path.dirname(config), {recursive: true});
  const modules = path.join(ROOT, 'node_modules');
  await fs.writeFile(
    config,
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        jsx: 'react-jsx',
        strict: false,
        noEmit: true,
        skipLibCheck: true,
        allowArbitraryExtensions: true,
        types: ['react'],
        typeRoots: [path.join(modules, '@types')],
        paths: {'*': [path.join(modules, '*'), path.join(modules, '@types', '*')]},
      },
      files: [path.join(ROOT, 'src', 'runtime', 'raw.d.ts'), ...sceneFiles.map((f) => path.join(dir, 'scenes', f))],
    }),
  );
  const result = await run(path.join(modules, '.bin', 'tsc'), ['-p', config, '--pretty', 'false'], {cwd: dir, maxBuffer: 1 << 24}).then(
    () => '',
    (e: {stdout?: string}) => e.stdout ?? String(e),
  );
  const problems = result.split('\n').filter((l) => /error TS\d+/.test(l));
  for (const p of problems.slice(0, 30)) errors.push(`type error: ${p}`);
  if (problems.length > 30) errors.push(`…and ${problems.length - 30} more type errors.`);
}

if (quotedText.length) notes.push(`Cues quoting on-screen text rather than a spoken word (fine; at() for these lines uses the line's start): ${quotedText.join(', ')}.`);
const open = ((await readJson<{resolved?: boolean}[]>('comments.json')) ?? []).filter((c) => !c.resolved).length;
if (open) notes.push(`${open} open comment${open > 1 ? 's' : ''} in comments.json.`);

const section = (title: string, items: string[]) => (items.length ? `${title}\n${items.map((x) => `- ${x}`).join('\n')}\n` : '');
console.log(
  [`check_project: ${errors.length} error${errors.length === 1 ? '' : 's'}, ${warnings.length} warning${warnings.length === 1 ? '' : 's'}`, section('Errors', errors), section('Warnings', warnings), section('Notes', notes), timingLines.join('\n')]
    .filter(Boolean)
    .join('\n'),
);
process.exit(errors.length ? 1 : 0);
