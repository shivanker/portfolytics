#!/usr/bin/env bash
set -euo pipefail

if [ "${1:-}" = "" ]; then
  echo "Usage: npm run db:restore -- backups/portfolytics-YYYYmmdd-HHMMSS.dump" >&2
  exit 1
fi

docker compose exec -T postgres pg_restore -U portfolytics -d portfolytics --clean --if-exists < "$1"
