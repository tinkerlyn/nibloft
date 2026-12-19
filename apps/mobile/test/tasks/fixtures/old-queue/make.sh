#!/bin/sh
# Regenerates the old-queue fixture from a checkout of an older commit:
#   make.sh <checkout of the older commit> [<output directory>]
# The checkout needs its dependencies installed (pnpm install --frozen-lockfile).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
checkout=$(cd "$1" && pwd)
out=${2:-$here}
target="$checkout/apps/mobile/test/tasks/zz-make-old-queue.real-server.test.mjs"
cp "$here/make-fixture.mjs" "$target"
trap 'rm -f "$target"' EXIT
rm -rf "$out/replica" "$out/server.sqlite.gz" "$out/fixture.json"
(cd "$checkout/apps/mobile" && OLD_QUEUE_OUT="$out" pnpm exec vitest run test/tasks/zz-make-old-queue.real-server.test.mjs)
git -C "$checkout" rev-parse HEAD > "$out/COMMIT"
