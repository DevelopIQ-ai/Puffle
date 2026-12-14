#!/usr/bin/env bash
set -euo pipefail

children=()
runner_logs=""
cleanup() {
  trap - EXIT INT TERM
  for pid in "${children[@]}"; do
    kill -TERM -- "-$pid" 2>/dev/null || true
    kill -TERM "$pid" 2>/dev/null || true
  done
  for attempt in {1..50}; do
    alive=0
    for pid in "${children[@]}"; do
      if kill -0 -- "-$pid" 2>/dev/null; then alive=1; fi
    done
    if [[ "$alive" == 0 ]]; then break; fi
    sleep 0.1
  done
  for pid in "${children[@]}"; do
    kill -KILL -- "-$pid" 2>/dev/null || true
    kill -KILL "$pid" 2>/dev/null || true
  done
  for pid in "${children[@]}"; do wait "$pid" 2>/dev/null || true; done
  if [[ -n "$runner_logs" ]]; then rm -rf -- "$runner_logs"; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

start() {
  setsid "$@" &
  children+=("$!")
}

if [[ -n "${WORKFLOW_POSTGRES_URL:-}" ]]; then
  echo "[entrypoint] running world-postgres migrations"
  node node_modules/@workflow/world-postgres/dist/cli.js
fi

echo "[entrypoint] ensuring the app database exists"
node scripts/ensure-app-database.mjs

echo "[entrypoint] prewarming sandbox templates"
if ! node scripts/prewarm-sandboxes.mjs; then
  echo "[entrypoint] warning: sandbox prewarm failed; bash tools will be unavailable until a sandbox backend is reachable" >&2
fi

export PUFFLE_CONSOLE_PORT="${PORT:-2000}"
if [[ ! "$PUFFLE_CONSOLE_PORT" =~ ^[1-9][0-9]{0,4}$ ]] || (( PUFFLE_CONSOLE_PORT > 65535 )); then
  echo "[entrypoint] PORT must be a valid TCP port" >&2
  exit 1
fi
export PUFFLE_EVE_INTERNAL_URL="http://127.0.0.1:$PUFFLE_CONSOLE_PORT"

if [[ "${PUFFLE_AUTH_PROVIDER:-clerk}" == selfhost ]]; then
  export PUFFLE_ENABLE_GATEWAY_AUTH=1
  if [[ -z "${PUFFLE_GATEWAY_TOKEN:-}" ]]; then
    export PUFFLE_GATEWAY_TOKEN
    PUFFLE_GATEWAY_TOKEN="$(node -e '
      const { hkdfSync } = require("node:crypto");
      const secret = Buffer.from(process.env.PUFFLE_AUTH_SECRET || "", "base64");
      if (secret.length !== 32 || secret.toString("base64") !== process.env.PUFFLE_AUTH_SECRET) {
        console.error("Invalid self-host authentication secret");
        process.exit(1);
      }
      process.stdout.write(Buffer.from(hkdfSync("sha256", secret, "", "puffle:internal-gateway:v1", 32)).toString("base64url"));
    ')"
  fi
  runner_token="${PUFFLE_EXECUTOR_RUNNER_TOKEN:-}"
  if [[ -z "${PUFFLE_EXECUTOR_RUNNER_URL:-}" ]]; then
    if [[ -n "${PUFFLE_EXECUTOR_RUNNER_TOKEN:-}" ]]; then
      echo "[entrypoint] configure both external runner settings or neither" >&2
      exit 1
    fi
    timeout="${PUFFLE_EXECUTOR_RUNNER_STARTUP_TIMEOUT_SECONDS:-600}"
    if [[ ! "$timeout" =~ ^[1-9][0-9]{0,3}$ ]] || (( timeout > 3600 )); then
      echo "[entrypoint] runner startup timeout must be between 1 and 3600 seconds" >&2
      exit 1
    fi
    export PUFFLE_EXECUTOR_RUNNER_TOKEN
    PUFFLE_EXECUTOR_RUNNER_TOKEN="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
    runner_logs="$(mktemp -d)"
    chmod 700 "$runner_logs"
    start node packages/executor/runner/serve.ts --no-private-fetch --directory /var/lib/puffle/executor >"$runner_logs/stdout" 2>"$runner_logs/stderr"
    runner_pid="${children[0]}"
    deadline=$((SECONDS + timeout))
    while true; do
      if ! kill -0 "$runner_pid" 2>/dev/null; then
        echo "[entrypoint] executor runner exited before readiness" >&2
        exit 1
      fi
      url="$(sed -nE 's/^ready (http:\/\/127\.0\.0\.1:[0-9]{1,5})$/\1/p' "$runner_logs/stdout" | head -1)"
      if [[ -n "$url" ]] && PUFFLE_EXECUTOR_RUNNER_URL="$url" node deploy/scripts/check-runner-ready.mjs; then
        export PUFFLE_EXECUTOR_RUNNER_URL="$url"
        break
      fi
      if (( SECONDS >= deadline )); then
        echo "[entrypoint] executor runner readiness timed out" >&2
        exit 1
      fi
      sleep 0.1
    done
  elif [[ ${#runner_token} -lt 32 ]]; then
    echo "[entrypoint] external executor runner requires its authentication token" >&2
    exit 1
  fi
fi

echo "[entrypoint] starting the runtime and console"
start env HOST=127.0.0.1 NITRO_HOST=127.0.0.1 PORT=4274 NITRO_PORT=4274 node .output/server/index.mjs
(
  cd console
  exec setsid env PORT="$PUFFLE_CONSOLE_PORT" node node_modules/next/dist/bin/next start --port "$PUFFLE_CONSOLE_PORT"
) &
children+=("$!")

status=0
wait -n "${children[@]}" || status=$?
echo "[entrypoint] a required process stopped; shutting down" >&2
if [[ "$status" == 0 ]]; then status=1; fi
exit "$status"
