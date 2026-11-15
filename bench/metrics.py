"""Metrics for one director turn, computed from the harness event stream (what /api/attach serves).

    uv run --project agent python bench/metrics.py <events file> [--turn N] [--json out.json]

The events file is either the raw SSE stream (`data: {...}` lines) or JSON Lines. Without --turn, the
turn with the most model calls is measured (for a replay, the video turn).
"""

from __future__ import annotations

import argparse
import json
import re
from collections import Counter
from pathlib import Path
from typing import Any

# Shell commands that are the agent doing the studio's job by hand: validating, timing, measuring.
AD_HOC = re.compile(
    r"\bnode\b\s+(-e|--eval|-p|<<)|\bpython3?\b\s+(-c|<<|-)|\bnpx\s+tsc\b|\btsc\b\s|scripts/still\.ts"
    r"|/studio/src"  # reading the studio's source to learn its API
)
IMAGE_FILE = re.compile(r"\.(png|jpe?g|webp)$", re.I)


def load_events(path: str | Path) -> list[dict[str, Any]]:
    events = []
    for line in Path(path).read_text().splitlines():
        line = line.strip()
        if line.startswith("data: "):
            line = line[6:]
        if line.startswith("{"):
            events.append(json.loads(line))
    return events


def busiest_turn(events: list[dict[str, Any]]) -> int:
    calls = Counter(e.get("turn_number") for e in events if e["type"] == "model_interaction_ended")
    return calls.most_common(1)[0][0]


def turn_metrics(events: list[dict[str, Any]], turn: int | None = None) -> dict[str, Any]:
    turn = busiest_turn(events) if turn is None else turn
    mine = [e for e in events if e.get("turn_number") == turn]
    started = next((e["timestamp"] for e in mine if e["type"] == "turn_started"), mine[0]["timestamp"])
    ended = next((e["timestamp"] for e in mine if e["type"] == "turn_end"), mine[-1]["timestamp"])
    usages = [e["usage"] for e in mine if e["type"] == "model_interaction_ended" and e.get("usage")]
    inputs = [u.get("input_tokens") or 0 for u in usages]
    cached = [u.get("cached_tokens") or 0 for u in usages]
    tools = Counter(e["tool_name"] for e in mine if e["type"] == "tool_requested")
    # Calls that deliver a full frame or screenshot to the main agent (whatever form it arrived in).
    images = sum(
        1
        for e in mine
        if e["type"] == "tool_requested"
        and (
            e["tool_name"] in ("preview_frames", "screenshot_url")
            or (e["tool_name"] == "read_file" and IMAGE_FILE.search(str(e["tool_input"].get("path", ""))))
        )
    )
    shells = [e["tool_input"].get("command", "") for e in mine if e["type"] == "tool_requested" and e["tool_name"] == "shell"]
    ad_hoc = [c for c in shells if AD_HOC.search(c)]
    errors = [f"{e.get('tool_name')}: {e.get('message', '')[:160]}" for e in mine if e["type"] == "tool_error"]
    image_steps, positioning = _image_steps(mine), _positioning_previews(mine)
    return {
        "turn": turn,
        "wall_clock_sec": round(ended - started, 1),
        "model_calls": len(usages),
        "input_tokens_sum": sum(inputs),
        "cached_tokens_sum": sum(cached),
        "uncached_input_tokens_sum": sum(inputs) - sum(cached),
        "cache_hit_rate": round(sum(cached) / sum(inputs), 3) if sum(inputs) else None,
        "input_tokens_peak": max(inputs, default=0),
        "input_tokens_first": inputs[0] if inputs else 0,
        "output_tokens_sum": sum(u.get("output_tokens") or 0 for u in usages),
        "images_to_main_agent": images,
        "tool_calls": dict(tools.most_common()),
        "tool_calls_total": sum(tools.values()),
        "ad_hoc_shell_scripts": len(ad_hoc),
        "ad_hoc_shell_examples": [c[:160] for c in ad_hoc[:5]],
        "tool_errors": errors,
        "image_steps": image_steps,
        "image_step_tokens": sum(x["added_tokens"] for x in image_steps),
        "positioning_previews": len(positioning),
        "positioning_examples": positioning[:4],
    }


