import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Player, type PlayerRef} from '@remotion/player';
import {api, fileUrl, formatTime, useScenes, type RenderStatus} from '../api';
import {VideoComposition, type CompositionProps} from '../runtime/VideoComposition';
import {placeSegments, syncToScript, totalFrames} from '../runtime/timeline';
import {lineAt, timeScript, type ScriptTiming} from '../runtime/script';
import {KaraokeLine} from './Teleprompter';
import {CommentList} from './CommentList';
import {PipResizer} from './PipResizer';
import {layoutLabel} from './StoryboardView';
import type {Comment, CommentTarget, ProjectState, Timeline} from '../runtime/types';

export const VideoView: React.FC<{id: string; state: ProjectState; render: RenderStatus | null}> = ({id, state, render}) => {
  const {takes} = state;
  const {scenes, errors} = useScenes(id, state.scenes);
  // A thumbnail size being dragged, shown before it is saved; cleared once the saved timeline arrives.
  const [resize, setResize] = useState<{segmentId: string; pipSize: number; saved?: boolean} | null>(null);
  const [resizeError, setResizeError] = useState('');
  useEffect(() => setResize((r) => (r?.saved ? null : r)), [state.timeline]);
  const timing = useMemo(() => (state.script?.lines.length ? timeScript(state.script) : null), [state.script]);
  // The timeline as played: the dragged thumbnail size applied, and segments sized from the script when syncToScript is on.
  const timeline = useMemo(() => {
    const resized =
      state.timeline && resize
        ? {...state.timeline, segments: state.timeline.segments.map((s) => (s.id === resize.segmentId ? {...s, pipSize: resize.pipSize} : s))}
        : state.timeline;
    return resized ? syncToScript(resized, timing) : null;
  }, [state.timeline, resize, timing]);
  const [showLyrics, setShowLyrics] = useState(true);
  const onResize = (segmentId: string, pipSize: number, commit: boolean) => {
    setResize({segmentId, pipSize});
    if (!commit) return;
    setResizeError('');
    api(`/api/projects/${id}/segments/${segmentId}`, {method: 'PATCH', body: {pipSize}})
      .then(() => setResize((r) => (r ? {...r, saved: true} : r)))
      .catch((e: Error) => {
        setResize(null);
        setResizeError(`Could not save the thumbnail size: ${e.message}`);
      });
  };
  const player = useRef<PlayerRef>(null);
  const [frame, setFrame] = useState(0);
  const [selection, setSelection] = useState<CommentTarget | null>(null);
  const [showResolved, setShowResolved] = useState(false);

  const mediaUrl = useCallback((file: string) => fileUrl(id, `media/${file}`), [id]);
  const inputProps = useMemo<CompositionProps | null>(() => (timeline ? {timeline, scenes, takes, mediaUrl, timing} : null), [timeline, scenes, takes, mediaUrl, timing]);
  const duration = timeline ? totalFrames(timeline) : 1;
  const ready = !!inputProps;

  useEffect(() => {
    const p = player.current;
    if (!p) return;
    const onFrame = (e: {detail: {frame: number}}) => setFrame(e.detail.frame);
    p.addEventListener('frameupdate', onFrame);
    p.addEventListener('seeked', onFrame);
    return () => {
      p.removeEventListener('frameupdate', onFrame);
      p.removeEventListener('seeked', onFrame);
    };
  }, [ready]);

  const seek = (f: number) => {
    player.current?.pause();
    player.current?.seekTo(Math.max(0, Math.min(duration - 1, Math.round(f))));
  };

  if (!timeline || !inputProps) {
    return (
      <div className="empty">
        <h2>No video yet</h2>
        <p className="muted">
          {state.meta.phase === 'storyboard'
            ? 'Approve the storyboard and the director will turn each panel into an animated scene here.'
            : state.running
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
      {errors.length > 0 && (
        <div className="banner error">
          {errors.map((e) => (
            <div key={e}>{e}</div>
          ))}
        </div>
      )}
      <div className="player-wrap">
        <Player
          ref={player}
          component={VideoComposition}
          inputProps={inputProps}
          durationInFrames={duration}
          fps={fps}
          compositionWidth={timeline.width}
          compositionHeight={timeline.height}
          style={{width: '100%', aspectRatio: `${timeline.width} / ${timeline.height}`}}
          acknowledgeRemotionLicense
          clickToPlay
          doubleClickToFullscreen
          spaceKeyToPlayOrPause
        />
        <PipResizer player={player} timeline={timeline} takes={takes} frame={frame} onResize={onResize} />
        {timing && showLyrics && <LyricsOverlay timing={timing} t={frame / timeline.fps} />}
      </div>
      {resizeError && <div className="banner error">{resizeError}</div>}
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
        <section className="card">
          <div className="card-head">
            <h3>Comments</h3>
            <label className="small muted">
              <input type="checkbox" checked={showResolved} onChange={(e) => setShowResolved(e.target.checked)} /> Show resolved
            </label>
          </div>
          <p className="hint">Click the timeline to pick a frame, or drag across it to pick a range.</p>
          <CommentList
            id={id}
            comments={visible}
            fps={fps}
            showTarget
            onSelect={select}
            newTarget={selection ?? {kind: 'frame', frame}}
            onAdd={(text) => api(`/api/projects/${id}/comments`, {body: {target: selection ?? {kind: 'frame', frame}, text}})}
          />
        </section>
        <section className="card">
          <div className="card-head">
            <h3>Render</h3>
            <button className="primary small" disabled={render?.progress !== undefined && !render.done && !render.error} onClick={() => api(`/api/projects/${id}/render`, {body: {}})}>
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
                <a href={fileUrl(id, `renders/${r}`)} target="_blank" rel="noreferrer">
                  {r.replace(/T(\d\d)-(\d\d)-(\d\d).*/, ' $1:$2:$3')}
                </a>
                <a className="link" href={fileUrl(id, `renders/${r}`)} download>
                  Download
                </a>
              </li>
            ))}
            {state.renders.length === 0 && <li className="muted small">No renders yet.</li>}
          </ul>
          <h3 className="sub">Takes</h3>
          <ul className="renders">
            {state.takes.map((t) => (
              <li key={t.id}>
                <span>
                  {t.kind === 'camera' ? '🎥' : '🎙'} {t.label || t.id}
                </span>
                <span className="muted small">{t.durationSec.toFixed(1)}s</span>
              </li>
            ))}
            {state.takes.length === 0 && <li className="muted small">No takes yet. Animations play silently until you record narration.</li>}
          </ul>
        </section>
      </div>
    </div>
  );
};

