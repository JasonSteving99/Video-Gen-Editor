import React, {useState} from 'react';
import {api, fileUrl} from '../api';
import {CommentList} from './CommentList';
import {RecordDock, TakeStatus, useRecorder} from './RecordDock';
import {Circle, MessageCircle} from 'lucide-react';
import type {DirectorAt} from '../director';
import type {Phase, ProjectState} from '@studio/runtime/types';
import {useFlash, type Focus} from '../focus';

const fmt = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;

export const ScriptView: React.FC<{state: ProjectState; phase: Phase; busy: boolean; focus?: Focus | null; director?: DirectorAt | null}> = ({
  state,
  phase,
  busy,
  focus,
  director,
}) => {
  const script = state.script;
  const recorder = useRecorder(state);
  const {timing, panels, coverage} = recorder;
  const [commenting, setCommenting] = useState<string | null>(null);
  useFlash('line-id', focus?.view === 'script' ? focus.lineId : null, focus?.nonce);

  if (!script || !timing) {
    return (
      <div className="board-empty">
        <div className="ghost-page" aria-hidden />
        <h1>{director?.area === 'script' ? 'The director is writing your script' : 'No script yet'}</h1>
        <p>
          {phase === 'storyboard'
            ? 'Approve the storyboard first. The director then writes the full script, timed line by line, for you to read on the teleprompter.'
            : busy
              ? 'The director is writing the script.'
              : 'Ask the director to write the script.'}
        </p>
      </div>
    );
  }

  return (
    <div className="script-view">
      <RecordDock recorder={recorder} />
      <article className={`script-page ${director?.area === 'script' ? 'director-here' : ''}`}>
        {director?.area === 'script' && <span className="presence-tag">Director: {director.doing.toLowerCase()}</span>}
        <header className="page-head">
          <h1>{state.storyboard?.title ?? 'Script'}</h1>
          <p>
            {timing.lines.length} lines, {fmt(timing.duration)} read aloud. Read it top to bottom on the teleprompter; the ball keeps you in time with the animations.
          </p>
        </header>
      <div className="script-lines">
        {timing.lines.map((line, i) => {
          const panelIndex = panels.findIndex((p) => p.id === line.panelId);
          const panel = panels[panelIndex];
          const newPanel = line.panelId !== timing.lines[i - 1]?.panelId;
          const comments = state.comments.filter((c) => c.target.kind === 'line' && c.target.lineId === line.id);
          const open = comments.filter((c) => !c.resolved).length;
          return (
            <React.Fragment key={line.id}>
              {newPanel && panel && (
                <div className="script-panel">
                  {panel.image && <img src={fileUrl(panel.image)} alt="" />}
                  <div className="script-panel-title">
                    <span className="frame-no">{panelIndex + 1}</span>
                    <b>{panel.title}</b>
                  </div>
                  <div className="spacer" />
                  <TakeStatus take={coverage.get(panel.id)} />
                  <button className="ghost small" onClick={() => recorder.begin('record', [panel.id])}>
                    <Circle size={12} /> {coverage.has(panel.id) ? 'Re-record' : 'Record'} this frame
                  </button>
                </div>
              )}
              <div className={`script-line ${line.kind === 'transition' ? 'transition' : ''}`} data-line-id={line.id}>
                <span className="mono time">{fmt(line.start)}</span>
                <div className="script-line-body">
                  <div className="script-text">{line.text}</div>
                  {line.cue && <div className="cue">{line.cue}</div>}
                  {commenting === line.id && (
                    <CommentList
                     
                      comments={comments}
                      fps={30}
                      autoFocus
                      newTarget={{kind: 'line', lineId: line.id}}
                      onAdd={(text) => api(`/api/project/comments`, {body: {target: {kind: 'line', lineId: line.id}, text}})}
                    />
                  )}
                </div>
                <button className={`line-note ${open ? 'has' : ''}`} onClick={() => setCommenting(commenting === line.id ? null : line.id)} aria-label="Notes on this line">
                  <MessageCircle size={14} /> {open || ''}
                </button>
              </div>
            </React.Fragment>
          );
        })}
      </div>
      </article>
      {recorder.element}
    </div>
  );
};

