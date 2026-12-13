# Wave 4 implementation on PR #18

PR #18 contains seven implementation commits on top of the [original investigation](../README.md). It can be reviewed and merged as one stacked PR. No follow-up is required to enable any of these paths.

The 64-writer workload finished **10.6% sooner on average** across four trials per build. The baseline itself varied substantially between rounds. This is a small, single-host result. It gives no estimate of general room throughput, capacity or individual patch contributions.

## Matched room measurements

A is PR #15 at `745a1660f` plus the original documentation (`f0346269f`). B uses the implementation through `96eb43860`. The first round preceded the final small-selection and sparse-array guards in Grid, which this workload does not call. The second used the final Grid code. A subsequent documentation change adds JSDoc only to the sync source.

| Order | Baseline mean | Implementation mean | Wall time change |
|---|---:|---:|---:|
| ABBA | 69.89 s | 59.72 s | -14.6% |
| BAAB | 57.51 s | 54.16 s | -5.8% |
| Both | 63.70 s | 56.94 s | -10.6% |

The [eight records](rooms.jsonl) are chronological. Each trial ran 64 writers across eight processes, five transitions, seven writer shards, two concurrent installs per shard and native SQLite on loopback. Both builds used Node 22.23.4 on the same eight-vCPU AMD EPYC Linux host. The original scheduler is `leg=a` throughout. Round two swaps the input checkouts. The added `order`, `slot` and `build` fields identify the actual implementation independently of the scheduler. The sharded suite ran between the rounds.

Each trial admitted 384 moves, returned 40 offline writers across epochs, recovered 10 displaced operations and restarted the creator three times. All six world hashes matched across every trial. The run-specific anchor changes the semantic digest. All processes exited cleanly with zero digest mismatches and proof exhaustions. Peak ordinary and maintenance proofs stayed at 1,073,641 and 1,245,696 bytes respectively.

