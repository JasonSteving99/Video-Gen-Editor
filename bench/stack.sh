#!/usr/bin/env bash
# A harness (session manager + API) and a director worker for benchmark runs, isolated from the app's
# own stack on their own task queues.
#
#   bench/stack.sh <queue prefix> <harness port> [code root]
#
# The worker runs the director from <code root> (default: this checkout), so a frozen copy of older code
# can be benchmarked next to the current one under a different prefix. Ctrl-C stops both.
set -uo pipefail
prefix=${1:?queue prefix}
port=${2:?harness port}
root=$(cd "${3:-$(dirname "$0")/..}" && pwd)
here=$(cd "$(dirname "$0")/.." && pwd)
trap 'kill 0' EXIT
cd "$root"
export TASK_QUEUE_PREFIX=$prefix STUDIO_TASK_QUEUE=$prefix-storyboard-director PYDANTIC_AI_NO_BANNER=1
uv run --project "$root/agent" --env-file "$here/.env.local" temporal-agent-harness dev "$root/agent/agents.toml" --port "$port" &
uv run --project "$root/agent" --env-file "$here/.env.local" python -m studio_agent.worker &
wait -n
echo "A bench process exited; stopping the rest."
