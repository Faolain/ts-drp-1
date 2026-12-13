// Use fresh, ordinary signatures and identical randomizers for both builds.
// Independently calculate every scalar, then reconstruct it from the digits
// actually emitted in linear memory. No instrumented binary or API change.
import assert from "node:assert/strict";
import {
  generateKeyPairSync,
  sign,
  createHash,
  randomBytes,
} from "node:crypto";
import { BULK_WASM_BASE64 as original } from "./packages/compaction/src/baseline/bulk-wasm-bytes.ts";
import { BULK_WASM_BASE64 as trial } from "./packages/compaction/src/wasm-accelerator/bulk-wasm-bytes.ts";
function instantiate(b64) {
  const mod = new WebAssembly.Module(Buffer.from(b64, "base64"));
  return new WebAssembly.Instance(mod, {
    env: {
      abort() {
        throw Error("abort");
      },
    },
  }).exports;
}
const kernels = [instantiate(original), instantiate(trial)];
const le = (bytes) =>
  BigInt("0x" + Buffer.from(bytes).reverse().toString("hex"));
const L = (1n << 252n) + 27742317777372353535851937790883648493n;
const width = (n) => (n < 32 ? 4 : n < 96 ? 5 : n < 240 ? 6 : n < 640 ? 7 : 8);
let scalars = 0;
const keys = [];
function fixture(n, u) {
  while (keys.length < u) {
    const key = generateKeyPairSync("ed25519");
    const pk = key.publicKey
      .export({ format: "der", type: "spki" })
      .subarray(-32);
    keys.push({ privateKey: key.privateKey, pk });
  }
  const R = [];
  const A = Array(u + 1).fill(0n);
  const entries = Array.from({ length: n }, (_, i) => {
    const { privateKey, pk } = keys[i % u];
    const msg = createHash("sha256")
      .update("w5/" + i)
      .digest();
    const sig = sign(null, msg, privateKey);
    const z = randomBytes(16);
    z[0] |= 1;
    R[i] = le(z);
    const h =
      le(
        createHash("sha512")
          .update(sig.subarray(0, 32))
          .update(pk)
          .update(msg)
          .digest(),
      ) % L;
    A[i % u] = (A[i % u] + R[i] * h) % L;
    A[u] = (A[u] + L - ((R[i] * le(sig.subarray(32))) % L)) % L;
    return { msg, bytes: Buffer.concat([sig, pk, z]) };
  });
  scalars += R.length + A.length;
  return { R, A, entries };
}
function run(f, j) {
  const { R, A, entries } = f;
  const n = R.length,
    u = A.length - 1;
  const wasm = kernels[j];
  const slab = n * 608 + 256;
  const base = wasm.ensureScratchBytes(slab, 16 * 1024 * 1024);
  assert(base);
  const mem = new Uint8Array(wasm.memory.buffer);
  const view = new DataView(mem.buffer);
  entries.forEach(({ msg, bytes }, i) => {
    const e = base + i * 120,
      m = base + n * 120 + i * 32;
    mem.set(bytes, e);
    mem.set(msg, m);
    view.setUint32(e + 112, m, true);
    view.setUint32(e + 116, 32, true);
  });
  const work = base + n * 152;
  assert.equal(wasm.verifyEd25519BatchWasm(n, base, work), 1);
  const low = j ? width(n + u + 1) : 8;
  const high = j ? width(u + 1) : 8;
  const split = Math.floor(128 / low) + 1;
  const count = j ? split + Math.floor((253 - split * low) / high) + 1 : 33;
  const buckets = Array.from({ length: count }, () => new Set());
  let mixed = 0,
    full = 0;
  function check(ptr, windows, wanted) {
    let got = 0n;
    for (let k = windows - 1; k >= 0; --k) {
      const d = j ? view.getInt8(ptr + k) : view.getInt16(ptr + k * 2, true);
      const bits = k < split ? low : high;
      assert(d >= -(1 << (bits - 1)) && d < 1 << (bits - 1));
      got = (got << BigInt(bits)) + BigInt(d);
      if (d !== 0) {
        if (buckets[k].has(Math.abs(d))) mixed++;
        buckets[k].add(Math.abs(d));
      }
    }
    assert.equal(got, wanted);
  }
  R.forEach((v, i) => check(work + 352 * n + i * 36, split, v));
  A.forEach((v, i) => check(work + 388 * n + i * 68, count, v));
  for (const b of buckets) if (b.size) full += b.size + Math.max(...b) - j;
  return { mixed, full };
}
const mins = [2, 32, 96, 240, 640];
const cases = [];
for (let l = 0; l < 5; ++l)
  for (let h = 0; h <= l; ++h) {
    const u = mins[h] - 1;
    const n = Math.max(u, mins[l] - u - 1);
    assert.equal(width(n + u + 1), l + 4);
    assert.equal(width(u + 1), h + 4);
    cases.push([n, u]);
  }
cases.push([16, 1], [16, 16], [24, 24], [64, 1], [1000, 1], [1000, 1000]);
console.log(
  "N U low high original_mixed original_full trial_mixed trial_full (modeled from actual bucket occupancy)",
);
for (const [n, u] of cases) {
  const f = fixture(n, u);
  const a = run(f, 0),
    b = run(f, 1);
  console.log(
    n,
    u,
    width(n + u + 1),
    width(u + 1),
    a.mixed,
    a.full,
    b.mixed,
    b.full,
  );
}
console.log(
  "PASS",
  cases.length,
  "datasets,",
  scalars,
  "scalar values per build. All 15 width pairs.",
);
