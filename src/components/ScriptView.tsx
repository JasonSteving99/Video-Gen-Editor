import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {api, fileUrl} from '../api';
import {timeScript} from '../runtime/script';
import {CommentList} from './CommentList';
import {COUNTDOWN_SEC, Teleprompter} from './Teleprompter';
import type {ProjectState} from '../runtime/types';

const fmt = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;

export const ScriptView: React.FC<{id: string; state: ProjectState}> = ({id, state}) => {
  const script = state.script;
  const timing = useMemo(() => (script?.lines.length ? timeScript(script) : null), [script]);
  const [mode, setMode] = useState<'rehearse' | 'record' | null>(null);
  const [commenting, setCommenting] = useState<string | null>(null);
  const panels = state.storyboard?.panels ?? [];

  if (!script || !timing) {
    return (
      <div className="empty">
        <h2>No script yet</h2>
        <p className="muted">
          {state.meta.phase === 'storyboard'
            ? 'Approve the storyboard first. The director then writes the full script, timed line by line, for you to read on the teleprompter.'
            : state.running
              ? 'The director is writing the script.'
              : 'Ask the director to write the script.'}
        </p>
      </div>
    );
  }

  const fullTakes = state.takes.filter((t) => t.fullTake);
  return (
    <div className="script-view">
      <div className="board-head">
        <div>
          <h1>Script</h1>
          <p className="logline">
            One continuous take, read top to bottom. The ball on the teleprompter keeps you in time with the animations.
          </p>
        </div>
        <div className="board-stats">
          <div>
            <b>{timing.lines.length}</b> lines
          </div>
          <div>
            <b>{fmt(timing.duration)}</b> total
          </div>
        </div>
      </div>
      <div className="script-actions">
        <button onClick={() => setMode('rehearse')}>▶ Rehearse on teleprompter</button>
        <button className="record" onClick={() => setMode('record')}>
          ● Record full take
        </button>
        {fullTakes.length > 0 && (
          <span className="muted small">
            {fullTakes.length} full take{fullTakes.length > 1 ? 's' : ''} recorded · latest {fullTakes[fullTakes.length - 1].durationSec.toFixed(1)}s
          </span>
        )}
      </div>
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
                  {panel.image && <img src={fileUrl(id, panel.image)} alt="" />}
                  <div>
                    <div className="label">Panel {panelIndex + 1}</div>
                    <b>{panel.title}</b>
                  </div>
                </div>
              )}
              <div className={`script-line ${line.kind === 'transition' ? 'transition' : ''}`}>
                <span className="mono time">{fmt(line.start)}</span>
                <div className="script-line-body">
                  {line.kind === 'transition' && <span className="layout-chip split">transition</span>}
                  <div className="script-text">{line.text}</div>
                  {line.cue && <div className="motion">↳ {line.cue}</div>}
                  {commenting === line.id && (
                    <CommentList
                      id={id}
                      comments={comments}
                      fps={30}
                      autoFocus
                      newTarget={{kind: 'line', lineId: line.id}}
                      onAdd={(text) => api(`/api/projects/${id}/comments`, {body: {target: {kind: 'line', lineId: line.id}, text}})}
                    />
                  )}
                </div>
                <button className="ghost small" onClick={() => setCommenting(commenting === line.id ? null : line.id)}>
                  💬 {comments.length ? `${open} open` : ''}
                </button>
              </div>
            </React.Fragment>
          );
        })}
      </div>
      {mode === 'rehearse' && <Rehearsal id={id} state={state} onClose={() => setMode(null)} />}
      {mode === 'record' && <FullTakeRecorder id={id} state={state} onClose={() => setMode(null)} />}
    </div>
  );
};

const Rehearsal: React.FC<{id: string; state: ProjectState; onClose: () => void}> = ({id, state, onClose}) => {
  const timing = useMemo(() => timeScript(state.script!), [state.script]);
  const [zero] = useState(() => performance.now() + COUNTDOWN_SEC * 1000);
  return (
    <Teleprompter
      projectId={id}
      timing={timing}
      panels={state.storyboard?.panels ?? []}
      zero={zero}
      onEnd={onClose}
      onCancel={onClose}
      cancelLabel="Close"
      badge={<span className="rec-badge static">REHEARSAL</span>}
    />
  );
};

/**
 * Records the whole script in one take. Recording starts with the countdown; the server trims the
 * countdown off so the take's time 0 is script time 0.
 */
