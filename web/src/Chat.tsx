import React, {useEffect, useMemo, useRef, useState} from 'react';
import {ArrowUp, Check, ChevronDown, MessageSquare, X} from 'lucide-react';
import type {AgentSession} from '@temporalio/agent-harness-react';
import type {HarnessMessage, MessagePart, ToolPart} from '@temporalio/agent-harness-client';
import type {ProjectState} from '@studio/runtime/types';
import {describeTarget} from './api';
import {Markdown} from './Markdown';
import {modelLabel, type Director} from './harness';
import type {DirectorAt} from './director';

type Message = HarnessMessage<Director>;
type Steer = {key: string; text: string; status: 'enqueued' | 'claimed' | 'dropped'; toolId: string | null};

/** Slash commands the command bar offers. Type `/` to see them. */
type SlashCommand = {
  name: string;
  args: string;
  /** Shown in the menu and while the command is being typed. */
  description: string;
  /** What sending does with the text after the command. */
  send: (agent: AgentSession<Director>, args: string) => void;
};
const COMMANDS: SlashCommand[] = [
  {
    name: 'btw',
    args: '[question]',
    description: "Ask how it's going. Answered on the side from the director's work so far; it keeps working.",
    send: (agent, args) => void agent.sendMessage('btw', {text: args || 'What are you up to right now, and how is it going?'}),
  },
];

/** `/name ` typed in full at the start of the text: it becomes the command token. */
function typedCommand(text: string): {command: SlashCommand; rest: string} | null {
  const m = /^\/(\w+)\s([\s\S]*)$/.exec(text);
  const command = m && COMMANDS.find((c) => c.name === m[1].toLowerCase());
  return command ? {command, rest: m[2]} : null;
}

/** Commands matching a bare `/prefix` being typed (no space yet), for the menu. */
function matchingCommands(text: string): SlashCommand[] {
  const m = /^\/(\w*)$/.exec(text.trimStart());
  return m ? COMMANDS.filter((c) => c.name.startsWith(m[1].toLowerCase())) : [];
}

