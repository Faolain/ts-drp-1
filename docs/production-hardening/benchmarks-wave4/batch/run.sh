#!/bin/sh
# Run from any checkout containing Wave 4, with workspace dependencies and protocol-v3 built.
set -eu
root=$(cd "${1:-.}" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
dest=$(mktemp -d "${TMPDIR:-/tmp}/ed25519-w5.XXXXXXXX")
printf 'Using isolated copy in %s\n' "$dest"
path=packages/compaction/src/wasm-accelerator
if [ -n "${DRP_WAVE4_BASELINE:-}" ]; then
  mkdir -p "$dest/packages/compaction/src"
  cp -R "$DRP_WAVE4_BASELINE/$path" "$dest/packages/compaction/src/baseline"
  cp -R "$root/$path" "$dest/$path"
else
  git -C "$root" archive a99f6b0e9c89da534e72f2477d77d5e1097e9f5c "$path" | tar -x -C "$dest"
fi
cd "$dest"
ln -s "$root/node_modules" node_modules
ln -s "$root/packages/compaction/node_modules" packages/compaction/node_modules
printf '{"type":"module"}\n' > package.json
cp "$here/bench.mjs" "$here/digits.mjs" .
if [ -z "${DRP_WAVE4_BASELINE:-}" ]; then
  cp -R "$path" packages/compaction/src/baseline
  git apply "$here/ed25519.patch"
fi
node_modules/.bin/asc --version
TMPDIR="$dest" node "$path/build-wasm.mjs"
if [ -n "${DRP_WAVE4_BASELINE:-}" ]; then
  cmp "$path/bulk-wasm-bytes.ts" "$root/$path/bulk-wasm-bytes.ts"
fi
ROUNDS="${ROUNDS:-19}" node --import tsx bench.mjs
CHECK=1 CASES='1/1,2/1,15/15,16/16,29/1,30/1,31/1,30/30,31/31,32/32,93/1,94/1,95/1,94/94,95/95,96/96,237/1,238/1,239/1,238/238,239/239,240/240,637/1,638/1,639/1,638/638,639/639,640/640,1000/1,1000/128,1000/1000,4096/1,4096/4096,4128/37' node --import tsx bench.mjs

node --import tsx digits.mjs
