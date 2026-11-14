import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {api, fileUrl} from '../api';
import {timeScript} from '@studio/runtime/script';
import {CommentList} from './CommentList';
import {COUNTDOWN_SEC, Teleprompter, scriptRange} from './Teleprompter';
import {newSyncGroup, openCamera, openScreen, record, uploadTake, type Recording} from '../recording';
import {Circle, MessageCircle, Play} from 'lucide-react';
import type {DirectorAt} from '../director';
import type {Phase, ProjectState, Take} from '@studio/runtime/types';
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
  const timing = useMemo(() => (script?.lines.length ? timeScript(script) : null), [script]);
  const [session, setSession] = useState<Session | null>(null);
  const [picked, setPicked] = useState<string[] | null>(null);
  const [withScreen, setWithScreen] = useState(false);
  const [commenting, setCommenting] = useState<string | null>(null);
  const panels = state.storyboard?.panels ?? [];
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

  const scripted = panels.filter((p) => timing.lines.some((l) => l.panelId === p.id));
  const selected = picked ?? scripted.map((p) => p.id);
  const all = selected.length === scripted.length;
  // The newest teleprompter take covering each panel is what the video plays there.
  const coverage = new Map<string, Take>();
  for (const t of [...state.takes].sort((x, y) => y.createdAt.localeCompare(x.createdAt))) {
    if (t.kind !== 'camera' && t.kind !== 'voice') continue;
    for (const pid of t.panelIds ?? (t.fullTake ? scripted.map((p) => p.id) : [])) if (!coverage.has(pid)) coverage.set(pid, t);
  }
  const begin = (mode: Session['mode'], panelIds = selected) => setSession({mode, panelIds: scripted.filter((p) => panelIds.includes(p.id)).map((p) => p.id), withScreen});
  const toggle = (pid: string) => setPicked(selected.includes(pid) ? selected.filter((x) => x !== pid) : [...selected, pid]);

  return (
    <div className="script-view">
      <section className="record-dock" aria-label="Record">
        <div className="record-dock-head">
          <h2>Record</h2>
          <span className="record-progress">
            {coverage.size} of {scripted.length} frames recorded
          </span>
        </div>
        <p className="hint">
          One take of the whole script looks most natural. Speak at your own pace: the video re-times itself to when you actually said each word. If you stumble, re-record only the frames that need it.
        </p>
        <div className="coverage">
          {scripted.map((p) => {
            const i = panels.indexOf(p);
            const take = coverage.get(p.id);
            return (
              <button key={p.id} className={`cover-chip ${selected.includes(p.id) ? 'on' : ''} ${take ? 'done' : ''}`} onClick={() => toggle(p.id)} title={take ? `Recorded in “${take.label}”` : 'Not recorded yet'}>
                <span className="cover-dot" /> {i + 1}. {p.title}
              </button>
            );
          })}
          {!all && (
            <button className="link" onClick={() => setPicked(null)}>
              Select all
            </button>
          )}
        </div>
        <div className="script-actions">
          <label className="small">
            <input type="checkbox" checked={withScreen} onChange={(e) => setWithScreen(e.target.checked)} /> Also record my screen
          </label>
          <div className="spacer" />
          <button disabled={!selected.length} onClick={() => begin('rehearse')}>
            <Play size={14} /> Rehearse
          </button>
          <button className="record" disabled={!selected.length} onClick={() => begin('record')}>
            <Circle size={14} fill="currentColor" /> {all ? 'Record the whole script' : `Record ${selected.length} frame${selected.length > 1 ? 's' : ''}`}
          </button>
        </div>
      </section>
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
                  <button className="ghost small" onClick={() => begin('record', [panel.id])}>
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
      {session && <PrompterSession state={state} session={session} onClose={() => setSession(null)} />}
    </div>
  );
};

/** Whether a panel is recorded and whether the video's timing follows that take yet. */
const TakeStatus: React.FC<{take?: Take}> = ({take}) => {
  if (!take) return <span className="small muted">not recorded</span>;
  const a = take.alignment;
  const [text, title] =
    a?.status === 'done'
      ? ['✓ Recorded and timed to your take', `The video follows when you actually said each word (${Math.round((a.matched ?? 0) * 100)}% of words heard).`]
      : a?.status === 'running'
        ? ['✓ Recorded, aligning…', 'Listening to the take to match the video to your pace.']
        : a?.status === 'failed'
          ? ['✓ Recorded, on planned timing', a.error ?? 'Could not align this take.']
          : ['✓ recorded', ''];
  return (
    <span className="small ok" title={title}>
      {text}
    </span>
  );
};

type Session = {mode: 'rehearse' | 'record'; panelIds: string[]; withScreen: boolean};

/**
 * Rehearses or records a range of panels on the teleprompter. Recording starts with the countdown; the
 * server trims the countdown off, so the take's time 0 is script time range.from and it lines up with the
 * script wherever it is used. A screen recorded alongside shares the take's clock.
 */
