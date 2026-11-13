import React, {useState} from 'react';
import {api, fileUrl} from '../api';
import {CommentList} from './CommentList';
import type {Layout, ProjectState, StoryboardPanel} from '../runtime/types';

export const layoutLabel: Record<Layout, string> = {
  camera: 'On camera',
  animation: 'Animation',
  pip: 'Animation + thumbnail',
  split: 'Split screen',
};

export const StoryboardView: React.FC<{id: string; state: ProjectState; version: number; onRecord: (p: StoryboardPanel) => void}> = ({
  id,
  state,
  version,
  onRecord,
}) => {
  const board = state.storyboard;
  const [commenting, setCommenting] = useState<string | null>(null);
  if (!board || board.panels.length === 0) {
    return (
      <div className="empty">
        <div className="empty-art">
          {[0, 1, 2].map((i) => (
            <div key={i} className="ghost-panel" style={{animationDelay: `${i * 0.15}s`}} />
          ))}
        </div>
        <h2>No storyboard yet</h2>
        <p className="muted">Tell the director about your video in the chat. It will sketch the beats as static frames here so you can agree on the shape before anything gets animated.</p>
      </div>
    );
  }
  const total = board.panels.reduce((s, p) => s + (p.durationSec || 0), 0);
  const takesFor = (pid: string) => state.takes.filter((t) => t.panelId === pid);

  return (
    <div className="storyboard">
      <div className="board-head">
        <div>
          <h1>{board.title}</h1>
          {board.logline && <p className="logline">{board.logline}</p>}
        </div>
        <div className="board-stats">
          <div>
            <b>{board.panels.length}</b> panels
          </div>
          <div>
            <b>{Math.round(total)}s</b> total
          </div>
        </div>
      </div>
      {board.style && (
        <div className="style-note">
          <span className="label">Style</span> {board.style}
        </div>
      )}
      <div className="panels">
        {board.panels.map((p, i) => {
          const comments = state.comments.filter((c) => c.target.kind === 'panel' && c.target.panelId === p.id);
          const open = comments.filter((c) => !c.resolved).length;
          return (
            <article key={p.id} className="panel">
              <div className="panel-frame">
                {p.image ? <img src={fileUrl(id, p.image, version)} alt={p.title} /> : <div className="frame-placeholder">Sketching…</div>}
                <span className="panel-num">{i + 1}</span>
                {p.transition && p.transition !== 'cut' && i > 0 && <span className="transition-chip">{p.transition} in</span>}
              </div>
              <div className="panel-body">
                <div className="panel-title-row">
                  <h3>{p.title}</h3>
                  <span className="dur">{p.durationSec}s</span>
                </div>
                <span className={`layout-chip ${p.layout}`}>{layoutLabel[p.layout] ?? p.layout}</span>
                {p.narration && <p className="narration">“{p.narration}”</p>}
                <p className="visual">{p.visual}</p>
                {p.motion && <p className="motion">↳ {p.motion}</p>}
                <div className="panel-actions">
                  <button className="ghost small" onClick={() => setCommenting(commenting === p.id ? null : p.id)}>
                    💬 {comments.length ? `${open} open` : 'Comment'}
                  </button>
                  <button className="ghost small" onClick={() => onRecord(p)}>
                    ● {takesFor(p.id).length ? `${takesFor(p.id).length} take${takesFor(p.id).length > 1 ? 's' : ''}` : 'Record'}
                  </button>
                </div>
                {commenting === p.id && (
                  <CommentList
                    id={id}
                    comments={comments}
                    fps={30}
                    newTarget={{kind: 'panel', panelId: p.id}}
                    onAdd={(text) => api(`/api/projects/${id}/comments`, {body: {target: {kind: 'panel', panelId: p.id}, text}})}
                  />
                )}
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
};
