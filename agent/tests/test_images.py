"""image_for_model and the image stubbing in history.py.

    uv run --project agent pytest agent/tests
"""

from __future__ import annotations

import io
import re
from pathlib import Path

import PIL
import pytest
from PIL import Image, ImageDraw
from pydantic_ai.messages import BinaryContent, ModelRequest, ModelResponse, TextPart, ToolCallPart, ToolReturnPart, UserPromptPart

from studio_agent.history import stub_images
from studio_agent.image import PILLOW_VERSION
from studio_agent.image_for_model import image_for_model, source_of, stub_for


def _png(w: int, h: int, *, alpha: bool = False) -> bytes:
    """A test card: a white page with a red 100×50 box at (400, 300), and four colored corners."""
    image = Image.new("RGBA" if alpha else "RGB", (w, h), (255, 255, 255, 0) if alpha else "white")
    draw = ImageDraw.Draw(image)
    draw.rectangle([400, 300, 499, 349], fill=(255, 0, 0, 255))
    for (x, y), color in zip([(0, 0), (w - 20, 0), (0, h - 20), (w - 20, h - 20)], ["blue", "green", "black", "orange"]):
        draw.rectangle([x, y, x + 19, y + 19], fill=color)
    out = io.BytesIO()
    image.save(out, format="PNG")
    return out.getvalue()


def _open(data: bytes) -> Image.Image:
    return Image.open(io.BytesIO(data))


def test_same_input_gives_identical_bytes(tmp_path: Path) -> None:
    raw = _png(1600, 1000)
    (tmp_path / "pr.png").write_bytes(raw)
    a = image_for_model(raw, label="assets/pr.png")
    b = image_for_model(raw, label="assets/pr.png")
    c = image_for_model(tmp_path / "pr.png", label="assets/pr.png")
    d = image_for_model(raw, region=[350, 250, 300, 200], max_edge=256)
    e = image_for_model(raw, region=[350, 250, 300, 200], max_edge=256)
    assert a.data == b.data == c.data
    assert d.data == e.data
    assert a.line == "[assets/pr.png · original 1600×1000 · sent 1024×640 · region full]"


def test_resizes_longest_edge_and_keeps_aspect() -> None:
    tall = image_for_model(_png(1000, 3000), max_edge=768)
    assert tall.sent == (256, 768)
    assert _open(tall.data).size == (256, 768)
    assert tall.media_type == "image/jpeg"


def test_never_upscales() -> None:
    small = image_for_model(_png(640, 400), max_edge=1024)
    assert small.sent == (640, 400) == _open(small.data).size


def test_max_edge_is_capped() -> None:
    assert max(image_for_model(_png(4000, 2500), max_edge=10_000).sent) == 2048


def test_region_maps_from_original_pixels() -> None:
    # The red box is at (400, 300)-(499, 349) in the original. Cropping exactly it, then scaling by 2x
    # down (max_edge 50 on a 100-wide crop), must give an all-red image of 50×25.
    box = image_for_model(_png(1600, 1000), region=[400, 300, 100, 50], max_edge=50)
    assert box.region == (400, 300, 100, 50)
    assert box.sent == (50, 25)
    r, g, b = _open(box.data).convert("RGB").getpixel((25, 12))
    assert r > 200 and g < 60 and b < 60
    assert box.line.endswith("· region 400,300,100,50]")
    # A region around it, shrunk: the box keeps its place, scaled by sent/region.
    around = image_for_model(_png(1600, 1000), region=[300, 200, 400, 300], max_edge=200)
    scale = around.sent[0] / 400
    x, y = round((450 - 300) * scale), round((325 - 200) * scale)
    r, g, b = _open(around.data).convert("RGB").getpixel((x, y))
    assert r > 200 and g < 80 and b < 80


def test_region_is_clamped_and_must_overlap() -> None:
    clamped = image_for_model(_png(1600, 1000), region=[1500, 900, 400, 400])
    assert clamped.region == (1500, 900, 100, 100)
    with pytest.raises(ValueError):
        image_for_model(_png(1600, 1000), region=[2000, 0, 10, 10])


def test_png_only_with_transparency() -> None:
    assert image_for_model(_png(800, 500, alpha=True)).media_type == "image/png"
    assert image_for_model(_png(800, 500)).media_type == "image/jpeg"


def test_pillow_pin_matches_the_sandbox_image() -> None:
    pyproject = (Path(__file__).parents[1] / "pyproject.toml").read_text()
    assert re.search(r'"pillow==([\d.]+)"', pyproject).group(1) == PILLOW_VERSION == PIL.__version__


# --- stubbing ---------------------------------------------------------------------------------------

