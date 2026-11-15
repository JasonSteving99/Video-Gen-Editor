// Bundles one project into a Remotion site that renders its timeline, for stills and final renders.
import fs from 'node:fs/promises';
import path from 'node:path';
import {bundle, type WebpackOverrideFn} from '@remotion/bundler';
import {ensureBrowser, openBrowser, selectComposition} from '@remotion/renderer';
import {placeSegments, syncToScript} from '../src/runtime/timeline';
import {timeScript} from '../src/runtime/script';
import type {Script, Take, Timeline} from '../src/runtime/types';

const ROOT = path.resolve(import.meta.dirname, '..');

export async function prepare(projectArg: string) {
  const dir = path.resolve(projectArg);
  // Remotion keeps its Chrome next to the nearest package.json above the working directory; run from the
  // studio so a project stored elsewhere (e.g. on a Modal volume) uses the studio's copy instead of downloading its own.
  process.chdir(ROOT);
  const timelineText = await fs.readFile(path.join(dir, 'timeline.json'), 'utf8').catch(() => {
    throw new Error('timeline.json does not exist yet.');
  });
  const timeline = JSON.parse(timelineText) as Timeline;
  const takes = await fs.readFile(path.join(dir, 'media', 'takes.json'), 'utf8').catch(() => '[]');
  const scriptText = (await fs.readFile(path.join(dir, 'script.json'), 'utf8').catch(() => 'null')).trim();
  const timing = JSON.parse(scriptText) ? timeScript(JSON.parse(scriptText) as Script, JSON.parse(takes) as Take[]) : null;
  // Scene files, skipping hidden ones (such as macOS ._ metadata files).
  const scenes = (await fs.readdir(path.join(dir, 'scenes')).catch(() => [] as string[])).filter((f) => /^[^.].*\.(tsx|jsx)$/.test(f));

  const runtime = (file: string) => JSON.stringify(path.join(ROOT, 'src', 'runtime', file));
  const entry = `import React from 'react';
import {registerRoot, Composition, staticFile, getInputProps} from 'remotion';
import {VideoComposition} from ${runtime('VideoComposition')};
import {LayoutProbe} from ${runtime('layoutProbe')};
import {syncToScript, totalFrames} from ${runtime('timeline')};
import {timeScript} from ${runtime('script')};
${scenes.map((f, i) => `import S${i} from ${JSON.stringify(`../scenes/${f.replace(/\.\w+$/, '')}`)};`).join('\n')}

const script = ${scriptText};
const takes = ${takes.trim()};
const timing = script ? timeScript(script, takes) : null;
const timeline = syncToScript(${timelineText.trim()}, timing);
const scenes = {${scenes.map((f, i) => `${JSON.stringify(f.replace(/\.\w+$/, ''))}: S${i}`).join(', ')}};
// The layout check (scripts/layout.ts) renders with {layoutProbe: true} to measure each frame's DOM.
const probe = Boolean((getInputProps() as {layoutProbe?: boolean}).layoutProbe);
const Main = () => (
  <>
    <VideoComposition timeline={timeline} takes={takes} scenes={scenes} mediaUrl={(f) => staticFile(f)} timing={timing} />
    {probe ? <LayoutProbe /> : null}
  </>
);

registerRoot(() => (
  <Composition id="main" component={Main} durationInFrames={totalFrames(timeline)} fps={timeline.fps} width={timeline.width} height={timeline.height} />
));
`;
  await fs.mkdir(path.join(dir, '.render'), {recursive: true});
  const entryPoint = path.join(dir, '.render', 'entry.tsx');
  await fs.writeFile(entryPoint, entry);

  // Projects can live outside the studio (e.g. on a Modal volume), where walking up from a scene
  // never reaches the studio's node_modules; resolve packages from there as well.
  // `?raw` imports (a repo file for a CodePanel) load as plain text, untouched by the other loaders, as in
  // the player (Vite).
  const webpackOverride: WebpackOverrideFn = (config) => ({
    ...config,
    resolve: {...config.resolve, modules: [...(config.resolve?.modules ?? ['node_modules']), path.join(ROOT, 'node_modules')]},
    module: {
      ...config.module,
      rules: [
        ...(config.module?.rules ?? []).map((rule) => (rule && typeof rule === 'object' ? {...rule, resourceQuery: {not: [/raw/]}} : rule)),
        {resourceQuery: /raw/, type: 'asset/source'},
      ],
    },
  });
  const [serveUrl] = await Promise.all([bundle({entryPoint, publicDir: path.join(dir, 'media'), webpackOverride}), ensureBrowser()]);
  const browser = await openBrowser('chrome');
  const composition = await selectComposition({serveUrl, id: 'main', puppeteerInstance: browser});
  const synced = syncToScript(timeline, timing);
  return {dir, timeline: synced, timing, serveUrl, browser, composition, segments: placeSegments(synced)};
}
