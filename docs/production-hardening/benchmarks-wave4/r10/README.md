# A balanced restart schedule did not improve R10

**Reject this change as a speedup.** Using cyclic placement gave an optimal bound on the busiest shard's returning writers, but changed mean time by only 0.34% in an ABBA run. Timing spread was larger. This is a real case where proving a better bound on the work distribution did not prove a faster system.

The Wave 4 [coordinator](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/scripts/production-hardening/r10-sharded-runtime.mjs#L2030-L2058) rotates eight adjacent offline writers (the first two displaced) around 63 non-creators. Its [default partition](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/scripts/production-hardening/r10-sharded-runtime.mjs#L255-L273) assigns nine adjacent indices per process with seven shards, so the same shard sometimes receives all eight. Assign writer i to (i−1) mod s when s divides 63. Since the stride wraps exactly, every cyclic interval of length k has at most ceil(k/s) entries per shard. The pigeonhole bound shows this is optimal. All 63 possible starts were checked (8 is coprime to 63). The maximum fell from 8 to 2 for seven shards and from 8 to 3 for three. The displaced pair always split. Population, storage and restart order within a writer did not change.

## Live check

Node 22.23.4 on 8 AMD EPYC vCPUs, revision c126606d9. Each leg ran a genuine single 64-writer room with eight OS processes on loopback TCP, native SQLite room-database, two install workers per shard, five rollovers, restartEvery=2. A uses the original contiguous partition. B changes only the placement formula. No candidate source optimizations were present. The raw [JSONL](r10-5.jsonl) contains the executed options, every install wave, child summaries and per-epoch world hashes. [Logs](r10-5.err) include expected refusals, SQLite warnings and timing breakdowns. [mpstat](r10-5.cpu) recorded 237 one-second samples, mean steal 0.0054%, max 0.25%.

| Leg | Wall s | Median install wave ms |
|---|---:|---:|
| A1 | 58.776 | 4,276 |
| B1 | 57.994 | 4,632 |
| B2 | 59.634 | 4,610 |
| A2 | 59.254 | 4,761 |

Mean wall 59.015 → 58.814 s. Pooled median of ten install waves per variant 4,686 → 4,621 ms. Each leg admitted 384 moves, reopened 40 writers, recovered 10 displaced operations, reported zero digest mismatches, proof exhaustions and orphan processes, and peaked at 1,073,641 ordinary proof bytes. All four arrays of six world digests matched exactly. Cross-run semantic digests differed. They [also include the per-run anchor](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/scripts/production-hardening/phase-6c-r-64writer-endurance.mjs#L146-L155), so only compare them to their own report as the unmodified evaluator does.

The [snapshot queue](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/scripts/production-hardening/r10-sharded-runtime.mjs#L1323-L1352) serializes entire installs per process. The service also [reserves per-scope peer keys](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/packages/node/src/snapshot-transfer.ts#L585-L597). These waits deserve separate queue-time and service-time instrumentation. Do not remove the reservation or claim the queue explains the whole wave.

The 128/256-writer Wave 4 runs used two/four 64-writer zones. [Decision 572](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/docs/realtime-latency/README.md#L534) documents the single-room limit. The cited 1,313,896 bytes exceed 1,310,720 by 3,176. One projected deficit is not an upper bound across epochs. The [actual projectedI sum](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/packages/node/src/internal/creator-closed-rollback-data.ts#L22479-L22494) includes observations, future charges and retained materials. A smaller standalone ACL or snapshot does not prove that migrating the charged owners fits the whole book. A credible next test is to record each summand by transition and validate the migrated representation on a single live room while keeping the existing caps.

## Reproduction

From a built checkout, `node --import tsx docs/production-hardening/benchmarks-wave4/r10/run.mjs` checks placement alone. Add `--live` for the ABBA run, preferably in a disposable checkout. The runner creates two temporary sibling scripts so workers resolve the same repository root, then removes them on normal exit. A preliminary four-transition baseline was excluded because the runner drops the first four samples before computing a slope and needs at least two remaining. Five transitions are the smallest viable sample for this implementation.
