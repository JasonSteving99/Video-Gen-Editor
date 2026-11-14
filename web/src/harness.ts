import {HttpTransport} from '@temporalio/agent-harness-react';
import type {StoryboardDirector, StudioState} from './agent/StoryboardDirector';

/** The Temporal agent harness API (Vite proxies /api to it in development). */
export const transport = new HttpTransport({baseUrl: '/api/'});

export type ModelId = StudioState['model'];
export type Director = StoryboardDirector;

export const MODELS: {id: ModelId; label: string; note: string}[] = [
  {id: 'openai:gpt-6.1-sol', label: 'GPT-6.1 Sol', note: 'Near Astra quality, quicker and cheaper'},
  {id: 'openai:gpt-6-astra', label: 'GPT-6 Astra', note: 'The most capable, and the slowest'},
  {id: 'openai:gpt-6.1-terra', label: 'GPT-6.1 Terra', note: 'Fast drafts'},
  {id: 'anthropic:claude-opus-5-5', label: 'Claude Opus 5.5', note: 'Needs an Anthropic key on the worker'},
  {id: 'anthropic:claude-sonnet-5-5', label: 'Claude Sonnet 5.5', note: 'Needs an Anthropic key on the worker'},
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
