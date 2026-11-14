import React from 'react';
import {Clapperboard, MessageCircle, Monitor, X} from 'lucide-react';
import {api, fileUrl} from '../api';
import {CommentList} from './CommentList';
import type {Layout, ProjectState, StoryboardPanel} from '@studio/runtime/types';
import {useFlash, type Focus} from '../focus';
import type {DirectorAt} from '../director';

export const layoutLabel: Record<Layout, string> = {
  camera: 'On camera',
  animation: 'Animation',
  pip: 'Animation with you in a corner',
  split: 'Split screen',
};

const transitionLabel = (t: string) => ({fade: 'Fades in', slide: 'Slides in', wipe: 'Wipes in', zoom: 'Zooms in', morph: 'Morphs in'})[t] ?? `${t} in`;

/** The storyboard as frames pinned on the board, in order. Selecting one opens the inspector. */
export const StoryboardView: React.FC<{
  state: ProjectState;
  version: number;
  focus?: Focus | null;
  director: DirectorAt | null;
  selected: string | null;
  onSelect: (panelId: string | null) => void;
}> = ({state, version, focus, director, selected, onSelect}) => {
  const board = state.storyboard;
  useFlash('panel-id', focus?.view === 'storyboard' ? focus.panelId : null, focus?.nonce);

  if (!board || board.panels.length === 0) {
    return (
      <div className="board-empty">
        <div className="ghost-strip" aria-hidden>
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="ghost-frame" />
          ))}
        </div>
        <h1>{director ? 'The director is sketching your storyboard' : 'Your storyboard goes here'}</h1>
        <p>
          {director
            ? 'Frames appear on the board as they are drawn.'
            : 'Describe the video in the bar below. The director pins one frame per beat to this board so you can agree on the shape before anything is animated.'}
        </p>
      </div>
    );
  }
  const total = board.panels.reduce((s, p) => s + (p.durationSec || 0), 0);

  return (
    <div className="storyboard">
      <header className="board-title">
        <h1>{board.title}</h1>
        {board.logline && <p className="logline">{board.logline}</p>}
        <p className="board-meta">
          {board.panels.length} frames, {Math.round(total)} seconds
          {board.style && <span className="board-style">{board.style}</span>}
        </p>
      </header>
      <ol className="strip">
        {board.panels.map((p, i) => {
          const open = state.comments.filter((c) => c.target.kind === 'panel' && c.target.panelId === p.id && !c.resolved).length;
          const here = director?.panelId === p.id;
          return (
            <li key={p.id} className="strip-item">
              <button
                className={`frame ${selected === p.id ? 'selected' : ''} ${here ? 'director-here' : ''}`}
                data-panel-id={p.id}
                onClick={() => onSelect(selected === p.id ? null : p.id)}
                aria-pressed={selected === p.id}
              >
                <span className="frame-paper">
                  {p.image ? <img src={fileUrl(p.image, version)} alt="" /> : <span className="frame-sketching">Sketching…</span>}
                </span>
                <span className="frame-caption">
                  <span className="frame-no">{i + 1}</span>
                  <span className="frame-title">{p.title}</span>
                  <span className="frame-dur">{p.durationSec}s</span>
                </span>
                <span className="frame-tags">
                  <span className={`tag layout ${p.layout}`}>{layoutLabel[p.layout] ?? p.layout}</span>
                  {i > 0 && p.transition && p.transition !== 'cut' && <span className="tag">{transitionLabel(p.transition)}</span>}
                  {open > 0 && (
                    <span className="tag note">
                      <MessageCircle size={12} /> {open}
                    </span>
                  )}
                </span>
                {here && <span className="presence-tag">Director: {director!.doing.toLowerCase()}</span>}
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
};

/** Everything about one frame, in a panel floating on the right of the board. */
export const Inspector: React.FC<{state: ProjectState; panel: StoryboardPanel; index: number; version: number; onClose: () => void}> = ({
  state,
  panel: p,
  index,
  version,
  onClose,
}) => {
  const comments = state.comments.filter((c) => c.target.kind === 'panel' && c.target.panelId === p.id);
  return (
    <aside className="float-panel inspector" aria-label={`Frame ${index + 1}`}>
      <header className="float-head">
        <h2>
          <span className="frame-no">{index + 1}</span> {p.title}
        </h2>
        <button className="icon" onClick={onClose} aria-label="Close the inspector">
          <X size={16} />
        </button>
      </header>
      <div className="inspector-body">
        {p.image && <img className="inspector-image" src={fileUrl(p.image, version)} alt="" />}
        <dl className="facts">
          <div>
            <dt>Length</dt>
            <dd>{p.durationSec} seconds</dd>
          </div>
          <div>
            <dt>Layout</dt>
            <dd>{layoutLabel[p.layout] ?? p.layout}</dd>
          </div>
          {index > 0 && (
            <div>
              <dt>Enters with</dt>
              <dd>{p.transition && p.transition !== 'cut' ? p.transition : 'a cut'}</dd>
            </div>
          )}
        </dl>
        {p.narration && (
          <section>
            <h3>Narration</h3>
            <p className="narration">{p.narration}</p>
          </section>
        )}
        <section>
          <h3>On screen</h3>
          <p>{p.visual}</p>
        </section>
        {p.motion && (
          <section>
            <h3>
              <Clapperboard size={13} /> Motion
            </h3>
            <p>{p.motion}</p>
          </section>
        )}
        {p.media?.length ? (
          <section>
            <h3>
              <Monitor size={13} /> Uses
            </h3>
            <p>{p.media.map((m) => state.takes.find((t) => t.id === m)?.label ?? m).join(', ')}</p>
          </section>
        ) : null}
        <section>
          <h3>
            <MessageCircle size={13} /> Notes for the director
          </h3>
          <CommentList
            comments={comments}
            fps={30}
            newTarget={{kind: 'panel', panelId: p.id}}
            onAdd={(text) => api(`/api/project/comments`, {body: {target: {kind: 'panel', panelId: p.id}, text}})}
          />
        </section>
      </div>
    </aside>
  );
};