LINE_A1 = "[assets/pr.png · original 3200×2000 · sent 1024×640 · region full]"
LINE_A2 = "[assets/pr.png · original 3200×2000 · sent 512×300 · region 0,0,1600,940]"
LINE_P = "[preview_frames · original 2880×1620 · sent 1536×864 · region full]"


def _img() -> BinaryContent:
    return BinaryContent(data=b"\xff\xd8\xff" + b"0" * 100, media_type="image/jpeg")


def _tool_round(n: int, line: str) -> list:
    call = ModelResponse(parts=[ToolCallPart("read_file", {"path": "x"}, tool_call_id=f"c{n}")])
    result = ModelRequest(parts=[ToolReturnPart("read_file", line, tool_call_id=f"c{n}"), UserPromptPart([line, _img()])])
    return [call, result]


def _images(messages: list) -> list[str]:
    """What each image slot holds now: 'IMG' or the stub text."""
    out = []
    for m in messages:
        if isinstance(m, ModelRequest):
            for p in m.parts:
                if isinstance(p, UserPromptPart) and isinstance(p.content, list):
                    out += ["IMG" if isinstance(c, BinaryContent) else c for c in p.content if isinstance(c, BinaryContent) or c.startswith("[image omitted")]
    return out


def test_newer_image_of_same_source_supersedes() -> None:
    history = [ModelRequest(parts=[UserPromptPart("<studio>turn 1</studio> go")]), *_tool_round(1, LINE_A1), *_tool_round(2, LINE_P), *_tool_round(3, LINE_A2)]
    images = _images(stub_images(history))
    assert images == ["[image omitted: assets/pr.png · sent 1024×640 · region full · superseded]", "IMG", "IMG"]


def test_images_of_earlier_turns_are_stubbed() -> None:
    turn1 = [ModelRequest(parts=[UserPromptPart("<studio> turn 1")]), *_tool_round(1, LINE_A1), ModelResponse(parts=[TextPart("done")])]
    turn2 = [ModelRequest(parts=[UserPromptPart("<studio> turn 2")]), *_tool_round(2, LINE_P)]
    images = _images(stub_images(turn1 + turn2))
    assert images == ["[image omitted: assets/pr.png · sent 1024×640 · region full · earlier turn]", "IMG"]


def test_stubbing_is_pure_and_idempotent() -> None:
    history = [ModelRequest(parts=[UserPromptPart("<studio> t")]), *_tool_round(1, LINE_A1), *_tool_round(2, LINE_A2)]
    once = stub_images(history)
    assert stub_images(history) == once
    assert stub_images(once) == once
    # The input isn't mutated.
    assert _images(history) == ["IMG", "IMG"]


def test_nothing_changes_without_superseding_or_a_new_turn() -> None:
    history = [ModelRequest(parts=[UserPromptPart("<studio> t")]), *_tool_round(1, LINE_A1), *_tool_round(2, LINE_P)]
    assert stub_images(history) is history


def test_stub_format_and_source() -> None:
    assert stub_for(LINE_A1, "superseded") == "[image omitted: assets/pr.png · sent 1024×640 · region full · superseded]"
    assert source_of(LINE_A1) == "assets/pr.png"
    assert source_of("Saved assets/pr.png") is None


# --- read_file on images, through Coder's real file tools and output limits ---------------------------


