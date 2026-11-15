"""Before/after table for the bench runs in bench/results.

    python3 bench/report.py [run ...]      # default: every bench/results/*.json with a wall_clock_sec

Writes bench/results/summary.json and bench/results/summary.md, and prints the markdown.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from metrics import markdown  # noqa: E402

RESULTS = Path(__file__).parent / "results"


def change(before: float | None, after: float | None) -> str:
    if not before or after is None:
        return "—"
    return f"{(after - before) / before * 100:+.0f}%"


def main() -> None:
    files = [Path(p) for p in sys.argv[1:]] or sorted(p for p in RESULTS.glob("*.json") if not p.name.startswith("summary"))
    runs = {p.stem: json.loads(p.read_text()) for p in files}
    runs = {k: v for k, v in runs.items() if "wall_clock_sec" in v}
    out = ["# Video phase: before and after", ""]
    out.append(markdown(runs))
    out += ["", "## Change per fixture (after vs. baseline replay)", "", "| Fixture | Peak context | Input tokens | Uncached input | Wall-clock | Images | Ad-hoc scripts | Layout defects |", "|---|---|---|---|---|---|---|---|"]
    for name in sorted({k.rsplit("-", 1)[0] for k in runs}):
        base, after = runs.get(f"{name}-baseline"), runs.get(f"{name}-after")
        if not (base and after):
            continue
        out.append(
            f"| {name} | {base['input_tokens_peak']:,} → {after['input_tokens_peak']:,} ({change(base['input_tokens_peak'], after['input_tokens_peak'])})"
            f" | {base['input_tokens_sum']:,} → {after['input_tokens_sum']:,} ({change(base['input_tokens_sum'], after['input_tokens_sum'])})"
            f" | {base['uncached_input_tokens_sum']:,} → {after['uncached_input_tokens_sum']:,} ({change(base['uncached_input_tokens_sum'], after['uncached_input_tokens_sum'])})"
            f" | {base['wall_clock_sec']}s → {after['wall_clock_sec']}s ({change(base['wall_clock_sec'], after['wall_clock_sec'])})"
            f" | {base['images_to_main_agent']} → {after['images_to_main_agent']}"
            f" | {base['ad_hoc_shell_scripts']} → {after['ad_hoc_shell_scripts']}"
            f" | {base.get('layout_defects', '—')} → {after.get('layout_defects', '—')} |"
        )
    text = "\n".join(out)
    (RESULTS / "summary.md").write_text(text + "\n")
    (RESULTS / "summary.json").write_text(json.dumps(runs, indent=2))
    print(text)


if __name__ == "__main__":
    main()
