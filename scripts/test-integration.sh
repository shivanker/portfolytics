#!/bin/sh
# Runs the Postgres integration suite from the host against the throwaway test database
# (`docker compose -p portfolytics up -d --wait postgres-test`, 127.0.0.1:5443): applies the
# migrations, then runs vitest. Extra arguments go to vitest, e.g. a test file path.
#
# TEST_DATABASE_URL overrides the target; it must name a database called portfolytics_test.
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

prisma migrate deploy
exec vitest run --config vitest.integration.config.ts "$@"
