import type {Layout, PipCorner, Segment, Timeline} from './types';
import type {ScriptTiming} from './script';

export interface PlacedSegment extends Segment {
  /** First frame of the segment, including its incoming transition. */
  from: number;
  /** Length of the incoming transition in frames (0 for a cut). */
  transitionFrames: number;
}

const wantedTransition = (s: Segment, i: number) => (i === 0 || s.transition?.type === 'cut' ? 0 : s.transition?.durationInFrames ?? 0);

/**
 * With syncToScript, recomputes segment durations so each panel's first segment starts (its incoming
 * transition begins) where the panel's first script line starts. Other segments keep their own duration.
 */
export function syncToScript(timeline: Timeline, timing: ScriptTiming | null): Timeline {
  if (!timeline.syncToScript || !timing || timing.lines.length === 0) return timeline;
  const {fps, segments} = timeline;
  const starts: number[] = [];
  segments.forEach((s, i) => {
    // Only a panel's first segment snaps to its first line; later segments on the same panel keep their length.
    const opensPanel = s.panelId !== segments[i - 1]?.panelId;
    const lines = opensPanel ? timing.lines.filter((l) => l.panelId && l.panelId === s.panelId) : [];
    const fromScript = lines.length ? Math.round(Math.min(...lines.map((l) => l.start)) * fps) : null;
    const fallback = i === 0 ? 0 : starts[i - 1] + segments[i - 1].durationInFrames - wantedTransition(s, i);
    starts.push(i === 0 ? 0 : Math.max(starts[i - 1] + 1, fromScript ?? fallback));
  });
  const end = Math.round(timing.duration * fps) + Math.round(fps / 2);
  return {
    ...timeline,
    segments: segments.map((s, i) => {
      const until = i < segments.length - 1 ? starts[i + 1] + wantedTransition(segments[i + 1], i + 1) : Math.max(end, starts[i] + 1);
      return {...s, durationInFrames: Math.max(1, until - starts[i])};
    }),
  };
}

/** Lays segments end to end; each incoming transition overlaps the previous segment. */
export function placeSegments(timeline: Timeline): PlacedSegment[] {
  const placed: PlacedSegment[] = [];
  let cursor = 0;
  timeline.segments.forEach((segment, i) => {
    const wanted = wantedTransition(segment, i);
    const previous = placed[i - 1];
    const transitionFrames = Math.max(0, Math.min(wanted, segment.durationInFrames, previous?.durationInFrames ?? 0));
    const from = cursor - transitionFrames;
    placed.push({...segment, from, transitionFrames});
    cursor = from + segment.durationInFrames;
  });
  return placed;
}

export function totalFrames(timeline: Timeline): number {
  const placed = placeSegments(timeline);
  const last = placed[placed.length - 1];
  return last ? Math.max(1, last.from + last.durationInFrames) : 1;
}

/** The segment that owns a frame: the latest one that has started. */
export function segmentAt(placed: PlacedSegment[], frame: number): number {
  let index = 0;
  placed.forEach((s, i) => {
    if (s.from <= frame) index = i;
  });
  return index;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
  radius: number;
  opacity: number;
}

export const defaultPipSize = (width: number, height: number) => (width > height ? 0.24 : 0.36);
export const PIP_MIN = 0.1;
export const PIP_MAX = 0.6;

/** Where the camera sits for a layout, in pixels. pipSize is the thumbnail width as a fraction of the frame width. */
export function cameraRect(layout: Layout, corner: PipCorner, width: number, height: number, pipSize?: number): Rect {
  const unit = Math.min(width, height);
  switch (layout) {
    case 'camera':
      return {x: 0, y: 0, w: width, h: height, radius: 0, opacity: 1};
    case 'split': {
      const margin = unit * 0.06;
      const w = width * 0.4;
      return {x: width - w - margin, y: margin, w, h: height - margin * 2, radius: unit * 0.035, opacity: 1};
    }
    case 'pip':
    case 'animation': {
      const margin = unit * 0.045;
      const size = Math.min(PIP_MAX, Math.max(PIP_MIN, pipSize ?? defaultPipSize(width, height)));
      const w = width * size;
      const h = w * (height / width > 1 ? 1.25 : 0.75);
      const right = corner.endsWith('right');
      const bottom = corner.startsWith('bottom');
      return {
        x: right ? width - w - margin : margin,
        y: bottom ? height - h - margin : margin,
        w,
        h,
        radius: unit * 0.03,
        // "animation" hides the camera; it shrinks away toward the corner.
        opacity: layout === 'pip' ? 1 : 0,
      };
    }
  }
}

/** Where a generated scene is drawn for a layout. */
export function sceneRect(layout: Layout, width: number, height: number): {x: number; y: number; w: number; h: number} {
  if (layout === 'split') {
    const unit = Math.min(width, height);
    const w = width - width * 0.4 - unit * 0.06;
    return {x: 0, y: 0, w, h: height};
  }
  return {x: 0, y: 0, w: width, h: height};
}

export function mixRect(a: Rect, b: Rect, t: number): Rect {
  const m = (p: number, q: number) => p + (q - p) * t;
  return {x: m(a.x, b.x), y: m(a.y, b.y), w: m(a.w, b.w), h: m(a.h, b.h), radius: m(a.radius, b.radius), opacity: m(a.opacity, b.opacity)};
}
