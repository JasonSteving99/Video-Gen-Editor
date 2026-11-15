# Attached codebase

- Source: https://github.com/temporal-community/temporal-agent-harness/pull/295
- Cloned to `repo/`, checked out at pull request #295's head (local branch `pr-295`), commit `cd96713b7226`.
- Partial clone: file contents download on demand, so prefer targeted commands over walking all history.

## Seeing the change

- Files changed: `git -C repo diff --stat origin/main...pr-295`
- The full diff: `git -C repo diff origin/main...pr-295` (add `-- <path>` for one file)
- Its commits: `git -C repo log --oneline origin/main..pr-295`

## Pull request #295: feat: read wikilinks as links in an OKF bundle

- Author: moetemp; merged
- Merges temporal-community:okf-wikilinks into main
- 2 commits, 6 files, +249 −24
- https://github.com/temporal-community/temporal-agent-harness/pull/295

### Description

This PR makes the OKF graph read `[[wikilinks]]` as links between concepts.

### What changed?

- `link_targets` (Python) and `linkTargets` (TypeScript) also find `[[target]]`, `[[target#heading]]`, `[[target|alias]]` and `![[target]]`.
- The target is a path from the bundle root. If no concept has that id, it is the one concept whose path ends with it, so `[[ana]]` is `people/ana`.
- Only reading changes. The agent is still told to write markdown links.

### Why?

Some Markdown knowledge bases link their notes with wikilinks. Mounted as an OKF bundle, `okf_concepts` works for them, but `okf_links` and the console graph show no edges.

### How did you test it?

- [x] `bazel test //python/tests/harness:test_okf`
- [x] `bazel test //typescript/packages/worker/test/harness/code-mode:okf_test`
- [x] Built the graph of a real knowledge base with `build_okf_graph`
- [ ] Opened it in the console graph

### Open question

Is it OK that this is always on? I can put it behind an option on `okf_bundle_vfs_mount` if you prefer.

### Reviews

**JasonSteving99** (approved):

Thanks Moe! I verified this in the live code mode memory example agent and was able to verify that the agent was able to create memories with wikilinks formatted links and they rendered properly in the OKF bundle viewer in the console UI.

