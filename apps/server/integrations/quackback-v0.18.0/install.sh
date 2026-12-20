#!/bin/sh
# Install into Quackback source before its normal route generation and build.
set -eu
if [ "$#" -ne 1 ]; then
  echo 'Usage: install.sh /path/to/quackback' >&2
  exit 2
fi
assets=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
checkout=$(CDPATH= cd -- "$1" && pwd)
pin=6ca7a1f786ca683220675ad3f76aa606e572cad3
if [ "$(git -C "$checkout" rev-parse HEAD)" != "$pin" ]; then
  echo 'The adapter requires the Quackback v0.18.0 source revision.' >&2
  exit 1
fi
route_dir="$checkout/apps/web/src/routes/api/nibloft-feedback"
template="$assets/native-feedback.v1.ts.template"
if [ -e "$route_dir/v1.ts" ] && ! cmp -s "$route_dir/v1.ts" "$template"; then
  echo 'The checkout already has a different native feedback route.' >&2
  exit 1
fi
patch="$assets/domain-hooks.patch"
if ! git -C "$checkout" apply --reverse --check "$patch" 2>/dev/null; then
  git -C "$checkout" apply --check "$patch"
  git -C "$checkout" apply "$patch"
fi
mkdir -p "$route_dir"
cp "$template" "$route_dir/v1.ts"