def test_read_file_image_goes_through_image_for_model(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio
    import sys

    from pydantic_ai import Agent
    from pydantic_ai.capabilities import LocalWorkspace
    from pydantic_ai.models.function import AgentInfo, FunctionModel
    from pydantic_ai_harness.coder import Coder

    import studio_agent.image_for_model as helper
    from studio_agent import model_images
    from studio_agent.history import image_retention
    from studio_agent.model_images import ImageReads

    # The sandbox runs `python3 /studio/tools/image_for_model.py`; here, this interpreter and this file.
    monkeypatch.setattr(model_images, "HELPER", helper.__file__)
    monkeypatch.setattr(model_images, "PYTHON", sys.executable)
    (tmp_path / "assets").mkdir()
    (tmp_path / "assets" / "pr.png").write_bytes(_png(3200, 2000))
    (tmp_path / "notes.txt").write_text("hello\n")
    calls = [
        {"path": "assets/pr.png"},
        {"path": "assets/pr.png", "region": [800, 600, 200, 100], "max_edge": 4096},
        {"path": "notes.txt", "max_edge": 300},
    ]
    seen: dict = {}

    def model(messages, info: AgentInfo):
        n = sum(isinstance(m, ModelResponse) for m in messages)
        seen.setdefault("schema", next(t for t in info.function_tools if t.name == "read_file").parameters_json_schema)
        if n < len(calls):
            return ModelResponse(parts=[ToolCallPart("read_file", calls[n], tool_call_id=f"r{n}")])
        seen["messages"] = messages
        return ModelResponse(parts=[TextPart("done")])

    agent = Agent(FunctionModel(model), capabilities=[LocalWorkspace(str(tmp_path)), Coder(repo_context=False, sub_agents=False), ImageReads(), image_retention()])
    asyncio.run(agent.run("look"))

    assert {"max_edge", "region"} <= set(seen["schema"]["properties"])
    parts = [p for m in seen["messages"] if isinstance(m, ModelRequest) for p in m.parts]
    returns = [p for p in parts if isinstance(p, ToolReturnPart)]
    images = [c for p in parts if isinstance(p, UserPromptPart) and isinstance(p.content, list) for c in p.content if isinstance(c, BinaryContent)]
    # The first image was superseded by the second (same source), so one image is left, the zoomed one.
    assert len(images) == 1
    assert _open(images[0].data).size == (200, 100)  # region, not upscaled; max_edge capped at 2048
    assert "original 3200×2000 · sent 1024×640 · region full" in str(returns[0].content)
    assert "sent 200×100 · region 800,600,200,100" in str(returns[1].content)
    assert "hello" in str(returns[2].content)  # text files are unaffected by the image arguments
    stubs = [c for p in parts if isinstance(p, UserPromptPart) and isinstance(p.content, list) for c in p.content if isinstance(c, str)]
    assert "[image omitted: assets/pr.png · sent 1024×640 · region full · superseded]" in stubs
    # The file on disk is untouched.
    assert Image.open(tmp_path / "assets" / "pr.png").size == (3200, 2000)


# --- screenshot_url's locate boxes line up with the saved file -----------------------------------------

PAGE = """<!doctype html><html><head><title>Locate test</title><style>
body { margin: 0; font: 20px sans-serif; background: white; }
h1 { position: absolute; left: 100px; top: 50px; margin: 0; width: 400px; height: 60px; background: rgb(255, 0, 0); color: white; }
#box { position: absolute; left: 600px; top: 300px; width: 120px; height: 80px; background: rgb(0, 0, 255); }
p { position: absolute; left: 100px; top: 500px; margin: 0; color: rgb(0, 128, 0); }
</style></head><body>
<h1>Heading</h1><div id="box"></div>
<p>Some intro text, then the next tool result carries the message.</p>
</body></html>"""


def test_locate_boxes_line_up_with_the_saved_file(tmp_path: Path) -> None:
    import json
    import shutil
    import subprocess

    root = Path(__file__).resolve().parents[2]
    if not shutil.which("npx") or not (root / "node_modules" / ".remotion").exists():
        pytest.skip("needs the studio's node_modules and Remotion's Chrome")
    (tmp_path / "page.html").write_text(PAGE)
    out = tmp_path / "shot.png"
    locate = ["h1", "#box", "text=next tool result", ".missing"]
    run = subprocess.run(
        ["npx", "tsx", str(root / "scripts/screenshot.ts"), (tmp_path / "page.html").as_uri(), "--out", str(out),
         "--width", "800", "--height", "600", "--delay", "100", "--locate", json.dumps(locate)],
        cwd=root, capture_output=True, text=True, timeout=120,
    )
    assert run.returncode == 0, run.stderr
    report = json.loads(run.stdout.strip().splitlines()[-1])
    boxes = report["locate"]
    image = Image.open(out).convert("RGB")
    assert image.size == (1600, 1200) == tuple(report["pixels"])  # captured at 2x
    assert boxes["h1"] == [200, 100, 800, 120]
    assert boxes["#box"] == [1200, 600, 240, 160]
    assert boxes[".missing"] is None
    # The pixels inside each box are the element's color, and just outside they're the page's.
    for key, color in [("h1", (255, 0, 0)), ("#box", (0, 0, 255))]:
        x, y, w, h = boxes[key]
        assert image.getpixel((x + 4, y + h - 4)) == color
        assert image.getpixel((x + w - 4, y + 4)) == color
        assert image.getpixel((x + w + 4, y + h + 4)) == (255, 255, 255)
    # The text box is tight around just the matched words, inside the paragraph's line.
    x, y, w, h = boxes["text=next tool result"]
    assert 1000 <= y <= 1010 and 30 <= h <= 70 and x > 200 and 150 < w < 450
    crop = image.crop((x, y, x + w, y + h))
    assert any(g > 90 and r < 60 for r, g, b in crop.getdata())  # green text pixels inside it
    assert report["title"] == "Locate test" and "next tool result" in report["text"] and report["headings"] == ["Heading"]
