// The studio runtime: runs inside the session's Modal sandbox and serves ONE project (the session's
// directory on the shared volume) over a public tunnel. The web app talks to it directly for the
// project's files, uploads, and renders, and embeds its player page, which compiles the agent's
// scenes with Vite. The agent itself runs elsewhere (Temporal worker); nothing here talks to it.
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import express from 'express';
import multer from 'multer';
import {createServer as createVite} from 'vite';
import {alignTake, resumeAlignments} from './align';
import {PROJECT, ROOT, addTake, broadcast, editComments, editTakes, ensureProject, loadState, newId, subscribe, watchProject} from './store';
import type {Comment, LineMark, Take, Timeline} from '../src/runtime/types';
import {PIP_MAX, PIP_MIN} from '../src/runtime/timeline';

const run = promisify(execFile);
const app = express();

// The web app runs on another origin (and the project is nothing secret), so allow any.
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return void res.sendStatus(204);
  next();
});
app.use(express.json({limit: '2mb'}));

const route =
  (handler: (req: express.Request, res: express.Response) => Promise<unknown>) => (req: express.Request, res: express.Response) =>
    handler(req, res).catch((error: Error) => res.status(400).json({error: error.message}));

app.get('/health', (_req, res) => res.json({ok: true, project: PROJECT}));
app.get('/api/project', route(async (_req, res) => res.json(await loadState())));

type RenderEvent = {progress?: number; done?: string; error?: string};
let renderProgress: number | undefined;
const renderListeners = new Set<(e: RenderEvent) => void>();
const emitRender = (e: RenderEvent) => renderListeners.forEach((l) => l(e));

app.get(
  '/api/project/events',
  route(async (req, res) => {
    const state = await loadState();
    res.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive'});
    const send = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    send('state', state);
    if (renderProgress !== undefined) send('render', {progress: renderProgress});
    const unsubscribe = subscribe((s) => send('state', s));
    const onRender = (r: RenderEvent) => send('render', r);
    renderListeners.add(onRender);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => {
      unsubscribe();
      renderListeners.delete(onRender);
      clearInterval(ping);
    });
  }),
);

app.post(
  '/api/project/comments',
  route(async (req, res) => {
    const comment: Comment = {id: newId('c'), target: req.body.target, text: String(req.body.text), resolved: false, createdAt: new Date().toISOString()};
    await editComments((all) => [...all, comment]);
    res.json(comment);
  }),
);
app.patch(
  '/api/project/comments/:cid',
  route(async (req, res) => {
    const {resolved, text} = req.body as Partial<Comment>;
    await editComments((all) =>
      all.map((c) => (c.id === req.params.cid ? {...c, ...(resolved !== undefined && {resolved}), ...(text !== undefined && {text})} : c)),
    );
    res.json({ok: true});
  }),
);
app.delete(
  '/api/project/comments/:cid',
  route(async (req, res) => {
    await editComments((all) => all.filter((c) => c.id !== req.params.cid));
    res.json({ok: true});
  }),
);

// The user resizes a segment's camera thumbnail by dragging it in the player.
app.patch(
  '/api/project/segments/:sid',
  route(async (req, res) => {
    const file = path.join(PROJECT, 'timeline.json');
    const timeline = JSON.parse(await fs.readFile(file, 'utf8')) as Timeline;
    const segment = timeline.segments.find((s) => s.id === req.params.sid);
    if (!segment) throw new Error(`No segment ${req.params.sid}`);
    const size = Number(req.body.pipSize);
    if (!(size >= PIP_MIN && size <= PIP_MAX)) throw new Error(`pipSize must be between ${PIP_MIN} and ${PIP_MAX}.`);
    segment.pipSize = Math.round(size * 1000) / 1000;
    await fs.writeFile(file, JSON.stringify(timeline, null, 2) + '\n');
    res.json(segment);
  }),
);