const PrompterSession: React.FC<{state: ProjectState; session: Session; onClose: () => void}> = ({state, session, onClose}) => {
  const timing = useMemo(() => timeScript(state.script!), [state.script]);
  const panels = state.storyboard?.panels ?? [];
  const range = useMemo(() => scriptRange(timing, session.panelIds)!, [timing, session.panelIds]);
  const recording = session.mode === 'record';
  const [camera, setCamera] = useState<MediaStream | null>(null);
  const [error, setError] = useState('');
  const [zero, setZero] = useState<number | null>(recording ? null : performance.now() + COUNTDOWN_SEC * 1000);
  const [result, setResult] = useState<{camera: Blob; screen?: Blob; trim: number; screenTrim: number} | null>(null);
  const [uploading, setUploading] = useState(false);
  const active = useRef<{camera: Recording; screen?: Recording; screenStream?: MediaStream; start: number; screenStart: number} | null>(null);
  const live = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (!recording) return;
    let current: MediaStream | null = null;
    openCamera(true)
      .then((s) => {
        current = s;
        setCamera(s);
      })
      .catch((e) => setError(`Could not open the camera: ${e.message}`));
    return () => {
      current?.getTracks().forEach((t) => t.stop());
      active.current?.screenStream?.getTracks().forEach((t) => t.stop());
    };
  }, [recording]);

  useEffect(() => {
    if (live.current && camera) live.current.srcObject = camera;
  }, [camera, zero, result]);

  const start = async () => {
    if (!camera) return;
    setError('');
    try {
      // Ask for the screen first: the browser's picker must not eat into the countdown.
      const screenStream = session.withScreen ? await openScreen(false) : undefined;
      const fail = (m: string) => setError(m);
      const screenRec = screenStream ? record(screenStream, fail) : undefined;
      const screenStart = performance.now();
      const cameraRec = record(camera, fail);
      const startAt = performance.now();
      active.current = {camera: cameraRec, screen: screenRec, screenStream, start: startAt, screenStart};
      setResult(null);
      setZero(startAt + COUNTDOWN_SEC * 1000);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const finish = useCallback(async () => {
    const a = active.current;
    const z = zero;
    if (!recording) return onClose();
    if (!a || z === null) return;
    active.current = null;
    try {
      const [cameraBlob, screenBlob] = await Promise.all([a.camera.stop(), a.screen?.stop()]);
      a.screenStream?.getTracks().forEach((t) => t.stop());
      setResult({camera: cameraBlob, screen: screenBlob, trim: (z - a.start) / 1000, screenTrim: (z - a.screenStart) / 1000});
    } catch (e) {
      setError((e as Error).message);
    }
    setZero(null);
  }, [zero, recording, onClose]);

  const cancel = useCallback(() => {
    const a = active.current;
    active.current = null;
    a?.camera.cancel();
    a?.screen?.cancel();
    a?.screenStream?.getTracks().forEach((t) => t.stop());
    if (!recording) onClose();
    setZero(null);
  }, [recording, onClose]);

  const titles = session.panelIds.map((pid) => panels.findIndex((p) => p.id === pid) + 1).filter((n) => n > 0);
  const label = titles.length === panels.length ? 'Whole script' : `Panel${titles.length > 1 ? 's' : ''} ${titles.join(', ')}`;

  const save = async () => {
    if (!result) return;
    setUploading(true);
    try {
      const common = {scriptStartSec: range.from, scriptEndSec: range.until, panelIds: session.panelIds, source: 'recording' as const};
      const syncGroup = result.screen ? newSyncGroup() : undefined;
      await Promise.all([
        uploadTake(result.camera, {...common, kind: 'camera', trimStartSec: result.trim, label, syncGroup}),
        result.screen && uploadTake(result.screen, {...common, kind: 'screen', trimStartSec: result.screenTrim, label: `${label} (screen)`, syncGroup}),
      ]);
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setUploading(false);
    }
  };

  const playbackUrl = useMemo(() => (result ? URL.createObjectURL(result.camera) : null), [result]);
  useEffect(() => () => void (playbackUrl && URL.revokeObjectURL(playbackUrl)), [playbackUrl]);

  if (zero !== null) {
    return (
      <Teleprompter
        timing={timing}
        panels={panels}
        range={range}
        zero={zero}
        background={recording ? <video key="live" ref={live} autoPlay muted playsInline className="mirror" /> : undefined}
        badge={<span className="rec-badge static">{recording ? `● REC${session.withScreen ? ' + SCREEN' : ''}` : 'REHEARSAL'}</span>}
        onEnd={finish}
        onCancel={cancel}
        cancelLabel={recording ? 'Cancel take' : 'Close'}
      />
    );
  }

  return (
    <div className="modal-backdrop">
      <div className="modal recorder">
        <div className="modal-head">
          <h2>Record {label}</h2>
          <button className="ghost" onClick={onClose}>
            ✕
          </button>
        </div>
        <p className="muted">
          {(range.until - range.from).toFixed(0)}s on the teleprompter. After a {COUNTDOWN_SEC}-second countdown the current line sits at the top of the screen, right under your camera,
          and the ball lands on each word when you should say it. Recording stops on its own; Esc cancels.
          {session.withScreen && ' Your browser will ask which screen or window to record first.'}
        </p>
        <div className="rec-stage">
          {result && playbackUrl ? (
            <video key="playback" src={playbackUrl} controls autoPlay playsInline />
          ) : (
            <video key="live" ref={live} autoPlay muted playsInline className="mirror" />
          )}
        </div>
        {result?.screen && <p className="muted small">Screen recording captured too ({(result.screen.size / 1e6).toFixed(1)} MB). It will be kept whole, in sync with this take.</p>}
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
            <button className="record" disabled={!camera} onClick={start}>
              ● Start ({COUNTDOWN_SEC}s countdown)
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
