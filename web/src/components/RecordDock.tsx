import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {Circle, Play} from 'lucide-react';
import {timeScript} from '@studio/runtime/script';
import type {LineMark, ProjectState, Take} from '@studio/runtime/types';
import {COUNTDOWN_SEC, Teleprompter, scriptRange, type Pace} from './Teleprompter';
import {newSyncGroup, openCamera, openScreen, record, uploadTake, type Recording} from '../recording';

// Recording teleprompter takes, shared by the Script and Video pages: which frames are recorded,
// the controls to rehearse or record some of them, and the teleprompter session itself.

const PACE_KEY = 'storyboard-studio:pace';
const loadPace = (): Pace => {
  try {
    return localStorage.getItem(PACE_KEY) === 'manual' ? 'manual' : 'auto';
  } catch {
    return 'auto';
  }
};

export type Recorder = ReturnType<typeof useRecorder>;

/** Recording state for a project: coverage, the selected frames, options, and the open session. */
export function useRecorder(state: ProjectState) {
  const timing = useMemo(() => (state.script?.lines.length ? timeScript(state.script) : null), [state.script]);
  const panels = state.storyboard?.panels ?? [];
  const scripted = timing ? panels.filter((p) => timing.lines.some((l) => l.panelId === p.id)) : [];
  const [session, setSession] = useState<Session | null>(null);
  const [picked, setPicked] = useState<string[] | null>(null);
  const [withScreen, setWithScreen] = useState(false);
  const [pace, setPaceState] = useState<Pace>(loadPace);
  const setPace = (p: Pace) => {
    setPaceState(p);
    try {
      localStorage.setItem(PACE_KEY, p);
    } catch {
      /* remembered for this visit only */
    }
  };
  const selected = picked ?? scripted.map((p) => p.id);
  // The newest teleprompter take covering each panel is what the video plays there.
  const coverage = new Map<string, Take>();
  for (const t of [...state.takes].sort((x, y) => y.createdAt.localeCompare(x.createdAt))) {
    if (t.kind !== 'camera' && t.kind !== 'voice') continue;
    for (const pid of t.panelIds ?? (t.fullTake ? scripted.map((p) => p.id) : [])) if (!coverage.has(pid)) coverage.set(pid, t);
  }
  const begin = (mode: Session['mode'], panelIds = selected) =>
    setSession({mode, panelIds: scripted.filter((p) => panelIds.includes(p.id)).map((p) => p.id), withScreen, pace});
  const toggle = (pid: string) => setPicked(selected.includes(pid) ? selected.filter((x) => x !== pid) : [...selected, pid]);
  const element = session ? <PrompterSession state={state} session={session} onClose={() => setSession(null)} /> : null;
  return {timing, panels, scripted, coverage, selected, toggle, selectAll: () => setPicked(null), withScreen, setWithScreen, pace, setPace, begin, element};
}

/** The record controls: frames to record, pacing, screen capture, Rehearse and Record. Render
 *  `recorder.element` (the teleprompter session) at the page's root. */
export const RecordDock: React.FC<{recorder: Recorder; title?: string; hint?: React.ReactNode; className?: string}> = ({recorder: r, title = 'Record', hint, className = 'record-dock'}) => {
  const all = r.selected.length === r.scripted.length;
  return (
    <section className={className} aria-label="Record">
      <div className="record-dock-head">
        <h2>{title}</h2>
        <span className="record-progress">
          {r.coverage.size} of {r.scripted.length} frames recorded
        </span>
      </div>
      <p className="hint">
        {hint ??
          'One take of the whole script looks most natural. Speak at your own pace: the video re-times itself to when you actually said each word. If you stumble, re-record only the frames that need it.'}
      </p>
      <div className="coverage">
        {r.scripted.map((p) => {
          const take = r.coverage.get(p.id);
          return (
            <button
              key={p.id}
              className={`cover-chip ${r.selected.includes(p.id) ? 'on' : ''} ${take ? 'done' : ''}`}
              onClick={() => r.toggle(p.id)}
              title={take ? `Recorded in “${take.label}”` : 'Not recorded yet'}
            >
              <span className="cover-dot" /> {r.panels.indexOf(p) + 1}. {p.title}
            </button>
          );
        })}
        {!all && (
          <button className="link" onClick={r.selectAll}>
            Select all
          </button>
        )}
      </div>
      <div className="pace-row">
        <span className="pace-label">Teleprompter</span>
        <div className="segmented" role="radiogroup" aria-label="Teleprompter pacing">
          <button role="radio" aria-checked={r.pace === 'auto'} className={r.pace === 'auto' ? 'active' : ''} onClick={() => r.setPace('auto')}>
            Follow the ball
          </button>
          <button role="radio" aria-checked={r.pace === 'manual'} className={r.pace === 'manual' ? 'active' : ''} onClick={() => r.setPace('manual')}>
            Space for next line
          </button>
        </div>
        <span className="pace-note">
          {r.pace === 'manual' ? 'You move to each line when you’re ready; take your time.' : 'Lines move on the planned timing.'}
        </span>
      </div>
      <div className="script-actions">
        <label className="small">
          <input type="checkbox" checked={r.withScreen} onChange={(e) => r.setWithScreen(e.target.checked)} /> Also record my screen
        </label>
        <div className="spacer" />
        <button disabled={!r.selected.length} onClick={() => r.begin('rehearse')}>
          <Play size={14} /> Rehearse
        </button>
        <button className="record" disabled={!r.selected.length} onClick={() => r.begin('record')}>
          <Circle size={14} fill="currentColor" /> {all ? 'Record the whole script' : `Record ${r.selected.length} frame${r.selected.length > 1 ? 's' : ''}`}
        </button>
      </div>
    </section>
  );
};

