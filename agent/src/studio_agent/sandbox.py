"""The session's Modal sandbox: activities that create, reuse, and stop it, and the workspace capability
that points Coder's tools at it.

Every session shares ONE Modal volume (checked, and created if missing, whenever a sandbox starts),
mounted at /vol, and works in its own directory, /vol/sessions/<session>. The sandbox serves that
directory through the studio runtime (server/index.ts) on a public tunnel: the web app reads the
project, embeds its player, uploads takes, and downloads renders there directly, without passing any
of it through the agent.

A sandbox stops after SANDBOX_IDLE_SECONDS without commands or preview traffic (or after 24 hours).
Nothing is lost: every turn checks for a running sandbox first and starts a new one on the same
directory if needed, which publishes its new preview_url in the session state.
"""

from __future__ import annotations

import shlex
from dataclasses import dataclass
from typing import Any

from pydantic import BaseModel
from pydantic_ai import RunContext
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.workspaces import WorkspaceBackend, WorkspaceRef
from temporalio import activity

from .config import (
    MODAL_APP,
    MODAL_VOLUME,
    PREVIEW_PORT,
    SANDBOX_IDLE_SECONDS,
    SANDBOX_TIMEOUT_SECONDS,
    STUDIO_ROOT,
    VOLUME_MOUNT,
    session_dir,
)


class SandboxRequest(BaseModel):
    session_id: str
    sandbox_id: str | None = None
    """The sandbox the session used last; reused while it is still running."""


class SandboxInfo(BaseModel):
    sandbox_id: str
    preview_url: str
    session_dir: str
    created: bool


def _init_script(directory: str) -> str:
    d = shlex.quote(directory)
    return (
        f"mkdir -p {d}/storyboard {d}/scenes {d}/media {d}/renders && "
        f"([ -f {d}/media/takes.json ] || echo '[]' > {d}/media/takes.json) && "
        f"([ -f {d}/comments.json ] || echo '[]' > {d}/comments.json)"
    )


@activity.defn
async def ensure_session_sandbox(request: SandboxRequest) -> SandboxInfo:
    """Return the session's running sandbox, starting a new one (on the shared volume) if needed."""
    import modal  # imported here: activity-only, never in workflow code

    directory = session_dir(request.session_id)
    if request.sandbox_id:
        try:
            sandbox = await modal.Sandbox.from_id.aio(request.sandbox_id)
            if await sandbox.poll.aio() is None:
                tunnels = await sandbox.tunnels.aio(timeout=60)
                return SandboxInfo(
                    sandbox_id=sandbox.object_id,
                    preview_url=tunnels[PREVIEW_PORT].url,
                    session_dir=directory,
                    created=False,
                )
            activity.logger.info("Sandbox %s has stopped; starting a new one", request.sandbox_id)
        except modal.exception.NotFoundError:
            activity.logger.info("Sandbox %s no longer exists; starting a new one", request.sandbox_id)

    from .image import studio_image

    app = await modal.App.lookup.aio(MODAL_APP, create_if_missing=True)
    volume = modal.Volume.from_name(MODAL_VOLUME, create_if_missing=True, version=2)
    await volume.hydrate.aio()  # fails here, clearly, if the volume can't be reached or created
    # The studio runtime (server/index.ts) serves the project, its player page, uploads, and renders.
    # Polling: file events from the volume's mount aren't reliable.
    serve = (
        f"{_init_script(directory)} && cd {STUDIO_ROOT} && "
        f"STUDIO_PROJECT_DIR={shlex.quote(directory)} PORT={PREVIEW_PORT} STUDIO_WATCH_POLL=1 "
        "exec node_modules/.bin/tsx server/index.ts"
    )
    sandbox = await modal.Sandbox.create.aio(
        "bash", "-c", serve,
        app=app,
        image=studio_image(),
        volumes={VOLUME_MOUNT: volume},
        encrypted_ports=[PREVIEW_PORT],
        timeout=SANDBOX_TIMEOUT_SECONDS,
        idle_timeout=SANDBOX_IDLE_SECONDS,
        cpu=4,
        memory=8192,
    )
    # Create the session directory before returning, so the agent's first tool call can't race the
    # entrypoint.
    init = await sandbox.exec.aio("bash", "-c", _init_script(directory))
    if await init.wait.aio() != 0:
        raise RuntimeError(f"Could not create {directory}: {await init.stderr.read.aio()}")
    tunnels = await sandbox.tunnels.aio(timeout=120)
    url = tunnels[PREVIEW_PORT].url
    await _wait_until_serving(url, sandbox)
    activity.logger.info("Started sandbox %s for %s at %s", sandbox.object_id, directory, url)
    return SandboxInfo(sandbox_id=sandbox.object_id, preview_url=url, session_dir=directory, created=True)


