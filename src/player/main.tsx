// The player page the studio runtime serves at "/". The web app embeds it in an iframe and drives it
// over postMessage (see protocol.ts): it compiles the project's scenes with Vite on this origin,
// re-importing each one when the agent edits it, and plays the timeline with Remotion's Player.
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {Player, type PlayerRef} from '@remotion/player';
import {VideoComposition, type CompositionProps} from '../runtime/VideoComposition';
import {syncToScript, totalFrames} from '../runtime/timeline';
import {lineAt, timeScript, type ScriptTiming} from '../runtime/script';
import type {ProjectState, SceneComponent} from '../runtime/types';
import {KaraokeLine} from '../ui/KaraokeLine';
import {PipResizer} from './PipResizer';
import {APP_SOURCE, PLAYER_SOURCE, type Envelope, type PlayerCommand, type PlayerEvent} from './protocol';
import './player.css';

const post = (event: PlayerEvent) => window.parent.postMessage({...event, source: PLAYER_SOURCE}, '*');

function useProject() {
  const [state, setState] = useState<ProjectState | null>(null);
  const [project, setProject] = useState<string | null>(null);
  useEffect(() => {
    fetch('/health')
      .then((r) => r.json())
      .then((h: {project: string}) => setProject(h.project));
    const source = new EventSource('/api/project/events');
    source.addEventListener('state', (e) => setState(JSON.parse((e as MessageEvent).data)));
    return () => source.close();
  }, []);
  return {state, project};
}

