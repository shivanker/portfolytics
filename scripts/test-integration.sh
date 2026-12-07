#!/bin/sh
# Runs the Postgres integration suite from the host against the throwaway test Postgres
# (`docker compose -p portfolytics up -d --wait postgres-test`, 127.0.0.1:5443).
#
# Each run makes its own template database, applies the migrations to it from nothing, and
# gives every test file its own copy (tests/integration/setup/). Files run several at a time
# (INTEGRATION_WORKERS, default 4 or the CPU count if lower); the files that measure wall-clock
# time (ALONE in tests/integration/setup/workers.ts) then run by themselves.
#
# Arguments go to vitest, e.g. a test file path; with arguments there is one run of exactly
# what they name. INTEGRATION_ONLY=parallel or =alone runs one of the two phases (CI does).
#
# TEST_DATABASE_URL overrides the target; it must name a database called portfolytics_test.
# The run uses its address and credentials and never opens that database itself.
# Market data stays disabled, so no test can reach a provider.
set -eu

: "${TEST_DATABASE_URL:=postgresql://portfolytics:portfolytics@127.0.0.1:5443/portfolytics_test?schema=public}"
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
  exec vitest run --config vitest.integration.config.ts "$@"
fi

INTEGRATION_ONLY=parallel vitest run --config vitest.integration.config.ts
INTEGRATION_ONLY=alone exec vitest run --config vitest.integration.config.ts
