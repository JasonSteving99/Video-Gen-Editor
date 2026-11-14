import React, {useEffect, useRef, useState} from 'react';
import type {PlayerRef} from '@remotion/player';
import {PIP_MAX, PIP_MIN, cameraRect, placeSegments, segmentAt} from '../runtime/timeline';
import {resolveSpeakerTakes} from '../runtime/media';
import type {Take, Timeline} from '../runtime/types';

/**
 * Draws a resize handle on the camera thumbnail of the "pip" segment under the paused playhead.
 * Dragging the handle calls onResize with the new pipSize; commit is true when the drag ends.
 */
export const PipResizer: React.FC<{
  player: React.RefObject<PlayerRef | null>;
  timeline: Timeline;
  takes: Take[];
  frame: number;
  onResize: (segmentId: string, pipSize: number, commit: boolean) => void;
}> = ({player, timeline, takes, frame, onResize}) => {
  const box = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setScale(el.clientWidth / timeline.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, [timeline.width]);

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

  const placed = placeSegments(resolveSpeakerTakes(timeline, takes));
  const segment = placed[segmentAt(placed, frame)];
  const hasCamera = takes.some((t) => t.id === segment?.take && t.kind === 'camera');
  const settled = segment && frame >= segment.from + segment.transitionFrames;
  const show = scale > 0 && !playing && segment?.layout === 'pip' && hasCamera && settled;

  let handle: React.ReactNode = null;
  if (show) {
    const {width: W, height: H} = timeline;
    const corner = segment.pipCorner ?? 'bottom-right';
    const right = corner.endsWith('right');
    const bottom = corner.startsWith('bottom');
    const r = cameraRect('pip', corner, W, H, segment.pipSize);
    // The thumbnail stays pinned to its outer corner; the handle sits on the corner facing the frame.
    const anchorX = right ? r.x + r.w : r.x;
    const anchorY = bottom ? r.y + r.h : r.y;
    const aspect = r.h / r.w;

    const sizeAt = (e: React.PointerEvent) => {
      const rect = box.current!.getBoundingClientRect();
      const x = (e.clientX - rect.left) / scale;
      const y = (e.clientY - rect.top) / scale;
      const fromX = right ? anchorX - x : x - anchorX;
      const fromY = (bottom ? anchorY - y : y - anchorY) / aspect;
      return Math.min(PIP_MAX, Math.max(PIP_MIN, Math.max(fromX, fromY) / W));
    };

    handle = (
      <div
        className={`pip-box ${dragging ? 'dragging' : ''}`}
        style={{left: r.x * scale, top: r.y * scale, width: r.w * scale, height: r.h * scale, borderRadius: r.radius * scale}}
      >
        <div
          className="pip-handle"
          style={{[right ? 'left' : 'right']: -9, [bottom ? 'top' : 'bottom']: -9, cursor: right === bottom ? 'nwse-resize' : 'nesw-resize'}}
          title="Drag to resize the camera thumbnail"
          onPointerDown={(e) => {
            e.stopPropagation();
            (e.target as Element).setPointerCapture(e.pointerId);
            setDragging(true);
          }}
          onPointerMove={(e) => dragging && onResize(segment.id, sizeAt(e), false)}
          onPointerUp={(e) => {
            if (!dragging) return;
            setDragging(false);
            onResize(segment.id, sizeAt(e), true);
          }}
        />
        <span className="pip-size">{Math.round(r.w)}px · {Math.round((r.w / W) * 100)}%</span>
      </div>
    );
  }

  return (
    <div ref={box} className="pip-layer">
      {handle}
    </div>
  );
};
