#!/bin/sh
# Regenerates the old-replica fixture from a checkout of an older commit:
#   make.sh <checkout of the older commit> [<output directory>]
# The checkout needs its dependencies installed (pnpm install --frozen-lockfile).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
checkout=$(cd "$1" && pwd)
out=${2:-$here}
tests="$checkout/apps/mobile/test/database"
target="$tests/zz-make-old-replica.real-server.test.mjs"
helper="$tests/fixtures/old-replica/inject-connection.mjs"
mkdir -p "$(dirname "$helper")"
cp "$here/make-fixture.mjs" "$target"
cp "$here/inject-connection.mjs" "$helper"
trap 'rm -f "$target" "$helper"; rmdir "$(dirname "$helper")" "$tests/fixtures" 2>/dev/null || true' EXIT
rm -rf "$out/replica" "$out/server.sqlite.gz" "$out/fixture.json"
(cd "$checkout/apps/mobile" && OLD_REPLICA_OUT="$out" pnpm exec vitest run test/database/zz-make-old-replica.real-server.test.mjs)
git -C "$checkout" rev-parse HEAD > "$out/COMMIT"
