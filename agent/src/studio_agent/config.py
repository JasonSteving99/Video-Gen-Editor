"""Names and paths shared by the workflow, the worker, and the sandbox activities."""

from __future__ import annotations

import os
import re
from pathlib import Path

AGENT_NAME = "storyboard-director"
WORKFLOW_TYPE = "StoryboardDirector"
TASK_QUEUE = os.environ.get("STUDIO_TASK_QUEUE", "storyboard-director")
# Modal: one app and ONE volume for every session; each session works in its own directory.
MODAL_APP = os.environ.get("STUDIO_MODAL_APP", "storyboard-studio")
MODAL_VOLUME = os.environ.get("STUDIO_MODAL_VOLUME", "storyboard-studio")
VOLUME_MOUNT = "/vol"
SESSIONS_DIR = f"{VOLUME_MOUNT}/sessions"
# The studio runtime (Remotion, scripts, node_modules) baked into the image.
STUDIO_ROOT = "/studio"
# The sandbox serves its session directory on this port through a public Modal tunnel.
PREVIEW_PORT = 8000
SANDBOX_TIMEOUT_SECONDS = 24 * 60 * 60  # Modal's maximum; a later turn replaces an expired sandbox.
# Stop a sandbox after this long with no activity, so idle sessions don't keep billing. Running
# commands and requests to the preview URL count as activity. Files stay on the volume, and the next
# turn starts a new sandbox on the same directory.
SANDBOX_IDLE_SECONDS = int(os.environ.get("STUDIO_SANDBOX_IDLE_SECONDS", 5 * 60))

# The repo root, for building the image from the studio's own package.json and runtime sources.
REPO_ROOT = Path(__file__).resolve().parents[3]


def session_slug(workflow_id: str) -> str:
    """A filesystem-safe, stable directory name for one agent session."""
    slug = re.sub(r"[^a-z0-9-]+", "-", workflow_id.lower()).strip("-")
    return slug[:80] or "session"


def session_dir(workflow_id: str) -> str:
    return f"{SESSIONS_DIR}/{session_slug(workflow_id)}"
