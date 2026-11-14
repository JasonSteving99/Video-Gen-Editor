import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import express from 'express';
import multer from 'multer';
import {createServer as createVite} from 'vite';
import {EFFORT, MODEL, resumeInterruptedTurns, runAgent, stopAgent} from './agent';
import {alignTake, resumeAlignments} from './align';
import {
  PROJECTS,
  ROOT,
  addTake,
  editTakes,
  appendChat,
  broadcast,
  createProject,
  editComments,
  listProjects,
  loadState,
  newId,
  projectDir,
  running,
  subscribe,
  updateMeta,
  watchProjects,
} from './store';
import type {Comment, Phase, Take, Timeline} from '../src/runtime/types';
import {PIP_MAX, PIP_MIN} from '../src/runtime/timeline';

const run = promisify(execFile);
const app = express();
app.use(express.json({limit: '2mb'}));

const route =
  (handler: (req: express.Request, res: express.Response) => Promise<unknown>) => (req: express.Request, res: express.Response) =>
    handler(req, res).catch((error: Error) => res.status(400).json({error: error.message}));
const pid = (req: express.Request) => String(req.params.id);

app.get('/api/info', (_req, res) => res.json({model: MODEL, effort: EFFORT}));
app.get('/api/projects', route(async (_req, res) => res.json(await listProjects())));
app.post('/api/projects', route(async (req, res) => res.json(await createProject(String(req.body.name || 'Untitled video')))));
app.get('/api/projects/:id', route(async (req, res) => res.json(await loadState(pid(req)))));

const renderProgress = new Map<string, number>();

app.get(
  '/api/projects/:id/events',
  route(async (req, res) => {
    const id = pid(req);
    const state = await loadState(id);
    res.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive'});
    const send = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    send('state', state);
    if (renderProgress.has(id)) send('render', {progress: renderProgress.get(id)});
    const unsubscribe = subscribe(id, (s) => send('state', s));
    const unsubscribeRender = subscribeRender(id, (r) => send('render', r));
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => {
      unsubscribe();
      unsubscribeRender();
      clearInterval(ping);
    });
  }),
);

app.post(
  '/api/projects/:id/chat',
  route(async (req, res) => {
    const id = pid(req);
    const text = String(req.body.text ?? '').trim();
    if (!text) throw new Error('Empty message.');
    if (running.has(id)) throw new Error('The agent is still working. Wait for it to finish or press Stop.');
    await appendChat(id, 'user', text);
    void runAgent(id, text).catch((error: Error) => appendChat(id, 'error', error.message));
    res.status(202).json({ok: true});
  }),
);

app.post('/api/projects/:id/stop', route(async (req, res) => res.json((stopAgent(pid(req)), {ok: true}))));

app.post(
  '/api/projects/:id/phase',
  route(async (req, res) => {
    const id = pid(req);
    const phase: Phase = req.body.phase === 'video' ? 'video' : req.body.phase === 'script' ? 'script' : 'storyboard';
    const now = new Date().toISOString();
    const {meta} = await loadState(id);
    const order: Phase[] = ['storyboard', 'script', 'video'];
    const forward = order.indexOf(phase) > order.indexOf(meta.phase);
    await updateMeta(id, {phase, ...(forward && phase === 'script' && {storyboardApprovedAt: now}), ...(forward && phase === 'video' && {scriptApprovedAt: now})});
    const notes: Record<Phase, string> = {
      storyboard: 'Back to storyboarding.',
      script: forward ? 'Storyboard approved. Writing the script.' : 'Back to the script.',
      video: 'Script approved. Building the video.',
    };
    await appendChat(id, 'system', notes[phase]);
    res.json({ok: true});
  }),
);

app.post(
  '/api/projects/:id/comments',
  route(async (req, res) => {
    const comment: Comment = {id: newId('c'), target: req.body.target, text: String(req.body.text), resolved: false, createdAt: new Date().toISOString()};
    await editComments(pid(req), (all) => [...all, comment]);
    res.json(comment);
  }),
);
app.patch(
  '/api/projects/:id/comments/:cid',
  route(async (req, res) => {
    const {resolved, text} = req.body as Partial<Comment>;
    await editComments(pid(req), (all) =>
      all.map((c) => (c.id === req.params.cid ? {...c, ...(resolved !== undefined && {resolved}), ...(text !== undefined && {text})} : c)),
    );
    res.json({ok: true});
  }),
);
app.delete(
  '/api/projects/:id/comments/:cid',
  route(async (req, res) => {
    await editComments(pid(req), (all) => all.filter((c) => c.id !== req.params.cid));
    res.json({ok: true});
  }),
);

