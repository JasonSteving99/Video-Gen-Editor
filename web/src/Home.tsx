import React, {useEffect, useState} from 'react';
import {ArrowRight, GitPullRequest} from 'lucide-react';
import {startSession} from '@temporalio/agent-harness-react';
import type {SessionSummary} from '@temporalio/agent-harness-client';
import {StoryboardDirector} from './agent/StoryboardDirector';
import {MODELS, newSessionId, rememberTitle, titleFor, transport, type ModelId} from './harness';

/** The brief typed on the home page, sent as the new session's first message. */
export const BRIEF_KEY = 'storyboard-studio:brief:';


export const Home: React.FC = () => {
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [error, setError] = useState('');
  const [title, setTitle] = useState('');
  const [brief, setBrief] = useState('');
  const [repo, setRepo] = useState('');
  const [model, setModel] = useState<ModelId>(MODELS[0].id);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    transport
      .listSessions()
      .then((all) => setSessions(all.filter((s) => s.agent_workflow_type === StoryboardDirector.workflowType).sort((a, b) => b.created_at - a.created_at)))
      .catch((e: Error) => setError(`Can't reach the agent harness (${e.message}). Start it with \`just studio\`.`));
  }, []);

  const start = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = title.trim() || 'Untitled video';
    setStarting(true);
    setError('');
    try {
      const session = await startSession(transport, StoryboardDirector, {sessionId: newSessionId(name), data: {title: name, model, repo: repo.trim() || null}});
      rememberTitle(session.workflow_id, name);
      try {
        if (brief.trim()) sessionStorage.setItem(BRIEF_KEY + session.workflow_id, brief.trim());
      } catch {
        /* the brief can be typed in the chat instead */
      }
      location.hash = `#/v/${session.workflow_id}`;
    } catch (err) {
      setError(`Couldn't start the video: ${(err as Error).message}`);
      setStarting(false);
    }
  };

  const note = MODELS.find((m) => m.id === model)?.note;

  return (
    <div className="home">
      <header className="home-bar">
        <span className="brand">
          <span className="brand-mark" aria-hidden />
          Storyboard Studio
        </span>
      </header>
      <main className="home-inner">
        <form className="composer" onSubmit={start} aria-label="New video">
          <h1>What are we making?</h1>
          <input className="composer-title" autoFocus placeholder="Working title, like “Why our cache is fast”" value={title} onChange={(e) => setTitle(e.target.value)} />
          <textarea
            className="composer-brief"
            rows={3}
            placeholder="Brief the director: who it's for, how long, the points to land, and how much of it is you on camera versus animation."
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
          />
          <label className="composer-repo" title="The director clones it and reads the code, history, and pull request discussion. Public repositories only.">
            <GitPullRequest size={16} aria-hidden />
            <input
              placeholder="Explaining code? Paste a public repo or pull request URL (optional)"
              value={repo}
              onChange={(e) => setRepo(e.target.value)}
              spellCheck={false}
              autoComplete="off"
            />
          </label>
          <div className="composer-foot">
            <label className="model-picker">
              <span>Director</span>
              <select value={model} onChange={(e) => setModel(e.target.value as ModelId)}>
                {MODELS.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
              {note && <span className="model-note">{note}</span>}
            </label>
            <button className="primary" disabled={starting}>
              {starting ? 'Starting…' : 'Start the video'} <ArrowRight size={16} />
            </button>
          </div>
        </form>
        <p className="composer-after">The director pins storyboard frames to a board first, and animates nothing until you approve them.</p>

        {error && <div className="banner error">{error}</div>}

        <section className="recent" aria-label="Your videos">
          <h2>Your videos</h2>
          {sessions && sessions.length > 0 ? (
            <ul className="title-cards">
              {sessions.map((s) => (
                <li key={s.workflow_id}>
                  <a href={`#/v/${s.workflow_id}`} className={`title-card ${s.closed ? 'ended' : ''}`}>
                    <span className="title-card-face">
                      <span className="title-card-title">{titleFor(s.workflow_id)}</span>
                      <span className="title-card-meta">
                        {new Date(s.created_at * 1000).toLocaleDateString(undefined, {month: 'short', day: 'numeric'})}
                        {s.closed && <span className="ended-tag">Ended</span>}
                      </span>
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          ) : (
            <p className="recent-empty">{sessions ? 'Nothing here yet. Your first video will be pinned here.' : error ? '' : 'Loading…'}</p>
          )}
        </section>
      </main>
    </div>
  );
};
