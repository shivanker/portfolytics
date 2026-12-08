#!/bin/sh
# Runs the Postgres integration suite from the host.
#
# With no TEST_DATABASE_URL it starts a throwaway Postgres of its own (the image the compose
# file and CI use, data in memory, on a free local port), runs the suite against it, and
# removes it when the run ends, however it ends. Nothing is left running, and two runs never
# share a server. A run that is killed outright cannot remove its container, so the container
# also stops itself an hour after it starts.
#
# With TEST_DATABASE_URL it uses that server and starts nothing (CI does this, and so can you:
# `docker compose -p portfolytics up -d --wait postgres-test` is 127.0.0.1:5443). The address
# must name a database called portfolytics_test; the run uses its address and credentials and
# never opens that database itself.
#
# Each run makes its own template database, applies the migrations to it from nothing, and
# gives every test file its own copy (tests/integration/setup/). Files run several at a time
# (INTEGRATION_WORKERS, default 4 or the CPU count if lower); the files that hold database
# work to a wall-clock bound (tests/integration/setup/alone.json) then run by themselves.
#
# Arguments go to vitest, e.g. a test file path; with arguments there is one run of exactly
# what they name. INTEGRATION_ONLY=parallel or =alone runs one of the two phases (CI does).
# Market data stays disabled, so no test can reach a provider.
set -eu

container=""
child=""
clean_up() {
  if [ -n "$child" ]; then
    kill "$child" 2> /dev/null || true
    wait "$child" 2> /dev/null || true
    child=""
  fi
  if [ -n "$container" ]; then
    docker rm -f "$container" > /dev/null 2>&1 || true
    container=""
  fi
}
trap clean_up EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# In the background and waited for, so a signal reaches this shell at once and it can stop
# the run and remove the container; a foreground run would hold the signal until it ended.
run_vitest() {
  vitest run --config vitest.integration.config.ts "$@" &
  child=$!
  status=0
  wait "$child" || status=$?
  child=""
  return "$status"
}

if [ -z "${TEST_DATABASE_URL:-}" ]; then
  if ! command -v docker > /dev/null 2>&1; then
    echo "The suite starts its own Postgres with docker, which is not installed. Set TEST_DATABASE_URL to use a server that is already running." >&2
    exit 1
  fi
  container="portfolytics-test-$$-$(date +%s)"
  # `timeout` ends the server after an hour, so a run that is killed leaves nothing for long.
  docker run --rm -d --name "$container" --label portfolytics.integration-run=1 \
    -e POSTGRES_DB=portfolytics_test -e POSTGRES_USER=portfolytics -e POSTGRES_PASSWORD=portfolytics \
    --tmpfs /var/lib/postgresql/data -p 127.0.0.1::5432 \
    postgres:16-alpine timeout -s INT 3600 docker-entrypoint.sh postgres -c max_connections=300 > /dev/null
  sh scripts/ci/wait-for-postgres.sh "$container"
  port=$(docker port "$container" 5432/tcp | head -n 1 | sed 's/.*://')
  TEST_DATABASE_URL="postgresql://portfolytics:portfolytics@127.0.0.1:$port/portfolytics_test?schema=public"
fi

case "${TEST_DATABASE_URL%%\?*}" in
  */portfolytics_test) ;;
  *) echo "Refusing to run: TEST_DATABASE_URL must name the portfolytics_test database" >&2; exit 1 ;;
esac

DATABASE_URL="$TEST_DATABASE_URL"
DIRECT_DATABASE_URL="$TEST_DATABASE_URL"
MARKET_DATA_ENABLED=false
CHECKPOINT_DISABLE=1
export TEST_DATABASE_URL DATABASE_URL DIRECT_DATABASE_URL MARKET_DATA_ENABLED CHECKPOINT_DISABLE

if [ "$#" -gt 0 ] || [ -n "${INTEGRATION_ONLY:-}" ]; then
  run_vitest "$@"
  exit $?
fi

INTEGRATION_ONLY=parallel run_vitest
INTEGRATION_ONLY=alone run_vitest
