// Usage: tsx scripts/preview.ts <project dir> [--frames 30,90] [--cues l3:cache,l5] [--segments s1,s2|all] [--tile 960] [--out .render/preview.png]
//
// Renders the given frames of the project's timeline and tiles them into ONE numbered contact sheet, so
// the director sees several moments in one small image instead of reading a PNG per frame.
//   --frames    timeline frames
//   --cues      script cues: a line ("l3") or a word in it ("l3:cache", "l3:2"), resolved with the studio's
//               own timing (recorded takes included), a couple of frames after the word lands
//   --segments  segment ids, or "all": each one's start, middle, and end
// With none of them, the middle of every segment. Prints JSON: the image path and what each tile shows.
import {execFile} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {renderStill} from '@remotion/renderer';
import {wordTime} from '../src/runtime/script';
import {segmentAt} from '../src/runtime/timeline';
import {prepare} from './bundle';

const run = promisify(execFile);
const MAX_TILES = 12;
const FONT = '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf';

const [project, ...rest] = process.argv.slice(2);
const opt = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};
const list = (name: string) => (opt(name) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
if (!project) {
  console.error('Usage: preview.ts <project dir> [--frames 30,90] [--cues l3:cache] [--segments s1|all] [--tile 640] [--out file]');
  process.exit(1);
}

const {dir, timeline, timing, serveUrl, browser, composition, segments} = await prepare(project);
const fps = timeline.fps;
const last = composition.durationInFrames - 1;
const clamp = (f: number) => Math.max(0, Math.min(last, Math.round(f)));
type Tile = {frame: number; label: string};
const tiles: Tile[] = [];
const errors: string[] = [];

for (const f of list('frames')) {
  const n = Number(f);
  if (Number.isFinite(n)) tiles.push({frame: clamp(n), label: `frame ${clamp(n)}`});
  else errors.push(`"${f}" isn't a frame number.`);
}
for (const cue of list('cues')) {
  const [lineId, word] = cue.split(':');
  if (!timing) {
    errors.push(`Cue ${cue}: there is no script.`);
    continue;
  }
  try {
    const t = wordTime(timing, lineId, word === undefined ? undefined : /^\d+$/.test(word) ? Number(word) : word);
    const frame = clamp(t * fps + 2);
    tiles.push({frame, label: `${lineId}${word ? ` "${word}"` : ''} at frame ${frame}`});
  } catch (e) {
    errors.push(`Cue ${cue}: ${(e as Error).message}`);
  }
}
const segmentIds = list('segments');
for (const id of segmentIds[0] === 'all' ? segments.map((s) => s.id) : segmentIds) {
  const s = segments.find((x) => x.id === id);
  if (!s) {
    errors.push(`There is no segment "${id}" (segments: ${segments.map((x) => x.id).join(', ')}).`);
    continue;
  }
  const end = s.from + s.durationInFrames - 1;
  for (const [name, f] of [['start', s.from + Math.min(8, s.durationInFrames / 4)], ['middle', s.from + s.durationInFrames / 2], ['end', end - 4]] as const) {
    tiles.push({frame: clamp(f), label: `${s.id} ${name} (frame ${clamp(f)})`});
  }
}
if (!tiles.length && !errors.length) for (const s of segments) tiles.push({frame: clamp(s.from + s.durationInFrames / 2), label: `${s.id} middle (frame ${clamp(s.from + s.durationInFrames / 2)})`});
if (tiles.length > MAX_TILES) {
  errors.push(`Asked for ${tiles.length} frames; showing the first ${MAX_TILES}. Ask for fewer at a time.`);
  tiles.length = MAX_TILES;
}

const work = path.join(dir, '.render', 'preview');
await fs.rm(work, {recursive: true, force: true});
await fs.mkdir(work, {recursive: true});
const rendered: (Tile & {file: string; segment?: string})[] = [];
for (const [i, tile] of tiles.entries()) {
  const file = path.join(work, `${i + 1}.jpeg`);
  try {
    await renderStill({composition, serveUrl, frame: tile.frame, output: file, imageFormat: 'jpeg', jpegQuality: 92, scale: 0.5, puppeteerInstance: browser, overwrite: true});
    rendered.push({...tile, file, segment: segments[segmentAt(segments, tile.frame)]?.id});
  } catch (e) {
    errors.push(`Frame ${tile.frame} failed to render: ${(e as Error).message.split('\n')[0]}`);
  }
}
await browser.close({silent: true});

// A lossless sheet of full tiles; image_for_model (the tool's next step) does all the downscaling.
const out = path.resolve(dir, opt('out') ?? '.render/preview.png');
if (rendered.length) {
  // A grid of equal tiles, each numbered in its corner (the legend below says what each number is).
  const tileWidth = Number(opt('tile')) || 960;
  const tileHeight = Math.round((tileWidth * timeline.height) / timeline.width / 2) * 2;
  const cols = rendered.length <= 2 ? rendered.length : rendered.length <= 4 ? 2 : 3;
  const label = await fs.access(FONT).then(() => true, () => false);
  const chains = rendered.map((r, i) => {
    const text = label ? `,drawtext=fontfile=${FONT}:text=${i + 1}:x=14:y=12:fontsize=${Math.round(tileHeight / 9)}:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=10` : '';
    return `[${i}:v]scale=${tileWidth}:${tileHeight}${text}[t${i}]`;
  });
  const layout = rendered.map((_, i) => `${(i % cols) * tileWidth}_${Math.floor(i / cols) * tileHeight}`).join('|');
  const graph =
    rendered.length === 1
      ? `${chains[0].replace('[t0]', '')}`
      : `${chains.join(';')};${rendered.map((_, i) => `[t${i}]`).join('')}xstack=inputs=${rendered.length}:layout=${layout}:fill=black`;
  await run('ffmpeg', ['-v', 'error', '-y', ...rendered.flatMap((r) => ['-i', r.file]), '-filter_complex', graph, '-frames:v', '1', out]);
}

console.log(
  JSON.stringify(
    {
      image: rendered.length ? path.relative(dir, out) : null,
      fps,
      totalFrames: composition.durationInFrames,
      tiles: rendered.map((r, i) => ({tile: i + 1, frame: r.frame, segment: r.segment, shows: r.label})),
      errors,
    },
    null,
    2,
  ),
);
