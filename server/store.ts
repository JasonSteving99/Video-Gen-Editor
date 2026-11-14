import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {watch} from 'chokidar';
import type {ChatEntry, Comment, ProjectMeta, ProjectState, Script, Storyboard, Take, Timeline} from '../src/runtime/types';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const PROJECTS = path.join(ROOT, 'projects');

export function projectDir(id: string): string {
  if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`Bad project id: ${id}`);
  return path.join(PROJECTS, id);
}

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
    problems?.push(`${path.basename(path.dirname(file))}/${path.basename(file)}: ${(error as Error).message}`);
    return fallback;
  }
}

const writeJson = (file: string, value: unknown) => fs.writeFile(file, JSON.stringify(value, null, 2) + '\n');

export const running = new Set<string>();

export async function loadState(id: string): Promise<ProjectState> {
  const dir = projectDir(id);
  const problems: string[] = [];
  const meta = await readJson<ProjectMeta | null>(path.join(dir, 'meta.json'), null);
  if (!meta) throw new Error(`No project ${id}`);
  const chatText = await fs.readFile(path.join(dir, 'chat.jsonl'), 'utf8').catch(() => '');
  const renders = await fs.readdir(path.join(dir, 'renders')).catch(() => [] as string[]);
  const sceneFiles = (await fs.readdir(path.join(dir, 'scenes')).catch(() => [] as string[])).filter((f) => /\.(tsx|jsx)$/.test(f));
  const scenes = await Promise.all(
    sceneFiles.map(async (file) => ({name: file.replace(/\.\w+$/, ''), file, mtime: (await fs.stat(path.join(dir, 'scenes', file))).mtimeMs})),
  );
  return {
    meta,
    storyboard: await readJson<Storyboard | null>(path.join(dir, 'storyboard.json'), null, problems),
    timeline: await readJson<Timeline | null>(path.join(dir, 'timeline.json'), null, problems),
    script: await readJson<Script | null>(path.join(dir, 'script.json'), null, problems),
    takes: await readJson<Take[]>(path.join(dir, 'media', 'takes.json'), [], problems),
    comments: await readJson<Comment[]>(path.join(dir, 'comments.json'), [], problems),
    chat: chatText
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ChatEntry),
    scenes,
    renders: renders.filter((f) => f.endsWith('.mp4')).sort().reverse(),
    problems,
    running: running.has(id),
  };
}

export async function listProjects(): Promise<ProjectMeta[]> {
  const ids = await fs.readdir(PROJECTS).catch(() => [] as string[]);
  const metas = await Promise.all(ids.map((id) => readJson<ProjectMeta | null>(path.join(PROJECTS, id, 'meta.json'), null)));
  return metas.filter((m): m is ProjectMeta => !!m).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function createProject(name: string): Promise<ProjectMeta> {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'video';
  const id = `${slug}-${crypto.randomBytes(2).toString('hex')}`;
  const dir = projectDir(id);
  for (const sub of ['storyboard', 'scenes', 'media', 'renders']) await fs.mkdir(path.join(dir, sub), {recursive: true});
  const meta: ProjectMeta = {id, name, createdAt: new Date().toISOString(), phase: 'storyboard'};
  await writeJson(path.join(dir, 'meta.json'), meta);
  await writeJson(path.join(dir, 'comments.json'), []);
  await writeJson(path.join(dir, 'media', 'takes.json'), []);
  await fs.writeFile(path.join(dir, 'chat.jsonl'), '');
  return meta;
}

export async function updateMeta(id: string, patch: Partial<ProjectMeta>): Promise<ProjectMeta> {
  const file = path.join(projectDir(id), 'meta.json');
  const meta = {...(await readJson<ProjectMeta>(file, null as never)), ...patch};
  await writeJson(file, meta);
  return meta;
}

export async function appendChat(id: string, role: ChatEntry['role'], text: string): Promise<void> {
  const entry: ChatEntry = {id: newId('m'), role, text, createdAt: new Date().toISOString()};
  await fs.appendFile(path.join(projectDir(id), 'chat.jsonl'), JSON.stringify(entry) + '\n');
}

/** Read-modify-write for comments.json, which the agent also edits to resolve comments. */
export async function editComments(id: string, change: (comments: Comment[]) => Comment[]): Promise<void> {
  const file = path.join(projectDir(id), 'comments.json');
  await writeJson(file, change(await readJson<Comment[]>(file, [])));
}

// Edits to takes.json run one at a time, so takes uploaded together (screen + camera) are both kept.
const takeQueue = new Map<string, Promise<unknown>>();
export function editTakes(id: string, change: (takes: Take[]) => Take[]): Promise<void> {
  const file = path.join(projectDir(id), 'media', 'takes.json');
  const next = (takeQueue.get(id) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => writeJson(file, change(await readJson<Take[]>(file, []))));
  takeQueue.set(id, next);
  return next;
}

export const addTake = (id: string, take: Take) => editTakes(id, (all) => [...all, take]);

// Live updates: every file change in a project pushes its full state to open browsers.
type Listener = (state: ProjectState) => void;
const listeners = new Map<string, Set<Listener>>();
const pending = new Map<string, NodeJS.Timeout>();

export function subscribe(id: string, listener: Listener): () => void {
  if (!listeners.has(id)) listeners.set(id, new Set());
  listeners.get(id)!.add(listener);
  return () => listeners.get(id)!.delete(listener);
}

export function broadcast(id: string): void {
  clearTimeout(pending.get(id));
  pending.set(
    id,
    setTimeout(async () => {
      const set = listeners.get(id);
      if (!set?.size) return;
      const state = await loadState(id).catch(() => null);
      if (state) for (const l of set) l(state);
    }, 120),
  );
}

export function watchProjects(onChange: (file: string) => void): void {
  watch(PROJECTS, {
    ignoreInitial: true,
    ignored: (p) => /[\\/](\.render|node_modules)([\\/]|$)/.test(p),
  }).on('all', (_event, file) => {
    onChange(file);
    const id = path.relative(PROJECTS, file).split(path.sep)[0];
    if (id && /^[a-z0-9-]+$/.test(id)) broadcast(id);
  });
}
