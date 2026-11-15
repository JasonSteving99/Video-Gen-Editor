"""Every image the director sees goes through ``image_for_model``: cropped, downscaled, re-encoded.

The model's decisions about an image (is it visible, where is it, does the crop work) rarely need full
resolution, and image tokens grow with pixel count: one 1600×1000 screenshot read whole cost ~44k tokens.
Rendering does need full resolution, so the file on disk is never touched; only the copy sent to the model
shrinks.

Deterministic: Pillow is pinned (agent/pyproject.toml and the sandbox image, the same version), resampling
is Lanczos, the encoders get fixed settings, and no metadata is written, so the same input always gives the
same bytes. Replay and prompt caching both depend on that. It runs in the session's sandbox (this file is
baked into the image at /studio/tools/image_for_model.py, see image.py), inside the activity that produces
the tool result, so workflow history only ever stores the shrunk bytes, and every caller gets the same
encoder.

CLI (what the tools run in the sandbox):

    python3 /studio/tools/image_for_model.py <path> [--max-edge 1024] [--region x,y,w,h] [--quality 80]
        [--label assets/pr.png] --out <file>

writes the image to --out and prints one JSON line: {"out", "media_type", "line", "original", "sent", "region"}.
"""

from __future__ import annotations

import io
import json
import sys
from dataclasses import dataclass
from pathlib import Path

from PIL import Image

MAX_EDGE_CAP = 2048
"""No caller may ask for more than this on the longest edge."""


@dataclass(frozen=True)
class ModelImage:
    data: bytes
    media_type: str
    line: str
    """One line describing what was sent, e.g. "[assets/pr.png · original 1600×1000 · sent 1024×640 · region full]"."""
    original: tuple[int, int]
    sent: tuple[int, int]
    region: tuple[int, int, int, int] | None


def _has_transparency(image: Image.Image) -> bool:
    if image.mode in ("RGBA", "LA", "PA"):
        return image.getchannel("A").getextrema()[0] < 255
    return image.mode == "P" and "transparency" in image.info


def image_for_model(
    source: str | Path | bytes,
    *,
    max_edge: int = 1024,
    region: tuple[int, int, int, int] | list[int] | None = None,
    quality: int = 80,
    label: str | None = None,
) -> ModelImage:
    """The copy of an image to send to the model.

    - region=[x, y, w, h], in the original image's pixels, is cropped first (clamped to the image).
    - Then it is scaled so its longest edge is at most max_edge (capped at MAX_EDGE_CAP), keeping the
      aspect ratio and never upscaling, with Lanczos resampling.
    - JPEG at `quality`, or PNG if the image has transparency.
    """
    raw = source if isinstance(source, bytes) else Path(source).read_bytes()
    name = label or (str(source) if not isinstance(source, bytes) else "image")
    with Image.open(io.BytesIO(raw)) as opened:
        opened.load()
        image = opened.copy()
    original = image.size
    crop: tuple[int, int, int, int] | None = None
    if region is not None:
        if len(region) != 4:
            raise ValueError("region must be [x, y, width, height]")
        x, y, w, h = (int(round(v)) for v in region)
        left, top = max(0, x), max(0, y)
        right, bottom = min(original[0], x + w), min(original[1], y + h)
        if right <= left or bottom <= top:
            raise ValueError(f"region {list(region)} is outside the {original[0]}×{original[1]} image")
        crop = (left, top, right - left, bottom - top)
        image = image.crop((left, top, right, bottom))
    edge = max(1, min(int(max_edge), MAX_EDGE_CAP))
    w, h = image.size
    if max(w, h) > edge:
        factor = edge / max(w, h)
        image = image.resize((max(1, round(w * factor)), max(1, round(h * factor))), Image.Resampling.LANCZOS)
    transparent = _has_transparency(image)
    out = io.BytesIO()
    if transparent:
        image.convert("RGBA").save(out, format="PNG", optimize=False, compress_level=6)
        media_type = "image/png"
    else:
        image.convert("RGB").save(
            out, format="JPEG", quality=int(quality), optimize=False, progressive=False, subsampling="4:2:0"
        )
        media_type = "image/jpeg"
    sent = image.size
    where = "full" if crop is None else ",".join(str(v) for v in crop)
    line = f"[{name} · original {original[0]}×{original[1]} · sent {sent[0]}×{sent[1]} · region {where}]"
    return ModelImage(data=out.getvalue(), media_type=media_type, line=line, original=original, sent=sent, region=crop)


def stub_for(line: str, reason: str) -> str:
    """The text that replaces an image in history: its line without the original size, plus why."""
    inner = line.strip().removeprefix("[").removesuffix("]")
    parts = [p for p in inner.split(" · ") if not p.startswith("original ")]
    return f"[image omitted: {' · '.join(parts)} · {reason}]"


def source_of(line: str) -> str | None:
    """The source (path, URL, or tool) an image line names, or None if it isn't one of ours."""
    text = line.strip()
    if not (text.startswith("[") and " · sent " in text):
        return None
    return text[1:].split(" · ", 1)[0]


def _main(argv: list[str]) -> None:
    import argparse

    parser = argparse.ArgumentParser()
    parser.add_argument("path")
    parser.add_argument("--max-edge", type=int, default=1024)
    parser.add_argument("--region")
    parser.add_argument("--quality", type=int, default=80)
    parser.add_argument("--label")
    parser.add_argument("--out", required=True)
    args = parser.parse_args(argv)
    region = [int(float(v)) for v in args.region.split(",")] if args.region else None
    try:
        image = image_for_model(args.path, max_edge=args.max_edge, region=region, quality=args.quality, label=args.label or args.path)
    except (ValueError, OSError) as err:
        print(json.dumps({"error": str(err)}))
        sys.exit(1)
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_bytes(image.data)
    print(json.dumps({
        "out": args.out, "media_type": image.media_type, "line": image.line,
        "original": image.original, "sent": image.sent, "region": image.region,
    }))


if __name__ == "__main__":
    _main(sys.argv[1:])
