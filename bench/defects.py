"""Count layout defects in a bench session's final project, the same way for every run.

    uv run --project agent --env-file .env.local python bench/defects.py bench/results/<run>.json

Downloads the project from the shared Modal volume (scenes, timeline, script, takes, the placeholder take,
and the repo files scenes import with ?raw), runs scripts/layout.ts on it locally with the default sampling
(every segment's first and last frame and every cue moment), and writes the findings into the run's JSON
as layout_defects / layout_findings.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def get(volume_path: str, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["modal", "volume", "get", "--force", "storyboard-studio", volume_path, str(dest)], check=False, capture_output=True)


def main() -> None:
    run = Path(sys.argv[1])
    metrics = json.loads(run.read_text())
    remote = metrics["session_dir"].removeprefix("/vol/")
    with tempfile.TemporaryDirectory() as tmp:
        project = Path(tmp) / "project"
        project.mkdir()
        # Everything the scenes might import, whatever the director named it; not the clone, recordings,
        # renders, or caches (repo files that scenes import come next, one by one).
        listing = subprocess.run(["modal", "volume", "ls", "storyboard-studio", remote], capture_output=True, text=True).stdout.split()
        skip = {"repo", "media", "renders", ".render", ".remotion", ".pydantic-ai-harness", "storyboard"}
        for entry in listing:
            name = entry.rsplit("/", 1)[-1]
            if name and name not in skip:
                get(f"{remote}/{name}", project / name if "." in name and not name.startswith(".") else project)
        for item in ["timeline.json", "script.json", "storyboard.json", "media/takes.json", "media/take-placeholder.mp4"]:
            get(f"{remote}/{item}", project / item)
        # The scenes import the studio runtime from /studio; point them at this checkout's runtime.
        sources = [p for p in project.rglob("*.ts*") if "node_modules" not in p.parts]
        for f in sources:
            f.write_text(f.read_text().replace("/studio/src/runtime", str(ROOT / "src/runtime")))
        for f in sources:
            for rel in re.findall(r"""from\s+['"]((?:\.\./)+repo/[^'"]+?)\?raw['"]""", f.read_text()):
                target = (f.parent / rel).resolve()
                get(f"{remote}/{target.relative_to(project.resolve())}", target)
        out = subprocess.run(
            ["npx", "tsx", str(ROOT / "scripts/layout.ts"), str(project), "--json"], cwd=ROOT, capture_output=True, text=True, timeout=900
        )
        start = out.stdout.find("{\n")
        report = json.loads(out.stdout[start:]) if start >= 0 else {"findings": [], "failures": [out.stderr[-500:]]}
    # A CodePanel that reports it can't fit and is also measured as clipped is one defect, not two.
    clipped = {(f["segment"], f["element"]) for f in report["findings"] if f["problem"] in ("clipped", "off-frame")}
    defects = [f for f in report["findings"] if not (f["problem"] == "component" and (f["segment"], f["element"]) in clipped)]
    metrics["layout_defects"] = len(defects)
    metrics["layout_findings"] = [f"[{f['problem']}] {f['segment']} frame {f['frame']}: {f['element']}: {f['detail']}" for f in report["findings"]]
    metrics["layout_frames_measured"] = report.get("measured")
    run.write_text(json.dumps(metrics, indent=2))
    print(f"{run.name}: {metrics['layout_defects']} layout defects over {report.get('measured')} frames")
    for line in metrics["layout_findings"]:
        print("  " + line[:220])
    for failure in report.get("failures", []):
        print("  failure: " + str(failure)[:300])


if __name__ == "__main__":
    main()
