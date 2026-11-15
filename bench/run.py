"""Replay the VIDEO phase for a fixed project and measure it.

    just bench-harness                       # its own harness + worker, on the bench-* task queues
    uv run --project agent --env-file .env.local python bench/run.py pr295-wikilinks --label after

Each run starts a fresh director session on the fixture's public PR, writes the approved storyboard
(with its key frames) and script into the session, adds a placeholder camera take covering the whole
script, then approves the script (set_phase "video") and waits for that turn to end. show_user callbacks
are answered as the web app would. The event stream is saved to bench/results/<fixture>-<label>.events
and the turn's metrics to bench/results/<fixture>-<label>.json.

The bench harness is isolated from the app's: TASK_QUEUE_PREFIX=bench moves the session manager and the
agent's queue to bench-*, and the worker runs whatever code it was started from (see justfile).
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import json
import re
import shlex
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any

import httpx

sys.path.insert(0, str(Path(__file__).parent))
from metrics import turn_metrics  # noqa: E402

BENCH = Path(__file__).parent
FIXTURES = BENCH / "fixtures"
RESULTS = BENCH / "results"


class Session:
    def __init__(self, base: str, session_id: str) -> None:
        self.base = base.rstrip("/")
        self.id = session_id
        self.events: list[dict[str, Any]] = []
        self.state: dict[str, Any] = {}
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._follow, daemon=True)

    def start(self, data: dict[str, Any]) -> None:
        r = httpx.post(f"{self.base}/api/sessions", json={"agent_workflow_type": "StoryboardDirector", "session_id": self.id, "data": data}, timeout=60)
        r.raise_for_status()
        self._thread.start()

    def _follow(self) -> None:
        offset = 0
        while not self._stop.is_set():
            try:
                with httpx.stream("GET", f"{self.base}/api/attach", params={"session_id": self.id, "from_offset": offset}, timeout=httpx.Timeout(30, read=None)) as r:
                    for line in r.iter_lines():
                        if not line.startswith("data: "):
                            continue
                        e = json.loads(line[6:])
                        offset = max(offset, e.get("resume_offset", offset) + 1)
                        self.events.append(e)
                        self._on(e)
                        if self._stop.is_set():
                            return
            except httpx.HTTPError:
                time.sleep(1)

    def _on(self, e: dict[str, Any]) -> None:
        if e["type"] == "state_snapshot":
            self.state = dict(e["value"])
        elif e["type"] == "state_patch":
            for op in e["ops"]:
                if op["op"] in ("replace", "add") and op["path"].count("/") == 1:
                    self.state[op["path"][1:]] = op["value"]
        elif e["type"] == "callback_requested":
            # What the web app answers when nobody is looking at the studio.
            httpx.post(f"{self.base}/api/callback-result", json={"session_id": self.id, "tool_id": e["tool_id"], "result": {"shown": True, "note": ""}}, timeout=30)

    def send(self, handler: str, payload: dict[str, Any]) -> None:
        r = httpx.post(f"{self.base}/api/messages", json={"session_id": self.id, "message": {"type": handler, "payload": payload}}, timeout=120)
        r.raise_for_status()

    def wait_turn_end(self, after: int, timeout: float) -> int:
        """Wait for a turn numbered above `after` to end; returns its number."""
        deadline = time.time() + timeout
        while time.time() < deadline:
            for e in self.events:
                if e["type"] == "turn_end" and e["turn_number"] > after:
                    return e["turn_number"]
            if any(e["type"] in ("agent_failed", "workflow_failed") for e in self.events):
                raise RuntimeError("session failed")
            time.sleep(1)
        raise TimeoutError(f"no turn ended within {timeout:.0f}s")

    def last_turn(self) -> int:
        return max((e.get("turn_number") or 0 for e in self.events), default=0)

    def stop(self) -> None:
        self._stop.set()


async def write_fixture(sandbox_id: str, session_dir: str, fixture: Path) -> None:
    """Put the approved storyboard, key frames, and script into the session, plus a placeholder take."""
    import modal

    sandbox = await modal.Sandbox.from_id.aio(sandbox_id)

    async def sh(cmd: str) -> str:
        p = await sandbox.exec.aio("bash", "-c", cmd, workdir=session_dir, timeout=300)
        code = await p.wait.aio()
        out = await p.stdout.read.aio()
        if code != 0:
            raise RuntimeError(f"{cmd[:120]} failed: {await p.stderr.read.aio()}")
        return out

    files = {"storyboard.json": fixture / "storyboard.json", "script.json": fixture / "script.json"}
    files |= {f"storyboard/{p.name}": p for p in sorted((fixture / "storyboard").glob("*.svg"))}
    for rel, src in files.items():
        data = base64.b64encode(src.read_bytes()).decode()
        await sh(f"mkdir -p {shlex.quote(str(Path(rel).parent))} && echo {data} | base64 -d > {shlex.quote(rel)}")

    # Planned timing for the whole script, with the studio's own code.
    seconds = float(
        (await sh(
            "printf '%s' \"import {timeScript} from '/studio/src/runtime/script'; import fs from 'node:fs'; "
            "console.log(timeScript(JSON.parse(fs.readFileSync('script.json','utf8'))).duration);\" > /tmp/bench-duration.ts && "
            "/studio/node_modules/.bin/tsx /tmp/bench-duration.ts"
        )).strip()
    )
    board = json.loads((fixture / "storyboard.json").read_text())
    take = {
        "id": "take-placeholder", "kind": "camera", "file": "take-placeholder.mp4", "durationSec": round(seconds + 1, 2),
        "source": "recording", "label": "Placeholder camera take (bench)", "hasAudio": True, "width": 1280, "height": 720,
        "scriptStartSec": 0, "scriptEndSec": round(seconds, 2), "panelIds": [p["id"] for p in board["panels"]],
        "createdAt": "2026-11-14T00:00:00.000Z",
    }
    await sh(
        f"ffmpeg -v error -y -f lavfi -i color=c=0x3a4a5e:s=1280x720:r=30:d={seconds + 1:.2f} "
        f"-f lavfi -i anullsrc=r=48000:cl=mono -t {seconds + 1:.2f} "
        "-vf \"drawbox=x=490:y=180:w=300:h=360:color=0x8fa3b8:t=fill,drawbox=x=560:y=60:w=160:h=160:color=0x8fa3b8:t=fill\" "
        "-c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac -shortest media/take-placeholder.mp4"
    )
    await sh(f"echo {base64.b64encode(json.dumps([take], indent=2).encode()).decode()} | base64 -d > media/takes.json")
    await sh("echo '[]' > comments.json && rm -rf scenes/* timeline.json components code")


def repo_url(fixture: Path) -> str:
    m = re.search(r"Source: (\S+)", (fixture / "repo.md").read_text())
    if not m:
        raise SystemExit(f"{fixture}/repo.md names no source")
    return m.group(1)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("fixture")
    parser.add_argument("--label", default="run")
    parser.add_argument("--harness", default="http://localhost:8010")
    parser.add_argument("--model", default="openai:gpt-6.1-sol")
    parser.add_argument("--timeout", type=float, default=40 * 60)
    args = parser.parse_args()
    fixture = FIXTURES / args.fixture
    RESULTS.mkdir(exist_ok=True)
    sid = f"bench-{args.fixture}-{args.label}-{uuid.uuid4().hex[:4]}"
    print(f"session {sid}", flush=True)
    s = Session(args.harness, sid)
    s.start({"title": f"bench {args.fixture} {args.label}", "model": args.model, "repo": repo_url(fixture)})
    s.send("wake", {})
    s.wait_turn_end(0, 30 * 60)
    while not (s.state.get("sandbox_id") and s.state.get("repo")):
        time.sleep(1)
    print(f"sandbox {s.state['sandbox_id']} dir {s.state['session_dir']}", flush=True)
    asyncio.run(write_fixture(s.state["sandbox_id"], s.state["session_dir"], fixture))
    # The user approves the script: the director builds the video. (The storyboard and script were
    # approved in the original session, so the bench goes straight to the video phase.)
    before = s.last_turn()
    print("set_phase video", flush=True)
    s.send("set_phase", {"phase": "video"})
    turn = s.wait_turn_end(before, args.timeout)
    s.stop()
    out = RESULTS / f"{args.fixture}-{args.label}"
    out.with_suffix(".events").write_text("\n".join(json.dumps(e) for e in s.events))
    metrics = turn_metrics(s.events, turn) | {"session": sid, "fixture": args.fixture, "label": args.label, "model": args.model,
                                               "sandbox_id": s.state["sandbox_id"], "session_dir": s.state["session_dir"]}
    out.with_suffix(".json").write_text(json.dumps(metrics, indent=2))
    print(json.dumps(metrics, indent=2))


if __name__ == "__main__":
    main()
