import React, {useEffect, useState} from 'react';
import {api} from './api';
import {ProjectView} from './components/ProjectView';
import type {ProjectMeta} from './runtime/types';

const currentId = () => /^#\/p\/([a-z0-9-]+)/.exec(location.hash)?.[1] ?? null;

export const App: React.FC = () => {
  const [id, setId] = useState(currentId);
  useEffect(() => {
    const onHash = () => setId(currentId());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  return id ? <ProjectView key={id} id={id} /> : <ProjectList />;
};

const ProjectList: React.FC = () => {
  const [projects, setProjects] = useState<ProjectMeta[] | null>(null);
  const [name, setName] = useState('');
  const [info, setInfo] = useState<{model: string; effort: string}>();
  useEffect(() => {
    api<ProjectMeta[]>('/api/projects').then(setProjects);
    api<{model: string; effort: string}>('/api/info').then(setInfo);
  }, []);
  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    const meta = await api<ProjectMeta>('/api/projects', {body: {name: name.trim() || 'Untitled video'}});
    location.hash = `#/p/${meta.id}`;
  };
  return (
    <div className="home">
      <div className="home-inner">
        <div className="brand big">
          <span className="brand-mark" /> Storyboard Studio
        </div>
        <p className="muted">
          Plan a video with an agent, agree on a storyboard, then generate polished animation around your own camera takes.
          {info && (
            <span className="pill subtle">
              {info.model} · {info.effort} effort
            </span>
          )}
        </p>
        <form className="new-project" onSubmit={create}>
          <input autoFocus placeholder="Name a new video, e.g. “Why our cache is fast”" value={name} onChange={(e) => setName(e.target.value)} />
          <button className="primary">New video</button>
        </form>
        <div className="project-grid">
          {projects?.map((p) => (
            <a key={p.id} className="project-card" href={`#/p/${p.id}`}>
              <div className="project-name">{p.name}</div>
              <div className="muted small">
                {{storyboard: 'Storyboarding', script: 'Scripting', video: 'Video'}[p.phase]} · {new Date(p.createdAt).toLocaleDateString()}
              </div>
            </a>
          ))}
          {projects?.length === 0 && <div className="muted">No videos yet.</div>}
        </div>
      </div>
    </div>
  );
};
