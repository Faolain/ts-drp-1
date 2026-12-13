# Live order and exact admission

Prototype patches against the post-Wave 4 integration branch. File offsets below use `745a1660f`. A concurrent CI merge to `c126606d9` added six unrelated lines earlier in `packages/node/src/v3-live.ts`. The tested functions are unchanged. Both patches passed `git apply --check` together. These isolated checks preceded the [combined build and endurance runs](../combined/README.md).

Measure from a built workspace root with Node 22.23.4 or compatible. Set D to this directory.

```sh
D="$PWD/docs/production-hardening/benchmarks-wave4/engine"
CPU=1 TRIALS=5 node "$D/bench.mjs"
CPU=1 TRIALS=5 SKIP_CHECKS=1 MATERIALIZE=1 node "$D/bench.mjs"
CPU=1 TRIALS=5 BLUEPRINT=1 SMALL=1 node "$D/refold.mjs"
```

Medians of five alternating A/B pairs following warm-up on macOS arm64. Milliseconds of main-thread CPU via `process.threadCpuUsage()` because concurrent CI heavily perturbed wall times. Raw logs are `ranks-cpu.txt`, `fallback-cpu.txt` and `blueprint-cpu.txt`. Treat small changes as noise. The harness transpiles production functions from the checkout in memory, using the workspace's compiled canonical and compaction packages. It supplies an active plane without exercising network, admission provenance, persistence, real room staging or rendering. Inputs are deterministic synthetic DAGs. These are component results.

## Reuse an exact order on admission refold

[foldApplicationProjection, lines 33451–33484](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/packages/node/src/v3-live.ts#L33451-L33484) orders the admitted graph, [orders its projection](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/packages/node/src/v3-live.ts#L29635-L29663), then orders the same projection again. `refold.patch` keeps the first validation, antichain checks and byte/vertex capacity checks. Without control vertices, resolving already distinct and unrelated dependencies preserves the edge set. Dependency array order cannot affect the minimum-hash ready queue in [Kahn's algorithm](https://doi.org/10.1145/368996.369025). Apply sees only operation and author. With controls, reuse the already derived projected digests. No caching across calls. Three orderings become one or two respectively.

| 1,023 ops, 16 writers, merge every 64 | Current | Prototype | Ratio |
|---|---:|---:|---:|
| Ordinary merges | 19.84 | 10.50 | 1.89× |
| Control joins | 27.73 | 20.57 | 1.35× |

Real BlueprintStateMachine with the phase-4a application fixture and order-sensitive add_mul. Checks compare canonical state bytes and digest, including 64 valid graphs and 64 rejection cases for missing authors, limits, charges, missing dependencies, invalid controls, cycles and related dependencies. A separate logging reducer compares the exact operation and author sequence when BLUEPRINT is unset. This helps stale folds, concurrent non-tail admissions and settlement chains. The existing state-bound shortcut and incremental append path already bypass this work. Measure refold incidence before forecasting room-wide impact.

## Keep stable ranks for concurrent vertices

[extendApplicationProjectionOrder, lines 29707–29781](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/packages/node/src/v3-live.ts#L29707-L29781) rewrites a hash-map entry for every shifted successor. The 4,095-op, 64 independent writer trace shifts 2,571,117 existing entries. `blocks.patch` keeps direct numeric ranks until the first shift of 96 or more, then maintains stable handles to slots in leaves of up to 96 entries. Rank is leaf start plus slot offset. A leaf can be skipped when it lies before the last dependency's successor or its maximum digest is smaller than the incoming digest. Scan the eligible suffix of the first qualifying leaf and continue if necessary. This preserves the first-larger rule even in an order that is not globally hash-sorted. A split updates both halves, and later leaves need one offset increment each. Inspired by [Bille et al., Fast Dynamic Arrays, ESA 2017](https://drops.dagstuhl.de/entities/document/10.4230/LIPIcs.ESA.2017.16). This variant retains a flat digest array for fast materialization. Rank maintenance costs O(B + n/B) after promotion, B = 96, while native splice still moves O(n) references. The index adds O(n) slot objects and a one-time O(n) promotion.

| Admitted operations / independent chains | Current | Prototype | Ratio |
|---|---:|---:|---:|
| 4,095 / 64, read every operation | 89.83 | 24.39 | 3.68× |
| 4,095 / 64, read every 32 | 87.08 | 21.99 | 3.96× |
| 4,095 / 64, copy order on every late insert | 105.13 | 36.21 | 2.90× |
| 1,023 / 32, copy order on every late insert | 9.75 | 6.51 | 1.50× |
| 4,095 / 16, merge every 64 and copy on late inserts | 31.52 | 31.57 | 1.00× |
| 4,095 / 1, read every operation | 18.73 | 22.41 | 0.84× |

The timer includes CausalityIndex.append, the production memo extension and order tail read, rank of every inserted digest and one final order materialization. The fallback probe approximates [v3-room.ts's late-insertion path](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/packages/node/src/v3-room.ts#L5593-L5630) by materializing and copying the current order whenever a vertex lands before the prior last digest. The room's subsequent sort and replay are outside this measurement. A discarded block-only version without the flat array regressed on this pattern. The final version still measured slower on one chain. Gate adoption on wide shifts in real traces and measure retained heap and single-writer cost before integrating.

Differential checks covered 27,435 appended operations and 98,969 ranks, with 385 comparisons and 766 full projection evaluations, including controls, periodic merges, reverse hashes, independent chains and random append batches. The suite asserts identical insertion logs, detached order contents, every observed rank and no unexpected lineage fallback. Follow-up gates include the existing projection-order-delta and room-order-tail native tests, split and promotion invariants for the projection order model and real mixed-writer room replay. Figures are independent and cannot be multiplied.
