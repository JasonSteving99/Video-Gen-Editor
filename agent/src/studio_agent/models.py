"""Which models a session can use, and whether this worker can run them.

A session picks its model when it starts (optional init data) and can switch with the `set_model`
message. Model calls run on the worker, so the worker's environment decides which providers work.
"""

from __future__ import annotations

import os
from typing import Literal, get_args

from temporalio import activity

ModelChoice = Literal[
    "openai:gpt-6.1-sol",
    "openai:gpt-6-astra",
    "openai:gpt-6.1-terra",
    "google:gemini-4-neon",
    "scripted",
]
"""The menu. `scripted` is an LLM-free stand-in for end-to-end tests (see scripted.py)."""

DEFAULT_MODEL: ModelChoice = "openai:gpt-6.1-sol"

ReviewModelChoice = Literal[
    "openai:gpt-6.1-terra",
    "openai:gpt-6-luna",
    "openai:gpt-6.1-sol",
    "google:gemini-4-neon",
]
"""Vision models for review_frames' reviewer subagents. Per 1M tokens (genai-prices, Nov 2026): terra $2 in /
$7.50 out, half of sol ($4 / $15); luna is $0.20 / $0.75 but weaker at visual judgment."""

DEFAULT_REVIEW_MODEL: ReviewModelChoice = "openai:gpt-6.1-terra"

# The API key variables each provider accepts on the worker (any one of them will do).
PROVIDER_KEYS = {
    "openai": ("OPENAI_API_KEY",),
    "google": ("GOOGLE_API_KEY", "GEMINI_API_KEY"),
}
MODAL_KEYS = ["MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"]


def keys_for(model: str) -> tuple[str, ...]:
    """The environment variables `model` accepts a key from (any one), empty if it needs none."""
    return () if model == "scripted" else PROVIDER_KEYS[model.split(":", 1)[0]]


def unavailable_reason(model: str) -> str | None:
    """Why this worker can't run `model`, or None if it can."""
    if model not in get_args(ModelChoice) + get_args(ReviewModelChoice):
        return f"{model!r} isn't one of the studio's models: {', '.join(get_args(ModelChoice))}"
    keys = keys_for(model)
    if keys and not any(os.environ.get(key) for key in keys):
        return f"{model} needs {' or '.join(keys)}, which isn't set on the worker (add it to .env.local and restart)"
    return None


@activity.defn
async def check_model(model: str) -> str | None:
    """Worker-side check (its environment, not the workflow's), so a bad pick fails right away."""
    return unavailable_reason(model)


def missing_worker_env() -> list[str]:
    """What the worker can't start without: Modal credentials and at least one provider key."""
    missing = [name for name in MODAL_KEYS if not os.environ.get(name)]
    keys = [key for group in PROVIDER_KEYS.values() for key in group]
    if not any(os.environ.get(key) for key in keys):
        missing.append(" or ".join(keys))
    return missing


def available_models() -> list[str]:
    return [m for m in get_args(ModelChoice) if m != "scripted" and unavailable_reason(m) is None]
