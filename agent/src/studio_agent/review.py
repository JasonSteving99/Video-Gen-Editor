"""``review_frames``: visual review by subagents, so frames never enter the director's context.

The director asks for segments (or cues). The studio renders the frames that matter (each segment's first
and last settled frames and every cue moment, the same sampling as the layout check, which runs in the
same pass) and starts ONE reviewer per segment, all in parallel. Each reviewer is a fresh, tool-less run
of a vision model (cheaper than the director's by default) that sees only its segment's frames, the
segment's storyboard panel, its script lines and cues, the layout findings for it, and the storyboard's
style. Only structured findings come back to the director, capped and sorted by severity.

It runs inside the studio-tools activity on the worker (model calls never run in the sandbox); each
reviewer is an independent model call, so a failed one only loses its segment's findings.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any, Literal

from pydantic import BaseModel, Field
from pydantic_ai import Agent
from pydantic_ai.messages import BinaryContent

from .models import DEFAULT_REVIEW_MODEL  # noqa: E402,F401  (re-exported for studio_tools)
MAX_FRAMES_PER_SEGMENT = 8
MAX_FINDINGS = 15

Severity = Literal["high", "medium", "low"]
SEVERITY_ORDER = {"high": 0, "medium": 1, "low": 2}


class ReviewFinding(BaseModel):
    cue: str | None = Field(default=None, description="Script line id the problem is about, e.g. 'l5', if any.")
    frame: int = Field(description="The timeline frame (from the frame labels) where it shows.")
    severity: Severity = Field(description="high: wrong or unreadable; medium: clearly weaker than it should be; low: polish.")
    element: str = Field(description="What on screen, briefly: a title, a code panel, a diagram label.")
    issue: str = Field(description="What is wrong, concretely, in one sentence.")
    suggested_fix: str = Field(description="A concrete change to the scene, in one sentence.")


class SegmentReview(BaseModel):
    findings: list[ReviewFinding] = Field(default_factory=list, description="At most 6; empty if the segment works.")


REVIEWER_INSTRUCTIONS = """You review frames of one segment of an explainer video, built as Remotion scenes, before the user sees it.
Frames are shown at half size (960×540) of the 1920×1080 video: judge sizes and readability for the full-size
frame, where everything is twice as large as you see it. You get the segment's storyboard panel (what it should show), the script lines spoken over it with their cues
(what must be on screen as each line is said, landing on the quoted word), the storyboard's style, the
deterministic layout findings for the segment (already measured; don't repeat them), and labeled frames.

Judge, in this order:
1. Does the animation show what each cue says, at that moment? A cue frame is sampled just after its word is
   spoken; the thing the cue names should be visible and emphasized there.
2. Readability at video size: text size and contrast, clutter, anything cut off, overlapping, or illegible.
3. Visual hierarchy: is the one thing that matters at that moment the most prominent?
4. Code on screen: does it match what the narration says about it (the right function, the highlighted
   line being the one discussed)?

Don't flag choices the storyboard or the cue explicitly asks for, matters of taste, or the speaker's camera:
it is drawn by the studio (a grey placeholder, or nothing at all before a take is recorded), not by the scene;
just make sure the scene keeps text out of its corner. Report only real problems, at most 6, most severe first,
each tied to a frame from the labels. If the segment works, return no findings."""

_reviewer: Agent[None, SegmentReview] = Agent(output_type=SegmentReview, instructions=REVIEWER_INSTRUCTIONS, name="frame-reviewer")


def _segment_brief(segment: dict[str, Any], storyboard: dict[str, Any], script: dict[str, Any], findings: list[dict[str, Any]], focus: str | None) -> str:
    panel = next((p for p in storyboard.get("panels", []) if p.get("id") == segment.get("panelId")), {})
    lines = [line for line in script.get("lines", []) if line.get("panelId") == segment.get("panelId")]
    parts = [
        f"Segment {segment['id']} (panel {segment.get('panelId')}, layout {segment.get('layout')}"
        + (f", speaker thumbnail {segment.get('pipCorner', 'bottom-right')}" if segment.get("layout") == "pip" else "")
        + (", scene in the left 58%, speaker on the right" if segment.get("layout") == "split" else "")
        + f", scene {segment.get('scene') or '-'}).",
        f"Style: {storyboard.get('style') or '(none given)'}",
        "Storyboard panel: " + json.dumps({k: panel.get(k) for k in ("title", "visual", "motion") if panel.get(k)}),
        "Script lines (id, text, cue):",
        *(f"- {line['id']}: {line.get('text')} | cue: {line.get('cue') or '-'}" for line in lines),
        "Layout findings already measured: " + (json.dumps(findings) if findings else "none"),
    ]
    if focus:
        parts.append(f"The director asks you to focus on: {focus}")
    return "\n".join(parts)


async def review_segment(
    model: str,
    segment: dict[str, Any],
    storyboard: dict[str, Any],
    script: dict[str, Any],
    findings: list[dict[str, Any]],
    frames: list[tuple[str, bytes]],
    focus: str | None,
) -> tuple[str, list[ReviewFinding] | str]:
    """One reviewer, fresh context. Returns (segment id, findings) or (segment id, error)."""
    content: list[Any] = [_segment_brief(segment, storyboard, script, findings, focus)]
    for label, data in frames:
        content += [f"Frame {label}:", BinaryContent(data=data, media_type="image/jpeg")]
    try:
        result = await _reviewer.run(content, model=model)
    except Exception as err:  # noqa: BLE001 - one reviewer failing loses only its segment
        return segment["id"], f"{type(err).__name__}: {str(err)[:200]}"
    return segment["id"], result.output.findings


async def review_all(model: str, jobs: list[dict[str, Any]], storyboard: dict[str, Any], script: dict[str, Any], focus: str | None) -> str:
    results = await asyncio.gather(
        *(review_segment(model, j["segment"], storyboard, script, j["findings"], j["frames"], focus) for j in jobs)
    )
    found: list[tuple[str, ReviewFinding]] = []
    failed: list[str] = []
    for seg_id, out in results:
        if isinstance(out, str):
            failed.append(f"{seg_id} ({out})")
        else:
            found += [(seg_id, f) for f in out]
    found.sort(key=lambda x: (SEVERITY_ORDER[x[1].severity], x[0], x[1].frame))
    reviewed = ", ".join(f"{j['segment']['id']} ({len(j['frames'])} frames)" for j in jobs)
    lines = [f"review_frames ({model}): {len(found)} finding{'s' if len(found) != 1 else ''} from {len(jobs)} reviewers: {reviewed}."]
    for seg_id, f in found[:MAX_FINDINGS]:
        lines.append(
            f"- [{f.severity}] {seg_id}{f' {f.cue}' if f.cue else ''} frame {f.frame}, {f.element}: {f.issue} Fix: {f.suggested_fix}"
        )
    if len(found) > MAX_FINDINGS:
        lines.append(f"…and {len(found) - MAX_FINDINGS} lower-severity findings not shown.")
    if failed:
        lines.append("Reviewers that failed: " + "; ".join(failed))
    return "\n".join(lines)
