import React from 'react';
import {AbsoluteFill, Audio, Easing, OffthreadVideo, Sequence, interpolate, useCurrentFrame} from 'remotion';
import {cameraRect, mixRect, placeSegments, sceneRect, segmentAt, type PlacedSegment, type Rect} from './timeline';
import {wordTime, type ScriptTiming} from './script';
import type {SceneComponent, Take, Timeline, TransitionType} from './types';

// A type alias, not an interface, so it satisfies the Player's Record<string, unknown> props constraint.
export type CompositionProps = {
  timeline: Timeline;
  scenes: Record<string, SceneComponent>;
  takes: Take[];
  /** Turns a file name in media/ into a URL the video can load. */
  mediaUrl: (file: string) => string;
  /** Script timing, for scenes that time animation to spoken words with at(). */
  timing?: ScriptTiming | null;
};

const ease = Easing.bezier(0.65, 0, 0.35, 1);

export const VideoComposition: React.FC<CompositionProps> = ({timeline, scenes, takes, mediaUrl, timing}) => {
  const placed = placeSegments(timeline);
  const takeById = new Map(takes.map((t) => [t.id, t]));
  return (
    <AbsoluteFill style={{background: timeline.background ?? '#0b0b10', overflow: 'hidden'}}>
      {placed.map((segment, i) =>
        segment.layout === 'camera' || !segment.scene ? null : (
          <Sequence key={segment.id} from={segment.from} durationInFrames={segment.durationInFrames} name={segment.scene} premountFor={30}>
            <SceneSlot segment={segment} Scene={scenes[segment.scene]} timeline={timeline} timing={timing} />
          </Sequence>
        ),
      )}
      <CameraLayer placed={placed} timeline={timeline} takeById={takeById} mediaUrl={mediaUrl} />
      {takeRuns(placed, takeById, 'voice').map((run) => (
        <Sequence key={`voice-${run.take.id}-${run.from}`} from={run.from} durationInFrames={run.durationInFrames} name={`voice ${run.take.id}`}>
          <Audio src={mediaUrl(run.take.file)} trimBefore={run.trimBefore} />
        </Sequence>
      ))}
      {timeline.music ? <Audio src={mediaUrl(takeById.get(timeline.music.src)?.file ?? timeline.music.src)} volume={timeline.music.volume ?? 0.2} loop /> : null}
    </AbsoluteFill>
  );
};

/** One generated scene, placed for its layout and animated in by its transition. */
const SceneSlot: React.FC<{segment: PlacedSegment; Scene?: SceneComponent; timeline: Timeline; timing?: ScriptTiming | null}> = ({
  segment,
  Scene,
  timeline,
  timing,
}) => {
  const frame = useCurrentFrame();
  const at = (lineId: string, word?: string | number) => {
    if (!timing) throw new Error('at() needs script.json');
    return Math.round(wordTime(timing, lineId, word) * timeline.fps) - segment.from;
  };
  const t = segment.transitionFrames > 0 ? ease(Math.min(1, frame / segment.transitionFrames)) : 1;
  const rect = sceneRect(segment.layout, timeline.width, timeline.height);
  return (
    <AbsoluteFill style={{...enterStyle(segment.transition?.type ?? 'cut', t, timeline.width)}}>
      <div style={{position: 'absolute', left: rect.x, top: rect.y, width: rect.w, height: rect.h, overflow: 'hidden'}}>
        {Scene ? (
          <SceneBoundary name={segment.scene!}>
            <Scene durationInFrames={segment.durationInFrames} startFrame={segment.from} at={at} />
          </SceneBoundary>
        ) : (
          <Missing text={`Scene "${segment.scene}" not found in scenes/`} />
        )}
      </div>
    </AbsoluteFill>
  );
};

function enterStyle(type: TransitionType, t: number, width: number): React.CSSProperties {
  if (t >= 1) return {};
  switch (type) {
    case 'cut':
      return {};
    case 'fade':
      return {opacity: t};
    case 'slide':
      return {transform: `translateX(${(1 - t) * width}px)`, boxShadow: '-40px 0 80px rgba(0,0,0,0.45)'};
    case 'wipe':
      return {clipPath: `inset(0 0 0 ${(1 - t) * 100}%)`};
    case 'zoom':
      return {opacity: t, transform: `scale(${1.18 - 0.18 * t})`};
    case 'morph':
      return {opacity: t, transform: `scale(${0.9 + 0.1 * t})`, filter: `blur(${(1 - t) * 24}px)`};
  }
}

