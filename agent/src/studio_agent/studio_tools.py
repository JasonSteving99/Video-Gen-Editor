"""The director's studio tools: what it used to rebuild by hand in the shell every session.

* ``preview_frames``: several moments of the video in ONE small numbered contact sheet.
* ``check_project``: the whole project checked the way the studio reads it (schema, cue anchors,
  at() references, CodePanel sources, a type-check of the scenes).
* ``screenshot_url``: a web page captured with the studio's headless Chrome.

Each runs a studio script (scripts/*.ts, baked into the image at /studio) in the session's sandbox
through the run's workspace, so they work wherever Coder's file and shell tools work.
"""

from __future__ import annotations

import asyncio
import json
import shlex
from typing import Any, Literal

from pydantic_ai import RunContext
from pydantic_ai.messages import ToolReturn
from pydantic_ai.toolsets import FunctionToolset

from .config import STUDIO_ROOT
from .model_images import ImageError, image_return, model_image

TSX = f"{STUDIO_ROOT}/node_modules/.bin/tsx"

studio_tools: FunctionToolset[Any] = FunctionToolset(id="studio-tools")


async def _run(ctx: RunContext[Any], script: str, args: list[str], timeout: float) -> tuple[int, str]:
    """Run scripts/<script>.ts in the project directory; the exit code and its combined output."""
    command = " ".join(shlex.quote(a) for a in [TSX, f"{STUDIO_ROOT}/scripts/{script}.ts", *args]) + " 2>&1"
    result = await ctx.workspace.run(command, shell=True, timeout=timeout)
    return result.exit_code, result.stdout + result.stderr


def _json_tail(output: str) -> dict[str, Any] | None:
    """The JSON object a script prints last (after any progress lines)."""
    start = output.rfind("\n{")
    for chunk in (output[start + 1 :] if start >= 0 else output, output):
        try:
            return json.loads(chunk.strip())
        except ValueError:
            continue
    return None


@studio_tools.tool
async def preview_frames(
    ctx: RunContext[Any],
    frames: list[int] | None = None,
    cues: list[str] | None = None,
    segments: list[str] | None = None,
    max_edge: int | None = None,
) -> str | ToolReturn:
    """See moments of the video: renders them and returns ONE contact sheet, each tile numbered.

    The expensive way to look: prefer check_project (layout) and review_frames. Up to 12 moments, any mix:
    - frames: timeline frame numbers, e.g. [0, 45, 120].
    - cues: script cues, "l3" (the line's first word) or "l3:cache" (that word; or "l3:2" for the third
      word), resolved with the studio's own timing, recorded takes included.
    - segments: segment ids, each shown at its start, middle, and end; or ["all"].
    With nothing given, the middle of every segment. The sheet is downscaled (longest edge 1024, or 1536
    for more than 4 tiles; max_edge up to 2048). It's replaced with a note once a newer sheet arrives or
    the turn ends. A red tile means a scene crashed. Don't use it to position elements: element boxes
    come from check_project's layout findings and screenshot_url's locate.
    """
    args = ["."]
    if frames:
        args += ["--frames", ",".join(str(f) for f in frames)]
    if cues:
        args += ["--cues", ",".join(cues)]
    if segments:
        args += ["--segments", ",".join(segments)]
    code, output = await _run(ctx, "preview", args, timeout=600)
    report = _json_tail(output)
    if code != 0 or report is None:
        return f"preview_frames failed (exit {code}):\n{output[-3000:]}"
    tiles = report.get("tiles", [])
    legend = "\n".join(f"{t['tile']}: {t['shows']} (segment {t.get('segment') or '-'})" for t in tiles)
    errors = "\n".join(f"- {e}" for e in report.get("errors", []))
    header = f"Contact sheet of {len(tiles)} frames ({report.get('totalFrames')} frames at {report.get('fps')} fps). Tiles, left to right, top to bottom:\n{legend}"
    if errors:
        header += f"\nProblems:\n{errors}"
    if not report.get("image"):
        return header
    edge = max_edge or (1024 if len(tiles) <= 4 else 1536)
    try:
        line, image = await model_image(ctx, report["image"], max_edge=edge, label="preview_frames")
    except ImageError as err:
        return f"{header}\n(The sheet couldn't be prepared: {err})"
    return image_return(header, line, image)


