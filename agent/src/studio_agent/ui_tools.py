"""Callback tools: the studio web app runs these, so the agent can drive the UI.

No ``from __future__ import annotations`` here: the harness reads these stubs' annotations from
its own module, so they must be real types, not strings.
"""

from datetime import timedelta
from typing import Literal

from pydantic import BaseModel

from temporal_agent_harness.harness import agent


class Shown(BaseModel):
    """What the studio reports after bringing something into view."""

    shown: bool
    note: str = ""


@agent.callback_tool_defn(inherently_safe=True, timeout=timedelta(seconds=20))
async def show_user(
    view: Literal["storyboard", "script", "video", "media"],
    panel_id: str | None = None,
    line_id: str | None = None,
    frame: int | None = None,
) -> Shown:
    """Bring something into view on the user's screen: switch the studio to a view and optionally
    highlight a storyboard panel (panel_id), a script line (line_id), or move the video player to a
    frame. Use it when you want the user to look at something you just made or changed. If it fails,
    the user isn't watching right now; carry on."""
    ...


UI_TOOLS = [show_user]
