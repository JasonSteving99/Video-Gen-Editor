// Usage: tsx scripts/still.ts <project dir> <frame> [<frame> ...]
// Renders frames of the project's timeline to <project>/.render/frame-<n>.png.
import path from 'node:path';
import {renderStill} from '@remotion/renderer';
import {prepare} from './bundle';

const [project, ...frameArgs] = process.argv.slice(2);
if (!project || frameArgs.length === 0) {
  console.error('Usage: still.ts <project dir> <frame> [<frame> ...]');
  process.exit(1);
}

const {dir, serveUrl, browser, composition, segments} = await prepare(project);
console.log(`Timeline: ${composition.durationInFrames} frames at ${composition.fps} fps (${(composition.durationInFrames / composition.fps).toFixed(1)}s)`);
for (const s of segments) console.log(`  ${s.id}: frames ${s.from}-${s.from + s.durationInFrames - 1} ${s.layout}${s.scene ? ` ${s.scene}` : ''}`);

let failed = false;
for (const arg of frameArgs) {
  const frame = Math.min(Number(arg), composition.durationInFrames - 1);
  const output = path.join(dir, '.render', `frame-${frame}.png`);
  try {
    await renderStill({composition, serveUrl, frame, output, puppeteerInstance: browser, overwrite: true});
    console.log(`Wrote ${path.relative(process.cwd(), output) || output}`);
  } catch (error) {
    failed = true;
    console.error(`Frame ${frame} failed: ${(error as Error).message}`);
  }
}
await browser.close({silent: true});
process.exit(failed ? 1 : 0);
