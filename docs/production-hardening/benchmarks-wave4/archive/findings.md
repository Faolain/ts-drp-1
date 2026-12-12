# Wave 5 archive scrollback

**A verified content read of 1,000 chat messages took 14.8 → 5.0 ms in headless Chromium 156** on an Apple M1 Max. This measures the warm synchronous `readArchiveSegmentContentOnly` operation, including descriptor and chunk verification, bounded inflation, canonical validation, reconstruction and all vertex digests. It excludes network, database, page cloning, rendering, signature checks and initial WASM compilation. There is no change to archive bytes or compression ratio.

| Operation | Baseline ms | Candidate ms | Paired speedup [Q1–Q3] | Faster pairs |
| --- | ---: | ---: | ---: | ---: |
| Chromium chat read | 14.80 | 5.00 | 2.93× [2.91–2.98] | 17/17 |
| Chromium varied read | 17.70 | 6.70 | 2.64× [2.61–2.66] | 17/17 |
| Chromium chat inflate alone | 0.525 | 0.242 | 2.21× [2.17–2.25] | 17/17 |
| Node 22.23.4 chat read, main thread CPU | 2.963 | 1.777 | 1.64× [1.57–1.91] | 17/17 |
| Node varied read, main thread CPU | 5.505 | 3.893 | 1.38× [1.31–1.49] | 17/17 |

Baseline and candidate columns are independent medians. Speedups are medians of paired ratios. Six warmup pairs preceded 17 alternating AB/BA pairs with two reads per side, or 12 inflates in Chromium. Concurrent CI caused noisy Node wall times, especially varied reads (12.05 → 8.76 ms, 10/17 wins, paired ratio IQR 0.40–4.82). The table uses thread CPU for Node and elapsed time for Chromium. All samples are in `results.txt`. The separate `core.patch` run without the WASM hash export only reached 14.85 → 13.30 ms for chat and 17.60 → 15.80 ms for varied reads in Chromium (`core.txt`).

## Why it works

- `packages/compaction/src/archive.ts:1835–1905` already verifies the descriptor and content hashes. In `packages/compaction/src/archive-columnar.ts:205,1811`, after native Node crypto, reuse the packer's existing domain-separated SHA-256 kernel from `wasm-accelerator/assembly/sha256.as:90` and `assembly/columnar-pack.as:549`. The new export adds 23 binary bytes (27,892 → 27,915). It copies one private preimage into bounded scratch and returns a hex string. Records over 8 KiB and hosts without WASM retain Noble. Each back-reference can depend on the previous digest, so no speculative parallel hashing.
- At `archive-columnar.ts:1785`, the caller discards the operation object after validation. Reuse the codec's complete `skipValue` traversal at `packages/canonical/src/internal/codec.ts:2623` (commit c126606d9) to validate already bounded slices. Decode normally for inexact or malformed inputs, observers and scoped decodes. This applies [late materialization](https://www.cs.umd.edu/~abadi/papers/abadiicde2007.pdf) to avoid transient values, while scanning all fields. A seven-group varint carries at most 49 bits, so timestamps need only minimality checks during skipping. Longer values use the same BigInt checks. See [Plaisance, Kurz & Lemire on VByte continuation bits](https://arxiv.org/abs/1503.07387). The implementation is scalar.
- At `archive-columnar.ts:1007,1740`, sum checked integer deltas and reject unsafe results. Any out-of-range integer sum rounds to at least 2^53 in magnitude. Write the two nonnegative zigzag integers directly into the final preimage. Doubling an exact integer is exact in binary.
- At `archive-columnar.ts:368,479`, use 512 literal and 32 distance entries for [RFC 1951 §3.2.6 fixed codes](https://datatracker.ietf.org/doc/html/rfc1951#section-3.2.6). Peek without consuming extra bytes, retain the original tail and dynamic paths, and use bounded bulk copies only for non-overlapping matches.

## Reproduction and scope

Run from a built checkout with pnpm dependencies, Git, Node and the repo's AssemblyScript compiler. Files can reside in any writable folder. The script stages both arms in a fresh temporary directory under the harness and regenerates the candidate WASM there. No tracked edits. The default browser is Playwright's local Chromium. Set `CHROMIUM_PATH` for an alternative headless shell.

```sh
sh docs/production-hardening/benchmarks-wave4/archive/run.sh "$PWD"
sh docs/production-hardening/benchmarks-wave4/archive/run.sh "$PWD" --browser
sh docs/production-hardening/benchmarks-wave4/archive/run.sh "$PWD" --browser --core
```

The benchmark used checkout `c126606d9`, TypeScript 5.8.2, Chromium 156.0.8078.4 and Node v22.23.4 arm64. Both patches apply to the original PR head `745a1660f` as well. The full `archive.patch` is a source patch. For integration regenerate `bulk-wasm-bytes.ts` with the included repo build script and review the new canonical/exact export. The [subsequent combined run](../combined/README.md) covered selected workspace tests. Full workspace, formal and freeze gates remain open.

The chat generator follows `tests/phase-7a-1m-cold-join-e2e-native.test.ts:1639–1669` at leaves 0, 500 and 999 with dummy detached signatures. The varied segment uses 16 Unicode authors, multiple dependencies, optional settlements, map/set/typed arrays, floating point and maximum safe sequences. Node compares full segment bytes and all reconstructed records to the original inputs, including isolated buffers and wrong-anchor reporting. Chromium compares 4,000 preimages and ordinals across arms and all digests against Node. Seed 0x57564535 gave zero mismatches across 10,000 canonical cases (1,502 exact objects), 4,000 bounded inflate cases (1,236 accepted) and 1,000 mutated archive bodies (287 accepted). The last two compare returned bytes or error name and message. A second run checked the WASM digest directly against the canonical domain hash at 267 lengths through 8,192 bytes, plus both fallback boundaries (see `node-recheck.txt`). Differential testing covers only the sampled inputs.
