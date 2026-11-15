# Video-phase benchmark

Replays the VIDEO phase (the director building scenes from an approved storyboard and script) on fixed
projects and measures it from the harness event stream.

- `fixtures/<name>/`: the approved `storyboard.json` (with key frames) and `script.json`, and `repo.md`
  naming the public pull request. `pr283-steering` comes from session `video-mid-turn-agent-steering-db68`,
  `pr295-wikilinks` from the session directory of `video-wikilinks-from-native-repo-clone-kwyk`, and
  `pr283-screenshot` from `video-mid-turn-steering-new-dyvs` (its opening panel shows the PR page, so the
  director screenshots it: the fixture for image costs).
- `run.py`: starts a fresh session on the fixture's PR, writes the fixture and a placeholder camera take
  covering the whole script into it, approves the script, and waits for the video turn to end
  (answering `show_user` like the web app). Saves `results/<fixture>-<label>.events` and `.json`.
- `metrics.py`: per-turn metrics from an event stream: summed input and cached tokens, peak input
  tokens (the main agent's context), wall-clock from `turn_started` to `turn_end`, tool calls by name,
  frames delivered to the main agent, ad-hoc validation/timing/measuring shell scripts, tool errors,
  the context added by each batch that captured or read an image (`image_steps`; other tools in the
  batch count too, and are listed), and preview_frames calls followed only by coordinate edits
  (`positioning_previews`).
  Also works on a real session's stream: `python3 bench/metrics.py <events> --turn 6`.
- `defects.py`: downloads the run's final project and runs the layout check on it with the default
  sampling, the same way for every run: `layout_defects` in the run's JSON.
- `report.py`: the before/after table, `results/summary.md` and `summary.json`.
- `stack.sh`: a harness and worker on their own task queues (`TASK_QUEUE_PREFIX`), from any checkout,
  so a frozen copy of older code can be measured next to the current one without touching the app.

    just bench-stack                       # terminal 1
    just bench pr295-wikilinks after       # terminal 2 (about 5 to 10 minutes; real model calls)
    just bench-report
