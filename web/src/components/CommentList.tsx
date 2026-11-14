import React, {useState} from 'react';
import {api, describeTarget} from '../api';
import type {Comment, CommentTarget} from '@studio/runtime/types';

export const CommentList: React.FC<{
  comments: Comment[];
  fps: number;
  newTarget?: CommentTarget;
  onAdd?: (text: string) => Promise<unknown>;
  onSelect?: (c: Comment) => void;
  showTarget?: boolean;
  autoFocus?: boolean;
}> = ({comments, fps, newTarget, onAdd, onSelect, showTarget, autoFocus}) => {
  const [text, setText] = useState('');
  const patch = (c: Comment, body: Partial<Comment>) => api(`/api/project/comments/${c.id}`, {method: 'PATCH', body});
  return (
    <div className="comments">
      {comments.map((c) => (
        <div key={c.id} className={`comment ${c.resolved ? 'resolved' : ''}`}>
          {showTarget && (
            <button className="target" onClick={() => onSelect?.(c)}>
              {describeTarget(c.target, fps)}
            </button>
          )}
          <div className="comment-text">{c.text}</div>
          <div className="comment-actions">
            <button className="link" onClick={() => patch(c, {resolved: !c.resolved})}>
              {c.resolved ? 'Reopen' : 'Resolve'}
            </button>
            <button className="link" onClick={() => api(`/api/project/comments/${c.id}`, {method: 'DELETE'})}>
              Delete
            </button>
          </div>
        </div>
      ))}
      {onAdd && newTarget && (
        <form
          className="comment-form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!text.trim()) return;
            await onAdd(text.trim());
            setText('');
          }}
        >
          <input autoFocus={autoFocus} value={text} onChange={(e) => setText(e.target.value)} placeholder={newTarget.kind === 'panel' || newTarget.kind === 'line' ? 'Add a note for the director' : `Note on ${describeTarget(newTarget, fps).toLowerCase()}`} />
          <button className="primary small" disabled={!text.trim()}>
            Add
          </button>
        </form>
      )}
    </div>
  );
};