const Transport: React.FC<{player: React.RefObject<PlayerRef | null>; frame: number; duration: number; fps: number}> = ({player, frame, duration, fps}) => {
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    const p = player.current;
    if (!p) return;
    const on = () => setPlaying(true);
    const off = () => setPlaying(false);
    p.addEventListener('play', on);
    p.addEventListener('pause', off);
    p.addEventListener('ended', off);
    return () => {
      p.removeEventListener('play', on);
      p.removeEventListener('pause', off);
      p.removeEventListener('ended', off);
    };
  }, [player]);
  const step = (d: number) => {
    player.current?.pause();
    player.current?.seekTo(Math.max(0, Math.min(duration - 1, frame + d)));
  };
  return (
    <div className="transport">
      <button className="ghost" onClick={() => step(-fps)} title="Back 1 second">
        ⏪
      </button>
      <button className="ghost" onClick={() => step(-1)} title="Previous frame">
        ‹
      </button>
      <button className="play" onClick={() => player.current?.toggle()}>
        {playing ? '❚❚' : '▶'}
      </button>
      <button className="ghost" onClick={() => step(1)} title="Next frame">
        ›
      </button>
      <button className="ghost" onClick={() => step(fps)} title="Forward 1 second">
        ⏩
      </button>
      <div className="timecode">
        {formatTime(frame, fps)} <span className="muted">/ {formatTime(duration, fps)}</span>
        <span className="muted small"> · frame {frame}</span>
      </div>
    </div>
  );
};

const LyricsOverlay: React.FC<{timing: ScriptTiming; t: number}> = ({timing, t}) => {
  const line = timing.lines[lineAt(timing, t)];
  if (!line || t > line.end + (line.pauseAfterSec ?? 0.3) + 0.2) return null;
  return (
    <div className="lyrics">
      <KaraokeLine key={line.id} words={line.words} t={t} />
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
            title={`${s.scene ?? 'camera'} · ${layoutLabel[s.layout]}`}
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
