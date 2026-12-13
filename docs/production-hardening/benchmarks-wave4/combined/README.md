# Combined build and endurance control

**No demonstrated room-wide improvement.** The matched four-run trial averaged **58.010 s for the baseline and 59.525 s with the ten patches**. This is 2.61% longer with the candidate. The pooled median install wave moved in the other direction, 4,777 → 4,645 ms. There are just two whole runs per arm. The install waves belong to successive epochs within those runs, so treating them as independent trials would overstate confidence.

## What was included

The [driver](check.sh) applies three rich-text, two order and refold, one archive, one signature, two area-of-interest and one base editor patch. It adjusts the context around the shared WASM interface in the batch diff to preserve the new archive export. The resulting binary is 27,817 bytes. [Application checks](apply.txt) on both 745a1660f and c126606d9 passed. The temporary filename between archive and nearest in those logs is the adjusted signature diff. The checks also verified that the separate narrow editor diff applies to either unmodified tree.

The package build and rich-text editor typecheck succeeded in an isolated Linux export at c126606d9. In the [original log](combined.txt) all 69 tests in ten selected files passed, including the 50,000-op randomized rich-text differential. Vitest then exited with failure on the 70% global line threshold because coverage of the workspace by this selection was 23.21%. The [focused command](focused.sh) ran the same selection with coverage collection off and [passed with exit zero](focused.txt). The driver here uses the latter setting. No global threshold or workflow was edited. The tests in this selection differ from the PR author's Wave 4 validation set.

The alternative DOM reuse patch had its own typecheck and differential tests. It is excluded here, as are OPFS WAL, the sync planner, receipt window and alternative shard placement. The room workload exercises only the relevant subset of the bundle. It cannot validate DOM, typing, browser storage, or WAN latency.

## Matched room run

Two independently built trees from the same source archive, frozen lockfile and eight-vCPU Linux host. A separate Node process ran each leg of [the same workload](../r10/run.mjs) with `ORDER=a`, the original scheduler. Both arms ran 64 writers over eight OS processes on loopback, native SQLite room-database, five rollovers with restartEvery=2, two concurrent installs per writer shard. Timers wrap runR10Sharded and include worker startup. [Execution order](abba-order.txt) uses `baseline` for A and `.` for the patched tree B. Each record's `leg` field names the scheduler, so it is `a` in both builds.

| Order | Build | Wall s | Median install wave ms |
|---:|---|---:|---:|
| 1 | A | 56.772 | 4,770 |
| 2 | B | 58.614 | 4,494 |
| 3 | B | 60.435 | 5,262 |
| 4 | A | 59.247 | 4,783 |

[Results](abba.jsonl) · [stderr and epoch timing](abba.err) · [CPU](abba.cpu), 243 one-second samples, 0.0078% mean and 0.38% max steal. See the [scheduler trial](../r10/README.md) for how semantic hashes depend on the per-run anchor. Across all ten live trials the arrays of six world hashes matched, each with 384 moves admitted, 40 offline returns, 10 displaced operations recovered, zero digest mismatches and proof exhaustions, eight clean processes and no orphans. Peak ordinary proof size remained 1,073,641 bytes.

**Why repeat it.** Two [earlier combined runs](combined-r10.jsonl) of 55.821 and 53.147 s averaged 54.484 s, compared with 59.015 s for the original placement runs earlier in the session. That comparison grouped both changed runs later in time. The matched trial reversed the sign. Keep the [original log](combined-r10.err) and [CPU trace](combined.cpu) for audit. Combining those timing populations or attributing a difference to one patch is unwarranted. A follow-up should collect same-call refold counts, cumulative service time, queue wait and shift-size histograms before spending another endurance run on a single candidate.

## Reproduce

Use two disposable checkouts at c126606d9. Install frozen dependencies and build the baseline packages in each with Node 22.23.4 and pnpm 10.24.0. Set `D` to the absolute path to this evidence directory's parent, `A` to the original checkout and `B` to the other checkout. The driver modifies B. Use a fresh results directory name.

```sh
(cd "$B" && sh "$D/combined/check.sh" --disposable-checkout)
sh "$D/combined/room.sh" "$A" "$B" "$PWD/wave4-room-results"
```

[room.sh](room.sh) condenses the commands used on the box into one local runner. The measured copy of the workload was named `run5.mjs`. It has the same SHA-256, `0dcdeb9aff8ddf19228ee6e79f501fe5d72dfb0eb52f0da96a62370c18127157`, as the supplied `r10/run.mjs`. The offline [verifier](../verify.py) reads the preserved originals.
