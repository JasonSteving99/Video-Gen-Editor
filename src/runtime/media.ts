import type {PlacedSegment} from './timeline';
import type {Take, Timeline} from './types';

// Media clocks. Recordings are never cut: segments point into them, and each one keeps its own clock.
//
// A take's clock maps timeline frames to frames in the file: sourceFrame = timelineFrame - anchor.
// - Takes recorded on the teleprompter start at a known script time, and the timeline runs on
//   script time, so they line up with the words without any offsets.
// - Any other take is anchored where it is first used, so a later segment that uses it again (after
//   cutting away to an animation) resumes as if the recording never stopped.
// - Takes recorded together (screen + camera) share a clock, so they stay in sync.
// A segment's explicit takeStartFrame or screenStartFrame overrides the clock for that segment.

export const clockOf = (take: Take) => take.syncGroup ?? take.id;

/** The script time a take's first frame was recorded at, if it was recorded on the teleprompter. */
export const scriptStart = (take: Take) => take.scriptStartSec ?? (take.fullTake ? 0 : undefined);

/** Every take a segment uses, with the segment's explicit start for it. */
function uses(s: PlacedSegment): {id: string; start?: number}[] {
  const out: {id: string; start?: number}[] = [];
  if (s.take) out.push({id: s.take, start: s.takeStartFrame});
  if (s.screen) out.push({id: s.screen, start: s.screenStartFrame});
  return out;
}

export function clockAnchors(placed: PlacedSegment[], takeById: Map<string, Take>, fps: number): Map<string, number> {
  const anchors = new Map<string, number>();
  for (const take of takeById.values()) {
    const start = scriptStart(take);
    if (start !== undefined) anchors.set(clockOf(take), Math.round(start * fps));
  }
  for (const s of placed) {
    for (const use of uses(s)) {
      const take = takeById.get(use.id);
      if (take && !anchors.has(clockOf(take))) anchors.set(clockOf(take), s.from - (use.start ?? 0));
    }
  }
  return anchors;
}

export interface SourceRun {
  take: Take;
  /** Timeline frame where the run starts. */
  from: number;
  durationInFrames: number;
  /** Frame in the file shown at `from`. */
  trimBefore: number;
}

/** Where one segment plays a take: delayed if the take starts later, and cut short where the file ends. */
export function segmentRun(
  s: PlacedSegment,
  take: Take,
  explicitStart: number | undefined,
  anchors: Map<string, number>,
  fps: number,
): SourceRun | null {
  let from = s.from;
  let duration = s.durationInFrames;
  let start = explicitStart ?? s.from - (anchors.get(clockOf(take)) ?? s.from);
  if (start < 0) {
    from -= start;
    duration += start;
    start = 0;
  }
  duration = Math.min(duration, Math.floor(take.durationSec * fps) - start);
  return duration > 0 ? {take, from, durationInFrames: duration, trimBefore: start} : null;
}

/** Runs for one kind of speaker take. Consecutive segments on the same stretch of a take share one player. */
export function takeRuns(placed: PlacedSegment[], takeById: Map<string, Take>, fps: number, kind: Take['kind']): SourceRun[] {
  const anchors = clockAnchors(placed, takeById, fps);
  const runs: SourceRun[] = [];
  for (const s of placed) {
    const take = s.take ? takeById.get(s.take) : undefined;
    if (!take || take.kind !== kind) continue;
    const run = segmentRun(s, take, s.takeStartFrame, anchors, fps);
    if (!run) continue;
    const last = runs[runs.length - 1];
    const lastEnd = last ? last.from + last.durationInFrames : 0;
    if (last && last.take.id === take.id && run.from <= lastEnd && run.trimBefore === last.trimBefore + (run.from - last.from)) {
      last.durationInFrames = Math.max(last.durationInFrames, run.from + run.durationInFrames - last.from);
    } else {
      runs.push(run);
    }
  }
  return runs;
}

/**
 * Segments with take "auto" (or no take, in a script-synced timeline) play the newest teleprompter take
 * that covers their panel. Re-recording one scene therefore replaces only that scene, and a take that
 * covers several panels in a row plays straight through them without a cut.
 */
export function resolveSpeakerTakes(timeline: Timeline, takes: Take[]): Timeline {
  const prompterTakes = takes
    .filter((t) => (t.kind === 'camera' || t.kind === 'voice') && scriptStart(t) !== undefined)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (!prompterTakes.length) return timeline;
  const covers = (t: Take, panelId: string) => (t.panelIds ? t.panelIds.includes(panelId) : !!t.fullTake);
  let changed = false;
  const segments = timeline.segments.map((s) => {
    const wantsAuto = s.take === 'auto' || (s.take === undefined && timeline.syncToScript);
    if (!wantsAuto || !s.panelId) return s;
    const take = prompterTakes.find((t) => covers(t, s.panelId!));
    changed = true;
    return {...s, take: take?.id};
  });
  return changed ? {...timeline, segments} : timeline;
}