/** Imports the project's scene files (outside Vite's root, hence /@fs), again whenever one changes. */
function useScenes(project: string | null, files: ProjectState['scenes'] | undefined) {
  const [scenes, setScenes] = useState<Record<string, SceneComponent>>({});
  const [errors, setErrors] = useState<string[]>([]);
  const key = JSON.stringify(files ?? []);
  useEffect(() => {
    if (!project) return;
    let live = true;
    Promise.all(
      (files ?? []).map(async (s) => {
        try {
          const mod = await import(/* @vite-ignore */ `/@fs${project}/scenes/${s.file}?t=${Math.round(s.mtime)}`);
          return {name: s.name, scene: mod.default as SceneComponent};
        } catch (error) {
          return {name: s.name, error: `${s.file}: ${(error as Error).message}`};
        }
      }),
    ).then((results) => {
      if (!live) return;
      const next: Record<string, SceneComponent> = {};
      for (const r of results) if (r.scene) next[r.name] = r.scene;
      setScenes(next);
      setErrors(results.flatMap((r) => (r.error ? [r.error] : [])));
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, key]);
  return {scenes, errors};
}

const App: React.FC = () => {
  const {state, project} = useProject();
  const {scenes, errors} = useScenes(project, state?.scenes);
  const takes = state?.takes ?? [];
  const [resize, setResize] = useState<{segmentId: string; pipSize: number; saved?: boolean} | null>(null);
  useEffect(() => setResize((r) => (r?.saved ? null : r)), [state?.timeline]);
  const timing = useMemo<ScriptTiming | null>(() => (state?.script?.lines.length ? timeScript(state.script, takes) : null), [state?.script, takes]);
  const timeline = useMemo(() => {
    const base = state?.timeline;
    if (!base) return null;
    const resized = resize ? {...base, segments: base.segments.map((s) => (s.id === resize.segmentId ? {...s, pipSize: resize.pipSize} : s))} : base;
    return syncToScript(resized, timing);
  }, [state?.timeline, resize, timing]);
  const mediaUrl = useCallback((file: string) => `/files/media/${file}`, []);
  const inputProps = useMemo<CompositionProps | null>(() => (timeline ? {timeline, scenes, takes, mediaUrl, timing} : null), [timeline, scenes, takes, mediaUrl, timing]);
  const duration = timeline ? totalFrames(timeline) : 1;
  const player = useRef<PlayerRef>(null);
  const [frame, setFrame] = useState(0);
  const [lyrics, setLyrics] = useState(true);

  const onResize = (segmentId: string, pipSize: number, commit: boolean) => {
    setResize({segmentId, pipSize});
    if (!commit) return;
    fetch(`/api/project/segments/${segmentId}`, {method: 'PATCH', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({pipSize})})
      .then((r) => (r.ok ? setResize((x) => (x ? {...x, saved: true} : x)) : Promise.reject(new Error(r.statusText))))
      .catch(() => setResize(null));
  };

  // Tell the app what it is looking at.
  useEffect(() => {
    if (!state) return;
    if (!timeline) post({type: 'empty'});
    else post({type: 'ready', durationInFrames: duration, fps: timeline.fps, width: timeline.width, height: timeline.height});
  }, [state, timeline, duration]);
  useEffect(() => post({type: 'errors', errors}), [errors]);

  // Commands from the app.
  useEffect(() => {
    const onMessage = (e: MessageEvent<Envelope<PlayerCommand>>) => {
      const m = e.data;
      if (!m || m.source !== APP_SOURCE) return;
      const p = player.current;
      if (m.type === 'lyrics') setLyrics(m.show);
      if (!p) return;
      if (m.type === 'seek') {
        p.pause();
        p.seekTo(Math.max(0, Math.min(duration - 1, Math.round(m.frame))));
      } else if (m.type === 'play') p.play();
      else if (m.type === 'pause') p.pause();
      else if (m.type === 'toggle') p.toggle();
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [duration]);

  // Events to the app.
  const ready = !!inputProps;
  useEffect(() => {
    const p = player.current;
    if (!p) return;
    const onFrame = (e: {detail: {frame: number}}) => {
      setFrame(e.detail.frame);
      post({type: 'frame', frame: e.detail.frame});
    };
    const onPlay = () => post({type: 'play'});
    const onPause = () => post({type: 'pause'});
    p.addEventListener('frameupdate', onFrame);
    p.addEventListener('seeked', onFrame);
    p.addEventListener('play', onPlay);
    p.addEventListener('pause', onPause);
    p.addEventListener('ended', onPause);
    return () => {
      p.removeEventListener('frameupdate', onFrame);
      p.removeEventListener('seeked', onFrame);
      p.removeEventListener('play', onPlay);
      p.removeEventListener('pause', onPause);
      p.removeEventListener('ended', onPause);
    };
  }, [ready]);

  if (!state) return <div className="player-empty">Connecting to the studio…</div>;
  if (!timeline || !inputProps) return <div className="player-empty">No video yet</div>;
  const line = timing && lyrics ? timing.lines[lineAt(timing, frame / timeline.fps)] : undefined;
  const t = frame / timeline.fps;

  return (
    <div className="player-root">
      <div className="player-box" style={{aspectRatio: `${timeline.width} / ${timeline.height}`}}>
        <Player
          ref={player}
          component={VideoComposition}
          inputProps={inputProps}
          durationInFrames={duration}
          fps={timeline.fps}
          compositionWidth={timeline.width}
          compositionHeight={timeline.height}
          style={{width: '100%', height: '100%'}}
          acknowledgeRemotionLicense
          clickToPlay
          doubleClickToFullscreen
          spaceKeyToPlayOrPause
        />
        <PipResizer player={player} timeline={timeline} takes={takes} frame={frame} onResize={onResize} />
        {line && t <= line.end + (line.pauseAfterSec ?? 0.3) + 0.2 && (
          <div className="lyrics">
            <KaraokeLine key={line.id} words={line.words} t={t} />
          </div>
        )}
      </div>
      {errors.length > 0 && (
        <div className="player-errors">
          {errors.map((e) => (
            <div key={e}>{e}</div>
          ))}
        </div>
      )}
    </div>
  );
};

createRoot(document.getElementById('root')!).render(<App />);
