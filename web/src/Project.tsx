import React, {useEffect, useMemo, useRef, useState} from 'react';
import {ArrowLeft, Check, Film, GitBranch, GitPullRequest, Minus, Plus} from 'lucide-react';
import {useAgentSession} from '@temporalio/agent-harness-react';
import type {ToolCall} from '@temporalio/agent-harness-client';
import type {Phase} from '@studio/runtime/types';
import {setStudioBase, useProject} from './api';
import {usePresence} from './presence';
import {CommandBar, Thread} from './Chat';
import {directorAt} from './director';
import {MediaLibrary} from './components/MediaLibrary';
import {BRIEF_KEY} from './Home';
import {MODELS, rememberTitle, transport, type Director, type ModelId} from './harness';
import type {Focus} from './focus';
import {ScriptView} from './components/ScriptView';
import {Inspector, StoryboardView} from './components/StoryboardView';
import {VideoView} from './components/VideoView';

const STEPS: {phase: Phase; label: string; hint: string}[] = [
  {phase: 'storyboard', label: 'Storyboard', hint: 'Agree on the beats'},
  {phase: 'script', label: 'Script', hint: 'Words, timing, and takes'},
  {phase: 'video', label: 'Video', hint: 'Animate, review, render'},
];

export const Project: React.FC<{sessionId: string}> = ({sessionId}) => {
  const [tab, setTab] = useState<Phase | null>(null);
  const [focus, setFocus] = useState<Focus | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [threadOpen, setThreadOpen] = useState(() => window.innerWidth >= 1200);
  const [mediaOpen, setMediaOpen] = useState(false);
  const [zoom, setZoom] = useState(1);

  // show_user: the agent brings something into view. A ref, so the handler (fixed when the session
  // opens) always uses the latest setters.
  const show = useRef((input: Record<string, unknown>) => {
    const view = String(input.view) as Focus['view'];
    if (view === 'media') setMediaOpen(true);
    else setTab(view);
    if (view === 'storyboard' && input.panel_id) setSelected(String(input.panel_id));
    setFocus({view, panelId: input.panel_id as string | null, lineId: input.line_id as string | null, frame: input.frame as number | null, nonce: Date.now()});
    return {shown: true, note: `The ${view} view is on the user's screen.`};
  });
  const callbackTools = useMemo(() => ({show_user: (call: ToolCall) => show.current(call.input)}), []);

  const agent = useAgentSession<Director>({sessionId, transport, callbackTools});
  const studio = agent.states.studio;
  const busy = agent.agentStatus === 'busy';
  const previewUrl = studio?.preview_url ?? null;
  if (previewUrl) setStudioBase(previewUrl);
  // Hold connections to the sandbox only while someone is here, so a forgotten tab lets it sleep.
  const presence = usePresence();
  const away = presence === 'away';
  const {state, version, render, connection} = useProject(away ? null : previewUrl);

  useEffect(() => {
    if (studio?.title) rememberTitle(sessionId, studio.title);
  }, [sessionId, studio?.title]);

  // The sandbox idles out when nobody uses it. Wake it when the project opens and whenever its
  // runtime stops answering; files are on the volume, so a new sandbox picks up where it was.
  const lastWake = useRef(0);
  const wake = (force = false) => {
    if (!force && Date.now() - lastWake.current < 15000) return;
    lastWake.current = Date.now();
    void agent.sendMessage('wake', {});
  };
  const ready = agent.connection === 'live' || agent.connection === 'idle';
  useEffect(() => {
    if (ready && studio) wake();
  }, [ready, !!studio]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (connection === 'down' && !away) wake();
  }, [connection]); // eslint-disable-line react-hooks/exhaustive-deps
  // Back after being away: the sandbox may have gone to sleep meanwhile.
  const wasAway = useRef(away);
  useEffect(() => {
    if (wasAway.current && !away && ready) wake(true);
    wasAway.current = away;
  }, [away]); // eslint-disable-line react-hooks/exhaustive-deps

  // The brief typed on the home page is the new session's first message.
  useEffect(() => {
    if (!ready || !studio) return;
    let brief: string | null = null;
    try {
      brief = sessionStorage.getItem(BRIEF_KEY + sessionId);
      sessionStorage.removeItem(BRIEF_KEY + sessionId);
    } catch {
      /* no brief */
    }
    if (brief) void agent.sendMessage('chat', {text: brief});
  }, [ready, !!studio]); // eslint-disable-line react-hooks/exhaustive-deps

  const phase = studio?.phase ?? 'storyboard';
  useEffect(() => setTab(null), [phase]); // follow the flow to the new phase
  const shown = tab ?? phase;
  const phaseIndex = STEPS.findIndex((s) => s.phase === phase);
  const panels = state?.storyboard?.panels ?? [];
  const closed = agent.connection === 'closed';
  const at = useMemo(() => (busy ? directorAt(agent.messages, state) : null), [busy, agent.messages, state]);
  const selectedIndex = panels.findIndex((p) => p.id === selected);
  const inspecting = shown === 'storyboard' && selectedIndex >= 0 && !mediaOpen;

  // Ctrl/Cmd + wheel (and trackpad pinch) zooms the board.
  const board = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = board.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setZoom((z) => clampZoom(z * Math.exp(-e.deltaY / 300)));
    };
    el.addEventListener('wheel', onWheel, {passive: false});
    return () => el.removeEventListener('wheel', onWheel);
  }, []);


  return (
    <div className={`studio ${threadOpen ? 'thread-open' : ''} ${inspecting || mediaOpen ? 'side-open' : ''}`}>
      <div className="board" ref={board} onClick={(e) => e.target === e.currentTarget && setSelected(null)}>
        <div className={`board-content ${shown}`} style={{zoom}}>
          {!previewUrl || !state ? (
            <div className="board-empty">
              <span className="spinner big" />
              <h1>{closed ? 'This video has ended' : 'Setting up your studio'}</h1>
              <p>{closed ? 'Its files are still saved.' : 'Starting the sandbox where this video is built. The first start takes up to a minute; later ones take seconds.'}</p>
            </div>
          ) : (
            <>
              {away && (
                <p className="away-note" role="status">
                  Paused so the studio can sleep while you’re away. Move the mouse or press a key to pick up again.
                </p>
              )}
              {state.problems.length > 0 && (
                <div className="banner error">
                  {state.problems.map((p) => (
                    <div key={p}>{p}</div>
                  ))}
                </div>
              )}
              {shown === 'storyboard' ? (
                <StoryboardView state={state} version={version} focus={focus} director={at} selected={selected} onSelect={setSelected} />
              ) : shown === 'script' ? (
                <ScriptView state={state} phase={phase} busy={busy} focus={focus} director={at} />
              ) : (
                <VideoView state={state} render={render} previewUrl={previewUrl} phase={phase} busy={busy} focus={focus} away={away} director={at} />
              )}
            </>
          )}
        </div>
      </div>

      <header className="topbar">
        <a className="back" href="#/" title="All videos" aria-label="All videos">
          <ArrowLeft size={18} />
        </a>
        <div className="project-title">
          <span className="title">{studio?.title ?? 'Loading…'}</span>
          <StudioStatus connection={closed ? 'closed' : away ? 'away' : previewUrl ? connection : 'starting'} />
        </div>
        {studio?.repo && (
          <a
            className="repo-chip"
            href={studio.repo.url}
            target="_blank"
            rel="noreferrer"
            title={`${studio.repo.pr_title ?? studio.repo.label}: cloned for the director at repo/ (${studio.repo.head.slice(0, 7)})`}
          >
            {studio.repo.pr ? <GitPullRequest size={14} aria-hidden /> : <GitBranch size={14} aria-hidden />}
            <span>{studio.repo.label}</span>
          </a>
        )}
        <nav className="stages" aria-label="Stages">
          {STEPS.map((s, i) => (
            <button
              key={s.phase}
              className={`stage ${shown === s.phase ? 'active' : ''} ${i < phaseIndex ? 'done' : ''}`}
              disabled={i > phaseIndex}
              title={i > phaseIndex ? `Approve the ${STEPS[i - 1].label.toLowerCase()} first` : s.hint}
              onClick={() => setTab(s.phase)}
            >
              <span className="stage-no">{i < phaseIndex ? <Check size={12} strokeWidth={3} /> : i + 1}</span>
              {s.label}
            </button>
          ))}
        </nav>
        <div className="topbar-end">
          <button className={`quiet ${mediaOpen ? 'on' : ''}`} onClick={() => setMediaOpen(!mediaOpen)}>
            <Film size={16} /> Media{state?.takes.length ? <span className="count">{state.takes.length}</span> : null}
          </button>
          <ModelPicker value={studio?.model} disabled={closed} onChange={(model) => agent.sendMessage('set_model', {model})} />
          {phase === 'storyboard' && (
            <button
              className="primary"
              disabled={!panels.length || busy || closed}
              title={busy ? 'Wait for the director to finish' : 'Lock in the beats; the director writes the full script'}
              onClick={() => agent.sendMessage('set_phase', {phase: 'script'})}
            >
              Approve storyboard
            </button>
          )}
          {phase === 'script' && (
            <>
              <button className="quiet" disabled={busy || closed} onClick={() => agent.sendMessage('set_phase', {phase: 'storyboard'})}>
                Reopen storyboard
              </button>
              <button
                className="primary"
                disabled={!state?.script?.lines.length || busy || closed}
                title={busy ? 'Wait for the director to finish' : 'Lock in the words and timing; the director builds the animations'}
                onClick={() => agent.sendMessage('set_phase', {phase: 'video'})}
              >
                Approve script
              </button>
            </>
          )}
          {phase === 'video' && (
            <button className="quiet" disabled={busy || closed} onClick={() => agent.sendMessage('set_phase', {phase: 'script'})}>
              Reopen script
            </button>
          )}
        </div>
      </header>

      {threadOpen && <Thread agent={agent} onClose={() => setThreadOpen(false)} />}
      {inspecting && state && (
        <Inspector state={state} panel={panels[selectedIndex]} index={selectedIndex} version={version} onClose={() => setSelected(null)} />
      )}
      {mediaOpen && state && (
        <aside className="float-panel side media-panel" aria-label="Media">
          <MediaLibrary state={state} onClose={() => setMediaOpen(false)} />
        </aside>
      )}

      <CommandBar
        agent={agent}
        project={state}
        at={at}
        threadOpen={threadOpen}
        onToggleThread={() => setThreadOpen(!threadOpen)}
        disabled={closed ? 'This video has ended.' : undefined}
      />

      <div className="zoom" role="group" aria-label="Zoom">
        <button className="icon" onClick={() => setZoom((z) => clampZoom(z / 1.2))} aria-label="Zoom out">
          <Minus size={15} />
        </button>
        <button className="zoom-level" onClick={() => setZoom(1)} title="Reset zoom">
          {Math.round(zoom * 100)}%
        </button>
        <button className="icon" onClick={() => setZoom((z) => clampZoom(z * 1.2))} aria-label="Zoom in">
          <Plus size={15} />
        </button>
      </div>
    </div>
  );
};

const clampZoom = (z: number) => Math.min(2, Math.max(0.4, z));

const StudioStatus: React.FC<{connection: string}> = ({connection}) => {
  const label = {live: 'Studio running', connecting: 'Connecting', down: 'Waking the studio', starting: 'Starting the studio', away: 'Paused while you’re away', closed: 'Ended'}[connection] ?? connection;
  return <span className={`studio-status ${connection}`}>{label}</span>;
};

const ModelPicker: React.FC<{value: ModelId | undefined; disabled?: boolean; onChange: (model: ModelId) => void}> = ({value, disabled, onChange}) => (
  <label className="model-picker" title={MODELS.find((m) => m.id === value)?.note}>
    <span className="sr-only">Model</span>
    <select value={value ?? ''} disabled={disabled || !value} onChange={(e) => onChange(e.target.value as ModelId)}>
      {MODELS.map((m) => (
        <option key={m.id} value={m.id}>
          {m.label}
        </option>
      ))}
    </select>
  </label>
);
