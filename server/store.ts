import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {watch} from 'chokidar';
import {syncPanels} from '../src/runtime/script';
import type {Comment, ProjectState, Script, Storyboard, Take, Timeline} from '../src/runtime/types';

// The studio runtime serves ONE project: the agent session's directory on the shared volume.
export const ROOT = path.resolve(import.meta.dirname, '..');
export const PROJECT = path.resolve(process.env.STUDIO_PROJECT_DIR ?? path.join(ROOT, 'projects', 'local'));

export const newId = (prefix: string) => `${prefix}-${crypto.randomBytes(4).toString('hex')}`;

async function readJson<T>(file: string, fallback: T, problems?: string[]): Promise<T> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    return fallback;
  }
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    problems?.push(`${path.relative(PROJECT, file)}: ${(error as Error).message}`);
    return fallback;
  }
}

const writeJson = (file: string, value: unknown) => fs.writeFile(file, JSON.stringify(value, null, 2) + '\n');

export async function ensureProject(): Promise<void> {
  for (const sub of ['storyboard', 'scenes', 'media', 'renders']) await fs.mkdir(path.join(PROJECT, sub), {recursive: true});
  for (const [file, empty] of [['comments.json', '[]'], ['media/takes.json', '[]']]) {
    await fs.writeFile(path.join(PROJECT, file), empty + '\n', {flag: 'wx'}).catch(() => {});
  }
}

export async function loadState(): Promise<ProjectState> {
  const dir = PROJECT;
  const problems: string[] = [];
  const renders = await fs.readdir(path.join(dir, 'renders')).catch(() => [] as string[]);
  const sceneFiles = (await fs.readdir(path.join(dir, 'scenes')).catch(() => [] as string[])).filter((f) => /^[^.].*\.(tsx|jsx)$/.test(f));
  const scenes = await Promise.all(
    sceneFiles.map(async (file) => ({name: file.replace(/\.\w+$/, ''), file, mtime: (await fs.stat(path.join(dir, 'scenes', file))).mtimeMs})),
  );
  const storyboard = await readJson<Storyboard | null>(path.join(dir, 'storyboard.json'), null, problems);
  const script = await readJson<Script | null>(path.join(dir, 'script.json'), null, problems);
  const takes = await readJson<Take[]>(path.join(dir, 'media', 'takes.json'), [], problems);
  return {
    // Scripted panels' narration and durations come from the script, not from storyboard.json.
    storyboard: storyboard?.panels ? syncPanels(storyboard, script, takes) : storyboard,
    timeline: await readJson<Timeline | null>(path.join(dir, 'timeline.json'), null, problems),
    script,
    takes,
    comments: await readJson<Comment[]>(path.join(dir, 'comments.json'), [], problems),
    scenes,
    renders: renders.filter((f) => f.endsWith('.mp4')).sort().reverse(),
    problems,
  };
}

/** Read-modify-write for comments.json, which the agent also edits to resolve comments. */
export async function editComments(change: (comments: Comment[]) => Comment[]): Promise<void> {
  const file = path.join(PROJECT, 'comments.json');
  await writeJson(file, change(await readJson<Comment[]>(file, [])));
}

// Edits to takes.json run one at a time, so takes uploaded together (screen + camera) are both kept.
let takeQueue: Promise<unknown> = Promise.resolve();
export function editTakes(change: (takes: Take[]) => Take[]): Promise<void> {
  const file = path.join(PROJECT, 'media', 'takes.json');
  const next = takeQueue.catch(() => {}).then(async () => writeJson(file, change(await readJson<Take[]>(file, []))));
  takeQueue = next;
  return next;
}

export const addTake = (take: Take) => editTakes((all) => [...all, take]);

// Live updates: every file change in the project pushes its full state to open browsers.
type Listener = (state: ProjectState) => void;
const listeners = new Set<Listener>();
let pending: NodeJS.Timeout | undefined;

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function broadcast(): void {
  clearTimeout(pending);
  pending = setTimeout(async () => {
    if (!listeners.size) return;
    const state = await loadState().catch(() => null);
    if (state) for (const l of listeners) l(state);
  }, 120);
}

export function watchProject(onChange: (file: string) => void): void {
  watch(PROJECT, {
    ignoreInitial: true,
    // repo/ is an attached codebase (agent/src/studio_agent/repo.py): reference material, possibly huge.
    ignored: (p) => /^repo([\\/]|$)/.test(path.relative(PROJECT, p)) || /[\\/](\.render|\.pydantic-ai-harness|node_modules)([\\/]|$)/.test(p),
    // The volume is a network filesystem; polling sees writes made through other mounts too.
    usePolling: process.env.STUDIO_WATCH_POLL === '1',
    interval: 500,
  }).on('all', (_event, file) => {
    onChange(file);
    broadcast();
  });
}
