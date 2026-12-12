import assert from "node:assert/strict";
import { generateKeyPairSync, sign, createHash, verify } from "node:crypto";
import os from "node:os";
import * as baseline from "./packages/compaction/src/baseline/index.ts";
import * as trial from "./packages/compaction/src/wasm-accelerator/index.ts";
console.log({
  version: process.version,
  platform: process.platform,
  arch: process.arch,
  cpu: os.cpus()[0].model,
  base: baseline.BULK_WASM_SHA256,
  trial: trial.BULK_WASM_SHA256,
  bytes: trial.BULK_WASM_BYTE_LENGTH,
});
for (const mod of [baseline, trial]) assert(mod.isWasmAcceleratorAvailable());
assert.notEqual(baseline.BULK_WASM_SHA256, trial.BULK_WASM_SHA256);
const keys = [];
function dataset(n, u) {
  while (keys.length < u) {
    const { privateKey, publicKey: obj } = generateKeyPairSync("ed25519");
    const publicKey = new Uint8Array(
      obj.export({ format: "der", type: "spki" }).subarray(-32),
    );
    keys.push({ privateKey, publicKey, obj });
  }
  return Array.from({ length: n }, (_, i) => {
    const { privateKey, publicKey, obj } = keys[i % u];
    const message = new Uint8Array(
      createHash("sha256")
        .update("track14e/" + i)
        .digest(),
    );
    const signature = new Uint8Array(sign(null, message, privateKey));
    if (process.env.CHECK) assert(verify(null, message, obj, signature));
    return { signature, publicKey, message };
  });
}
const med = (xs) => xs.slice().sort((a, b) => a - b)[xs.length >> 1];
const rounds = +(process.env.ROUNDS || 15);
const cases = process.env.CASES?.split(",").map((s) =>
  s.split("/").map(Number),
) ?? [
  [16, 1],
  [16, 16],
  [24, 24],
  [32, 1],
  [64, 1],
  [64, 64],
  [128, 1],
  [128, 128],
  [256, 1],
  [256, 256],
  [1000, 1],
  [1000, 128],
  [1000, 1000],
  [4096, 1],
  [4096, 4096],
];
console.log(
  "N U wave4_thread_ms trial_thread_ms ratio paired_median paired_p25 paired_p75 wave4_wall_ms trial_wall_ms",
);
let verified = 0;
function check(result, n) {
  assert.equal(result.backend, "wasm-batch");
  assert.equal(result.allValid, true);
  assert.equal(result.verifiedCount, n);
  assert.equal(result.failedIndices.length, 0);
}
const warmup = dataset(128, 16);
for (let i = 0; i < 8; i++)
  for (const mod of [baseline, trial])
    check(mod.verifyEd25519BatchStrictSync(warmup), 128);
for (const [n, u] of cases) {
  const items = dataset(n, u);
  const opts = { minBatchSize: 1 };
  const sync = (mod) => mod.verifyEd25519BatchStrictSync(items, opts);
  const mods = [baseline, trial];
  for (const mod of mods) {
    const result = sync(mod);
    check(result, n);
    assert.deepEqual(
      await mod.verifyArchiveSignatureBatchStrict(items, opts),
      result,
    );
  }
  verified += n;
  if (process.env.CHECK) continue;
  const a = [],
    b = [],
    wallA = [],
    wallB = [];
  const run = (j, store) => {
    const t = performance.now();
    const cpu = process.threadCpuUsage();
    const result = sync(mods[j]);
    const { user, system } = process.threadCpuUsage(cpu);
    const elapsed = performance.now() - t;
    check(result, n);
    if (store) {
      (j ? a : b).push((user + system) / 1000);
      (j ? wallA : wallB).push(elapsed);
    }
  };
  for (let i = -4; i < rounds; ++i) {
    run(i & 1, i >= 0);
    run(1 - (i & 1), i >= 0);
  }
  const paired = b.map((t, i) => t / a[i]).sort((x, y) => x - y);
  console.log(
    n,
    u,
    ...[
      med(b),
      med(a),
      med(b) / med(a),
      med(paired),
      paired[rounds >> 2],
      paired[(rounds * 3) >> 2],
      med(wallB),
      med(wallA),
    ].map((t) => t.toFixed(4)),
  );
}
console.log(
  "PASS",
  cases.length,
  "datasets,",
  verified,
  "signatures, both APIs",
  process.env.CHECK ? "+ node:crypto per item" : "",
);
