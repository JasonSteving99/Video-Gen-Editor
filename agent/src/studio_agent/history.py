"""Keep images from piling up in the director's context.

Every image the director sees arrives through image_for_model (see model_images.py): already
downscaled, in ``ToolReturn.content`` as ``[line, image]``, where the line names its source and sizes:
"[assets/pr.png · original 3200×2000 · sent 1024×640 · region full]". Here an image is replaced by a
stub, "[image omitted: assets/pr.png · sent 1024×640 · region full · superseded]", when

* a newer image from the same source arrives (the same path, URL, or preview_frames), or
* its turn has ended (it belongs to an earlier turn than the current one): "· earlier turn".

So the most recent image of each source stays visible until it's superseded or its turn ends, and the
stub says what it was, so the director can ask again if it needs to. An image without a line (none
should remain) is only stubbed when its turn ends.

Images must reach the model as images for any of this to apply: in ``ToolReturn.content``, never the
return value, which Coder's 64k-character tool output limit would flatten into a string of base64.

Determinism: it runs as a ``before_model_request`` hook (``ProcessHistory``) in workflow code, as a pure
function of the message list (contents and positions; no clocks, no I/O), so a replay rebuilds exactly
the same requests. Pydantic AI writes the processed list back into the run's history, so the stored
workflow state (``self._history``, carried into later turns and side questions) holds the stubs too.

Prompt caching: a stub re-processes only what follows it. Mid-turn, stubbing happens only on supersede,
and only to the current turn's images (earlier turns' images were stubbed when their turn ended), so it
never rewrites deep history mid-turn. At a turn boundary the previous turn's last images are stubbed
once; downscaled, each is at most a few hundred tokens of image, and turns are usually far enough apart
for the cache to have cooled anyway.
"""

from __future__ import annotations

from dataclasses import replace
from typing import Any

from pydantic_ai.capabilities import ProcessHistory
from pydantic_ai.messages import BinaryContent, ModelMessage, ModelRequest, ToolReturnPart, UserPromptPart

from .image_for_model import source_of, stub_for

FALLBACK_STUB = "[image omitted: an image from an earlier turn · earlier turn]"


def _is_image(item: Any) -> bool:
    return isinstance(item, BinaryContent) and item.is_image


def _turn_start(messages: list[ModelMessage]) -> int:
    """Index of the request that opened the current turn: the last one carrying a text prompt."""
    for i in range(len(messages) - 1, -1, -1):
        m = messages[i]
        if isinstance(m, ModelRequest) and any(isinstance(p, UserPromptPart) and isinstance(p.content, str) for p in m.parts):
            return i
    return 0


def stub_images(messages: list[ModelMessage]) -> list[ModelMessage]:
    current_turn = _turn_start(messages)
    # Every image in order: (message, part, item index, its line if the item before it is one).
    found: list[tuple[int, int, int, str | None]] = []
    for i, m in enumerate(messages):
        if not isinstance(m, ModelRequest):
            continue
        for j, part in enumerate(m.parts):
            if isinstance(part, ToolReturnPart | UserPromptPart) and isinstance(part.content, list | tuple):
                items = list(part.content)
                for k, item in enumerate(items):
                    if _is_image(item):
                        before = items[k - 1] if k > 0 else None
                        found.append((i, j, k, before if isinstance(before, str) and source_of(before) else None))
    latest = {source_of(line): n for n, (_, _, _, line) in enumerate(found) if line}
    stubs: dict[tuple[int, int], dict[int, str]] = {}
    for n, (i, j, k, line) in enumerate(found):
        if line and latest[source_of(line)] != n:
            stub = stub_for(line, "superseded")
        elif i < current_turn:
            stub = stub_for(line, "earlier turn") if line else FALLBACK_STUB
        else:
            continue
        stubs.setdefault((i, j), {})[k] = stub
    if not stubs:
        return messages
    out = list(messages)
    for (i, j), by_item in stubs.items():
        message = out[i]
        assert isinstance(message, ModelRequest)
        parts = list(message.parts)
        items = list(parts[j].content)  # type: ignore[arg-type]
        new: list[Any] = []
        for k, item in enumerate(items):
            if k + 1 in by_item and isinstance(item, str) and source_of(item):
                continue  # the image's own line: folded into its stub
            new.append(by_item.get(k, item))
        parts[j] = replace(parts[j], content=new)
        out[i] = replace(message, parts=parts)
    return out


async def _process(messages: list[ModelMessage]) -> list[ModelMessage]:
    return stub_images(messages)


def image_retention() -> ProcessHistory[Any]:
    return ProcessHistory(_process)