def _batches(mine: list[dict[str, Any]]) -> list[tuple[list[dict[str, Any]], int, int]]:
    """Each tool batch with the input tokens of the model call that asked for it and of the next call,
    which is the first to see its results. (A call's tool_requested events precede its
    model_interaction_ended.)"""
    calls: list[tuple[list[dict[str, Any]], int]] = []
    batch: list[dict[str, Any]] = []
    for e in mine:
        if e["type"] == "tool_requested":
            batch.append(e)
        elif e["type"] == "model_interaction_ended":
            calls.append((batch, (e.get("usage") or {}).get("input_tokens") or 0))
            batch = []
    return [(b, before, calls[n + 1][1]) for n, (b, before) in enumerate(calls[:-1]) if b]


def _image_steps(mine: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Batches that captured or read an image (screenshot_url, read_file on an image), and how much
    context the next model call gained. Other tools in the batch count too; they're listed."""
    steps = []
    for batch, before, after in _batches(mine):
        names = [e["tool_name"] + (f"({e['tool_input'].get('path')})" if e["tool_name"] == "read_file" else "") for e in batch]
        if any(e["tool_name"] == "screenshot_url" or (e["tool_name"] == "read_file" and IMAGE_FILE.search(str(e["tool_input"].get("path", "")))) for e in batch):
            steps.append({"tools": names, "added_tokens": after - before})
    return steps


COORD_EDIT = re.compile(r"\b(left|top|right|bottom|x|y|width|height)\s*[:=]\s*\{?\s*-?\d")


def _positioning_previews(mine: list[dict[str, Any]]) -> list[str]:
    """preview_frames calls whose next batch only moves things: edits whose old and new text differ
    only in coordinate numbers (left/top/x/y/width/height)."""
    found = []
    batches = _batches(mine)
    for n, (batch, _, _) in enumerate(batches):
        if not any(e["tool_name"] == "preview_frames" for e in batch) or n + 1 >= len(batches):
            continue
        for e in batches[n + 1][0]:
            if e["tool_name"] != "edit_file":
                continue
            reps = e["tool_input"].get("replacements") or [{"old_text": e["tool_input"].get("old_text", ""), "new_text": e["tool_input"].get("new_text", "")}]
            for r in reps:
                old, new = r.get("old_text") or "", r.get("new_text") or ""
                if old != new and COORD_EDIT.search(old) and re.sub(r"-?\d+(\.\d+)?", "#", old) == re.sub(r"-?\d+(\.\d+)?", "#", new):
                    found.append(f"{e['tool_input'].get('path')}: {old[:60]} -> {new[:60]}")
                    break
    return found


ROWS = [
    ("Peak main-agent context (input tokens)", "input_tokens_peak"),
    ("Sum of input tokens", "input_tokens_sum"),
    ("Sum of uncached input tokens", "uncached_input_tokens_sum"),
    ("Cache hit rate", "cache_hit_rate"),
    ("Wall-clock (s)", "wall_clock_sec"),
    ("Model calls", "model_calls"),
    ("Tool calls", "tool_calls_total"),
    ("Images returned to main agent", "images_to_main_agent"),
    ("Ad-hoc shell scripts", "ad_hoc_shell_scripts"),
    ("Layout defects in final project", "layout_defects"),
    ("Tokens added by image steps (screenshot, image reads)", "image_step_tokens"),
    ("preview_frames spent on positioning", "positioning_previews"),
]


def markdown(columns: dict[str, dict[str, Any]]) -> str:
    names = list(columns)
    lines = ["| Metric | " + " | ".join(names) + " |", "|---|" + "---|" * len(names)]
    for label, key in ROWS:
        cells = []
        for n in names:
            v = columns[n].get(key)
            cells.append("—" if v is None else f"{v:,}" if isinstance(v, int) else str(v))
        lines.append(f"| {label} | " + " | ".join(cells) + " |")
    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("events")
    parser.add_argument("--turn", type=int)
    parser.add_argument("--json")
    args = parser.parse_args()
    m = turn_metrics(load_events(args.events), args.turn)
    if args.json:
        Path(args.json).write_text(json.dumps(m, indent=2))
    print(json.dumps(m, indent=2))
    print()
    print(markdown({Path(args.events).stem: m}))


if __name__ == "__main__":
    main()
