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
