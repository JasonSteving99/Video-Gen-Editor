"""How images reach the director: always through image_for_model, run in the session's sandbox.

* ``model_image``: shrink a file in the sandbox (/studio/tools/image_for_model.py) and read back only the
  shrunk copy. Studio tools call it inside their activity; the read_file hook calls it from workflow
  code, where each workspace call is its own activity. Either way the workflow history only stores the
  shrunk bytes, encoded by the one pinned Pillow in the image.
* ``image_return``: the tool result: the text for the model, then the image in ``ToolReturn.content``
  (never in the return value, which Coder's 64k-character output limit would flatten into base64 text).
* ``ImageReads``: ``read_file`` on an image goes through ``model_image`` instead of returning the whole
  file, and takes two extra arguments, ``max_edge`` and ``region``.
"""

from __future__ import annotations

import hashlib
import json
import posixpath
import shlex
from dataclasses import dataclass, replace
from typing import Any

from pydantic_ai import RunContext
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.capabilities.abstract import (
    RawToolArgs,
    ValidatedToolArgs,
    WrapToolExecuteHandler,
    WrapToolValidateHandler,
)
from pydantic_ai.messages import BinaryContent, ToolCallPart, ToolReturn
from pydantic_ai.tools import ToolDefinition

from .config import STUDIO_ROOT

HELPER = f"{STUDIO_ROOT}/tools/image_for_model.py"
PYTHON = "python3"
"""The sandbox's Python, which has the pinned Pillow (image.py)."""
IMAGE_EXTENSIONS = (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp")
READ_FILE_MAX_EDGE = 1024
READ_FILE_MAX_EDGE_CAP = 2048


class ImageError(Exception):
    pass


async def model_image(
    ctx: RunContext[Any],
    path: str,
    *,
    max_edge: int = 1024,
    region: list[int] | None = None,
    label: str | None = None,
    quality: int = 80,
) -> tuple[str, BinaryContent]:
    """Shrink `path` (in the project) for the model, in the sandbox. Returns (line, image)."""
    key = json.dumps([path, max_edge, region, label, quality])
    out = f".render/model/{hashlib.sha1(key.encode()).hexdigest()[:16]}.img"
    args = [
        PYTHON, HELPER, path, "--max-edge", str(max_edge), "--quality", str(quality), "--out", out,
        "--label", label or path,
    ]
    if region:
        args += ["--region", ",".join(str(int(v)) for v in region)]
    result = await ctx.workspace.run(" ".join(shlex.quote(a) for a in args), shell=True, timeout=60)
    text = (result.stdout or "").strip().splitlines()
    try:
        report = json.loads(text[-1]) if text else {}
    except ValueError:
        report = {}
    if result.exit_code != 0 or "line" not in report:
        raise ImageError(report.get("error") or (result.stderr or result.stdout or "").strip()[-400:] or f"exit {result.exit_code}")
    data = await ctx.workspace.read_bytes(out)
    return report["line"], BinaryContent(data=data, media_type=report["media_type"])


def image_return(text: str, line: str, image: BinaryContent) -> ToolReturn:
    """A tool result with an image the model sees as an image, labelled with its one-line description.

    The label stays in history after the image is replaced with a stub (history.py reads it)."""
    return ToolReturn(return_value=f"{text}\n{line}" if text else line, content=[line, image])


def _is_image_path(path: Any) -> bool:
    return isinstance(path, str) and path.lower().endswith(IMAGE_EXTENSIONS)


EXTRA_SCHEMA = {
    "max_edge": {
        "type": "integer",
        "description": f"Images only: longest edge of the copy you are shown, in pixels (default {READ_FILE_MAX_EDGE}, at most {READ_FILE_MAX_EDGE_CAP}).",
    },
    "region": {
        "type": "array",
        "items": {"type": "number"},
        "minItems": 4,
        "maxItems": 4,
        "description": "Images only: [x, y, width, height] in the original image's pixels, to zoom into before it is scaled down.",
    },
}

READ_FILE_NOTE = (
    "\n\nImages are shown downscaled (longest edge 1024 by default); the file itself is untouched. The "
    "result's first line gives the original and sent sizes. For fine detail (small text, code), zoom with "
    "region=[x, y, w, h] in the original's pixels rather than raising max_edge on the whole image. Don't "
    "read an image you just captured with screenshot_url: its result already has the text, a thumbnail, "
    "and element positions."
)


@dataclass
class ImageReads(AbstractCapability[Any]):
    """read_file on an image: shrunk through image_for_model, with max_edge and region."""

    id: str | None = "image_reads"

    async def prepare_tools(self, ctx: RunContext[Any], tool_defs: list[ToolDefinition]) -> list[ToolDefinition]:
        out = []
        for tool in tool_defs:
            if tool.name == "read_file" and "max_edge" not in tool.parameters_json_schema.get("properties", {}):
                schema = dict(tool.parameters_json_schema)
                schema["properties"] = {**schema.get("properties", {}), **EXTRA_SCHEMA}
                tool = replace(tool, parameters_json_schema=schema, description=(tool.description or "") + READ_FILE_NOTE)
            out.append(tool)
        return out

    async def wrap_tool_validate(
        self, ctx: RunContext[Any], *, call: ToolCallPart, tool_def: ToolDefinition, args: RawToolArgs, handler: WrapToolValidateHandler
    ) -> ValidatedToolArgs:
        if tool_def.name != "read_file":
            return await handler(args)
        raw = json.loads(args) if isinstance(args, str) and args.strip() else (args or {})
        if not isinstance(raw, dict):
            return await handler(args)
        extras = {k: raw[k] for k in ("max_edge", "region") if raw.get(k) is not None}
        validated = await handler({k: v for k, v in raw.items() if k not in ("max_edge", "region")})
        # Carried to wrap_tool_execute on the validated args; it removes them before Coder sees them.
        return {**validated, **{f"_image_{k}": v for k, v in extras.items()}}

    async def wrap_tool_execute(
        self, ctx: RunContext[Any], *, call: ToolCallPart, tool_def: ToolDefinition, args: ValidatedToolArgs, handler: WrapToolExecuteHandler
    ) -> Any:
        if tool_def.name != "read_file":
            return await handler(args)
        max_edge = args.get("_image_max_edge")
        region = args.get("_image_region")
        plain = {k: v for k, v in args.items() if not k.startswith("_image_")}
        path = plain.get("path")
        if not _is_image_path(path):
            return await handler(plain)
        edge = max(64, min(int(max_edge or READ_FILE_MAX_EDGE), READ_FILE_MAX_EDGE_CAP))
        label = posixpath.normpath(str(path))
        try:
            line, image = await model_image(ctx, str(path), max_edge=edge, region=list(region) if region else None, label=label)
        except ImageError as err:
            return f"Could not show {path}: {err}"
        return image_return("", line, image)
