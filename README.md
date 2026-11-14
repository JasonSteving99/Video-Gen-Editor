# Storyboard Studio

Plan and generate polished videos with a Claude Code agent (Opus 5.5, medium effort): agree on static storyboard panels in chat, approve them, then the agent writes Remotion scenes and a timeline that mixes your camera and voice takes with animation.

```sh
npm install
export ANTHROPIC_API_KEY=...   # or sign in once with Claude Code
npm run dev                    # http://localhost:5173
```

- **1. Storyboard**: the agent draws one SVG key frame per beat (`storyboard.json`, `storyboard/*.svg`). Comment on panels, then press **Approve storyboard**.
- **2. Script**: the agent writes the full spoken script (`script.json`), line by line with on-screen cues and transition lines. Every word gets a time. Rehearse on the karaoke teleprompter, then record the whole script in one take, or re-record only the panels that need it; the video uses the newest take covering each panel. After recording, the studio transcribes each take locally (Whisper) and re-times the script to when you actually said each word, so animations, cuts, and later lines follow your pace. Tick **Also record my screen** to capture your screen in sync. Press **Approve script**.
- **3. Video**: the agent builds Remotion scenes timed to words with `at(lineId, word)`, and a timeline with `syncToScript`, so takes play without cuts and animations land on your words. Comment on frames or ranges, then **Render MP4**.
- **Media**: upload clips or record screen, camera, or both at any stage. Files are never cut; segments point into them and each recording keeps its own clock, so the video can cut to an animation and back to a screen recording that kept running.
- **Layouts**: `camera` (you full frame), `animation`, `pip` (animation with you in a corner), `split`. Consecutive segments on the same take play continuously and the camera glides between layouts during transitions.

Each project is a folder in `projects/<id>/` that the agent edits directly. `scripts/still.ts` renders frames for the agent to check its work; `scripts/render.ts` renders the final video.
