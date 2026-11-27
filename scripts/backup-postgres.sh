#!/usr/bin/env bash
set -euo pipefail

if ! mkdir -p backups || [ ! -w backups ]; then
  echo "The backups directory is not writable. Fix its ownership before retrying." >&2
  exit 1
fi

stamp="$(date +%Y%m%d-%H%M%S)"
file="backups/portfolytics-${stamp}.dump"
trap 'rm -f -- "${file}"' ERR

docker compose exec -T postgres pg_dump -U portfolytics -d portfolytics -Fc > "${file}"
docker compose exec -T postgres pg_restore --list < "${file}" > /dev/null
trap - ERR
echo "Wrote ${file}"
