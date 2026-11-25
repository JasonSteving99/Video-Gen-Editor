"""The Modal image each session runs in: Node, ffmpeg, headless Chrome, the speech model, and the
studio runtime (server/) that serves the project, its player, uploads, and renders.

Layers that change rarely come first, so editing a scene runtime file only rebuilds the last layers.
"""

from __future__ import annotations

import modal

from .config import REPO_ROOT, STUDIO_ROOT

PILLOW_VERSION = "12.3.0"
"""Must match agent/pyproject.toml's pin (test_image_for_model checks)."""

# What Chrome Headless Shell (used by Remotion for stills and renders) needs on Debian.
CHROME_DEPS = [
    "libnss3", "libdbus-1-3", "libatk1.0-0", "libatk-bridge2.0-0", "libcups2", "libdrm2",
    "libxkbcommon0", "libxcomposite1", "libxdamage1", "libxfixes3", "libxrandr2", "libgbm1",
    "libasound2", "libpango-1.0-0", "libcairo2", "fonts-liberation", "fonts-noto-color-emoji",
]


def studio_image() -> modal.Image:
    root = REPO_ROOT
    return (
        modal.Image.debian_slim(python_version="3.12")
        # util-linux provides setsid, so command timeouts stop the whole process group.
        .apt_install("curl", "ca-certificates", "git", "ripgrep", "ffmpeg", "util-linux", *CHROME_DEPS)
        .run_commands(
            "curl -fsSL https://deb.nodesource.com/setup_24.x | bash -",
            "apt-get install -y nodejs",
        )
        .add_local_file(root / "package.json", f"{STUDIO_ROOT}/package.json", copy=True)
        .add_local_file(root / "package-lock.json", f"{STUDIO_ROOT}/package-lock.json", copy=True)
        .run_commands(f"cd {STUDIO_ROOT} && npm ci --no-audit --no-fund")
        .run_commands(
            f"cd {STUDIO_ROOT} && node --input-type=module -e "
            "\"import {ensureBrowser} from '@remotion/renderer'; await ensureBrowser();\""
        )
        # The speech model that aligns teleprompter takes to the script (cached under node_modules).
        .run_commands(
            f"cd {STUDIO_ROOT} && node --input-type=module -e "
            "\"import {pipeline} from '@huggingface/transformers'; "
            "await pipeline('automatic-speech-recognition', 'onnx-community/whisper-base.en_timestamped', {dtype: 'q8'});\""
        )
        # Pillow for image_for_model, pinned to the agent's version (agent/pyproject.toml) so every
        # image the model sees is encoded identically wherever it's produced.
        .pip_install(f"pillow=={PILLOW_VERSION}")
        # The studio runtime (server/), the player page it serves (index.html, src/), and the render scripts.
        .add_local_file(root / "tsconfig.json", f"{STUDIO_ROOT}/tsconfig.json", copy=True)
        .add_local_file(root / "vite.config.ts", f"{STUDIO_ROOT}/vite.config.ts", copy=True)
        .add_local_file(root / "index.html", f"{STUDIO_ROOT}/index.html", copy=True)
        .add_local_dir(root / "src", f"{STUDIO_ROOT}/src", copy=True)
        .add_local_dir(root / "server", f"{STUDIO_ROOT}/server", copy=True)
        .add_local_dir(root / "scripts", f"{STUDIO_ROOT}/scripts", copy=True)
        .add_local_file(root / "agent/src/studio_agent/image_for_model.py", f"{STUDIO_ROOT}/tools/image_for_model.py", copy=True)
    )
