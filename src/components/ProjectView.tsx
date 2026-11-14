import React, {useState} from 'react';
import {api, useProject} from '../api';
import {Chat} from './Chat';
import {StoryboardView} from './StoryboardView';
import {VideoView} from './VideoView';
import {ScriptView} from './ScriptView';
import type {Phase} from '../runtime/types';

export const ProjectView: React.FC<{id: string}> = ({id}) => {
  const {state, version, render} = useProject(id);
  const [tab, setTab] = useState<Phase | null>(null);
  if (!state) return <div className="loading">Loading…</div>;

  const phase = state.meta.phase;
  const shown = tab ?? phase;
  const panels = state.storyboard?.panels ?? [];
  const open = state.comments.filter((c) => !c.resolved).length;

  const advance = async (next: Phase, text: string) => {
    await api(`/api/projects/${id}/phase`, {body: {phase: next}});
    setTab(next);
    await api(`/api/projects/${id}/chat`, {body: {text: `${text}${open ? ' Address the open comments too.' : ''}`}});
  };
  const steps: {phase: Phase; label: string}[] = [
    {phase: 'storyboard', label: 'Storyboard'},
    {phase: 'script', label: 'Script'},
    {phase: 'video', label: 'Video'},
  ];

  return (
    <div className="project">
      <header className="topbar">
        <a className="brand" href="#/">
          <span className="brand-mark" />
        </a>
        <div className="project-title">{state.storyboard?.title || state.meta.name}</div>
        <nav className="tabs">
          {steps.map((s, i) => (
            <button
              key={s.phase}
              className={`${shown === s.phase ? 'active' : ''} ${i < steps.findIndex((x) => x.phase === phase) ? 'done' : ''}`}
              // Later stages open once the earlier one is approved, so the flow runs in order.
              disabled={i > steps.findIndex((x) => x.phase === phase)}
              title={i > steps.findIndex((x) => x.phase === phase) ? `Approve the ${steps[i - 1].label.toLowerCase()} first` : undefined}
              onClick={() => setTab(s.phase)}
            >
              <span className="step">{i + 1}</span> {s.label}
            </button>
          ))}
        </nav>
        <div className="spacer" />
        {phase === 'storyboard' && (
          <button
            className="primary"
            disabled={!panels.length || state.running}
            title="Lock in the beats and have the agent write the full script"
            onClick={() => advance('script', "I approve the storyboard. Write the full script now in script.json, timed line by line with cues, and tell me when it's ready to rehearse.")}
          >
            Approve storyboard
          </button>
        )}
        {phase === 'script' && (
          <>
            <button className="ghost small" onClick={() => api(`/api/projects/${id}/phase`, {body: {phase: 'storyboard'}})}>
              Reopen storyboard
            </button>
            <button
              className="primary"
              disabled={!state.script?.lines.length || state.running}
              title="Lock in the words and timing and have the agent build the animations"
              onClick={() =>
                advance('video', "I approve the script. Build the video now: write the scenes timed to the script with at(), and timeline.json with syncToScript, check your frames, and tell me when it's ready to review.")
              }
            >
              Approve script
            </button>
          </>
        )}
        {phase === 'video' && (
          <button className="ghost small" onClick={() => api(`/api/projects/${id}/phase`, {body: {phase: 'script'}})} title="Go back to the script; the agent stops building scenes">
            Reopen script
          </button>
        )}
      </header>
      <div className="workspace">
        <main className="stage">
          {state.problems.length > 0 && (
            <div className="banner error">
              {state.problems.map((p) => (
                <div key={p}>{p}</div>
              ))}
            </div>
          )}
          {shown === 'storyboard' ? (
            <StoryboardView id={id} state={state} version={version} />
          ) : shown === 'script' ? (
            <ScriptView id={id} state={state} />
          ) : (
            <VideoView id={id} state={state} render={render} />
          )}
        </main>
        <Chat id={id} state={state} />
      </div>
    </div>
  );
};
