#!/bin/sh
# Run on a disposable checkout at c126606d9cb00406d42c5c4dbff29b8c5cdcbf1c.
# Requires the lockfile dependencies and baseline packages already built.
# This modifies only the disposable checkout. Pass the explicit flag when ready.
set -eu
if [ "${1:-}" != "--disposable-checkout" ]; then
 echo "Requires --disposable-checkout and a separate copy of the sources." >&2
 exit 2
fi
here=$(cd "$(dirname "$0")/.." && pwd)
# Both WASM patches touch the context around the same interface.
# Retain the archive export while inserting the batch helper before the interface.
fixed=$(mktemp)
trap 'rm -f "$fixed"' EXIT
awk '
    $0 == "@@ -58,7 +58,14 @@" { $0 = "@@ -58,8 +58,15 @@" }
    { print }
    $0 == " interface BulkWasmExports {" {
        print " \thashVertexPreimage32(preimagePtr: number, preimageLen: number, out32Ptr: number): void;"
    }
' "$here/batch/ed25519.patch" > "$fixed"
for patch in "$here"/richtext/*.patch "$here"/engine/*.patch "$here"/archive/archive.patch "$fixed" "$here"/aoi/*.patch "$here"/editor/editor.patch; do
 echo "Checking $(basename "$patch")"
 git apply --no-index --check "$patch"
 git apply --no-index "$patch"
done
node packages/compaction/src/wasm-accelerator/build-wasm.mjs
pnpm build:packages
pnpm --dir examples/richtext-editor typecheck
pnpm exec vitest run --coverage.enabled=false --maxWorkers=2 --minWorkers=1 \
  packages/blueprints/tests/v3-richtext.test.ts \
  packages/canonical/tests/scan-and-fragment-differential.test.ts \
  packages/compaction/tests/archive-columnar-v2.test.ts \
  packages/compaction/tests/bulk-wasm-accelerator.test.ts \
  packages/ephemeral/tests/aoi-delta-e4-01-red.test.ts \
  packages/ephemeral/tests/aoi-projection-e4-03-red.test.ts \
  tests/w3-richtext-yata-peritext-blueprint.test.ts \
  tests/projection-order-delta-native.test.ts \
  tests/projection-fold-room-native.test.ts \
  tests/room-order-tail-native.test.ts
