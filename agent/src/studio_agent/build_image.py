"""Build the studio image on Modal and smoke-test it: tools present, and a real Remotion still renders
from a project outside the studio root (as session projects on the volume are).

    uv run python -m studio_agent.build_image
"""

from __future__ import annotations

import base64
import json
import sys
import time

import modal

from .config import MODAL_APP, STUDIO_ROOT
from .image import studio_image

TIMELINE = {
    "fps": 30, "width": 1920, "height": 1080, "background": "#101820",
    "segments": [{"id": "s1", "layout": "animation", "durationInFrames": 30, "scene": "Hello"}],
}
SCENE = """import {AbsoluteFill, interpolate, useCurrentFrame} from 'remotion';
export default function Hello() {
  const frame = useCurrentFrame();
  return <AbsoluteFill style={{background: '#101820', color: 'white', fontSize: 160, justifyContent: 'center', alignItems: 'center', opacity: interpolate(frame, [0, 10], [0, 1], {extrapolateRight: 'clamp'})}}>Hello, Modal</AbsoluteFill>;
}
"""


def run(sb: modal.Sandbox, cmd: str, timeout: int = 600) -> str:
    p = sb.exec("bash", "-lc", cmd, timeout=timeout)
    out, err = p.stdout.read(), p.stderr.read()
    if p.wait() != 0:
        raise SystemExit(f"FAILED: {cmd}\n{out}\n{err}")
    return out.strip()


def write(sb: modal.Sandbox, path: str, text: str) -> None:
    encoded = base64.b64encode(text.encode()).decode()
    run(sb, f"echo {encoded} | base64 -d > {path}")


def main() -> None:
    app = modal.App.lookup(MODAL_APP, create_if_missing=True)
    t = time.time()
    print("Building the studio image (first build takes several minutes)...", flush=True)
    sb = modal.Sandbox.create("sleep", "1800", app=app, image=studio_image(), timeout=1800, cpu=4, memory=8192)
    print(f"Image ready and sandbox started in {time.time() - t:.0f}s", flush=True)
    try:
        print(run(sb, "node --version && ffmpeg -version | head -1 && rg --version | head -1 && command -v setsid"))
        project = "/tmp/smoke-project"
        run(sb, f"mkdir -p {project}/scenes {project}/media && echo '[]' > {project}/media/takes.json")
        write(sb, f"{project}/timeline.json", json.dumps(TIMELINE))
        write(sb, f"{project}/scenes/Hello.tsx", SCENE)
        t = time.time()
        print(run(sb, f"cd {project} && {STUDIO_ROOT}/node_modules/.bin/tsx {STUDIO_ROOT}/scripts/still.ts . 15"))
        size = run(sb, f"stat -c %s {project}/.render/frame-15.png")
        print(f"PASS: rendered a still outside {STUDIO_ROOT} ({size} bytes) in {time.time() - t:.0f}s")
    finally:
        sb.terminate()


if __name__ == "__main__":
    sys.exit(main())
