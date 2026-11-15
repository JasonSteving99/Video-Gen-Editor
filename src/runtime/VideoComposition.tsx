import React from 'react';
import {AbsoluteFill, Audio, Easing, OffthreadVideo, Sequence, interpolate, useCurrentFrame} from 'remotion';
import {cameraRect, mixRect, placeSegments, sceneRect, segmentAt, type PlacedSegment, type Rect} from './timeline';
import {wordTime, type ScriptTiming} from './script';
import {clockAnchors, resolveSpeakerTakes, segmentRun, takeRuns, type SourceRun} from './media';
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

export const VideoComposition: React.FC<CompositionProps> = ({timeline: given, scenes, takes, mediaUrl, timing}) => {
  const timeline = resolveSpeakerTakes(given, takes);
  const placed = placeSegments(timeline);
  const takeById = new Map(takes.map((t) => [t.id, t]));
  const anchors = clockAnchors(placed, takeById, timeline.fps, timing?.spans);
  const renderSlot = (segment: PlacedSegment) => {
    const screenTake = segment.screen ? takeById.get(segment.screen) : undefined;
    const screen = screenTake ? segmentRun(segment, screenTake, segment.screenStartFrame, anchors, timeline.fps) : null;
    const speaker = segment.take ? takeById.get(segment.take) : undefined;
    return (
      <Sequence key={segment.id} from={segment.from} durationInFrames={segment.durationInFrames} name={segment.scene ?? segment.screen} premountFor={30}>
        <SceneSlot
          segment={segment}
          Scene={segment.scene ? scenes[segment.scene] : undefined}
          timeline={timeline}
          timing={timing}
          screen={
            segment.screen
              ? {
                  src: screenTake ? mediaUrl(screenTake.file) : null,
                  run: screen,
                  volume: segment.screenVolume ?? (speaker ? 0 : 1),
                }
              : undefined
          }
        />
      </Sequence>
    );
  };
  return (
    <AbsoluteFill style={{background: timeline.background ?? '#0b0b10', overflow: 'hidden'}}>
      {/* Scenes and screens under the camera. */}
      {placed.filter((s) => s.layout !== 'camera' && (s.scene || s.screen)).map(renderSlot)}
      <CameraLayer placed={placed} timeline={timeline} takeById={takeById} mediaUrl={mediaUrl} timing={timing} />
      {/* Overlays on full-frame camera segments draw above the camera, so their backgrounds must be transparent. */}
      {placed.filter((s) => s.layout === 'camera' && s.scene).map(renderSlot)}
      {takeRuns(placed, takeById, timeline.fps, 'voice', timing?.spans).map((run) => (
        <Sequence key={`voice-${run.take.id}-${run.from}`} from={run.from} durationInFrames={run.durationInFrames} name={`voice ${run.take.id}`}>
          <Audio src={mediaUrl(run.take.file)} trimBefore={run.trimBefore} />
        </Sequence>
      ))}
      {timeline.music ? <Audio src={mediaUrl(takeById.get(timeline.music.src)?.file ?? timeline.music.src)} volume={timeline.music.volume ?? 0.2} loop /> : null}
    </AbsoluteFill>
  );
};

/** One generated scene, placed for its layout and animated in by its transition. */
const SceneSlot: React.FC<{
  segment: PlacedSegment;
  Scene?: SceneComponent;
  timeline: Timeline;
  timing?: ScriptTiming | null;
  screen?: {src: string | null; run: SourceRun | null; volume: number};
}> = ({segment, Scene, timeline, timing, screen}) => {
  const frame = useCurrentFrame();
  const at = (lineId: string, word?: string | number) => {
    if (!timing) throw new Error('at() needs script.json');
    return Math.round(wordTime(timing, lineId, word) * timeline.fps) - segment.from;
  };
  const t = segment.transitionFrames > 0 ? ease(Math.min(1, frame / segment.transitionFrames)) : 1;
  const rect = sceneRect(segment.layout, timeline.width, timeline.height);
  return (
    <AbsoluteFill style={{...enterStyle(segment.transition?.type ?? 'cut', t, timeline.width)}}>
      {/* data-* attributes let the layout check (scripts/layout.ts) attribute what it measures. */}
      <div
        data-segment={segment.id}
        data-scene={segment.scene}
        data-layout={segment.layout}
        style={{position: 'absolute', left: rect.x, top: rect.y, width: rect.w, height: rect.h, overflow: 'hidden'}}
      >
        {screen &&
          (!screen.src ? (
            <Missing text={`Media "${segment.screen}" not found in media/takes.json`} />
          ) : (
            screen.run && (
              // Positioned in the segment's own time: the run may start late if the recording began later.
              <Sequence from={screen.run.from - segment.from} durationInFrames={screen.run.durationInFrames} layout="none" name={`screen ${segment.screen}`}>
                <OffthreadVideo
                  src={screen.src}
                  trimBefore={screen.run.trimBefore}
                  volume={screen.volume}
                  muted={screen.volume === 0}
                  style={{position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: segment.screenFit ?? 'contain'}}
                />
              </Sequence>
            )
          ))}
        {segment.scene &&
          (Scene ? (
            <SceneBoundary name={segment.scene}>
              <Scene durationInFrames={segment.durationInFrames} startFrame={segment.from} at={at} />
            </SceneBoundary>
          ) : (
            <Missing text={`Scene "${segment.scene}" not found in scenes/`} />
          ))}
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

/** The recorded camera: one layer that glides between full frame, split, thumbnail, and hidden. */
const CameraLayer: React.FC<{
  placed: PlacedSegment[];
  timeline: Timeline;
  takeById: Map<string, Take>;
  mediaUrl: (file: string) => string;
  timing?: ScriptTiming | null;
}> = ({placed, timeline, takeById, mediaUrl, timing}) => {
  const frame = useCurrentFrame();
  const runs = takeRuns(placed, takeById, timeline.fps, 'camera', timing?.spans);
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
      data-camera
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
  <AbsoluteFill data-layout-issue={text} style={{alignItems: 'center', justifyContent: 'center', background: '#2a0f14', color: '#ffb4b4', fontFamily: 'monospace', fontSize: 36, padding: 80, textAlign: 'center'}}>
    {text}
  </AbsoluteFill>
);
