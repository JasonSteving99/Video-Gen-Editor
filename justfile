# Storyboard Studio. Run `just` to list recipes.
#
#   just studio          the app: web UI (:5173) + agent worker + harness API, on the Temporal
#                        profile in .env.local
#   just studio-local    the same against a local Temporal dev server
#
# The director agent (agent/) runs on the Temporal agent harness; each video's files, preview, and
# renders live in a Modal sandbox running the studio runtime (server/). Each video picks its model
# when it starts and can switch any time.
#
#   just agent / agent-local   the harness's own console (:8000) instead of the app, for debugging

set dotenv-path := ".env.local"
set dotenv-load := true

port := "8000"
web_port := "5173"

# Pydantic AI prints a banner on every agent run; keep worker logs readable.
export PYDANTIC_AI_NO_BANNER := "1"
uv := "uv run --project agent"

default:
    @just --list

# Show which Temporal connection the recipes use (no secrets).
config:
    @echo "TEMPORAL_CONFIG_FILE = ${TEMPORAL_CONFIG_FILE:-<unset: ~/.config/temporalio/temporal.toml>}"
    @echo "TEMPORAL_PROFILE     = ${TEMPORAL_PROFILE:-default}"

# The app: web UI, agent worker, and harness API (session manager + API, console on :8000). Ctrl-C stops all.
studio: _check-env _npm (_ports port web_port)
    #!/usr/bin/env bash
    set -uo pipefail
    trap 'kill 0' EXIT
    {{uv}} temporal-agent-harness dev agent/agents.toml --port {{port}} &
    harness=$!
    {{uv}} python -m studio_agent.worker &
    worker=$!
    STUDIO_HARNESS_URL=http://localhost:{{port}} WEB_PORT={{web_port}} npm run web --silent &
    web=$!
    sleep 2
    echo ""
    echo "  Storyboard Studio: http://localhost:{{web_port}}"
    echo "  Harness console:   http://localhost:{{port}}"
    echo ""
    while kill -0 "$harness" 2>/dev/null && kill -0 "$worker" 2>/dev/null && kill -0 "$web" 2>/dev/null; do sleep 1; done
    echo "A process exited; stopping the rest."

# `just studio` against a local Temporal dev server (started here unless one is already on :7233).
studio-local: _check-env
    #!/usr/bin/env bash
    set -uo pipefail
    trap 'kill 0' EXIT
    just _temporal-local
    TEMPORAL_PROFILE=default TEMPORAL_ADDRESS=localhost:7233 just studio

# The harness's packaged console (:8000) and the agent worker, without the app.
agent: _check-env (_ports port)
    #!/usr/bin/env bash
    set -uo pipefail
    trap 'kill 0' EXIT
    {{uv}} temporal-agent-harness dev agent/agents.toml --port {{port}} &
    console=$!
    {{uv}} python -m studio_agent.worker &
    worker=$!
    echo "Console: http://localhost:{{port}}"
    while kill -0 "$console" 2>/dev/null && kill -0 "$worker" 2>/dev/null; do sleep 1; done
    echo "A process exited; stopping the rest."

# `just agent` against a local Temporal dev server.
agent-local: _check-env
    #!/usr/bin/env bash
    set -uo pipefail
    trap 'kill 0' EXIT
    just _temporal-local
    TEMPORAL_PROFILE=default TEMPORAL_ADDRESS=localhost:7233 just agent

# Only the web app (expects the harness API on :8000).
web: _npm (_ports web_port)
    STUDIO_HARNESS_URL=http://localhost:{{port}} WEB_PORT={{web_port}} npm run web

# Only the agent worker.
agent-worker: _check-env
    {{uv}} python -m studio_agent.worker

# The studio runtime locally, serving ./projects/local (what each Modal sandbox runs).
runtime:
    STUDIO_PROJECT_DIR=projects/local PORT=5174 npm run runtime

# Build the studio's Modal image and smoke-test it (renders a real Remotion still in Modal).
agent-image:
    {{uv}} python -m studio_agent.build_image

# Regenerate the agent's schema and the web app's typed bindings after changing handlers or state.
agent-schema:
    {{uv}} temporal-agent-harness schema studio_agent.workflow:StoryboardDirectorWorkflow -o agent/StoryboardDirector.schema.json
    npx harness-codegen agent/StoryboardDirector.schema.json -o web/src/agent/StoryboardDirector.ts

# Typecheck the web app, the studio runtime, and the agent.
check:
    npm run typecheck
    uvx ruff check agent/src --select F,E9

# Read-only checks of the harness configuration and services.
agent-doctor:
    {{uv}} temporal-agent-harness doctor

# Starts a local Temporal dev server in the background unless one is on :7233; it stops with the caller.
_temporal-local:
    #!/usr/bin/env bash
    if ! nc -z localhost 7233 2>/dev/null; then
        temporal server start-dev --log-level error >/dev/null 2>&1 &
        until nc -z localhost 7233 2>/dev/null; do sleep 0.5; done
        echo "Temporal dev server: http://localhost:8233"
    fi

# Fails early, naming the process, if a port the stack needs is taken (often an earlier stack still running).
_ports +ports:
    #!/usr/bin/env bash
    busy=0
    for p in {{ports}}; do
        if pid=$(lsof -nP -tiTCP:"$p" -sTCP:LISTEN 2>/dev/null | head -1) && [ -n "$pid" ]; then
            echo "Port $p is in use by PID $pid: $(ps -o command= -p "$pid" | cut -c1-100)" >&2
            busy=1
        fi
    done
    if [ "$busy" = 1 ]; then
        echo "Stop that process (or an earlier \`just studio\`), then try again." >&2
        exit 1
    fi

_npm:
    @[ -d node_modules ] || npm install --no-audit --no-fund

_check-env:
    #!/usr/bin/env bash
    missing=$({{uv}} python -c "from studio_agent.models import missing_worker_env; print(', '.join(missing_worker_env()))") || exit 1
    if [ -n "$missing" ]; then
        echo "Set $missing in .env.local" >&2
        exit 1
    fi

# Benchmark the video phase (bench/README.md). A harness + worker on their own task queues:
#   just bench-stack            current code, queues bench-*, harness on :8010
#   just bench-stack base 8011 /path/to/old/checkout
bench-stack prefix="bench" bench_port="8010" root=".":
    bench/stack.sh {{prefix}} {{bench_port}} {{root}}

# Replay the video phase for a fixture (pr283-steering, pr295-wikilinks) and record its metrics.
bench fixture label="run" bench_port="8010":
    {{uv}} python bench/run.py {{fixture}} --label {{label}} --harness http://localhost:{{bench_port}}
    {{uv}} python bench/defects.py bench/results/{{fixture}}-{{label}}.json

# The before/after table from bench/results.
bench-report:
    python3 bench/report.py