/** Whether a panel is recorded and whether the video's timing follows that take yet. */
export const TakeStatus: React.FC<{take?: Take}> = ({take}) => {
  if (!take) return <span className="small muted">not recorded</span>;
  const a = take.alignment;
  const [text, title] =
    a?.status === 'done'
      ? [
          '✓ Recorded and timed to your take',
          `The video follows when you actually said each word (${Math.round((a.matched ?? 0) * 100)}% of words heard${a.markedLines ? `; ${a.markedLines} line${a.markedLines > 1 ? 's' : ''} placed where you pressed Space` : ''}).`,
        ]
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

type Session = {mode: 'rehearse' | 'record'; panelIds: string[]; withScreen: boolean; pace: Pace};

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
  const [result, setResult] = useState<{camera: Blob; screen?: Blob; trim: number; screenTrim: number; marks?: LineMark[]} | null>(null);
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

  const finish = useCallback(async (marks?: LineMark[]) => {
    const a = active.current;
    const z = zero;
    if (!recording) return onClose();
    if (!a || z === null) return;
    active.current = null;
    try {
      const [cameraBlob, screenBlob] = await Promise.all([a.camera.stop(), a.screen?.stop()]);
      a.screenStream?.getTracks().forEach((t) => t.stop());
      setResult({camera: cameraBlob, screen: screenBlob, trim: (z - a.start) / 1000, screenTrim: (z - a.screenStart) / 1000, marks});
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
        uploadTake(result.camera, {...common, kind: 'camera', trimStartSec: result.trim, label, syncGroup, lineMarks: result.marks}),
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
        pace={session.pace}
        background={recording ? <video key="live" ref={live} autoPlay muted playsInline className="mirror" /> : undefined}
        badge={<span className="rec-badge static">{recording ? `● REC${session.withScreen ? ' + SCREEN' : ''}` : 'REHEARSAL'}</span>}
        onEnd={finish}
        onCancel={cancel}
        cancelLabel={recording ? 'Cancel take' : 'Close'}
      />
    );
  }

  return createPortal(
    <div className="modal-backdrop recorder-backdrop">
      <div className="modal recorder">
        <div className="modal-head">
          <h2>Record {label}</h2>
          <button className="ghost" onClick={onClose}>
            ✕
          </button>
        </div>
        <p className="muted">
          {session.pace === 'manual' ? (
            <>
              {range.last - range.first + 1} lines on the teleprompter, at your pace. After a {COUNTDOWN_SEC}-second countdown the current line sits at the top of the screen, right under your
              camera. Read it, then press <kbd>Space</kbd> for the next one (<kbd>←</kbd> goes back); Space on the last line ends the take. Esc cancels.
            </>
          ) : (
            <>
              {(range.until - range.from).toFixed(0)}s on the teleprompter. After a {COUNTDOWN_SEC}-second countdown the current line sits at the top of the screen, right under your camera,
              and the ball lands on each word when you should say it. Recording stops on its own; Esc cancels.
            </>
          )}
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
    </div>,
    document.body,
  );
};
