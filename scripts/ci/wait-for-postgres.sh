#!/bin/sh
# Waits until the Postgres container CI started in the background answers a query over TCP as
# the test user (the image first runs a setup server that TCP cannot reach, so an answer means
# the real server is up). Arguments: the container's name and the file its log goes to.
set -eu

container="$1"
log="$2"
attempt=0
while [ "$attempt" -lt 120 ]; do
  if docker exec -e PGPASSWORD=portfolytics "$container" \
    psql -h 127.0.0.1 -U portfolytics -d portfolytics_test -Atc 'SELECT 1' > /dev/null 2>&1; then
    exit 0
  fi
  attempt=$((attempt + 1))
  sleep 0.5
done
echo "Postgres did not start within 60 seconds:" >&2
cat "$log" >&2 || true
exit 1
