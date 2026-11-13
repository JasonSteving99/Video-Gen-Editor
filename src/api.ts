import {useEffect, useState} from 'react';
import type {CommentTarget, ProjectState, SceneComponent} from './runtime/types';

export async function api<T = unknown>(url: string, init?: {method?: string; body?: unknown}): Promise<T> {
  const isForm = init?.body instanceof FormData;
  const res = await fetch(url, {
    method: init?.method ?? (init?.body ? 'POST' : 'GET'),
    headers: init?.body && !isForm ? {'Content-Type': 'application/json'} : undefined,
    body: init?.body ? (isForm ? (init.body as FormData) : JSON.stringify(init.body)) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data as T;
}

export interface RenderStatus {
  progress?: number;
  done?: string;
  error?: string;
}

/** Live project state, pushed by the server whenever a file in the project changes. */
export function useProject(id: string) {
  const [state, setState] = useState<ProjectState | null>(null);
  const [version, setVersion] = useState(0);
  const [render, setRender] = useState<RenderStatus | null>(null);
  useEffect(() => {
    const source = new EventSource(`/api/projects/${id}/events`);
    source.addEventListener('state', (e) => {
      setState(JSON.parse((e as MessageEvent).data));
      setVersion((v) => v + 1);
    });
    source.addEventListener('render', (e) => setRender(JSON.parse((e as MessageEvent).data)));
    return () => source.close();
  }, [id]);
  return {state, version, render};
}

/** Imports the project's scene files, re-importing each one when it changes on disk. */
export function useScenes(id: string, files: ProjectState['scenes'] | undefined) {
  const [scenes, setScenes] = useState<Record<string, SceneComponent>>({});
  const [errors, setErrors] = useState<string[]>([]);
  const key = JSON.stringify(files ?? []);
  useEffect(() => {
    let live = true;
    Promise.all(
      (files ?? []).map(async (s) => {
        try {
          const mod = await import(/* @vite-ignore */ `/projects/${id}/scenes/${s.file}?t=${Math.round(s.mtime)}`);
          return {name: s.name, scene: mod.default as SceneComponent};
        } catch (error) {
          return {name: s.name, error: `${s.file}: ${(error as Error).message}`};
        }
      }),
    ).then((results) => {
      if (!live) return;
      const next: Record<string, SceneComponent> = {};
      for (const r of results) if (r.scene) next[r.name] = r.scene;
      setScenes(next);
      setErrors(results.flatMap((r) => (r.error ? [r.error] : [])));
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, key]);
  return {scenes, errors};
}

export const fileUrl = (id: string, file: string, version?: number) => `/files/${id}/${file}${version ? `?v=${version}` : ''}`;

export function formatTime(frame: number, fps: number): string {
  const s = frame / fps;
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}.${String(Math.floor((s % 1) * 100)).padStart(2, '0')}`;
}

export function describeTarget(target: CommentTarget, fps = 30, panelTitle?: (id: string) => string | undefined): string {
  switch (target.kind) {
    case 'panel':
      return `Panel: ${panelTitle?.(target.panelId) ?? target.panelId}`;
    case 'frame':
      return `Frame ${target.frame} (${formatTime(target.frame, fps)})`;
    case 'range':
      return `${formatTime(target.startFrame, fps)} – ${formatTime(target.endFrame, fps)}`;
    case 'line':
      return `Script line ${target.lineId}`;
    case 'general':
      return 'General';
  }
}
