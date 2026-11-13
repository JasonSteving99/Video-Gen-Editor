import React, {useEffect, useRef, useState} from 'react';
import {api, describeTarget} from '../api';
import type {ProjectState} from '../runtime/types';

export const Chat: React.FC<{id: string; state: ProjectState}> = ({id, state}) => {
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const open = state.comments.filter((c) => !c.resolved);
  const fps = state.timeline?.fps ?? 30;
  const panelTitle = (pid: string) => state.storyboard?.panels.find((p) => p.id === pid)?.title;

  useEffect(() => {
    list.current?.scrollTo({top: list.current.scrollHeight, behavior: 'smooth'});
  }, [state.chat.length, state.running]);

  const send = async (message: string) => {
    if (!message.trim() || state.running) return;
    setError('');
    try {
      await api(`/api/projects/${id}/chat`, {body: {text: message}});
      setText('');
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const sendComments = () =>
    send(
      `Please address my open comments:\n${open.map((c) => `- [${c.id}] ${describeTarget(c.target, fps, panelTitle)}: ${c.text}`).join('\n')}`,
    );

  return (
    <aside className="chat">
      <div className="chat-head">
        <div>Director</div>
        <div className={`status ${state.running ? 'busy' : ''}`}>{state.running ? 'Working…' : 'Ready'}</div>
      </div>
      <div className="chat-list" ref={list}>
        {state.chat.length === 0 && (
          <div className="chat-empty">
            <p>Describe the video you want to make: who it's for, how long, and how much of it is you on camera versus animation.</p>
            <p className="muted small">The agent drafts static storyboard panels first. Nothing gets animated until you approve them.</p>
          </div>
        )}
        {groupTools(state.chat).map((entry) =>
          entry.role === 'tool' ? (
            <details key={entry.id} className="msg tool">
              <summary>
                {entry.lines.length === 1 ? entry.lines[0] : `${entry.lines.length} steps · ${entry.lines[entry.lines.length - 1]}`}
              </summary>
              {entry.lines.map((l, i) => (
                <div key={i}>{l}</div>
              ))}
            </details>
          ) : (
            <div key={entry.id} className={`msg ${entry.role}`}>
              {entry.text}
            </div>
          ),
        )}
        {state.running && (
          <div className="msg assistant typing">
            <span />
            <span />
            <span />
          </div>
        )}
      </div>
      {open.length > 0 && (
        <button className="comments-cta" disabled={state.running} onClick={sendComments}>
          Send {open.length} open comment{open.length === 1 ? '' : 's'} to the agent
        </button>
      )}
      {error && <div className="banner error">{error}</div>}
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          void send(text);
        }}
      >
        <textarea
          value={text}
          placeholder={state.running ? 'The agent is working…' : 'Message the director'}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send(text);
            }
          }}
        />
        {state.running ? (
          <button type="button" onClick={() => api(`/api/projects/${id}/stop`, {body: {}})}>
            Stop
          </button>
        ) : (
          <button className="primary" disabled={!text.trim()}>
            Send
          </button>
        )}
      </form>
    </aside>
  );
};

type Grouped = {id: string; role: string; text: string; lines: string[]};

/** Collapses runs of tool steps into one expandable row. */
function groupTools(chat: ProjectState['chat']): Grouped[] {
  const out: Grouped[] = [];
  for (const e of chat) {
    const last = out[out.length - 1];
    if (e.role === 'tool' && last?.role === 'tool') last.lines.push(e.text);
    else out.push({...e, lines: [e.text]});
  }
  return out;
}