/** The conversation, in a panel floating over the canvas. */
export const Thread: React.FC<{agent: AgentSession<Director>; onClose: () => void}> = ({agent, onClose}) => {
  const messages = useMemo(() => [...agent.messages, ...agent.pending].filter((m) => m.handler !== 'wake'), [agent.messages, agent.pending]);
  const list = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);

  // Follow new output only while the reader is already at the end.
  useEffect(() => {
    const el = list.current;
    if (el && atEnd.current) el.scrollTo({top: el.scrollHeight});
  });

  // Messages sent mid-turn that steered it, shown inside the turn they steered.
  const steersByTurn = useMemo(() => {
    const byTurn = new Map<number, Steer[]>();
    for (const m of messages) {
      if (m.handler !== 'chat' || m.disposition !== 'joined' || m.turnNumber === null) continue;
      for (const s of m.steering) byTurn.set(m.turnNumber, [...(byTurn.get(m.turnNumber) ?? []), {key: s.steeringId, text: m.input.text, status: s.status, toolId: s.toolId}]);
    }
    return byTurn;
  }, [messages]);

  return (
    <aside className="float-panel thread" aria-label="Conversation with the director">
      <header className="float-head">
        <h2>Director</h2>
        <button className="icon" onClick={onClose} aria-label="Hide the conversation">
          <X size={16} />
        </button>
      </header>
      <div
        className="thread-list"
        ref={list}
        onScroll={(e) => {
          const el = e.currentTarget;
          atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {messages.length === 0 && (
          <div className="thread-empty">
            <p>Tell the director what the video is for, how long it runs, and how much of it is you on camera.</p>
            <p>It pins storyboard frames to the board first and waits for your approval before animating anything.</p>
          </div>
        )}
        {messages.map((m) => (
          <MessageView key={m.key} message={m} steers={m.turnNumber !== null ? steersByTurn.get(m.turnNumber) : undefined} onRetry={() => agent.dismiss(m.id)} />
        ))}
      </div>
      {agent.error && (
        <div className="thread-error" role="alert">
          {agent.error.message}
          <button className="link" onClick={() => agent.clearError()}>
            Dismiss
          </button>
        </div>
      )}
    </aside>
  );
};

/** The director's bar, floating at the bottom of the canvas: what it's doing, and where you talk to it. */
export const CommandBar: React.FC<{
  agent: AgentSession<Director>;
  project: ProjectState | null;
  at: DirectorAt | null;
  threadOpen: boolean;
  onToggleThread: () => void;
  disabled?: string;
}> = ({agent, project, at, threadOpen, onToggleThread, disabled}) => {
  const busy = agent.agentStatus === 'busy';
  const [text, setText] = useState('');
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [text]);

  const open = project?.comments.filter((c) => !c.resolved) ?? [];
  const fps = project?.timeline?.fps ?? 30;
  const panelTitle = (id: string) => project?.storyboard?.panels.find((p) => p.id === id)?.title;
  const sendComments = () =>
    agent.sendMessage('chat', {
      text: `Please address my open comments:\n${open.map((c) => `- [${c.id}] ${describeTarget(c.target, fps, panelTitle)}: ${c.text}`).join('\n')}`,
    });

  // The director's latest reply, shown above the bar while the conversation is hidden. A /btw
  // answer counts too, and shows even while the director works (that's when you ask one).
  const latest = useMemo(() => {
    for (let i = agent.messages.length - 1; i >= 0; i--) {
      const m = agent.messages[i];
      if (m.handler === 'btw') {
        if (m.output?.text) return {key: m.key, text: m.output.text, btw: true};
        continue;
      }
      const text = m.parts
        .filter((p): p is Extract<MessagePart, {type: 'reply_delta'}> => p.type === 'reply_delta')
        .map((p) => p.text)
        .join('')
        .trim();
      if (text) return {key: m.key, text, btw: false};
    }
    return null;
  }, [agent.messages]);
  const [seen, setSeen] = useState<string | null>(null);

  // Slash commands: a menu while `/name` is being typed, then a token once one is chosen.
  // The chosen command shows as a token before the text; `text` is then just its arguments.
  const [command, setCommand] = useState<SlashCommand | null>(null);
  const matches = matchingCommands(text);
  const [menuIndex, setMenuIndex] = useState(0);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const menuOpen = !command && matches.length > 0 && !menuDismissed && !disabled;
  const selected = matches[Math.min(menuIndex, matches.length - 1)];
  const edit = (value: string) => {
    const typed = command ? null : typedCommand(value);
    if (typed) {
      setCommand(typed.command);
      setText(typed.rest);
    } else setText(value);
  };
  useEffect(() => {
    setMenuIndex(0);
    if (!text.startsWith('/')) setMenuDismissed(false);
  }, [text]);
  const choose = (c: SlashCommand) => {
    setCommand(c);
    setText('');
    box.current?.focus();
  };

  const send = () => {
    if ((!text.trim() && !command) || disabled) return;
    if (command) command.send(agent, text.trim());
    else void agent.sendMessage('chat', {text: text.trim()});
    setCommand(null);
    setText('');
  };

  return (
    <div className="command">
      {!threadOpen && latest && latest.key !== seen && (!busy || latest.btw) && (
        <div className="reply-peek">
          <button className="reply-peek-body" onClick={onToggleThread}>
            {latest.btw && <span className="slash-token">/btw</span>}
            <Markdown text={latest.text.length > 420 ? `${latest.text.slice(0, 420)}…` : latest.text} />
          </button>
          <button className="icon" onClick={() => setSeen(latest.key)} aria-label="Dismiss">
            <X size={14} />
          </button>
        </div>
      )}
      {open.length > 0 && !busy && !disabled && (
        <button className="comments-chip" onClick={sendComments}>
          Send {open.length} open comment{open.length === 1 ? '' : 's'} to the director
        </button>
      )}
      {menuOpen && (
        <div className="slash-menu" role="listbox" aria-label="Commands">
          {matches.map((c) => (
            <button
              key={c.name}
              type="button"
              role="option"
              aria-selected={c === selected}
              className={`slash-option ${c === selected ? 'on' : ''}`}
              onMouseDown={(e) => e.preventDefault() /* keep the textarea focused */}
              onMouseEnter={() => setMenuIndex(matches.indexOf(c))}
              onClick={() => choose(c)}
            >
              <span className="slash-name">
                /{c.name} <span className="slash-args">{c.args}</span>
              </span>
              <span className="slash-desc">{c.description}</span>
            </button>
          ))}
          <div className="slash-keys">
            <kbd>Tab</kbd> or <kbd>Enter</kbd> to pick · <kbd>Esc</kbd> to close
          </div>
        </div>
      )}
      <form
        className={`command-bar ${busy ? 'working' : ''} ${command ? 'slash' : ''}`}
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        {command ? (
          <div className="command-status slash-status">
            <span className="slash-status-text">{command.description}</span>
            <span className="command-hint">⌫ to remove</span>
          </div>
        ) : busy && (
          <div className="command-status" aria-live="polite">
            <span className="presence-dot" />
            <span>{at?.doing ?? 'Working'}</span>
            <span className="command-hint">Type to steer it · / for commands</span>
          </div>
        )}
        <div className="command-row">
          <button type="button" className={`icon ${threadOpen ? 'on' : ''}`} onClick={onToggleThread} aria-label={threadOpen ? 'Hide the conversation' : 'Show the conversation'} title="Conversation">
            {threadOpen ? <ChevronDown size={18} /> : <MessageSquare size={18} />}
          </button>
          {command && <span className="slash-token command-token">/{command.name}</span>}
          <textarea
            ref={box}
            rows={1}
            value={text}
            disabled={!!disabled}
            placeholder={disabled ?? (busy ? 'Steer the director, or / for commands…' : 'Ask the director for a change, or / for commands…')}
            onChange={(e) => edit(e.target.value)}
            onKeyDown={(e) => {
              const el = e.currentTarget;
              if (command && e.key === 'Backspace' && el.selectionStart === 0 && el.selectionEnd === 0) {
                e.preventDefault();
                setCommand(null);
                return;
              }
              if (menuOpen) {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault();
                  const step = e.key === 'ArrowDown' ? 1 : -1;
                  setMenuIndex((i) => (Math.min(i, matches.length - 1) + step + matches.length) % matches.length);
                  return;
                }
                if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                  e.preventDefault();
                  choose(selected);
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setMenuDismissed(true);
                  return;
                }
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                send();
              }
            }}
          />
          <button className="send" disabled={(!text.trim() && !command) || !!disabled} aria-label={busy ? 'Steer' : 'Send'}>
            <ArrowUp size={18} />
          </button>
        </div>
      </form>
    </div>
  );
};

