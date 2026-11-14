"""Bring tools that Pydantic AI capabilities contribute (Coder's file and shell tools) under the
Temporal agent harness.

Coder's tools already run durably: ``TemporalAgentHarnessDurability`` subclasses Pydantic AI's
``TemporalDurability``, which turns them into activities. What they miss is everything the harness
does in ``runner.run_tool``: the approval gate, ``tool_start`` / ``tool_end`` / ``tool_error``
events, and, most importantly, delivering mid-turn steering, which the harness appends to tool
results. This capability wraps each call (in workflow code, around the activity) in a harness
inline tool built on the fly and run through ``run_tool``, then appends any claimed steering.

The model still gets the tool's real result, images included. The ``tool_end`` event carries a
compact JSON summary, so screenshots and whole files don't flood the event stream.
"""

from __future__ import annotations

import inspect
import json
from dataclasses import dataclass, field
from typing import Any

from pydantic_ai import RunContext
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.capabilities.abstract import ValidatedToolArgs, WrapToolExecuteHandler
from pydantic_ai.messages import BinaryContent, ToolCallPart
from pydantic_ai.tools import ToolDefinition
from pydantic_core import to_jsonable_python
from temporalio import workflow

from temporal_agent_harness.harness import agent

SUMMARY_CHARS = 4000


@dataclass
class HarnessToolBridge(AbstractCapability[Any]):
    """Route every tool call not already owned by the harness through ``runner.run_tool``."""

    skip: frozenset[str] = field(default_factory=frozenset)
    """Tools that are harness tools already (adapted with ``build_harness_toolset``)."""

    async def wrap_tool_execute(
        self,
        ctx: RunContext[Any],
        *,
        call: ToolCallPart,
        tool_def: ToolDefinition,
        args: ValidatedToolArgs,
        handler: WrapToolExecuteHandler,
    ) -> Any:
        runner = getattr(ctx.deps, "runner", None)
        if runner is None or tool_def.name in self.skip or not workflow.in_workflow():
            return await handler(args)

        outcome: dict[str, Any] = {}

        async def run(**_model_args: Any) -> Any:
            outcome["result"] = await handler(args)
            return summarize(outcome["result"])

        run.__name__ = run.__qualname__ = tool_def.name
        run.__doc__ = tool_def.description
        run.__signature__ = inspect.Signature(  # type: ignore[attr-defined]
            [inspect.Parameter(name, inspect.Parameter.KEYWORD_ONLY, annotation=Any) for name in args]
        )
        harness_tool = agent.tool_defn()(run)
        await runner.run_tool(call.tool_call_id, harness_tool, **args)

        result = outcome["result"]
        steering = runner.claim_steering(tool_id=call.tool_call_id)
        if steering is None:
            return result
        if isinstance(result, str):
            return steering.append_to(result)
        if isinstance(result, list):
            return [*result, steering.render()]
        return [result, steering.render()]


def summarize(result: Any) -> Any:
    """A JSON-safe, bounded rendering of a tool result for the ``tool_end`` event."""
    if isinstance(result, str):
        return _clip(result)
    if isinstance(result, BinaryContent):
        return f"[{result.media_type}, {len(result.data) // 1024} KB]"
    if isinstance(result, list | tuple):
        return [summarize(item) for item in result]
    try:
        return _clip(json.dumps(to_jsonable_python(result)))
    except Exception:  # noqa: BLE001 - a summary must never fail the call
        return _clip(repr(result))


def _clip(text: str) -> str:
    return text if len(text) <= SUMMARY_CHARS else f"{text[:SUMMARY_CHARS]}… [{len(text) - SUMMARY_CHARS} more chars]"
