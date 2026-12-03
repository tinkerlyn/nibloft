#!/bin/sh
# Checks that the data volume is writable before starting Nibloft,
# to show a clear message rather than a SQLite error.
set -e

DATA_DIR="${DATA_DIR:-/data}"
if ! mkdir -p "$DATA_DIR" 2>/dev/null || ! touch "$DATA_DIR/.nibloft-write-test" 2>/dev/null; then
  echo "ERROR: Nibloft can't write to $DATA_DIR (the container runs as UID:GID $(id -u):$(id -g))." >&2
  echo "Give the folder mounted on $DATA_DIR to that user, e.g. chown -R $(id -u):$(id -g) /path/to/nibloft-data," >&2
  echo "or run the container as the folder's owner (user: in docker-compose.yml). See docs/DEPLOYMENT.md." >&2
  exit 1
fi
rm -f "$DATA_DIR/.nibloft-write-test"

exec "$@"
