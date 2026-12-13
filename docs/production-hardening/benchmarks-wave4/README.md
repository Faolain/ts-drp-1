# Wave 4 performance investigation · PR #15

**[PR #18 implementation, production measurements and replay instructions](implementation/README.md)**

The results below describe the original experiments at `f0346269f`. The implementation uses a subset of the ideas with narrower guards. Use the linked report to assess the production changes.

## Original prototype findings

**Start with two independent rich-text changes.** Copying dense frozen arrays more efficiently reduced a random insert in a fragmented document from **48.85 to 11.42 µs**. Walking two sorted mark lists reduced ProseMirror step generation plus an insertion from **12.53 to 1.10 ms**. The first benefits YATA. The second benefits consumers of the ProseMirror adapter. The flagship browser editor has its own rendering code.

For that editor, the largest opportunity was avoiding a rebuild on a simple unformatted tail edit. Firefox took **162 → about 1 ms** on a 1,024-mark append/delete fixture. A more general reuse rule misplaced a remote caret, so keep the narrower rule experimental. The [replay and counterexample](editor/reuse/README.md) make the distinction testable.

**Room result.** The [matched eight-process trial](combined/README.md) took 58.01 s on the baseline and 59.52 s with the patches. That is a 2.61% increase over two runs per build. The local algorithm improvements do not establish higher room throughput or a higher single-room writer limit. Prioritize them by the workload they actually accelerate.

## Component measurements

The [Wave 4 comment](https://github.com/Faolain/ts-drp-1/pull/15#issuecomment-7570734813) defines the scenarios. Figures below compare the current implementation and a prototype in the same harness on Linux x64 with Node 22.23.4, Chromium 159 or Firefox 159 unless labeled Mac. They are medians of component timings. CPU measures the calling thread. [Independent Linux results](linux/README.md) describe the clocks, repeats and raw evidence. The individual notes include separate Apple arm64 runs and correctness arguments.

The [offline verifier](verify.py) reconstructs this table from the recorded results. Each speedup divides the baseline median by the prototype median before rounding. The Firefox figure is approximate because of timer granularity. These workloads exercise different paths and their ratios cannot be multiplied.

| Operation and fixture | Baseline | Prototype | Speedup |
|---|---:|---:|---:|
| YATA random insert, 1,449 runs | 48.85 µs | 11.42 µs | 4.28× |
| YATA random delete, 1,449 runs | 50.35 µs | 11.74 µs | 4.29× |
| Insert and ProseMirror steps, 1,024 spans | 12.53 ms | 1.10 ms | 11.39× |
| Firefox, unformatted tail append or delete, 1,024 marks | 162.00 ms | 1.00 ms | ≈162× |
| Chromium, 32 remote cursors, 1,024 marks | 3.90 ms | 0.60 ms | 6.50× |
| Sync planning, 16 requests including index build (CPU) | 53.80 ms | 4.00 ms | 13.45× |
| Chromium, verified content read, 1,000 chat records | 10.20 ms | 3.65 ms | 2.79× |
| DAG refold, 4,095 operations without control vertices (CPU) | 84.01 ms | 45.24 ms | 1.86× |
| Grid, select nearest 32 of 1,024 dense candidates | 259.67 µs | 28.77 µs | 9.03× |

## What to review first

| Priority and owner | Observed change | Why it may hold, and what to check |
|---|---|---|
| 1 · 14b [YATA copies](richtext/01-copy.patch) | Random inserts **48.85 → 11.42 µs**, deletes **50.35 → 11.74 µs**, 1,449 runs. Both won 9/9 pairs. | Two ordinary dense array copies. Same references in the same order. Still linear, sensitive to engine implementation. Measure the supported browser engines on live edits. |
| 2 · 14b [ProseMirror merge](richtext/03-adapter.patch) | **524,800 → 1,024** equality calls, same 1,025 ordered steps. **12.53 → 1.10 ms**, 9/9. | The mapped positions are monotone. Keep all ties, attr checks and scan fallback. [Proof, controls and scripts](richtext/README.md). |
| 3 · 14c [Editor overlay](editor/findings.md) | 32 cursors, 1,024 marks. Chromium **3.9 → 0.6 ms** and **49 → 1** layouts. Firefox **13 → 6 ms**. | Index text offsets, read geometry together, then write once. Check native input and composition on the demo. Consider the [tail fast path](editor/reuse/README.md) separately. |
| 4 · shared [Admission refold](engine/refold.patch) | 4,095 operations with joins every 64. CPU **84.01 → 45.24 ms** without controls, **108.83 → 82.92 ms** with controls. | Use a validated order within a single call. Three traversals become one or two. [Exact fold and refusal checks](engine/README.md). Count non-tail refolds first. |
| 5 · 14e [Archive reader](archive/findings.md) | Verified 1,000-message Chromium content read **10.20 → 3.65 ms**. Mixed records **12.20 → 5.05 ms**. 17/17 faster pairs for each. | Delay materialization, reuse the packer's SHA-256 implementation and simplify inflation. Check the canonical export and regenerate WASM. Network, signatures and rendering were outside the timer. |
| 6 · Grid [Exact area of interest](aoi/README.md) | Select 32 of 128 and encode **20.91 → 10.83 µs**. Dense random 1,024, selection alone **259.67 → 28.77 µs**. | Merge sorted deltas first. For large scenes use bounded selection and the exact modular correction below. Profile actual population distributions. |

## Larger bets with a clear stop condition

* **14d, shared sync metadata.** [Per-author ranks and packed digest contributions](sync/README.md) cut CPU for 16 different requests across 256 authors × 4 rows, including index construction, from 53.80 to 4.00 ms on Linux and 32.56 to 2.05 ms on Mac. The 7,408 exact plan comparisons include 1,107 fallbacks. A cold single query was about 6% slower on Mac in the 32 × 8 partial fixture. Budget about 102 kB of additional JS heap plus 8 KiB in a buffer per 1,024-row index. Promote only after demonstrated reuse. Invalidate on rollback, registration, ACL, anchor or graph replacement.
* **14d, receipt latency.** [Four outstanding batches](sync/README.md) cut the sender interval from 1,242 to 312 ms at 100 ms imposed RTT on Mac. Twelve serialized receipts become three groups. Actual transport code ran over paired mock streams. This lacks fresh dials, loss and durable admission. Require an ordered session, exact shared byte credits, cancellation and receiver backpressure before a live trial.
* **14e, verifier.** [Adaptive windows](batch/README.md) reduced 1,000-signature verification from 10.68 to 9.04 ms for one author and 23.56 to 20.98 ms for 1,000. The [kernel](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/packages/compaction/src/wasm-accelerator/assembly/ed25519-batch.as#L987-L1079) implements signed Pippenger despite the PR's Bos–Coster label. Scalar reconstruction and valid workloads passed. Preserve the fallback and require specialist review and the full equivalence gates.
* **14a, strict storage.** [Exclusive WAL](storage/README.md) kept FULL and 90 commits while reducing browser flush calls 360 → 96 and write bytes 6,101,088 → 4,467,528. All 24 Linux worker reopens matched. Chromium p95 worsened in a Mac trial. Keep PERSIST as default pending recovery, checkpoint tail, migration and six real browser gates. A reopen cannot establish power-loss behavior.

## Cases where bigger numbers mislead

* The [projection cache](richtext/02-projection.patch) improved 512-mark interior edits plus resolution from 207.21 to 31.12 µs. At an endpoint, time increased from 231.39 to 244.65 µs. Measure hit rate and retained history before enabling it.
* [Blocked ranks](engine/README.md) reduced a 64-chain trace with frequent materialization from 63.29 to 28.85 ms CPU. One chain cost 20% more on Mac, and frequent joins erased the gain. The remaining flat splice is linear.
* [Balancing the seven writer shards](r10/README.md) achieved the best possible worst-case return cohort, 8 → 2. Mean wall time changed only 0.34%. Skip this as a speed optimization.
* The Wave 4 128/256-writer tests used two/four 64-writer zones. [Decision 572](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/docs/realtime-latency/README.md#L534) records a single-room proof-budget constraint. The cited excess is 3,176 bytes for one projection. Log all charged summands by transition before claiming a smaller encoding raises capacity. Keep the proof cap fixed.

## Research that changed the designs

1. [Meyer on range reconciliation](https://arxiv.org/abs/2212.13567) and [Amparore on order statistics and range summaries](https://arxiv.org/abs/2603.19820) motivated a local data structure for the existing SV v2 messages. Count shared slots by rank, then remove missing contributions from the existing XOR. No new probabilistic equality rule is needed. [RFC 7440 §4](https://www.rfc-editor.org/rfc/rfc7440.html#section-4) motivated the independent transport-window experiment.
2. [Shewchuk's work on robust predicates](https://www.cs.cmu.edu/~quake/robust.html) motivated carrying just enough exact information to decide distance order. Here two signed-coordinate squares and their sum round by at most 4,096 in total. Their low 16 bits uniquely recover that error because 65,536 exceeds twice the bound. [Derivation and experiments](aoi/README.md) include a million BigInt comparisons and 10,000 output and packet checks. The residual construction is specific to this coordinate domain.
3. [Graefe on merge processing](https://people.eecs.berkeley.edu/~prabal/teaching/resources/eecs582/graefe93queryeval.pdf), [Bille et al. on dynamic arrays](https://drops.dagstuhl.de/entities/document/10.4230/LIPIcs.ESA.2017.16) and [Abadi et al. on late materialization](https://www.cs.umd.edu/~abadi/papers/abadiicde2007.pdf) informed the mark cursor, rank blocks and archive traversal. Their published performance figures are separate from the measurements here.
4. **Next unmeasured experiment.** [Gentle and Kleppmann's Eg-walker, §3.4](https://arxiv.org/html/2409.14252v1) suggests a rank tree with visible-length aggregates. Try an owner-private balanced tree of YATA runs during replay, with an id-to-leaf index and subtree UTF-16 lengths. Keep the wire and canonical array at snapshot boundaries. If callers require a full frozen array after every edit, materialization still costs O(runs). Compare 1,449 and 10,000 runs including splits, branches, endpoint edits, displaced rebases, retained heap and serialization. Reject on the first state, span or step mismatch. The paper does not establish the repo's Peritext or epoch semantics.

## Scope and reproduction

Seven parallel Astra investigations at xhigh effort covered all five Wave 4 tracks and shared paths. The [source inventory](survey/README.md) covers 3,113 tracked files and 1,141,660 lines of JS, TS and AssemblyScript across the repository, excluding historical logs and .d.ts declarations. Static inspection was broad. Dynamic trials focused on Wave 4 and the directly related engine, archive and Grid paths.

Source links point to PR #15 or the original Wave 4 implementation. The recorded PR head was `745a1660feee67d058c7d0ea88617ff117976497`. The independent Linux tests and combined build used `c126606d9cb00406d42c5c4dbff29b8c5cdcbf1c` from the concurrent CI branch. The [ten patches apply to both](combined/apply.txt). The [combined run](combined/README.md) built the packages, typechecked the editor and passed **69 tests across 10 selected suites**. The first invocation exited nonzero because the selection covered 23.21% of workspace lines against a global 70% minimum. The focused rerun exited zero with coverage collection disabled. No CI configuration changed. Formal models, full CI, freeze checks, network chaos and the complete browser acceptance matrix were outside this investigation.

The CI branch revision may be unavailable in a clone of PR #15. The stored evidence and Python verifier are self-contained. For a fresh run without that revision, use the PR baseline above and label the new results with that SHA. A [second survey](survey/README.md) counted 3,095 files and 1,138,808 lines on that baseline. The recorded timings remain tied to their original source revisions.

From the repository root, use Python 3.9 or newer to check SHA-256 hashes, relative links, the component table, differential checks and the ten room trials.

```sh
python3 docs/production-hardening/benchmarks-wave4/verify.py
```

The stored console output uses neutral host and temporary directory names. Timing values, benchmark inputs and prototype diffs are preserved.

For fresh measurements, start with the [Linux replay](linux/README.md) on an unmodified, built checkout. The [combined instructions](combined/README.md) require a separate disposable checkout. The per-track notes describe each original isolated run. The results above and the combined logs document the later integration tests. For historical reproduction, run these patch drivers from the original documentation commit `f0346269f` against the unmodified source revisions specified in each report. The subsequent commits on PR #18 include runtime changes and separate replay instructions.
