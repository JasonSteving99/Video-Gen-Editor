"""`/btw`: ask the director what it's up to without interrupting it.

The director's turns can run for minutes. A `btw` message joins the open turn (it never steers it) and
runs the SAME agent a second time, concurrently, on the director's exact message history so far, with
the same instructions, tools, and model. The tools stay declared but ``tool_choice='none'`` disables
them, so the side run can only answer in text, and its request has the same prefix as the director's
own requests: the provider's prompt cache covers everything but the question.

``LiveHistory`` provides that history: Pydantic AI hands a run's messages back only when the run ends,
so this capability mirrors them into the workflow as the run goes.
"""

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import Any

from pydantic_ai import RunContext
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.capabilities.abstract import ValidatedToolArgs, WrapToolExecuteHandler
from pydantic_ai.messages import (
    ModelMessage,
    ModelRequest,
    ModelResponse,
    RetryPromptPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)
from pydantic_ai.settings import ModelSettings
from pydantic_ai.tools import ToolDefinition
from temporalio import workflow

BTW_MARKER = "[btw]"
"""Starts a side question's prompt; the scripted test model looks for it."""

BTW_SETTINGS = ModelSettings(tool_choice="none")
"""Tools stay declared (same request prefix, so the prompt cache applies) but can't be called."""

STILL_RUNNING = "Still running; its result isn't in yet."


def is_side_run(ctx: RunContext[Any]) -> bool:
    return bool(getattr(ctx.deps, "side_question", False))


@dataclass
class LiveHistory(AbstractCapability[Any]):
    """Mirror the director's run into the workflow (``observe_messages``), and keep side runs read-only."""

    id: str | None = "live_history"

    def _report(self, ctx: RunContext[Any], messages: list[ModelMessage]) -> None:
        if is_side_run(ctx) or not workflow.in_workflow():
            return
        observe = getattr(workflow.instance(), "observe_messages", None)
        if observe is not None:
            observe(messages)

    async def before_node_run(self, ctx: RunContext[Any], *, node: Any) -> Any:
        # A model-request node's request (e.g. the tool results just collected) isn't in ctx.messages
        # until the node runs, and the model call it makes can be long.
        request = getattr(node, "request", None)
        pending = [request] if isinstance(request, ModelRequest) and request.parts else []
        self._report(ctx, [*ctx.messages, *pending])
        return node

    async def after_model_request(self, ctx: RunContext[Any], *, request_context: Any, response: ModelResponse) -> ModelResponse:
        # The response joins ctx.messages after this hook; while its tool calls run (often the long
        # part), a side question should see them.
        self._report(ctx, [*ctx.messages, response])
        return response

    async def wrap_tool_execute(
        self,
        ctx: RunContext[Any],
        *,
        call: ToolCallPart,
        tool_def: ToolDefinition,
        args: ValidatedToolArgs,
        handler: WrapToolExecuteHandler,
    ) -> Any:
        # tool_choice='none' should prevent this; a model that ignores it still can't act.
        if is_side_run(ctx):
            return "Not available while answering a side question. Answer in text."
        return await handler(args)


def side_question_history(messages: list[ModelMessage], question: str) -> list[ModelMessage]:
    """The director's history, unchanged, plus a final request carrying the side question.

    Tool calls still running get placeholder results (providers reject unanswered tool calls). Those,
    and the question, go in the last request only, so everything before it matches what the director
    sent: the provider can serve it from cache.
    """
    prompt = UserPromptPart(
        f"{BTW_MARKER} A side question from the user while you work: {question}\n\n"
        "Answer it briefly from what you know so far: what you're doing right now, how it's going, and "
        "what's next. Tools are off for this reply. Your work continues separately, and this exchange "
        "won't become part of it."
    )
    history = list(messages)
    if not history:
        return [ModelRequest(parts=[prompt])]
    last = history[-1]
    if isinstance(last, ModelResponse):
        answered = {
            p.tool_call_id
            for m in history
            if isinstance(m, ModelRequest)
            for p in m.parts
            if isinstance(p, ToolReturnPart | RetryPromptPart)
        }
        running = [
            ToolReturnPart(tool_name=c.tool_name, content=STILL_RUNNING, tool_call_id=c.tool_call_id)
            for c in last.tool_calls
            if c.tool_call_id not in answered
        ]
        return [*history, ModelRequest(parts=[*running, prompt])]
    # A request (tool results, or the user's message) the director is waiting on the model for.
    return [*history[:-1], replace(last, parts=[*last.parts, prompt])]