async def _wait_until_serving(url: str, sandbox: Any, timeout: float = 180) -> None:
    """Wait for the studio runtime to answer, so the UI never gets a URL that isn't up yet."""
    import asyncio

    import httpx

    deadline = asyncio.get_running_loop().time() + timeout
    async with httpx.AsyncClient(timeout=10) as client:
        while True:
            try:
                if (await client.get(f"{url}/health")).status_code == 200:
                    return
            except httpx.HTTPError:
                pass
            if await sandbox.poll.aio() is not None:
                raise RuntimeError(f"The studio runtime exited while starting (sandbox {sandbox.object_id})")
            if asyncio.get_running_loop().time() > deadline:
                raise RuntimeError(f"The studio runtime didn't answer at {url} within {timeout:.0f}s")
            activity.heartbeat()
            await asyncio.sleep(1)


class SummaryRequest(BaseModel):
    sandbox_id: str
    session_dir: str


@activity.defn
async def project_summary(request: SummaryRequest) -> str:
    """A compact summary of the project files (scripts/summary.ts), sent with each director turn."""
    import modal

    sandbox = await modal.Sandbox.from_id.aio(request.sandbox_id)
    process = await sandbox.exec.aio(
        f"{STUDIO_ROOT}/node_modules/.bin/tsx", f"{STUDIO_ROOT}/scripts/summary.ts", ".", workdir=request.session_dir, timeout=60
    )
    code = await process.wait.aio()
    out = (await process.stdout.read.aio()).strip()
    if code != 0 or not out:
        # The turn still runs; the director reads the files itself.
        err = (await process.stderr.read.aio()).strip()
        return f"(The project summary is unavailable this turn: {err[-300:] or f'exit {code}'}. Read the files you need.)"
    return out[:20000]


@activity.defn
async def stop_session_sandbox(sandbox_id: str) -> None:
    """Stop the sandbox. The session's files stay on the volume."""
    import modal

    try:
        sandbox = await modal.Sandbox.from_id.aio(sandbox_id)
        await sandbox.terminate.aio()
    except modal.exception.NotFoundError:
        pass


@dataclass
class StudioWorkspace(AbstractCapability[Any]):
    """Coder's workspace: the session's Modal sandbox, working in the session's directory.

    It does no I/O and reads only ``deps`` (``sandbox_id``, ``session_dir``), so it rebuilds the same
    workspace inside any activity. Each run passes ``workspace=WorkspaceRef(...)`` for the current
    sandbox, which overrides the (possibly expired) sandbox recorded in the message history.
    """

    id: str | None = "studio_workspace"

    def get_workspace(self, ctx: RunContext[Any], *, ref: WorkspaceRef | None) -> WorkspaceBackend | None:
        from pydantic_ai_harness.modal_sandbox import ModalSandboxBackend

        sandbox_id = getattr(ctx.deps, "sandbox_id", None)
        if ref is None:
            if not sandbox_id:
                return None
            ref = WorkspaceRef(provider="modal", id=sandbox_id)
        elif ref.provider != "modal":
            return None
        return ModalSandboxBackend(ref=ref, working_dir=ctx.deps.session_dir, app_name=MODAL_APP)
