"""The director's tools as Agent Kit tools, so the kit's Code Mode can compose them.

``agent.code_mode_tool`` takes only Agent Kit tools (``@agent.tool_defn``), with real type hints it
renders into the script's stubs. The director's file and studio tools are Pydantic AI tools (Coder's,
and ``studio_tools``), so each host function here is a small typed kit tool that forwards the call to
the real tool through the current run's ``ToolManager``. The real tool then runs exactly as a direct
call would: validated, through the agent's capabilities, and as a Temporal activity.

The kit dispatches each host call through ``runner.run_tool`` (tool events, approvals), so
``HarnessToolBridge`` lets the forwarded call through without a second ``run_tool`` and without
claiming steering: the steering waits for the ``run_code`` result, which the model reads.

``shell`` is left out on purpose: run commands with the shell tool directly, not quoted inside Python.

No ``from __future__ import annotations``: the kit reads these annotations as real types.
"""

import itertools
from collections.abc import Iterator
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any

from pydantic_ai import RunContext
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.capabilities.abstract import ValidatedToolArgs, WrapToolExecuteHandler
from pydantic_ai.messages import BinaryContent, ToolCallPart, ToolReturn
from pydantic_ai.tools import ToolDefinition
from temporal_agent_kit import agent

RUN_CODE = "run_code"
"""The kit Code Mode tool's name."""


@dataclass
class _Script:
    """The ``run_code`` call a script's host calls belong to."""

    ctx: RunContext[Any]
    ids: Iterator[int]


_SCRIPT: ContextVar[_Script | None] = ContextVar("studio_run_code_script", default=None)
_HOST_CALL: ContextVar[bool] = ContextVar("studio_host_call", default=False)


def in_host_call() -> bool:
    """Whether this tool call was made by a ``run_code`` script (through a host function here)."""
    return _HOST_CALL.get()


@dataclass
class RunCodeContext(AbstractCapability[Any]):
    """Give ``run_code``'s host functions the run context of the ``run_code`` call.

    Tasks the kit's driver starts for host calls copy the context, so they see it.
    """

    id: str | None = "run_code_context"

    async def wrap_tool_execute(
        self,
        ctx: RunContext[Any],
        *,
        call: ToolCallPart,
        tool_def: ToolDefinition,
        args: ValidatedToolArgs,
        handler: WrapToolExecuteHandler,
    ) -> Any:
        if tool_def.name != RUN_CODE:
            return await handler(args)
        token = _SCRIPT.set(_Script(ctx=ctx, ids=itertools.count(1)))
        try:
            return await handler(args)
        finally:
            _SCRIPT.reset(token)


async def _call(tool_name: str, **args: Any) -> str:
    """Run the director's own ``tool_name`` from a script, and return its result as text."""
    script = _SCRIPT.get()
    if script is None or script.ctx.tool_manager is None:
        raise RuntimeError(f"{tool_name} can only be called from a run_code script.")
    call = ToolCallPart(
        tool_name=tool_name,
        args={k: v for k, v in args.items() if v is not None},
        tool_call_id=f"{script.ctx.tool_call_id or RUN_CODE}:{next(script.ids)}",
    )
    token = _HOST_CALL.set(True)
    try:
        result = await script.ctx.tool_manager.handle_call(call, wrap_validation_errors=False)
    finally:
        _HOST_CALL.reset(token)
    return _text(result)


def _text(result: Any) -> str:
    """A tool result as the text a script can use (images can't go into a script; noted instead)."""
    if isinstance(result, ToolReturn):
        parts = [result.return_value]
        parts += result.content if isinstance(result.content, list) else [result.content] if result.content else []
        return _text(parts)
    if isinstance(result, BinaryContent):
        return f"[{result.media_type} omitted: call the tool directly to see it]"
    if isinstance(result, list | tuple):
        return "\n".join(_text(r) for r in result if r is not None)
    return result if isinstance(result, str) else str(result)


# ---- Host functions: the same names and arguments as the director's tools. ----


@agent.tool_defn()
async def read_file(path: str, offset: int = 0, limit: int | None = None) -> str:
    """Read a text file (path relative to the project folder) with line numbers, from line `offset`
    (zero-based), at most `limit` lines. Images aren't returned here; read them with the tool directly."""
    return await _call("read_file", path=path, offset=offset, limit=limit)


@agent.tool_defn()
async def write_file(path: str, content: str) -> str:
    """Write a text file, replacing it if it exists. Missing folders are created."""
    return await _call("write_file", path=path, content=content)


@agent.tool_defn()
async def edit_file(path: str, old_text: str, new_text: str) -> str:
    """Replace `old_text`, which must occur exactly once in the file, with `new_text`."""
    return await _call("edit_file", path=path, old_text=old_text, new_text=new_text)


@agent.tool_defn()
async def list_files(path: str = ".", glob: str | None = None) -> str:
    """List files under `path`, optionally filtered by a glob such as "scenes/*.tsx"."""
    return await _call("list_files", path=path, glob=glob)


@agent.tool_defn()
async def grep(
    pattern: str,
    path: str = ".",
    glob: str | None = None,
    ignore_case: bool = False,
    literal: bool = False,
    context: int = 0,
) -> str:
    """Search file contents with ripgrep: matching lines with their file and line number."""
    return await _call(
        "grep", pattern=pattern, path=path, glob=glob, ignore_case=ignore_case, literal=literal, context=context
    )


@agent.tool_defn()
async def check_project(
    type_check: bool = True,
    layout: bool = True,
    segments: list[str] | None = None,
    cues: list[str] | None = None,
) -> str:
    """check_project: the studio's checks of the whole project (schema, cues, at() calls, CodePanels,
    type-check, timing, and layout). Same as the tool."""
    return await _call("check_project", type_check=type_check, layout=layout, segments=segments, cues=cues)


@agent.tool_defn()
async def review_frames(
    segments: list[str] | None = None, cues: list[str] | None = None, focus: str | None = None
) -> str:
    """review_frames: a visual review of segments by reviewer subagents, returned as text findings.
    Same as the tool."""
    return await _call("review_frames", segments=segments, cues=cues, focus=focus)


@agent.tool_defn()
async def screenshot_url(
    url: str,
    out: str,
    width: int = 1440,
    height: int = 900,
    wait_for: str | None = None,
    full_page: bool = False,
    delay_ms: int = 800,
    locate: list[str] | None = None,
) -> str:
    """screenshot_url: capture a public web page into `out`; returns its text and each located element's
    box (no image). The file is saved for scenes to use. Same as the tool."""
    return await _call(
        "screenshot_url",
        url=url,
        out=out,
        width=width,
        height=height,
        wait_for=wait_for,
        full_page=full_page,
        delay_ms=delay_ms,
        locate=locate,
        return_image="none",
    )


HOST_TOOLS = [read_file, write_file, edit_file, list_files, grep, check_project, review_frames, screenshot_url]
"""The director's tools a run_code script can call (shell and preview_frames, which shows images, stay direct)."""
