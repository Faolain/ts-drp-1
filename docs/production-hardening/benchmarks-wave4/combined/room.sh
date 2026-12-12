#!/bin/sh
# Usage after running check.sh in the second checkout.
# sh room.sh /path/to/baseline /path/to/combined /path/to/new-output-directory
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
original=$(cd "$1" && pwd)
candidate=$(cd "$2" && pwd)
test "$original" != "$candidate"
mkdir "$3"
out=$(cd "$3" && pwd)
if command -v mpstat >/dev/null; then
 mpstat 1 > "$out/abba.cpu" & monitor=$!
 trap 'kill "$monitor" || true' EXIT
fi
for label in baseline . . baseline; do
 dir=$original
 if [ "$label" = "." ]; then dir=$candidate; fi
 echo "$label" >> "$out/abba-order.txt"
 (cd "$dir" && ORDER=a node --import tsx "$here/r10/run.mjs" --live) >> "$out/abba.jsonl" 2>> "$out/abba.err"
done
