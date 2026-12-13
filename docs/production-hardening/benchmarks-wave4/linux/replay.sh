#!/bin/sh
# Replay on the sources in a built checkout. Run from root with Node 22.23.4.
set -eu
root=$(pwd)
here=$(cd "$(dirname "$0")/.." && pwd)
out=$(mktemp -d "${TMPDIR:-/tmp}/drp-wave4-validation.XXXXXXXX")
echo "$out"
mkdir -p "$out/output"
cp -R "$here"/richtext "$here"/batch "$here"/engine "$here"/sync "$here"/archive "$here"/aoi "$out/"
# Use checkout sources for both controls, so no Git metadata is necessary inside an archive.
sed -e 's|git -C "$ROOT" show "$SHA:packages/blueprints/src/richtext/$f"|cat "$ROOT/packages/blueprints/src/richtext/$f"|' "$out/richtext/run.sh" > "$out/richtext/current.sh"
sed -e '/^git -C/c\
mkdir -p "$dest/packages/compaction/src"\
cp -R "$root/$path" "$dest/packages/compaction/src/"' "$out/batch/run.sh" > "$out/batch/current.sh"
{ node -v; uname -sm; node -p 'require("os").cpus()[0].model'; } > "$out/output/machine.txt"
if command -v mpstat >/dev/null; then
 mpstat 1 > "$out/output/mpstat.txt" & mp=$!
 trap 'kill "$mp" || true' EXIT
fi
sh "$out/richtext/current.sh" "$root" > "$out/output/richtext.jsonl"
THREAD_CPU=1 node --experimental-strip-types "$out/sync/check.mjs" "$root" > "$out/output/sync.jsonl"
node --experimental-strip-types --expose-gc "$out/sync/churn.mjs" "$root" > "$out/output/churn.jsonl"
CPU=1 TRIALS=9 node "$out/engine/bench.mjs" > "$out/output/ranks.txt"
CPU=1 TRIALS=9 MATERIALIZE=1 SKIP_CHECKS=1 node "$out/engine/bench.mjs" > "$out/output/materialize.txt"
CPU=1 TRIALS=9 BLUEPRINT=1 node "$out/engine/refold.mjs" > "$out/output/refold.txt"
node "$out/aoi/bench.mjs" > "$out/output/aoi.json"
sh "$out/batch/current.sh" "$root" > "$out/output/batch.txt"
node "$out/archive/bench.mjs" "$root" > "$out/output/archive.txt"
echo "Evidence in $out/output"
