import React, {useRef, useState} from 'react';
import {api, fileUrl} from '../api';
import {uploadTake} from '../recording';
import {Recorder} from './Recorder';
import type {ProjectState, Take} from '../runtime/types';

const kindIcon: Record<Take['kind'], string> = {camera: '🎥', voice: '🎙', screen: '🖥'};

/**
 * Every recording and upload in the project. Files are never cut: the video points into them, so any
 * part of a clip can be brought back later.
 */
export const MediaLibrary: React.FC<{id: string; state: ProjectState}> = ({id, state}) => {
  const input = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<File | null>(null);
  const [kind, setKind] = useState<Take['kind']>('screen');
  const [note, setNote] = useState('');
  const [panelId, setPanelId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [recording, setRecording] = useState(false);
  const [preview, setPreview] = useState<Take | null>(null);
  const panels = state.storyboard?.panels ?? [];
  const panelName = (pid?: string) => {
    const i = panels.findIndex((p) => p.id === pid);
    return i < 0 ? null : `${i + 1}. ${panels[i].title}`;
  };

  const pick = (file: File) => {
    setPending(file);
    setKind(file.type.startsWith('audio') ? 'voice' : 'screen');
    setNote('');
    setError('');
  };
  const upload = async () => {
    if (!pending) return;
    setBusy(true);
    setError('');
    try {
      await uploadTake(id, pending, {kind, note, panelId, source: 'upload', label: pending.name.replace(/\.\w+$/, '')});
      setPending(null);
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  };
  const remove = async (t: Take) => {
    if (!confirm(`Delete “${t.label || t.id}”? The file is deleted too.`)) return;
    await api(`/api/projects/${id}/takes/${t.id}`, {method: 'DELETE'});
  };
  const editNote = async (t: Take) => {
    const next = prompt('What is in this clip? The director reads this.', t.note ?? '');
    if (next !== null) await api(`/api/projects/${id}/takes/${t.id}`, {method: 'PATCH', body: {note: next}});
  };

  const takes = [...state.takes].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return (
    <section className="card media-library">
      <div className="card-head">
        <h3>Media</h3>
        <div className="row">
          <button className="small" onClick={() => setRecording(true)}>
            ● Record screen / camera
          </button>
          <button className="small" onClick={() => input.current?.click()}>
            ⇪ Upload video
          </button>
          <input ref={input} type="file" accept="video/*,audio/*" hidden onChange={(e) => e.target.files?.[0] && pick(e.target.files[0])} onClick={(e) => ((e.target as HTMLInputElement).value = '')} />
        </div>
      </div>
      <p className="hint">Screen recordings and clips the director can cut to. Files stay whole; the video only points into them.</p>
      {pending && (
        <div className="upload-form">
          <div className="small">
            <b>{pending.name}</b> · {(pending.size / 1e6).toFixed(1)} MB
          </div>
          <div className="row">
            <select value={kind} onChange={(e) => setKind(e.target.value as Take['kind'])}>
              <option value="screen">Screen recording / clip</option>
              <option value="camera">Me on camera</option>
              <option value="voice">Voiceover audio</option>
            </select>
            <select value={panelId} onChange={(e) => setPanelId(e.target.value)}>
              <option value="">Any panel</option>
              {panels.map((p, i) => (
                <option key={p.id} value={p.id}>
                  For {i + 1}. {p.title}
                </option>
              ))}
            </select>
          </div>
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="What's in it? e.g. “demo of the dashboard, the good part starts at 0:40”" />
          <div className="row">
            <div className="spacer" />
            <button className="small" onClick={() => setPending(null)} disabled={busy}>
              Cancel
            </button>
            <button className="primary small" onClick={upload} disabled={busy}>
              {busy ? 'Processing…' : 'Add to media'}
            </button>
          </div>
        </div>
      )}
      {error && <div className="banner error">{error}</div>}
      <ul className="media-list">
        {takes.map((t) => (
          <li key={t.id}>
            <button className="media-name" onClick={() => setPreview(preview?.id === t.id ? null : t)} title="Preview">
              {kindIcon[t.kind]} {t.label || t.id}
            </button>
            <span className="muted small">
              {t.durationSec.toFixed(1)}s{t.syncGroup ? ' · synced pair' : ''}
              {t.panelIds ? ' · teleprompter' : t.panelId && panelName(t.panelId) ? ` · ${panelName(t.panelId)}` : ''}
            </span>
            <button className="link" onClick={() => editNote(t)}>
              {t.note ? 'Note' : 'Add note'}
            </button>
            <button className="link" onClick={() => remove(t)}>
              Delete
            </button>
            {t.note && <div className="media-note">{t.note}</div>}
            {preview?.id === t.id &&
              (t.kind === 'voice' ? (
                <audio src={fileUrl(id, `media/${t.file}`)} controls autoPlay />
              ) : (
                <video src={fileUrl(id, `media/${t.file}`)} controls autoPlay playsInline />
              ))}
          </li>
        ))}
        {takes.length === 0 && <li className="muted small">Nothing yet.</li>}
      </ul>
      {recording && <Recorder id={id} panels={panels} onClose={() => setRecording(false)} />}
    </section>
  );
};