interface TakeRun {
  take: Take;
  from: number;
  durationInFrames: number;
  trimBefore: number;
}

/**
 * Consecutive segments that keep playing the same take share one player, so the footage never restarts.
 * A full take is recorded against the script clock, so by default it plays at the segment's own time.
 */
function takeRuns(placed: PlacedSegment[], takeById: Map<string, Take>, kind: Take['kind']): TakeRun[] {
  const runs: TakeRun[] = [];
  for (const s of placed) {
    const take = s.take ? takeById.get(s.take) : undefined;
    if (!take || take.kind !== kind) continue;
    const last = runs[runs.length - 1];
    const start = s.takeStartFrame ?? (take.fullTake ? s.from : undefined);
    const continues =
      last &&
      last.take.id === take.id &&
      s.from <= last.from + last.durationInFrames &&
      (start === undefined || start === last.trimBefore + (s.from - last.from));
    if (continues) {
      last.durationInFrames = Math.max(last.durationInFrames, s.from + s.durationInFrames - last.from);
    } else {
      runs.push({take, from: s.from, durationInFrames: s.durationInFrames, trimBefore: start ?? 0});
    }
  }
  return runs;
}

/** The recorded camera: one layer that glides between full frame, split, thumbnail, and hidden. */
const CameraLayer: React.FC<{
  placed: PlacedSegment[];
  timeline: Timeline;
  takeById: Map<string, Take>;
  mediaUrl: (file: string) => string;
}> = ({placed, timeline, takeById, mediaUrl}) => {
  const frame = useCurrentFrame();
  const runs = takeRuns(placed, takeById, 'camera');
  if (runs.length === 0) return null;

  const {width, height} = timeline.width ? timeline : {width: 1920, height: 1080};
  const rectFor = (s: PlacedSegment): Rect => {
    const hasCamera = s.take && takeById.get(s.take)?.kind === 'camera';
    const r = cameraRect(s.layout, s.pipCorner ?? 'bottom-right', width, height, s.pipSize);
    return hasCamera ? r : {...r, opacity: 0};
  };
  const index = segmentAt(placed, frame);
  const current = placed[index];
  let rect = rectFor(current);
  if (index > 0 && current.transitionFrames > 0 && frame < current.from + current.transitionFrames) {
    const t = ease(interpolate(frame, [current.from, current.from + current.transitionFrames], [0, 1], {extrapolateLeft: 'clamp', extrapolateRight: 'clamp'}));
    rect = mixRect(rectFor(placed[index - 1]), rect, t);
  }
  const framed = rect.radius > 1;
  // Hidden cameras shrink toward their corner as they fade, instead of only fading.
  const scale = 0.6 + 0.4 * rect.opacity;

  return (
    <div
      style={{
        position: 'absolute',
        left: rect.x,
        top: rect.y,
        width: rect.w,
        height: rect.h,
        borderRadius: rect.radius,
        overflow: 'hidden',
        opacity: rect.opacity,
        transform: `scale(${scale})`,
        transformOrigin: rect.x > width / 2 ? (rect.y > height / 2 ? '100% 100%' : '100% 0%') : rect.y > height / 2 ? '0% 100%' : '0% 0%',
        boxShadow: framed ? '0 24px 60px rgba(0,0,0,0.45), 0 0 0 2px rgba(255,255,255,0.14)' : undefined,
        background: '#000',
      }}
    >
      {runs.map((run) => (
        <Sequence key={`${run.take.id}-${run.from}`} from={run.from} durationInFrames={run.durationInFrames} name={`camera ${run.take.id}`} layout="none">
          <OffthreadVideo
            src={mediaUrl(run.take.file)}
            trimBefore={run.trimBefore}
            style={{position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover'}}
          />
        </Sequence>
      ))}
    </div>
  );
};

class SceneBoundary extends React.Component<{name: string; children: React.ReactNode}, {error?: Error}> {
  state: {error?: Error} = {};
  static getDerivedStateFromError(error: Error) {
    return {error};
  }
  render() {
    if (this.state.error) return <Missing text={`Scene "${this.props.name}" crashed: ${this.state.error.message}`} />;
    return this.props.children;
  }
}

const Missing: React.FC<{text: string}> = ({text}) => (
  <AbsoluteFill style={{alignItems: 'center', justifyContent: 'center', background: '#2a0f14', color: '#ffb4b4', fontFamily: 'monospace', fontSize: 36, padding: 80, textAlign: 'center'}}>
    {text}
  </AbsoluteFill>
);
