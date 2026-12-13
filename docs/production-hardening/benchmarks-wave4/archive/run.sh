#!/bin/sh
# sh run.sh /absolute/path/to/ts-drp-1 [--browser] [--core]
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo=${1:-$PWD}
if [ "$#" -gt 0 ]; then shift; fi
exec node "$here/bench.mjs" "$repo" "$@"