const PHASE_NOTES = {storyboard: 'Reopened the storyboard', script: 'Approved the storyboard', video: 'Approved the script'} as const;

const SteerChip: React.FC<{steer: Steer}> = ({steer}) => (
  <div className={`msg steer ${steer.status}`}>
    <span className="steer-label">Steering</span> {steer.text}
    <span className="steer-status">
      {steer.status === 'claimed' ? 'read by the director' : steer.status === 'dropped' ? 'the turn ended before it was read' : 'waiting for the next step'}
    </span>
  </div>
);

const MessageView: React.FC<{message: Message; steers?: Steer[]; onRetry: () => void}> = ({message: m, steers, onRetry}) => {
  let head: React.ReactNode = null;
  if (m.handler === 'btw') {
    return (
      <>
        <div className="msg user btw">
          <span className="slash-token">/btw</span> {m.input.text}
        </div>
        {m.output?.text ? (
          <div className="msg assistant btw">
            <Markdown text={m.output.text} />
          </div>
        ) : m.status === 'error' ? (
          <div className="msg error">{cleanError(m.error)}</div>
        ) : (
          // Streams like any director reply until the handler returns its answer.
          <Parts parts={m.parts} steers={[]} running />
        )}
      </>
    );
  }
  if (m.handler === 'chat') {
    // Sent while the director was working: it steered that turn, and shows inside it.
    if (m.disposition === 'joined' && m.steering.length > 0) return null;
    head = <div className="msg user">{m.input.text}</div>;
  } else if (m.handler === 'set_phase') {
    head = <div className="msg system">{PHASE_NOTES[m.input.phase]}</div>;
  } else if (m.handler === 'set_model') {
    head = <div className="msg system">Switch to {modelLabel(m.input.model)}</div>;
  }
  return (
    <>
      {head}
      {m.status === 'sending' && <div className="msg pending muted small">Sending…</div>}
      <Parts parts={m.parts} steers={m.disposition === 'joined' ? [] : (steers ?? [])} running={m.status === 'running' || m.status === 'accepted'} />
      {m.status === 'error' && (
        <div className="msg error">
          {cleanError(m.error)}
          {m.id.startsWith('local') && (
            <button className="link" onClick={onRetry}>
              Dismiss
            </button>
          )}
        </div>
      )}
    </>
  );
};

