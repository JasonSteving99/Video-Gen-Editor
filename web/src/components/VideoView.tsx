import React, {useEffect, useMemo, useRef, useState} from 'react';
import {api, fileUrl, formatTime, type RenderStatus} from '../api';
import {syncToScript, placeSegments, totalFrames} from '@studio/runtime/timeline';
import {timeScript, type ScriptTiming} from '@studio/runtime/script';
import {CommentList} from './CommentList';
import {RecordDock, useRecorder} from './RecordDock';
import {ChevronLeft, ChevronRight, Pause, Play} from 'lucide-react';
import type {DirectorAt} from '../director';
import {layoutLabel} from './StoryboardView';
import {useRemotePlayer, type RemotePlayer} from '../usePlayer';
import type {Focus} from '../focus';
import type {Comment, CommentTarget, Phase, ProjectState, Timeline} from '@studio/runtime/types';

// The player itself runs in the session's sandbox (it compiles the agent's scenes there) and is
// embedded here; this view drives it and draws the transport, timeline, comments, and renders.
export const VideoView: React.FC<{
  state: ProjectState;
  render: RenderStatus | null;
  previewUrl: string;
  phase: Phase;
  busy: boolean;
  focus?: Focus | null;
  /** Nobody's here: unload the player so it doesn't keep the sandbox awake. */
  away?: boolean;
  director?: DirectorAt | null;
}> = ({state, render, previewUrl, phase, busy, focus, away, director}) => {
  const {takes} = state;
  const iframe = useRef<HTMLIFrameElement>(null);
  const player = useRemotePlayer(iframe);
  const timing = useMemo(() => (state.script?.lines.length ? timeScript(state.script, takes) : null), [state.script, takes]);
  const timeline = useMemo(() => (state.timeline ? syncToScript(state.timeline, timing) : null), [state.timeline, timing]);
  const [showLyrics, setShowLyrics] = useState(true);
  const [selection, setSelection] = useState<CommentTarget | null>(null);
  const [showResolved, setShowResolved] = useState(false);
  const duration = timeline ? totalFrames(timeline) : 1;
  const {frame, seek} = player;
  const recorder = useRecorder(state);

  // The agent asked to show a frame (show_user).
  useEffect(() => {
    if (focus?.view === 'video' && typeof focus.frame === 'number' && player.info && player.info !== 'empty') seek(focus.frame);
  }, [focus?.nonce, player.info]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => player.send({type: 'lyrics', show: showLyrics}), [showLyrics, player.info]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!timeline) {
    return (
      <div className="board-empty">
        <div className="ghost-player" aria-hidden />
        <h1>{director?.area === 'video' ? 'The director is building the video' : 'No video yet'}</h1>
        <p>
          {phase !== 'video'
            ? 'Approve the storyboard and then the script; the director then turns each panel into an animated scene here.'
            : busy
              ? 'The director is building scenes. The player appears as soon as timeline.json exists.'
              : 'Ask the director to build the video from the storyboard.'}
        </p>
      </div>
    );
  }

  const fps = timeline.fps;
  const videoComments = state.comments.filter((c) => c.target.kind === 'frame' || c.target.kind === 'range' || c.target.kind === 'general');
  const visible = videoComments.filter((c) => showResolved || !c.resolved);
  const select = (c: Comment) => {
    setSelection(c.target);
    if (c.target.kind === 'frame') seek(c.target.frame);
    if (c.target.kind === 'range') seek(c.target.startFrame);
  };

  return (
    <div className="video-view">
      {recorder.element}
      {player.errors.length > 0 && (
        <div className="banner error">
          {player.errors.map((e) => (
            <div key={e}>{e}</div>
          ))}
        </div>
      )}
      <div className={`player-wrap ${director?.area === 'video' ? 'director-here' : ''}`} style={{aspectRatio: `${timeline.width} / ${timeline.height}`}}>
        {director?.area === 'video' && <span className="presence-tag">Director: {director.doing.toLowerCase()}</span>}
        {away ? (
          <div className="player-loading">The player is unloaded while you’re away.</div>
        ) : (
          <>
            <iframe ref={iframe} src={previewUrl} title="Video preview" allow="autoplay; fullscreen" />
            {!player.info && <div className="player-loading">Loading the player…</div>}
          </>
        )}
      </div>
      <Transport player={player} frame={frame} duration={duration} fps={fps} />
      {timing && (
        <label className="small muted lyrics-toggle">
          <input type="checkbox" checked={showLyrics} onChange={(e) => setShowLyrics(e.target.checked)} /> Show script over the player (preview only)
        </label>
      )}
      <Scrubber
        state={state}
        timeline={timeline}
        timing={timing}
        frame={frame}
        duration={duration}
        selection={selection}
        comments={visible}
        onSeek={seek}
        onSelect={setSelection}
        onPickComment={select}
      />
      <div className="video-lower">
        {recorder.timing && (
          <RecordDock
            recorder={recorder}
            title="Takes"
            className="card record-card"
            hint={
              recorder.coverage.size < recorder.scripted.length
                ? 'Until a frame is recorded, the video plays it silently on the planned timing. Record it here; the video re-times itself to your delivery.'
                : 'Every frame is recorded. Re-record any frame and the video re-times itself to the new take.'
            }
          />
        )}
        <section className="card">
          <div className="card-head">
            <h3>Comments</h3>
            <label className="small muted">
              <input type="checkbox" checked={showResolved} onChange={(e) => setShowResolved(e.target.checked)} /> Show resolved
            </label>
          </div>
          <p className="hint">Click the timeline to pick a frame, or drag across it to pick a range.</p>
          <CommentList
            comments={visible}
            fps={fps}
            showTarget
            onSelect={select}
            newTarget={selection ?? {kind: 'frame', frame}}
            onAdd={(text) => api(`/api/project/comments`, {body: {target: selection ?? {kind: 'frame', frame}, text}})}
          />
        </section>
        <section className="card">
          <div className="card-head">
            <h3>Render</h3>
            <button className="primary small" disabled={render?.progress !== undefined && !render.done && !render.error} onClick={() => api(`/api/project/render`, {body: {}})}>
              Render MP4
            </button>
          </div>
          {render?.progress !== undefined && !render.done && !render.error && (
            <div className="progress">
              <div style={{width: `${Math.round(render.progress * 100)}%`}} />
              <span>{Math.round(render.progress * 100)}%</span>
            </div>
          )}
          {render?.error && <pre className="banner error">{render.error}</pre>}
          <ul className="renders">
            {state.renders.map((r) => (
              <li key={r}>
                <a href={fileUrl(`renders/${r}`)} target="_blank" rel="noreferrer">
                  {r.replace(/T(\d\d)-(\d\d)-(\d\d).*/, ' $1:$2:$3')}
                </a>
                <a className="link" href={fileUrl(`renders/${r}`)} download>
                  Download
                </a>
              </li>
            ))}
            {state.renders.length === 0 && <li className="muted small">No renders yet.</li>}
          </ul>
        </section>
      </div>
    </div>
  );
};