The [earlier ten-patch prototype](../combined/README.md) took 59.52 s against 58.01 s on a different build and run. That evidence and the [original PR comment](https://github.com/Faolain/ts-drp-1/pull/18#issuecomment-7643419748) are preserved. The two experiments used different patch sets and baselines. Pooling their timings would obscure that distinction.

## What changed

Medians below refer to individual fixtures. CPU times measure the calling thread on Apple arm64. Browser timings and Grid selection are elapsed times on Linux x64. Ratios from different components cannot be multiplied.

| Commit and path | Mechanism | Baseline → implementation | Limits |
|---|---|---|---|
| `cfb282b44` YATA and ProseMirror | Copy dense frozen runs and advance a cursor through sorted mark starts. Unsorted input keeps the general matcher. | 1,024 marks, 524,800 → 1,024 equality checks for the same 1,025 steps. Insert plus steps took 17.13 → 1.15 ms CPU. Fragmented random insert took 63.78 → 17.21 µs. | 6,170 transitions matched. Interior edits including mark resolution took 249 → 262 µs. No retained projection cache. |
| `02e70a0e0` editor | Sweep marks, index text offsets, measure ranges together, replace the overlay once and reuse a clean, unformatted final text node for simple tail edits. | [Chromium](bench-chromium.json) 32 peers at 1,024 marks, 49 → 1 layout passes and 3.20 → 0.50 ms. Tail append/delete with layout took 9.93 → 0.73 ms. [Firefox](bench-firefox.json) tail edits took 149 → under 1 ms. | Coarse Firefox timer. Dirty DOM, composition and edits touching formatting take the guarded path. Native OS IME and undo need manual coverage. |
| `f37905624` Grid | Carry the exact distance residual from low product bits. Use a bounded max-heap if there are more than twice as many inputs as requested, otherwise sort directly. Merge sender deltas by id. | [Nearest 32 of 1,024](grid-final.json), 280.53 → 39.64 µs. Select and encode 128 inputs, 25.60 → 13.63 µs. | 1,000,000 distances compared with BigInt and 10,000 output/packet checks. All inputs still undergo validation. |
| `ae2141e66` browser storage | Share staging facts inside one transaction. Join closure reads while retaining checks for absent blobs and ownership. | Four 4 KiB blobs, 55 → 31 single-row SQLite reads across stage and swap. | Same two commits and PERSIST/FULL durability. [Both browsers](opfs.jsonl) completed 90 commits, 360 flushes and three successful worker reopens each. This measures fewer calls. Crash recovery and latency gains remain unproven. |
| `a04a56aec` archive | Validate canonical objects with a field scan, keep full decoding for ambiguous inputs and speed up bounded inflation and hashing. | [Chromium content reads](archive.jsonl) for 1,000 records, 11.65 → 5.30 ms chat and 11.70 → 5.40 ms varied. Both improved in 17/17 pairs. | Differential checks covered 10,000 canonical inputs, 4,000 compressed fixtures, 1,000 segment mutations and 267 hash lengths plus fallback boundaries. |
| `a04a56aec` Ed25519 | Choose signed Pippenger window widths by workload in the same WASM module. Keep strict checks and fallback. | 16 signatures from one author, 1.49 → 0.54 ms CPU. 1,000 from one author, 15.17 → 13.64 ms. | Wall time for the latter rose 25.97 → 29.41 ms under Mac contention. [Linux rebuild and independent checks](batch.txt) cover 21,366 signatures and 8,688 scalars per build over 15 width pairs. Ignore sub-tick Linux CPU ratios. Independent arithmetic review remains valuable. |
| `827281b1c` projection order | Promote to blocks of 96 only on a wide shift. Reuse the validated order within the same fold call. | [4,095 operations on 64 chains](ranks.txt), 98.94 → 30.76 ms CPU. One chain, 23.34 → 23.15 ms. [Refold](refold.txt) at 1,023 operations without control vertices, 14.42 → 4.37 ms. | Joins every 64 operations took 24.83 → 26.45 ms. Array splices and snapshots remain linear. 98,969 rank checks, 64 accepted folds and 64 rejected folds matched. |
| `96eb43860` sync | Cache local digest contributions and one frozen summary on the second eligible read. Invalidate on graph, ACL, quarantine or anchor changes. | [16 queries over 256 authors × 4](sync.jsonl), 30.78 → 8.27 ms CPU. [Replay including mock registration setup](sync-replay.jsonl), 36.64 → 10.12 ms. | 8–4,096 rows, up to 32 KiB of packed bytes plus a map and summary. Cold empty 32 × 8 request rose 99.56 → 114.25 µs in the first run. Both runs matched 7,408 plans, 1,165 vectors and 19,340 batches. Excludes journal and network costs. |

The YATA, SQLite call-count and Apple signature figures are implementation-run summaries. The linked files contain separate raw runs where available. The [research notes](../README.md) explain the prior algorithms and link to the papers. The existing browser editor exercises its own rendering path independently of the ProseMirror adapter.

## Scope and validation

* [26 integration suites](integrated.txt) passed all 167 tests on Linux. The earlier Mac run passed 167. A busy Mac rerun missed two rich-text timing limits. On the isolated retry all seven rich-text tests passed and Vitest timed out reporting a worker update. No thresholds or CI settings were changed.
* The [WAN and multi-zone suite](wan.txt) passed all eight tests. The 128- and 256-writer runs used two and four 64-writer zones, respectively, with zero mismatches and orphans. The single-room proof limit is unchanged.
* All six editor tests passed on Chromium 159 and Firefox 159. Each paired replay matched 2,500 mark segmentations, 36 DOM traces and 640 edit frames. Wider reuse exhibited a [Firefox caret counterexample](../editor/reuse/README.md).
* [PR-tier](quint-pr.txt) and [nightly-tier](quint-nightly.txt) checks passed 65/65 each for the selected models. Projection order gained new checks. The models cover protocol invariants and selected mutants. They do not prove the WASM arithmetic, browser behavior or all implementation details.
* The two governance suites passed 122/122 against an isolated Git snapshot of the protected files with the two historical blobs required by the numeric checker. None of the production changes touch a pinned file. The full CI matrix is separate.

## Deliberately left out

* Retaining resolved projections used 10.61 MiB versus 0.25 MiB over 513 retained states. Boundary formatting was slower in the prototype.
* The full per-author rank planner and parallel receipts remain [experiments](../sync/README.md). Multiple outstanding sends need one ordered session, shared byte accounting and recovery tests. Production keeps the existing planner, batch framing and serial acknowledgments.
* [WAL](../storage/README.md) still needs crash and tail-latency evidence. The [placement experiment](../r10/README.md) and a rank tree for YATA replay remain research topics. No wire format, quota, proof budget or CI policy changed.

## Reproduce

Run the offline verifier with Python 3.9+ from the repository root. It checks the stored records, hashes, links and both room comparisons.

```sh
python3 docs/production-hardening/benchmarks-wave4/verify.py
```

Use a built PR checkout with Node 22.23.4, frozen dependencies and the Playwright browsers installed. These commands compare the production paths with source extracted from the original documentation commit. The sync harness compares the same planner with and without the memo.

```sh
D=docs/production-hardening/benchmarks-wave4
export DRP_WAVE4_BASELINE="$(mktemp -d)"
git archive f0346269f -- packages/ephemeral/src packages/compaction/src packages/canonical/src \
  packages/node/src/v3-live.ts examples/richtext-editor/src | tar -xf - -C "$DRP_WAVE4_BASELINE"
node "$D/aoi/bench.mjs"
node "$D/archive/bench.mjs" . --browser
BROWSER=chromium node "$D/editor/reuse/bench.cjs"
BROWSER=firefox node "$D/editor/reuse/bench.cjs"
CH_BIN="$(node -p "require('@playwright/test').chromium.executablePath()")" \
  FF_BIN="$(node -p "require('@playwright/test').firefox.executablePath()")" \
  ORDER=a node "$D/storage/probe.mjs" 240 30 4096
CPU=1 node --import tsx "$D/engine/bench.mjs"
CPU=1 SMALL=1 node --import tsx "$D/engine/refold.mjs"
THREAD_CPU=1 node --import tsx "$D/sync/check.mjs" . both live
ROUNDS=7 CASES=16/1,1000/1,1000/1000 sh "$D/batch/run.sh" .
pnpm exec vitest run --coverage.enabled=false --minWorkers=1 --maxWorkers=2 $(awk '/^ ✓ / {print $2}' "$D/implementation/integrated.txt")
pnpm exec vitest run --coverage.enabled=false tests/w4-sharded-128w-256w-wan-chaos-native.test.ts
for browser in chromium firefox; do
  pnpm exec playwright test examples/richtext-editor/e2e/richtext-editor-surface.spec.ts --browser="$browser" --workers=1
done
```

For the room comparison use two separate full checkouts with packages built in each. Set `BASE` to the checkout at `f0346269f` and `PR` to the implementation checkout. Use fresh output directories. The script records its first argument as `baseline` and its second as `.`, including in the reversed round.

```sh
sh "$D/combined/room.sh" "$BASE" "$PR" "$PWD/room-ABBA"
sh "$D/combined/room.sh" "$PR" "$BASE" "$PWD/room-BAAB"
```
