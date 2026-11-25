import {HttpTransport} from '@temporalio/agent-kit-react';
import type {SessionSummary} from '@temporalio/agent-kit-client';
import type {StoryboardDirector, StudioState} from './agent/StoryboardDirector';

/** The Temporal agent harness API (Vite proxies /api to it in development). */
export const transport = new HttpTransport({baseUrl: '/api/'});

/**
 * Every session, across pages. temporal-agent-kit 0.13 pages `GET /api/sessions` as
 * `{sessions, next_page_token}`, but the newest client (agent-kit-client 0.6.1) still expects a bare
 * array from `transport.listSessions()`, so read it here; a bare array (older servers) works too.
 */
export async function listSessions(signal?: AbortSignal): Promise<SessionSummary[]> {
  const all: SessionSummary[] = [];
  let token: string | null = null;
  do {
    const query = new URLSearchParams({page_size: '100', ...(token ? {page_token: token} : {})});
    const response = await fetch(`/api/sessions?${query}`, {signal});
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = (await response.json()) as SessionSummary[] | {sessions: SessionSummary[]; next_page_token: string | null};
    if (Array.isArray(body)) return body;
    all.push(...body.sessions);
    token = body.next_page_token;
  } while (token);
  return all;
}

export type ModelId = StudioState['model'];
export type Director = StoryboardDirector;

export const MODELS: {id: ModelId; label: string; note: string}[] = [
  {id: 'openai:gpt-6.1-sol', label: 'GPT-6.1 Sol', note: 'Near Astra quality, quicker and cheaper'},
  {id: 'openai:gpt-6-astra', label: 'GPT-6 Astra', note: 'The most capable, and the slowest'},
  {id: 'openai:gpt-6.1-terra', label: 'GPT-6.1 Terra', note: 'Fast drafts'},
  {id: 'google:gemini-4-neon', label: 'Gemini 4 Neon', note: 'Needs a Google/Gemini key on the worker'},
  {id: 'scripted', label: 'Scripted test run', note: 'No model; runs a fixed set of steps'},
];
export const modelLabel = (id: string) => MODELS.find((m) => m.id === id)?.label ?? id;

/** Readable, unique session ids: the id also names the session's folder on the studio volume. */
export function newSessionId(title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'video';
  return `video-${slug}-${Math.random().toString(36).slice(2, 6)}`;
}

// Titles live in each session's state; remember them here too, so the home page can list them
// without opening every session. Browser storage can be unavailable, so this is best effort.
const TITLES = 'storyboard-studio:titles';
export function rememberTitle(sessionId: string, title: string) {
  try {
    const all = JSON.parse(localStorage.getItem(TITLES) ?? '{}') as Record<string, string>;
    localStorage.setItem(TITLES, JSON.stringify({...all, [sessionId]: title}));
  } catch {
    /* not remembered; the home page falls back to the id */
  }
}
export function titleFor(sessionId: string): string {
  try {
    const all = JSON.parse(localStorage.getItem(TITLES) ?? '{}') as Record<string, string>;
    if (all[sessionId]) return all[sessionId];
  } catch {
    /* fall through */
  }
  const slug = /^video-(.+)-[a-z0-9]{4}$/.exec(sessionId)?.[1];
  return slug ? slug.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()) : sessionId;
}
