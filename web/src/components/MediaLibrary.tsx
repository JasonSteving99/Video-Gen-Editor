import React, {useRef, useState} from 'react';
import {Mic, Monitor, Upload, Video, X, Circle} from 'lucide-react';
import {api, fileUrl} from '../api';
import {uploadTake} from '../recording';
import {Recorder} from './Recorder';
import type {ProjectState, Take} from '@studio/runtime/types';

const kindIcon: Record<Take['kind'], React.ReactNode> = {camera: <Video size={14} />, voice: <Mic size={14} />, screen: <Monitor size={14} />};

/**
 * Every recording and upload in the project. Files are never cut: the video points into them, so any
 * part of a clip can be brought back later.
 */
export const MediaLibrary: React.FC<{state: ProjectState; onClose?: () => void}> = ({state, onClose}) => {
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
      await uploadTake(pending, {kind, note, panelId, source: 'upload', label: pending.name.replace(/\.\w+$/, '')});
      setPending(null);
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  };
  const remove = async (t: Take) => {
    if (!confirm(`Delete “${t.label || t.id}”? The file is deleted too.`)) return;
    await api(`/api/project/takes/${t.id}`, {method: 'DELETE'});
  };
  const editNote = async (t: Take) => {
    const next = prompt('What is in this clip? The director reads this.', t.note ?? '');
    if (next !== null) await api(`/api/project/takes/${t.id}`, {method: 'PATCH', body: {note: next}});
  };

  const takes = [...state.takes].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return (
    <section className="media-library">
      <header className="float-head">
        <h2>Media</h2>
        {onClose && (
          <button className="icon" onClick={onClose} aria-label="Close media">
            <X size={16} />
          </button>
        )}
      </header>
      <div className="media-body">
        <div className="media-actions">
          <button onClick={() => setRecording(true)}>
            <Circle size={14} className="rec-icon" /> Record
          </button>
          <button onClick={() => input.current?.click()}>
            <Upload size={14} /> Upload
          </button>
          <input ref={input} type="file" accept="video/*,audio/*" hidden onChange={(e) => e.target.files?.[0] && pick(e.target.files[0])} onClick={(e) => ((e.target as HTMLInputElement).value = '')} />
        </div>
        <p className="hint">Screen recordings and clips the director can cut to. Files stay whole; the video only points into them.</p>
      {pending && (
        <div className="upload-form">
          <div className="small">
            <b>{pending.name}</b> ({(pending.size / 1e6).toFixed(1)} MB)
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
              {t.durationSec.toFixed(1)}s{t.syncGroup ? ', synced pair' : ''}
              {t.panelIds ? ', teleprompter take' : t.panelId && panelName(t.panelId) ? `, for ${panelName(t.panelId)}` : ''}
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
                <audio src={fileUrl(`media/${t.file}`)} controls autoPlay />
              ) : (
                <video src={fileUrl(`media/${t.file}`)} controls autoPlay playsInline />
              ))}
          </li>
        ))}
        {takes.length === 0 && <li className="media-empty">No clips yet. Record your screen or camera, or upload a video.</li>}
      </ul>
      </div>
      {recording && <Recorder panels={panels} onClose={() => setRecording(false)} />}
    </section>
  );
};
