import {useEffect, useState} from 'react';
import type {CommentTarget, ProjectState} from '@studio/runtime/types';

// The session's studio runtime (in its Modal sandbox) serves the project's files, uploads, and
// renders at a public URL from the agent's state. The project page sets it before rendering views.
let base = '';
export const setStudioBase = (url: string) => {
  base = url.replace(/\/$/, '');
};

export async function api<T = unknown>(path: string, init?: {method?: string; body?: unknown}): Promise<T> {
  const isForm = init?.body instanceof FormData;
  const res = await fetch(base + path, {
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

export type Connection = 'connecting' | 'live' | 'down';

/** Live project files, pushed by the studio runtime whenever one changes. */
export function useProject(url: string | null) {
  const [state, setState] = useState<ProjectState | null>(null);
  const [version, setVersion] = useState(0);
  const [render, setRender] = useState<RenderStatus | null>(null);
  // The status belongs to the URL it was seen on, so a reconnect never shows a stale "live".
  const [status, setStatus] = useState<{url: string; connection: Connection} | null>(null);
  useEffect(() => {
    if (!url) return;
    const set = (connection: Connection) => setStatus({url, connection});
    const source = new EventSource(`${url.replace(/\/$/, '')}/api/project/events`);
    source.addEventListener('state', (e) => {
      setState(JSON.parse((e as MessageEvent).data));
      setVersion((v) => v + 1);
      set('live');
    });
    source.addEventListener('render', (e) => setRender(JSON.parse((e as MessageEvent).data)));
    // EventSource retries by itself; a sandbox that idled out stays down until it's woken.
    source.onerror = () => set(source.readyState === EventSource.CLOSED ? 'down' : 'connecting');
    return () => {
      source.close();
      setStatus(null);
    };
  }, [url]);
  const connection: Connection = url && status?.url === url ? status.connection : 'connecting';
  return {state, version, render, connection};
}

export const fileUrl = (file: string, version?: number) => `${base}/files/${file}${version ? `?v=${version}` : ''}`;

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
