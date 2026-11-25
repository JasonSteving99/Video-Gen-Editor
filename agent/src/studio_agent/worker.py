"""Worker hosting the Storyboard Director.

    uv run python -m studio_agent.worker

Needs MODAL_TOKEN_ID and MODAL_TOKEN_SECRET, plus OPENAI_API_KEY and/or GOOGLE_API_KEY (or GEMINI_API_KEY) for the
models sessions can pick (model calls run here, never in the sandbox), and a Temporal connection (TEMPORAL_CONFIG_FILE /
TEMPORAL_PROFILE, or a local dev server on localhost:7233).
"""

from __future__ import annotations

import asyncio
import logging
import sys

from pydantic_ai.durable_exec.temporal import AgentPlugin, PydanticAIPlugin
from temporalio.client import Client
from temporalio.envconfig import ClientConfig
from temporalio.worker import Worker

from temporal_agent_kit.plugin import AgentKitPlugin

from .config import TASK_QUEUE
from .models import DEFAULT_MODEL, available_models, check_model, missing_worker_env
from .repo import attach_repo
from .sandbox import ensure_session_sandbox, project_summary, stop_session_sandbox
from .workflow import _AGENT, StoryboardDirectorWorkflow


async def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s", force=True)
    if missing := missing_worker_env():
        sys.exit(f"error: set {', '.join(missing)} in .env.local")

    connect_config = ClientConfig.load_client_connect_config()
    client = await Client.connect(**connect_config, plugins=[PydanticAIPlugin(), AgentKitPlugin()])
    worker = Worker(
        client,
        task_queue=TASK_QUEUE,
        workflows=[StoryboardDirectorWorkflow],
        activities=[ensure_session_sandbox, stop_session_sandbox, attach_repo, project_summary, check_model],
        plugins=[AgentPlugin(_AGENT)],
    )
    print(
        f"Storyboard Director worker ready: models={available_models()} (default {DEFAULT_MODEL}) address={connect_config.get('target_host')} "
        f"namespace={connect_config.get('namespace')} taskQueue={TASK_QUEUE}",
        flush=True,
    )
    await worker.run()


if __name__ == "__main__":
    asyncio.run(main())
