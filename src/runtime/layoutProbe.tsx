// Measures the rendered DOM of one frame for the layout check (scripts/layout.ts), with no images:
// every visible piece of text, the box that clips it, the box it sits in, and component-reported issues.
// It prints the measurements to the console, which the renderer forwards to Node.
//
// Rendered only when the composition's input props ask for it ({layoutProbe: true}); it draws nothing.
import type React from 'react';
import {useEffect, useMemo} from 'react';
import {continueRender, delayRender, useCurrentFrame} from 'remotion';

export const PROBE_MARK = '__STUDIO_LAYOUT__';

export type Box = {x: number; y: number; w: number; h: number};

export type ProbeText = {
  segment: string;
  /** Index of the measured element, to tell elements apart. */
  id: number;
  /** Nearest ancestor that named itself (CodePanel), else undefined. */
  component?: string;
  text: string;
  rect: Box;
  /** The nearest ancestor that clips (overflow not visible); the segment's box at the latest. */
  clip: Box;
  clipIsSegment: boolean;
  /** The nearest painted ancestor (background or border) smaller than the segment: the box the text sits in. */
  box?: Box;
  opacity: number;
  fontSize: number;
  /** Ids of the element's ancestors, so nested text isn't reported as colliding. */
  parents: number[];
};

export type ProbeResult = {
  frame: number;
  segments: {id: string; scene?: string; layout?: string; rect: Box}[];
  texts: ProbeText[];
  issues: {segment?: string; issue: string}[];
  camera?: Box & {opacity: number};
};

const toBox = (r: DOMRect): Box => ({x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height)});

function opacityOf(el: Element, stop: Element): number {
  let o = 1;
  for (let e: Element | null = el; e && e !== stop.parentElement; e = e.parentElement) {
    const s = getComputedStyle(e);
    if (s.display === 'none' || s.visibility === 'hidden') return 0;
    o *= Number(s.opacity);
  }
  return o;
}

const painted = (s: CSSStyleDeclaration) =>
  (s.backgroundColor && !/rgba\(.*,\s*0\)$|transparent/.test(s.backgroundColor)) ||
  s.backgroundImage !== 'none' ||
  ['Top', 'Right', 'Bottom', 'Left'].some((side) => parseFloat(s[`border${side}Width` as 'borderTopWidth']) > 0 && !/rgba\(.*,\s*0\)$|transparent/.test(s[`border${side}Color` as 'borderTopColor']));

export function measure(frame: number): ProbeResult {
  const ids = new Map<Element, number>();
  const idOf = (e: Element) => {
    if (!ids.has(e)) ids.set(e, ids.size);
    return ids.get(e)!;
  };
  const segments: ProbeResult['segments'] = [];
  const texts: ProbeText[] = [];
  for (const seg of Array.from(document.querySelectorAll<HTMLElement>('[data-segment]'))) {
    const segRect = seg.getBoundingClientRect();
    const segment = seg.dataset.segment!;
    if (opacityOf(seg, seg) < 0.05) continue;
    segments.push({id: segment, scene: seg.dataset.scene, layout: seg.dataset.layout, rect: toBox(segRect)});
    for (const el of Array.from(seg.querySelectorAll('*'))) {
      const nodes = Array.from(el.childNodes).filter((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim());
      if (!nodes.length || el.closest('svg')) continue;
      const opacity = opacityOf(el, seg);
      if (opacity < 0.15) continue;
      const range = document.createRange();
      range.setStartBefore(nodes[0]);
      range.setEndAfter(nodes[nodes.length - 1]);
      const rect = range.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;
      let clipEl: Element = seg;
      let boxEl: Element | undefined;
      const parents: number[] = [];
      // From the element itself: a painted pill or an overflow:hidden box can be the text's own element.
      for (let a: Element | null = el; a && a !== seg; a = a.parentElement) {
        if (a !== el) parents.push(idOf(a));
        const s = getComputedStyle(a);
        if (clipEl === seg && (s.overflowX !== 'visible' || s.overflowY !== 'visible')) clipEl = a;
        if (!boxEl && painted(s)) {
          const r = a.getBoundingClientRect();
          if (r.width < segRect.width * 0.95 || r.height < segRect.height * 0.95) boxEl = a;
        }
      }
      parents.push(idOf(el));
      const named = el.closest<HTMLElement>('[data-component]');
      texts.push({
        segment,
        id: idOf(el),
        component: named ? `${named.dataset.component}${named.dataset.file ? ` ${named.dataset.file}` : ''}` : undefined,
        text: (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 60),
        rect: toBox(rect),
        clip: toBox(clipEl.getBoundingClientRect()),
        clipIsSegment: clipEl === seg,
        box: boxEl ? toBox(boxEl.getBoundingClientRect()) : undefined,
        opacity: Math.round(opacity * 100) / 100,
        fontSize: parseFloat(getComputedStyle(el).fontSize),
        parents,
      });
    }
  }
  const issues = Array.from(document.querySelectorAll<HTMLElement>('[data-layout-issue]'))
    .filter((e) => opacityOf(e, document.body) > 0.15)
    .map((e) => ({segment: e.closest<HTMLElement>('[data-segment]')?.dataset.segment, issue: e.dataset.layoutIssue!}));
  const cam = document.querySelector<HTMLElement>('[data-camera]');
  const camera = cam ? {...toBox(cam.getBoundingClientRect()), opacity: Number(getComputedStyle(cam).opacity)} : undefined;
  return {frame, segments, texts, issues, camera};
}

/** Measures the frame once fonts have loaded and layout has settled, then lets the renderer continue. */
export const LayoutProbe: React.FC = () => {
  const frame = useCurrentFrame();
  const handle = useMemo(() => delayRender(`layout probe ${frame}`), [frame]);
  useEffect(() => {
    let cancelled = false;
    document.fonts.ready.then(() =>
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (cancelled) return;
          try {
            console.log(PROBE_MARK + JSON.stringify(measure(frame)));
          } finally {
            continueRender(handle);
          }
        }),
      ),
    );
    return () => {
      cancelled = true;
      continueRender(handle);
    };
  }, [frame, handle]);
  return null;
};