/** The agent's answer: replies, thinking, and tool steps, in stream order. */
const Parts: React.FC<{parts: MessagePart[]; steers: Steer[]; running: boolean}> = ({parts, steers, running}) => {
  const groups: ({kind: 'text'; text: string} | {kind: 'thought'; text: string} | {kind: 'tools'; tools: ToolPart[]})[] = [];
  for (const p of parts) {
    const last = groups[groups.length - 1];
    if (p.type === 'reply_delta') {
      if (last?.kind === 'text') last.text += p.text;
      else groups.push({kind: 'text', text: p.text});
    } else if (p.type === 'thought_summary') {
      if (last?.kind === 'thought') last.text += p.text;
      else groups.push({kind: 'thought', text: p.text});
    } else if (p.type === 'tool') {
      if (last?.kind === 'tools') last.tools.push(p);
      else groups.push({kind: 'tools', tools: [p]});
    }
  }
  const tail = groups[groups.length - 1];
  // A claimed steer goes right after the step whose result carried it; the rest at the end.
  const placed = new Set<string>();
  const after = (tools: ToolPart[]) =>
    steers
      .filter((s) => s.toolId && tools.some((t) => t.toolId === s.toolId))
      .map((s) => {
        placed.add(s.key);
        return <SteerChip key={s.key} steer={s} />;
      });
  return (
    <>
      {groups.map((g, i) =>
        g.kind === 'text' ? (
          g.text.trim() && (
            <div key={i} className="msg assistant">
              <Markdown text={g.text} />
            </div>
          )
        ) : g.kind === 'thought' ? (
          <details key={i} className="msg thought">
            <summary>Thinking</summary>
            <Markdown text={g.text} />
          </details>
        ) : (
          <React.Fragment key={i}>
            <Steps tools={g.tools} />
            {after(g.tools)}
          </React.Fragment>
        ),
      )}
      {steers.filter((s) => !placed.has(s.key)).map((s) => (
        <SteerChip key={s.key} steer={s} />
      ))}
      {running && tail?.kind !== 'text' && (
        <div className="msg typing" aria-label="Working">
          <i />
          <i />
          <i />
        </div>
      )}
    </>
  );
};

const Steps: React.FC<{tools: ToolPart[]}> = ({tools}) => {
  const active = tools.find((t) => t.state === 'running' || t.state === 'requested' || t.state === 'awaiting_callback');
  const failed = tools.filter((t) => t.state === 'failed').length;
  const shown = active ?? tools[tools.length - 1];
  return (
    <details className={`msg steps ${active ? 'active' : ''}`}>
      <summary>
        <span className="steps-icon">{active ? <span className="spinner" /> : <Check size={13} strokeWidth={2.5} />}</span>
        <span className="steps-label">{describeTool(shown)}</span>
        <span className="steps-count">
          {tools.length > 1 && `${tools.length} steps`}
          {failed > 0 && <span className="steps-failed">, {failed} failed</span>}
        </span>
      </summary>
      <ol>
        {tools.map((t) => (
          <li key={t.toolId} className={t.state}>
            <span>{describeTool(t)}</span>
            {t.state === 'failed' && t.error && <div className="step-error">{t.error}</div>}
          </li>
        ))}
      </ol>
    </details>
  );
};

export function describeTool(t: ToolPart): string {
  const input = t.input as Record<string, unknown>;
  const path = typeof input.path === 'string' ? input.path : '';
  switch (t.toolName) {
    case 'write_file':
      return `Wrote ${path}`;
    case 'edit_file':
      return `Edited ${path}`;
    case 'read_file':
      return /\.(png|jpe?g|webp|gif)$/i.test(path) ? `Looked at ${path}` : `Read ${path}`;
    case 'list_files':
      return `Listed ${path || 'files'}`;
    case 'grep':
      return `Searched for “${String(input.pattern ?? '')}”`;
    case 'shell': {
      const command = String(input.command ?? '');
      if (command.includes('still.ts')) return 'Rendered frames to check';
      if (command.includes('render.ts')) return 'Rendered the video';
      return `$ ${command.length > 70 ? `${command.slice(0, 70)}…` : command}`;
    }
    case 'show_user':
      return `Showed you the ${String(input.view ?? 'studio')}`;
    default:
      return t.toolName.replace(/_/g, ' ');
  }
}

// Handler errors arrive as "Type: message"; keep the message.
const cleanError = (error: string | null) => (error ?? 'Something went wrong.').replace(/^[A-Za-z]+(Error|Unavailable): /, '');
