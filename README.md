# Storyboard Studio

Plan and build polished videos with an AI director: agree on storyboard frames, then a timed script you
record on a teleprompter, then a Remotion video that mixes your takes with animation.

```sh
npm install
just studio          # web app on http://localhost:5173, using the Temporal profile in .env.local
just studio-local    # the same against a local Temporal dev server
```

`.env.local` needs `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET`, and `OPENAI_API_KEY` and/or
`GOOGLE_API_KEY` (`GEMINI_API_KEY` also works). Each video picks its model when it starts (default GPT-6.1 Sol) and can switch
any time.

## How it fits together

- **`web/`**: the app, a zoomable storyboard board built on `@temporalio/agent-kit-react`. The
  director lives in a command bar and conversation panel; it can steer mid-turn, and it drives the UI
  through the `show_user` callback tool.
- **`agent/`**: the director, a Pydantic AI agent on the
  [Temporal Agent Kit](https://github.com/temporal-community/temporal-agent-kit) (a uv
  project). It uses Pydantic AI Harness's `Coder` tools in a Modal sandbox; `HarnessToolBridge` gives
  those tools harness events and mid-turn steering.
- **`server/`**: the studio runtime that runs inside each video's Modal sandbox. It serves the project
  (one directory per video on a shared Modal volume), uploads, Whisper alignment, renders, and the
  Remotion player page (`src/player/`) that the app embeds.
- **`src/runtime/`**: the composition shared by the player and the renderer; `scripts/` renders stills
  and the final MP4.

Sandboxes stop after 5 minutes without activity; files stay on the volume and the next turn (or opening
the video) starts a new one.

## The flow

1. **Storyboard**: the director pins one SVG frame per beat to the board. Open a frame to read its
   narration and motion and leave notes, then approve.
2. **Script**: the full spoken script, line by line with cues. Rehearse and record on the teleprompter;
   each take is transcribed so the video follows your real pace. Approve.
3. **Video**: the director writes Remotion scenes timed to your words and a timeline. Review in the
   player, comment on frames or ranges, and render the MP4.

Other recipes: `just agent` (the harness's own console), `just agent-image` (build and smoke-test the
Modal image), `just agent-schema` (regenerate the agent schema and the app's typed bindings), `just check`.