const Transport: React.FC<{player: RemotePlayer; frame: number; duration: number; fps: number}> = ({player, frame, duration, fps}) => {
  const step = (d: number) => player.seek(Math.max(0, Math.min(duration - 1, frame + d)));
  return (
    <div className="transport">
      <button className="ghost" onClick={() => step(-fps)} title="Back 1 second">
        −1s
      </button>
      <button className="ghost" onClick={() => step(-1)} title="Previous frame" aria-label="Previous frame">
        <ChevronLeft size={16} />
      </button>
      <button className="play" onClick={() => player.send({type: 'toggle'})} aria-label={player.playing ? 'Pause' : 'Play'}>
        {player.playing ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" />}
      </button>
      <button className="ghost" onClick={() => step(1)} title="Next frame" aria-label="Next frame">
        <ChevronRight size={16} />
      </button>
      <button className="ghost" onClick={() => step(fps)} title="Forward 1 second">
        +1s
      </button>
      <div className="timecode">
        {formatTime(frame, fps)} <span className="muted">/ {formatTime(duration, fps)}</span>
        <span className="muted small frame-num">frame {frame}</span>
      </div>
    </div>
  );
};

const Scrubber: React.FC<{
  state: ProjectState;
  timeline: Timeline;
  timing: ScriptTiming | null;
  frame: number;
  duration: number;
  selection: CommentTarget | null;
  comments: Comment[];
  onSeek: (f: number) => void;
  onSelect: (t: CommentTarget | null) => void;
  onPickComment: (c: Comment) => void;
}> = ({state, timeline, timing, frame, duration, selection, comments, onSeek, onSelect, onPickComment}) => {
  const bar = useRef<HTMLDivElement>(null);
  const drag = useRef<{start: number; x: number; moved: boolean} | null>(null);
  const placed = placeSegments(timeline);
  const fps = timeline.fps;
  const panels = state.storyboard?.panels ?? [];
  const pct = (f: number) => `${(f / duration) * 100}%`;
  const frameAt = (clientX: number) => {
    const r = bar.current!.getBoundingClientRect();
    return Math.round(Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * (duration - 1));
  };

  const onDown = (e: React.PointerEvent) => {
    (e.target as Element).setPointerCapture(e.pointerId);
    const f = frameAt(e.clientX);
    drag.current = {start: f, x: e.clientX, moved: false};
    onSeek(f);
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    if (Math.abs(e.clientX - d.x) > 4) d.moved = true;
    const f = frameAt(e.clientX);
    if (d.moved) onSelect({kind: 'range', startFrame: Math.min(d.start, f), endFrame: Math.max(d.start, f)});
    onSeek(f);
  };
  const onUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (d && !d.moved) onSelect({kind: 'frame', frame: frameAt(e.clientX)});
  };

  return (
    <div className="scrubber">
      <div className="scrub-track" ref={bar} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp}>
        {placed.map((s) => (
          <div
            key={s.id}
            className={`seg ${s.layout}`}
            style={{left: pct(s.from), width: pct(s.durationInFrames)}}
            title={`${s.scene ?? 'Camera'}, ${layoutLabel[s.layout]}`}
          >
            <span>{panels.find((p) => p.id === s.panelId)?.title ?? s.scene ?? 'Camera'}</span>
            {s.transitionFrames > 0 && <i className="xfade" style={{width: `${(s.transitionFrames / s.durationInFrames) * 100}%`}} />}
          </div>
        ))}
        {selection?.kind === 'range' && <div className="sel-range" style={{left: pct(selection.startFrame), width: pct(selection.endFrame - selection.startFrame)}} />}
        {selection?.kind === 'frame' && <div className="sel-frame" style={{left: pct(selection.frame)}} />}
        <div className="playhead" style={{left: pct(frame)}} />
      </div>
      {timing && (
        <div className="script-lane" title="Script lines, timed">
          {timing.lines.map((l) => (
            <button
              key={l.id}
              className={`lane-line ${l.kind === 'transition' ? 'transition' : ''}`}
              style={{left: pct(l.start * fps), width: pct((l.end - l.start) * fps)}}
              title={`${l.text}${l.cue ? `\n↳ ${l.cue}` : ''}`}
              onClick={() => onSeek(Math.round(l.start * fps))}
            >
              {l.text}
            </button>
          ))}
        </div>
      )}
      <div className="markers">
        {comments.map((c) =>
          c.target.kind === 'frame' || c.target.kind === 'range' ? (
            <button
              key={c.id}
              className={`marker ${c.resolved ? 'resolved' : ''} ${c.target.kind}`}
              style={
                c.target.kind === 'frame'
                  ? {left: pct(c.target.frame)}
                  : {left: pct(c.target.startFrame), width: pct(c.target.endFrame - c.target.startFrame)}
              }
              title={c.text}
              onClick={() => onPickComment(c)}
            />
          ) : null,
        )}
      </div>
    </div>
  );
};
