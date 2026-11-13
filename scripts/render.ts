// Usage: tsx scripts/render.ts <project dir>
// Renders the timeline to <project>/renders/<timestamp>.mp4, printing "progress <0..1>" lines.
import path from 'node:path';
import fs from 'node:fs/promises';
import {renderMedia} from '@remotion/renderer';
import {prepare} from './bundle';

const project = process.argv[2];
if (!project) {
  console.error('Usage: render.ts <project dir>');
  process.exit(1);
}

const {dir, serveUrl, browser, composition} = await prepare(project);
const name = `${new Date().toISOString().replace(/[:.]/g, '-')}.mp4`;
const partial = path.join(dir, '.render', name);
let last = -1;
await renderMedia({
  composition,
  serveUrl,
  codec: 'h264',
  outputLocation: partial,
  puppeteerInstance: browser,
  onProgress: ({progress}) => {
    const rounded = Math.floor(progress * 100);
    if (rounded !== last) console.log(`progress ${(last = rounded) / 100}`);
  },
});
// Move it into renders/ only when finished, so the app never lists a half-written file.
await fs.rename(partial, path.join(dir, 'renders', name));
await browser.close({silent: true});
console.log(`done ${name}`);