@studio_tools.tool
async def check_project(
    ctx: RunContext[Any],
    type_check: bool = True,
    layout: bool = True,
    segments: list[str] | None = None,
    cues: list[str] | None = None,
) -> str:
    """Check the whole project the way the studio reads it; report errors, warnings, timing, and layout.

    Static checks: storyboard.json and script.json (schema, ids, layouts, transitions, panel references),
    each cue's quoted anchor word being in its line, timeline.json references, every at('l3', 'word')
    call in scenes/, CodePanel sources and their lines/anchors resolving, and a type-check of all scenes
    (type_check=False skips it).
    Timing, from the studio's own clock: total length, each panel's duration and time span against its
    storyboard durationSec, line and word counts, and each segment's frame range. Never recompute these.
    Layout (layout=True, needs timeline.json; a few seconds): renders frames in headless Chrome and
    measures the DOM, without images: text clipped by its container or running off the frame, text
    spilling out of the box it sits in, text under the speaker's pip thumbnail, text colliding with
    text, and CodePanels whose lines can't fit. It samples each segment's first and last frame and every
    cue's moment; narrow it with segments=["s2"] and/or cues=["l5"]. Each finding names the segment,
    cue, frame, element, the problem in pixels, and a fix.
    Run it after writing or editing project files, before preview_frames, and before telling the user
    something is ready. Fix every layout finding before looking at frames. Don't write your own
    validation, timing, or measuring scripts.
    """
    static = _run(ctx, "check", ["."] if type_check else [".", "--no-types"], timeout=300)
    if not layout:
        code, output = await static
        return output.strip() or f"check_project exited {code} with no output."
    args = ["."]
    if segments:
        args += ["--segments", ",".join(segments)]
    if cues:
        args += ["--cues", ",".join(cues)]
    # Both at once: the static checks don't wait on the browser.
    (code, output), (lcode, loutput) = await asyncio.gather(static, _run(ctx, "layout", args, timeout=600))
    report = output.strip() or f"check_project exited {code} with no output."
    if "timeline.json does not exist yet" in loutput:
        return report + "\nLayout: skipped (no timeline.json yet)."
    tail = loutput.strip().splitlines()
    # The report is its last lines; anything before is bundler noise.
    start = next((i for i, l in enumerate(tail) if l.startswith("Layout:")), None)
    layout_report = "\n".join(tail[start:]) if start is not None else f"Layout check failed (exit {lcode}):\n" + "\n".join(tail[-15:])
    return f"{report}\n{layout_report}"


@studio_tools.tool
async def review_frames(
    ctx: RunContext[Any],
    segments: list[str] | None = None,
    cues: list[str] | None = None,
    focus: str | None = None,
) -> str:
    """Visual review of segments by reviewer subagents; returns findings as text, never images.

    One reviewer per segment runs in parallel, each with a fresh context: it sees that segment's frames
    (its first and last settled frames and every cue moment), its storyboard panel, script lines and
    cues, the style, and the layout findings for it. It judges whether each animation shows what its cue
    says on its word, readability, visual hierarchy, and whether code on screen matches the narration.
    - segments: segment ids, e.g. ["s2", "s4"]; default all. cues: script line ids, to review only those
      moments (their segments' reviewers get just those frames).
    - focus: what to pay special attention to, e.g. "is the queue animation clear?".
    Returns up to 15 findings, most severe first: segment, cue, frame, severity, element, issue, fix.
    Run check_project first and fix its layout findings; then review_frames. Use preview_frames only for
    a subjective call a reviewer can't settle.
    """
    from .review import DEFAULT_REVIEW_MODEL, MAX_FRAMES_PER_SEGMENT, review_all

    args = [".", "--json", "--keep-frames"]
    if segments:
        args += ["--segments", ",".join(segments)]
    if cues:
        args += ["--cues", ",".join(cues)]
    code, output = await _run(ctx, "layout", args, timeout=600)
    report = _json_tail(output)
    if code != 0 or report is None:
        return f"review_frames couldn't render frames (exit {code}):\n{output[-2000:]}"

    async def read_json(path: str) -> Any:
        try:
            return json.loads(await ctx.workspace.read_bytes(path))
        except Exception:  # noqa: BLE001 - a missing file is an empty one here
            return {}

    storyboard, script, timeline = await asyncio.gather(read_json("storyboard.json"), read_json("script.json"), read_json("timeline.json"))
    by_id = {s["id"]: s for s in timeline.get("segments", [])}
    jobs = []
    for seg_id in segments or list(by_id):
        if seg_id not in by_id:
            continue
        sampled = [x for x in report.get("sampled", []) if x.get("segment") == seg_id and x.get("measured")]
        if cues:
            sampled = [x for x in sampled if x.get("cue") in cues]
        if not sampled:
            continue
        # Evenly thinned to the cap, always keeping the first and last.
        if len(sampled) > MAX_FRAMES_PER_SEGMENT:
            step = (len(sampled) - 1) / (MAX_FRAMES_PER_SEGMENT - 1)
            sampled = [sampled[round(i * step)] for i in range(MAX_FRAMES_PER_SEGMENT)]
        frames = await asyncio.gather(*(ctx.workspace.read_bytes(f".render/frames/{x['frame']}.jpg") for x in sampled))
        jobs.append({
            "segment": by_id[seg_id],
            "frames": [(f"{x['frame']} ({x['why']})", data) for x, data in zip(sampled, frames)],
            "findings": [{k: f[k] for k in ("frame", "element", "problem", "detail")} for f in report.get("findings", []) if f.get("segment") == seg_id],
        })
    if not jobs:
        return "review_frames: nothing to review (no matching segments with frames). Check the segment ids and timeline.json."
    model = getattr(ctx.deps, "review_model", None) or DEFAULT_REVIEW_MODEL
    return await review_all(model, jobs, storyboard, script, focus)


