# Two SV v2 experiments after Wave 4

Measured on Node 22.23.4, Darwin arm64. Source locations refer to `745a1660f`. The concurrently updated checkout reached `c126606d9` with identical tested SV, room adapter and direct-session sources. These are isolated prototypes. Neither result measures R10 epoch time, proof headroom, storage or signature verification.

## 1. Four outstanding receipts for small delta batches

**At 100 ms RTT the sender finished in 312 ms instead of 1,242 ms.** The room adapter waits for the peer's queue receipt before starting each batch in `packages/node/src/room-network.ts:2368–2392`. The transport already has a credit window of 32 frames and 256 KiB for realtime traffic in `packages/network/src/direct-message.ts:44–59`. It advances ordered receipts in `direct-sessions.ts:339–389,608–655`. Wave 4's test stub schedules a packet and immediately resolves its promise in `tests/w4-sharded-128w-256w-wan-chaos-native.test.ts:487–509`. Its loss test does not measure this wait.

The experiment sends groups of up to four consecutive small frames, retaining all four acknowledgments. It joins every launched send before advancing, releasing or handling an error. Twelve serial waits become three groups of four. [RFC 7440 §§4–6](https://www.rfc-editor.org/rfc/rfc7440.html#section-4) documents this latency tradeoff in another protocol.

| Imposed RTT | Current median | Four outstanding | Ratio |
|---|---:|---:|---:|
| 50 ms | 658.3 ms | 162.4 ms | 4.05× |
| 100 ms | 1,241.8 ms | 311.8 ms | 3.98× |
| 200 ms | 2,429.7 ms | 609.4 ms | 3.99× |

`wan.mjs` compiles the actual `NodeRoomNetworkAdapter` and `DirectMessageSessions` sources, changing only the sender loop in memory. Paired libp2p mock streams add half the RTT in each direction. Five alternating trials per side after warmup, timed from routing a prebuilt ask through final sender release. Wave 4's 32 writers × 8 slots with 0 and 3 held yield 192 missing 256-byte synthetic envelopes. The live limit is 16 per batch (`packages/node/src/v3-live.ts:36945–36949,37316–37320`). All 30 trials delivered 12 ordered batches, 192 identical envelopes, one release, and at most eight concurrent synthetic 1 ms receiver jobs. Separate mid-window abort and send-failure checks launched at most four sends and released exactly once after all calls settled. See `wan.jsonl`.

**Limits.** One pinned realtime stream on a reliable fixed-delay path, prebuilt diff, synthetic receiver work. No real dial, competing peers, packet loss or durable admission. Receipt covers peer queue admission only. Concurrent independent `safeDial` calls can reorder traffic. Integrate with one pinned ordered session, preserve serial legacy, mixed-class and large-frame behavior, charge exact encoded bytes against shared budgets and honor backpressure. The demo caps small groups using an 8 KiB per-batch estimate and 32 KiB group estimate. Exercise stalled storage, resets, retries, rollover and overflow repair before shipping. A failed window may deliver a partial set.

## 2. Reuse per-author ranks and digest contributions across peers

**Sixteen different queries over 256 authors × 4 slots cost 2.05 ms of sender CPU including construction, down from 32.56 ms.** `packages/node/src/internal/author-sequence-vector.ts:191–203,733–843` rebuilds sets and hashes each covered digest on every query. The adapter also requests a fresh local vector for progress detection at `packages/node/src/room-network.ts:2331–2341`.

`index.mjs` groups immutable accepted rows by author, ranks interval endpoints in sorted sequence arrays and stores the existing 8-byte per-digest contributions in a packed buffer. It materializes hashes only when needed. The first vector read after a change uses the existing gap builder. Repeated reads copy the mutable fingerprint. Related work includes [Meyer, Range-Based Set Reconciliation](https://arxiv.org/abs/2212.13567) and [Amparore, Range-Summarizable Order-Statistics Stores](https://arxiv.org/abs/2603.19820). The prototype keeps the existing wire protocol.

| Metadata operation | Current | Indexed | Ratio |
|---|---:|---:|---:|
| 32 × 8, 192 missing, first query | 200.25 µs | 212.75 µs | 0.94× |
| 32 × 8, 192 missing, warm | 228.00 µs | 31.04 µs | 7.34× |
| 128 × 4, 16 different requests including build | 16.08 ms | 0.99 ms | 16.28× |
| 256 × 4, 16 different requests including build | 32.56 ms | 2.05 ms | 15.86× |
| 256 × 4, 16 appends with diff and encoded read after each, including build | 63.99 ms | 3.94 ms | 16.26× |
| 256 × 4, warm varying requests | 2,091 µs | 9.11 µs | 229.62× |

Median main-thread CPU time across seven alternating blocks in `cpu.jsonl`. Varying peers each lack every 53rd row at a different offset. Cold results include the index. Warm measurements exclude index construction. An active CI workload produced noisy wall samples, retained separately in `results-packed.jsonl`. One 1,024-row, 256-author index added approximately 101–102 kB of JS heap plus an 8 KiB buffer above pre-existing rows in a repeated post-GC estimate (`churn-packed.jsonl`). A cold singleton can be slower.

**Why it matches.** The local count under high H is rank(H). Subtract rank(end) − rank(start) for each disjoint gap. Compare the remaining intersection size with H minus total gap lengths to detect a remote lead without iterating remote ranges. Missing rows lie exactly in those gaps or at/above H. Removing the already-hashed missing contributions from the accumulated XOR leaves precisely the shared subset, since each local digest is unique and every unmaterialized contribution belongs to a missing row. Duplicate digests, forks, invalid local slots, unknown authors and anchor mismatches take the original path. The original advisory fingerprint and exact fallback rules are unchanged. Warm diff costs O((authors + gaps) log(max rows per author + 1) + missing log(missing + 1)) plus framing. Out-of-order insertions can shift a whole author array.

**Evidence and scope.** Exact output matched the current source for 7,408 plans, including 1,107 fallbacks, 1,165 vector encodings and 19,340 delta batch encodings. Tests include every pair of subsets over six slots, seeded gaps, truncation, maximum safe sequences, changed fingerprints and equivocation. Another 128 checks after 1,024 shuffled appends exercise lazy hashing. No formal proof or live-plane integration. Only decode-validated remote vectors and owner-private immutable local entries qualify. Scope one index to a live registration, anchor, ACL and exact graph revision. Advance only on proven single appends. Invalidate on any replacement, rollback, quarantine or retirement. Keep the guards, readiness check, causal journal reads and release accounting at `packages/node/src/v3-live.ts:36901–36942,37224–37332`. Retain metadata placeholders only.

## Reproduce

Run from a built checkout with installed dependencies. Point D at this directory.

```sh
D="$PWD/docs/production-hardening/benchmarks-wave4/sync"
THREAD_CPU=1 node --experimental-strip-types "$D/check.mjs" "$PWD"
node --experimental-strip-types --expose-gc "$D/churn.mjs" "$PWD"
node --experimental-import-meta-resolve --experimental-strip-types "$D/wan.mjs" "$PWD" 5
```

The main artifacts are `index.mjs`, `check.mjs`, `churn.mjs`, `wan.mjs`, `cpu.jsonl`, `churn-packed.jsonl` and `wan.jsonl`. Earlier exploration is separate from these measurements.