// Browser recordings arrive as variable-frame-rate WebM, which seeks badly. Re-encode everything to
// constant 30 fps MP4 (video) or AAC (voice) so the player and renderer can cut anywhere.
const upload = multer({dest: os.tmpdir(), limits: {fileSize: 4 * 1024 ** 3}});
app.post(
  '/api/project/takes',
  upload.single('file'),
  route(async (req, res) => {
    if (!req.file) throw new Error('No file uploaded.');
    const body = req.body as Record<string, string | undefined>;
    const kind: Take['kind'] = body.kind === 'voice' ? 'voice' : body.kind === 'screen' ? 'screen' : 'camera';
    const takeId = newId('take');
    const file = `${takeId}.${kind === 'voice' ? 'm4a' : 'mp4'}`;
    const output = path.join(PROJECT, 'media', file);
    // Teleprompter takes start recording during the countdown; cut it so time 0 is the script time in scriptStartSec.
    const trim = Math.max(0, Number(body.trimStartSec) || 0);
    const video = ['-vf', "scale='min(1920,iw)':-2", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-r', '30', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'];
    const args = ['-y', '-i', req.file.path, ...(trim ? ['-ss', trim.toFixed(3)] : []), ...(kind === 'voice' ? ['-vn'] : video), '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', output];
    try {
      await run('ffmpeg', args, {maxBuffer: 1 << 26});
    } finally {
      await fs.rm(req.file.path, {force: true});
    }
    const {stdout} = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', output]);
    const probe = JSON.parse(stdout) as {format: {duration: string}; streams: {codec_type: string; width?: number; height?: number}[]};
    const videoStream = probe.streams.find((st) => st.codec_type === 'video');
    const num = (v: string | undefined) => (v === undefined || v === '' || isNaN(Number(v)) ? undefined : Math.round(Number(v) * 1000) / 1000);
    const take: Take = {
      id: takeId,
      kind,
      file,
      durationSec: Math.round(Number(probe.format.duration) * 100) / 100,
      source: body.source === 'upload' ? 'upload' : 'recording',
      hasAudio: probe.streams.some((st) => st.codec_type === 'audio'),
      ...(videoStream && {width: videoStream.width, height: videoStream.height}),
      ...(body.panelId && {panelId: body.panelId}),
      ...(body.label && {label: body.label}),
      ...(body.note && {note: body.note}),
      ...(num(body.scriptStartSec) !== undefined && {scriptStartSec: num(body.scriptStartSec)}),
      ...(num(body.scriptEndSec) !== undefined && {scriptEndSec: num(body.scriptEndSec)}),
      ...(body.panelIds && {panelIds: JSON.parse(body.panelIds) as string[]}),
      ...(body.syncGroup && {syncGroup: body.syncGroup}),
      ...(parseLineMarks(body.lineMarks) && {lineMarks: parseLineMarks(body.lineMarks)}),
      createdAt: new Date().toISOString(),
    };
    // Teleprompter speaker takes are transcribed in the background so the script's timing follows them.
    const prompter = kind !== 'screen' && take.scriptStartSec !== undefined;
    if (prompter) take.alignment = {status: 'running'};
    await addTake(take);
    if (prompter) alignTake(take.id);
    res.json(take);
  }),
);

/** A self-paced take's line marks, if the form sent valid ones. */
function parseLineMarks(raw: string | undefined): LineMark[] | undefined {
  if (!raw) return undefined;
  try {
    const marks = (JSON.parse(raw) as unknown[]).filter(
      (m): m is LineMark => typeof (m as LineMark)?.id === 'string' && Number.isFinite((m as LineMark)?.at),
    );
    return marks.length ? marks.map((m) => ({id: m.id, at: Math.round(m.at * 1000) / 1000})) : undefined;
  } catch {
    return undefined;
  }
}

app.patch(
  '/api/project/takes/:tid',
  route(async (req, res) => {
    const {label, note} = req.body as Partial<Take>;
    await editTakes((all) => all.map((t) => (t.id === req.params.tid ? {...t, ...(label !== undefined && {label}), ...(note !== undefined && {note})} : t)));
    res.json({ok: true});
  }),
);

// Deleting a take removes its file too; the user confirms in the app.
app.delete(
  '/api/project/takes/:tid',
  route(async (req, res) => {
    let removed: Take | undefined;
    await editTakes((all) => {
      removed = all.find((t) => t.id === req.params.tid);
      return all.filter((t) => t !== removed);
    });
    if (removed) await fs.rm(path.join(PROJECT, 'media', removed.file), {force: true});
    res.json({ok: true});
  }),
);

app.post(
  '/api/project/render',
  route(async (_req, res) => {
    if (renderProgress !== undefined) throw new Error('A render is already running.');
    renderProgress = 0;
    emitRender({progress: 0});
    const child = spawn(path.join(ROOT, 'node_modules', '.bin', 'tsx'), [path.join(ROOT, 'scripts', 'render.ts'), PROJECT], {cwd: ROOT});
    let log = '';
    const onData = (chunk: Buffer) => {
      log = (log + chunk).slice(-4000);
      for (const line of String(chunk).split('\n')) {
        const m = /^progress ([\d.]+)/.exec(line);
        if (m) {
          renderProgress = Number(m[1]);
          emitRender({progress: renderProgress});
        }
        const done = /^done (\S+)/.exec(line);
        if (done) emitRender({done: done[1]});
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('close', (code) => {
      renderProgress = undefined;
      if (code !== 0) emitRender({error: log.trim().split('\n').slice(-6).join('\n')});
      broadcast();
    });
    res.status(202).json({ok: true});
  }),
);

// Storyboard frames, recordings, and renders.
app.use('/files', express.static(PROJECT, {dotfiles: 'deny'}));

await ensureProject();

// Vite serves the player page and hot-reloads scenes as the agent writes them, over the same port.
const server = http.createServer(app);
const vite = await createVite({
  root: ROOT,
  server: {middlewareMode: true, hmr: {server, overlay: false}, fs: {allow: [ROOT, PROJECT]}},
  appType: 'spa',
});
app.use(vite.middlewares);

// Vite does not watch the project. When the agent edits a scene, drop Vite's cached transform so the
// player's next import (with a new ?t= from the scene's mtime) gets the new code, without a reload.
watchProject((file) => {
  if (!/\.(tsx?|jsx?)$/.test(file)) return;
  for (const mod of vite.moduleGraph.getModulesByFile(file) ?? []) vite.moduleGraph.invalidateModule(mod);
});

const port = Number(process.env.PORT || 8000);
server.listen(port, () => {
  console.log(`Studio runtime on http://localhost:${port} serving ${PROJECT}`);
  void resumeAlignments();
});