// The user resizes a segment's camera thumbnail by dragging it in the player.
app.patch(
  '/api/projects/:id/segments/:sid',
  route(async (req, res) => {
    const file = path.join(projectDir(pid(req)), 'timeline.json');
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
  '/api/projects/:id/takes',
  upload.single('file'),
  route(async (req, res) => {
    const id = pid(req);
    if (!req.file) throw new Error('No file uploaded.');
    const body = req.body as Record<string, string | undefined>;
    const kind: Take['kind'] = body.kind === 'voice' ? 'voice' : body.kind === 'screen' ? 'screen' : 'camera';
    const takeId = newId('take');
    const file = `${takeId}.${kind === 'voice' ? 'm4a' : 'mp4'}`;
    const output = path.join(projectDir(id), 'media', file);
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
      createdAt: new Date().toISOString(),
    };
    // Teleprompter speaker takes are transcribed in the background so the script's timing follows them.
    const prompter = kind !== 'screen' && take.scriptStartSec !== undefined;
    if (prompter) take.alignment = {status: 'running'};
    await addTake(id, take);
    if (prompter) alignTake(id, take.id);
    res.json(take);
  }),
);

app.patch(
  '/api/projects/:id/takes/:tid',
  route(async (req, res) => {
    const {label, note} = req.body as Partial<Take>;
    await editTakes(pid(req), (all) => all.map((t) => (t.id === req.params.tid ? {...t, ...(label !== undefined && {label}), ...(note !== undefined && {note})} : t)));
    res.json({ok: true});
  }),
);

// Deleting a take removes its file too; the user confirms in the app.
app.delete(
  '/api/projects/:id/takes/:tid',
  route(async (req, res) => {
    const id = pid(req);
    let removed: Take | undefined;
    await editTakes(id, (all) => {
      removed = all.find((t) => t.id === req.params.tid);
      return all.filter((t) => t !== removed);
    });
    if (removed) await fs.rm(path.join(projectDir(id), 'media', removed.file), {force: true});
    res.json({ok: true});
  }),
);

type RenderEvent = {progress?: number; done?: string; error?: string};
const renderListeners = new Map<string, Set<(e: RenderEvent) => void>>();
function subscribeRender(id: string, l: (e: RenderEvent) => void) {
  if (!renderListeners.has(id)) renderListeners.set(id, new Set());
  renderListeners.get(id)!.add(l);
  return () => renderListeners.get(id)!.delete(l);
}
const emitRender = (id: string, e: RenderEvent) => renderListeners.get(id)?.forEach((l) => l(e));

app.post(
  '/api/projects/:id/render',
  route(async (req, res) => {
    const id = pid(req);
    if (renderProgress.has(id)) throw new Error('A render is already running.');
    renderProgress.set(id, 0);
    emitRender(id, {progress: 0});
    const child = spawn(path.join(ROOT, 'node_modules', '.bin', 'tsx'), [path.join(ROOT, 'scripts', 'render.ts'), projectDir(id)], {cwd: ROOT});
    let log = '';
    const onData = (chunk: Buffer) => {
      log = (log + chunk).slice(-4000);
      for (const line of String(chunk).split('\n')) {
        const m = /^progress ([\d.]+)/.exec(line);
        if (m) {
          renderProgress.set(id, Number(m[1]));
          emitRender(id, {progress: Number(m[1])});
        }
        const done = /^done (\S+)/.exec(line);
        if (done) emitRender(id, {done: done[1]});
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('close', (code) => {
      renderProgress.delete(id);
      if (code !== 0) emitRender(id, {error: log.trim().split('\n').slice(-6).join('\n')});
      broadcast(id);
    });
    res.status(202).json({ok: true});
  }),
);

// Storyboard frames, recordings, and renders.
app.use('/files', express.static(PROJECTS, {dotfiles: 'deny'}));

await fs.mkdir(PROJECTS, {recursive: true});

// Vite serves the app and hot-reloads scenes as the agent writes them, over the same port.
const server = http.createServer(app);
const vite = await createVite({root: ROOT, server: {middlewareMode: true, hmr: {server, overlay: false}}, appType: 'spa'});
app.use(vite.middlewares);

// Vite does not watch projects/. When the agent edits a scene, drop Vite's cached transform so the
// browser's next import (with a new ?t= from the scene's mtime) gets the new code, without a reload.
watchProjects((file) => {
  if (!/\.(tsx?|jsx?)$/.test(file)) return;
  for (const mod of vite.moduleGraph.getModulesByFile(file) ?? []) vite.moduleGraph.invalidateModule(mod);
});

const port = Number(process.env.PORT || 5173);
server.listen(port, () => {
  console.log(`Storyboard Studio on http://localhost:${port} (agent: ${MODEL}, effort ${EFFORT})`);
  void resumeInterruptedTurns();
  void resumeAlignments();
});
