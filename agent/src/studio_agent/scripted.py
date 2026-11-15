"""A scripted stand-in for the model, for end-to-end tests of everything except the LLM.

Start a session with model "scripted" (or switch to it with set_model). Each chat turn makes the same
tool calls a real director would (write files, a slow shell command you can steer during, render a Remotion still in the sandbox,
read the frame back as an image), then replies with a report of what reached the model: whether
steering arrived appended to a tool result, and whether the frame came back as an image.
"""

from __future__ import annotations

import json
import re
from collections.abc import AsyncIterator

from pydantic_ai.messages import (
    BinaryContent,
    ModelMessage,
    ModelRequest,
    ToolReturnPart,
    UserPromptPart,
)
from pydantic_ai.models.function import AgentInfo, DeltaToolCall, DeltaToolCalls, FunctionModel

from .btw import BTW_MARKER, STILL_RUNNING
from .config import STUDIO_ROOT

TIMELINE = {
    "fps": 30, "width": 1920, "height": 1080, "background": "#101820",
    "segments": [{"id": "s1", "layout": "animation", "durationInFrames": 30, "scene": "Hello"}],
}
SCENE = """import {AbsoluteFill} from 'remotion';
export default function Hello() {
  return <AbsoluteFill style={{background: '#101820', color: 'white', fontSize: 140, justifyContent: 'center', alignItems: 'center'}}>Scripted, in Modal</AbsoluteFill>;
}
"""
TSX = f"{STUDIO_ROOT}/node_modules/.bin/tsx"
STEPS: list[tuple[str, dict[str, object]]] = [
    ("write_file", {"path": "probe.txt", "content": "hello from the scripted model\n"}),
    ("shell", {"command": "sleep 15 && cat probe.txt", "timeout": 60}),
    ("write_file", {"path": "timeline.json", "content": json.dumps(TIMELINE, indent=2)}),
    ("write_file", {"path": "scenes/Hello.tsx", "content": SCENE}),
    ("shell", {
        "command": f"{TSX} {STUDIO_ROOT}/scripts/still.ts . 15 && "
                   "ffmpeg -v error -y -i .render/frame-15.png -vf scale=960:-2 .render/frame-15.jpg && ls -la .render",
        "timeout": 240,
    }),
    ("read_file", {"path": ".render/frame-15.jpg"}),
    # A callback tool the web app answers: switch the user's screen to the video at frame 15.
    ("show_user", {"view": "video", "frame": 15}),
]


def _this_turn(messages: list[ModelMessage]) -> list[ModelMessage]:
    """Messages since the latest user prompt."""
    for i in range(len(messages) - 1, -1, -1):
        message = messages[i]
        if isinstance(message, ModelRequest) and any(isinstance(p, UserPromptPart) for p in message.parts):
            return messages[i:]
    return messages


def _contents(messages: list[ModelMessage]) -> list[object]:
    out: list[object] = []
    for message in messages:
        if isinstance(message, ModelRequest):
            for part in message.parts:
                if isinstance(part, ToolReturnPart | UserPromptPart):
                    content = part.content
                    out.extend(content if isinstance(content, list | tuple) else [content])
    return out


async def _stream(messages: list[ModelMessage], info: AgentInfo) -> AsyncIterator[str | DeltaToolCalls]:
    turn = _this_turn(messages)
    question = [c for c in _contents(turn[:1]) if isinstance(c, str) and c.startswith(BTW_MARKER)]
    if question:
        # A /btw side run: report what it was given, so tests can check it's the director's own context.
        settings = info.model_settings or {}
        last = messages[-1]
        placeholders = sum(isinstance(p, ToolReturnPart) and p.content == STILL_RUNNING for p in last.parts) if isinstance(last, ModelRequest) else 0
        yield (
            f"Scripted side answer: {len(messages)} messages of history, {len(info.function_tools)} tools declared, "
            f"tool_choice={settings.get('tool_choice')!r}, {placeholders} tool call(s) still running."
        )
        return
    done = sum(isinstance(p, ToolReturnPart) for m in turn if isinstance(m, ModelRequest) for p in m.parts)
    if done < len(STEPS):
        name, args = STEPS[done]
        # Unique per turn, as a real model's are (the UI keys tool calls by id).
        yield {0: DeltaToolCall(name=name, json_args=json.dumps(args), tool_call_id=f"scripted-{len(messages)}-{done}")}
        return
    contents = _contents(turn)
    steering = [str(c) for c in contents if isinstance(c, str) and "<steering_messages>" in c]
    images = [c for c in contents if isinstance(c, BinaryContent) and c.is_image]
    # history.py replaces an image with a stub once a newer one from its source arrives or its turn ends.
    dropped = [c for c in contents if isinstance(c, str) and c.startswith("[image omitted:")]
    shown = [c for c in contents if re.search(r"shown\W+true", repr(c), re.IGNORECASE)]
    yield (
        "Scripted run finished.\n"
        f"- the studio UI answered show_user: {'yes' if shown else 'no'}\n"
        f"- steering reached the model: {'yes' if steering else 'no'}"
        + (f" ({steering[0][steering[0].index('<steering_messages>'):][:300]!r})" if steering else "")
        + f"\n- frame came back as an image: {'yes, ' + images[0].media_type + f', {len(images[0].data)} bytes' if images else 'yes, then dropped from history after it was seen' if dropped else 'no'}\n"
    )


def scripted_model() -> FunctionModel:
    return FunctionModel(stream_function=_stream, model_name="scripted")