@studio_tools.tool
async def screenshot_url(
    ctx: RunContext[Any],
    url: str,
    out: str,
    width: int = 1440,
    height: int = 900,
    wait_for: str | None = None,
    full_page: bool = False,
    delay_ms: int = 800,
    locate: list[str] | None = None,
    return_image: Literal["thumbnail", "none", "full"] = "thumbnail",
) -> str | ToolReturn:
    """Screenshot a web page (a GitHub PR, docs, a dashboard) into the project, for a scene to show.

    Saves the full-resolution capture to `out` (a .png in the project, e.g. "assets/pr.png"; scenes import
    it: `import pr from '../assets/pr.png'` and `<Img src={pr} />` from remotion). It's captured at 2x, so
    the file is 2*width × 2*height pixels. Returns, as text: the final URL, HTTP status, page title, and the
    page's visible text (headings first); a thumbnail (return_image "thumbnail", 768px; "full" is 2048px;
    "none" for no image); and with locate, each element's box.
    - locate: CSS selectors or "text=..." (the first visible element containing that text), e.g.
      ["h1", ".js-issue-title", "text=next tool result"]. Each comes back as [x, y, w, h] in the saved
      file's pixels, or null. Use these to place highlights, zooms, and crops in scenes.
    Use locate for positions and the returned text for wording: don't read the image to find either,
    and don't read_file the capture afterwards. Any PR text a scene quotes must match the returned text
    exactly.
    - wait_for: a CSS selector to wait for before capturing (e.g. ".js-issue-title").
    - full_page: the whole scrollable page instead of the viewport.
    Public pages only: there are no logins or cookies.
    """
    if not out.lower().endswith(".png"):
        return "out must be a .png path in the project, e.g. assets/pr.png"
    args = [url, "--out", out, "--width", str(width), "--height", str(height), "--delay", str(delay_ms)]
    if wait_for:
        args += ["--wait-for", wait_for]
    if full_page:
        args.append("--full-page")
    if locate:
        args += ["--locate", json.dumps(locate)]
    code, output = await _run(ctx, "screenshot", args, timeout=120)
    report = _json_tail(output)
    if code != 0 or report is None:
        return f"screenshot_url failed: {output.strip()[-1500:]}"
    pixels = report.get("pixels") or []
    size = f"{pixels[0]}×{pixels[1]}px" if len(pixels) == 2 else report.get("viewport")
    lines = [
        f"Saved {out} ({size}; {report.get('viewport')}{', full page' if full_page else ''}), unchanged at full resolution.",
        f"URL: {report.get('url')} (HTTP {report.get('status') or '?'})",
        f"Title: {report.get('title')}",
    ]
    if report.get("note"):
        lines.append(report["note"])
    if locate:
        boxes = report.get("locate") or {}
        lines.append("Boxes [x, y, w, h] in the saved file's pixels: " + json.dumps({q: boxes.get(q) for q in locate}))
    lines.append("Visible text (headings first):\n" + _page_text(report.get("headings") or [], report.get("text") or ""))
    text = "\n".join(lines)
    if return_image == "none":
        return text
    edge = 2048 if return_image == "full" else 768
    try:
        line, image = await model_image(ctx, out, max_edge=edge, label=out)
    except ImageError as err:
        return f"{text}\n(No image: {err})"
    return image_return(text, line, image)


PAGE_TEXT_CHARS = 2000


def _page_text(headings: list[str], body: str) -> str:
    """Headings, then the body text, deduplicated and capped at about PAGE_TEXT_CHARS."""
    out: list[str] = []
    used = 0
    for h in headings:
        if h and h not in out and used + len(h) < PAGE_TEXT_CHARS // 3:
            out.append(f"# {h}")
            used += len(h) + 3
    rest = PAGE_TEXT_CHARS - used
    clipped = body[:rest] + ("…" if len(body) > rest else "")
    return "\n".join([*out, clipped]).strip()