const FullTakeRecorder: React.FC<{id: string; state: ProjectState; onClose: () => void}> = ({id, state, onClose}) => {
  const timing = useMemo(() => timeScript(state.script!), [state.script]);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [error, setError] = useState('');
  const [zero, setZero] = useState<number | null>(null);
  const [result, setResult] = useState<{blob: Blob; trim: number} | null>(null);
  const [uploading, setUploading] = useState(false);
  const recorder = useRef<MediaRecorder | null>(null);
  const recStart = useRef(0);
  const chunks = useRef<Blob[]>([]);
  const live = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    let current: MediaStream | null = null;
    navigator.mediaDevices
      .getUserMedia({audio: {echoCancellation: true, noiseSuppression: true}, video: {width: 1920, height: 1080, facingMode: 'user'}})
      .then((s) => {
        current = s;
        setStream(s);
      })
      .catch((e) => setError(`Could not open the camera: ${e.message}`));
    return () => current?.getTracks().forEach((t) => t.stop());
  }, []);

  useEffect(() => {
    if (live.current && stream) live.current.srcObject = stream;
  }, [stream, zero, result]);

  const start = () => {
    if (!stream) return;
    setError('');
    chunks.current = [];
    const types = ['video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp8,opus', 'video/webm', ''];
    for (const type of types) {
      if (type && !MediaRecorder.isTypeSupported(type)) continue;
      try {
        const rec = new MediaRecorder(stream, type ? {mimeType: type} : undefined);
        rec.ondataavailable = (e) => void (e.data.size && chunks.current.push(e.data));
        rec.onerror = (e) => setError(`Recording failed: ${(e as ErrorEvent).error?.message ?? 'unknown error'}`);
        recStart.current = performance.now();
        rec.start(1000);
        recorder.current = rec;
        setZero(recStart.current + COUNTDOWN_SEC * 1000);
        return;
      } catch {
        // Try the next format.
      }
    }
    setError('This browser could not start recording.');
  };

  const finish = useCallback(() => {
    const rec = recorder.current;
    const z = zero;
    if (!rec || z === null) return;
    recorder.current = null;
    const done = () => {
      setZero(null);
      if (!chunks.current.length) return setError('The browser stopped recording without producing any data.');
      setResult({blob: new Blob(chunks.current, {type: rec.mimeType || chunks.current[0].type}), trim: (z - recStart.current) / 1000});
    };
    if (rec.state === 'inactive') return done();
    rec.onstop = done;
    rec.stop();
  }, [zero]);

  const cancel = useCallback(() => {
    const rec = recorder.current;
    recorder.current = null;
    if (rec && rec.state !== 'inactive') {
      rec.onstop = null;
      rec.stop();
    }
    setZero(null);
  }, []);

  const save = async () => {
    if (!result) return;
    setUploading(true);
    try {
      const form = new FormData();
      form.append('file', result.blob, `take.${result.blob.type.includes('mp4') ? 'mp4' : 'webm'}`);
      form.append('kind', 'camera');
      form.append('fullTake', 'true');
      form.append('trimStartSec', String(result.trim));
      form.append('label', 'Full take');
      await api(`/api/projects/${id}/takes`, {body: form});
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setUploading(false);
    }
  };

  const playbackUrl = useMemo(() => (result ? URL.createObjectURL(result.blob) : null), [result]);
  useEffect(() => () => void (playbackUrl && URL.revokeObjectURL(playbackUrl)), [playbackUrl]);

  if (zero !== null) {
    return (
      <Teleprompter
        projectId={id}
        timing={timing}
        panels={state.storyboard?.panels ?? []}
        zero={zero}
        background={<video key="live" ref={live} autoPlay muted playsInline className="mirror" />}
        badge={<span className="rec-badge static">● REC</span>}
        onEnd={finish}
        onCancel={cancel}
        cancelLabel="Cancel take"
      />
    );
  }

  return (
    <div className="modal-backdrop">
      <div className="modal recorder">
        <div className="modal-head">
          <h2>Record the full take</h2>
          <button className="ghost" onClick={onClose}>
            ✕
          </button>
        </div>
        <p className="muted">
          Read the whole script in one go ({timing.duration.toFixed(0)}s). After a {COUNTDOWN_SEC}-second countdown the current line appears at the top of the screen, right under your
          camera, and the ball lands on each word when you should say it. Recording stops on its own at the end; Esc cancels.
        </p>
        <div className="rec-stage">
          {result && playbackUrl ? (
            <video key="playback" src={playbackUrl} controls autoPlay playsInline />
          ) : (
            <video key="live" ref={live} autoPlay muted playsInline className="mirror" />
          )}
        </div>
        {error && <div className="banner error">{error}</div>}
        <div className="modal-foot">
          {result ? (
            <>
              <button onClick={() => setResult(null)} disabled={uploading}>
                Retake
              </button>
              <button className="primary" onClick={save} disabled={uploading}>
                {uploading ? 'Processing…' : 'Use this take'}
              </button>
            </>
          ) : (
            <button className="record" disabled={!stream} onClick={start}>
              ● Start ({COUNTDOWN_SEC}s countdown)
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
