// Shared motion helpers for scenes, so every scene file doesn't carry its own fade/slide helper.
//
//   import {appear, useAppear, ease} from '/studio/src/runtime/motion';
//   const style = useAppear(at('l3', 'cache'));          // fades and rises in as "cache" is said
//   <div style={appear(frame, at('l4'), {from: 'left'})} />
//
// Everything is a pure function of the frame, as Remotion requires.
import type React from 'react';
import {Easing, interpolate, useCurrentFrame} from 'remotion';

/** A smooth ease-out for entrances (fast start, gentle settle). */
export const ease = Easing.bezier(0.16, 1, 0.3, 1);
/** Ease-in-out, for moves and exits. */
export const easeInOut = Easing.bezier(0.65, 0, 0.35, 1);

/** 0 → 1 over `duration` frames starting at `start`, eased and clamped. */
export function progress(frame: number, start: number, duration = 12, easing: (t: number) => number = ease): number {
  if (duration <= 0) return frame >= start ? 1 : 0;
  return interpolate(frame, [start, start + duration], [0, 1], {easing, extrapolateLeft: 'clamp', extrapolateRight: 'clamp'});
}

export type AppearOptions = {
  /** Frames the entrance takes. Default 14. */
  duration?: number;
  /** Direction it comes from; 'none' only fades. Default 'up'. */
  from?: 'up' | 'down' | 'left' | 'right' | 'none' | 'scale';
  /** Pixels travelled (or, for 'scale', the starting scale's shortfall × 100). Default 28. */
  distance?: number;
  /** Fade out starting at this frame (scene-relative), over the same duration. */
  exitAt?: number;
  easing?: (t: number) => number;
};

/** Style for an element entering at `start` (and optionally leaving at `exitAt`). */
export function appear(frame: number, start: number, options: AppearOptions = {}): React.CSSProperties {
  const {duration = 14, from = 'up', distance = 28, exitAt, easing = ease} = options;
  const p = progress(frame, start, duration, easing);
  const out = exitAt === undefined ? 0 : progress(frame, exitAt, duration, easeInOut);
  const shown = p * (1 - out);
  const d = (1 - p) * distance;
  const transform =
    from === 'up' ? `translateY(${d}px)` :
    from === 'down' ? `translateY(${-d}px)` :
    from === 'left' ? `translateX(${-d}px)` :
    from === 'right' ? `translateX(${d}px)` :
    from === 'scale' ? `scale(${1 - (1 - p) * (distance / 100)})` :
    undefined;
  return {opacity: shown, transform};
}

/** appear() for the current frame. */
export function useAppear(start: number, options?: AppearOptions): React.CSSProperties {
  return appear(useCurrentFrame(), start, options);
}

/** The start frame of item `i` in a staggered group: `base + i * step`. */
export const stagger = (base: number, i: number, step = 4) => base + i * step;
