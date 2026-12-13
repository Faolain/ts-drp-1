# Phase 6c — Enforceable Memory Gates

## Overview & purpose

Phase 6c replaces advisory RSS trend reports with enforceable retained-memory hard gates paired with exact operation accounting and independent semantic-digest verification. It combines the deterministic durable structure censuses from Phase 6b with fresh-process `--expose-gc` post-GC heap and `ownedBytes` (`heapUsed + arrayBuffers`) slope and ceiling checks, durable replay pagination for creator close, and fail-closed CI memory-trend alerting.

## The reason

Prior memory checks reported process `maxRSS` on small legacy workloads with `fail-on-alert: false`, which could neither isolate JS/typed-array retention growth nor verify that admitted work actually converged. Relying on a single end-of-process measurement also hides per-epoch heap leaks behind GC timing or misses off-heap `Uint8Array` growth.

Phase 6c therefore gates memory on three coupled requirements:

1. **Exact workload and digest oracle:** Memory numbers are valid only when the exact admitted operation count is applied and an independent digest matches the resulting application state.
2. **In-flight post-GC slope plus absolute ceiling:** A fresh Node process (`--expose-gc`) samples `process.memoryUsage()` after each object-epoch/window replacement (with explicit GC + event-loop turns) and enforces an absolute `512,000,000 B` ceiling on both `heapUsed` and `ownedBytes = heapUsed + arrayBuffers` plus an ordinary least-squares slope ceiling (`<= 165,161 B/epoch` for acceptance runs of `>= 64` epochs, and `<= 2 MiB/epoch` for short `< 64`-epoch CI windows).
3. **Separate trend backstop:** `.github/workflows/benchmark-memory.yml` enforces `fail-on-alert: true` as a complementary trend backstop, never as a substitute for the hard native heap gate.

## Principles & invariants

- **Paginated creator durable replay:** Creator close pages durable live-journal reads against a single readiness snapshot in chunks no larger than the 128-row public page limit, preventing `rowCount > 128` closes from overflowing the journal contract.
- **Both `heapUsed` and `ownedBytes` are bounded:** Tracking `heapUsed + arrayBuffers` alongside `heapUsed` ensures retained `Uint8Array`/`Buffer` allocations cannot escape the JS-heap budget. A negative slope never excuses an absolute-ceiling breach.
- **No product test hooks:** Memory gates consume built package exports and existing test-only fixtures in a fresh child process without adding production inspection APIs, dependencies, or relaxed limits.
- **Distinct-room vs. repeated same-room evidence stay labeled separately:** The original 64-object million-operation gate (`15,625` ops × `64` distinct object-epochs with a 20-room rolling window) proves per-handoff reclamation across distinct rooms; continuous repeated same-room 64-writer endurance is proved separately by the R10 runners (`scripts/production-hardening/phase-6c-r-64writer-endurance.mjs` and `scripts/production-hardening/r10-sharded-runtime.mjs`), which enforce the same `512,000,000 B` absolute ceiling alongside the `165,161 B/epoch` acceptance slope cap for `>= 64`-epoch runs (and `2 MiB/epoch` for short `< 64`-epoch CI windows, matching `scripts/production-hardening/phase-6c-memory-gate.mjs`).

## Pointers into the code

- Memory gate runner & R10 64-writer endurance runners:
  - [scripts/production-hardening/phase-6c-memory-gate.mjs](../../../scripts/production-hardening/phase-6c-memory-gate.mjs)
  - [scripts/production-hardening/phase-6c-r-64writer-endurance.mjs](../../../scripts/production-hardening/phase-6c-r-64writer-endurance.mjs)
  - [scripts/production-hardening/r10-sharded-runtime.mjs](../../../scripts/production-hardening/r10-sharded-runtime.mjs)
- Tests pinning pagination, retained-heap gate, forensics, CI backstop, and 64-writer endurance:
  - [tests/phase-6c-creator-replay-pagination-red.test.ts](../../../tests/phase-6c-creator-replay-pagination-red.test.ts)
  - [tests/phase-6c-retained-heap-red.test.ts](../../../tests/phase-6c-retained-heap-red.test.ts)
  - [tests/phase-6c-retained-heap-forensics-red.test.ts](../../../tests/phase-6c-retained-heap-forensics-red.test.ts)
  - [tests/phase-6c-memory-gate-ci.test.ts](../../../tests/phase-6c-memory-gate-ci.test.ts)
  - [tests/phase-6c-r-64writer-endurance-native.test.ts](../../../tests/phase-6c-r-64writer-endurance-native.test.ts)
  - [tests/phase-6c-r-64writer-sharded-native.test.ts](../../../tests/phase-6c-r-64writer-sharded-native.test.ts)
- Fail-closed CI memory-trend workflow: [.github/workflows/benchmark-memory.yml](../../../.github/workflows/benchmark-memory.yml) (`fail-on-alert: true`).

## Dead ends & divergences

- **Unpaginated creator close replay:** Running the 15,625-operation (977-batch) workload exposed a real product defect where creator durable replay requested 979 rows in a single page against the 128-row journal contract. Paginating replay across the readiness snapshot fixed that defect before the full run.
- **Unrealistic initial watchdog bounds:** Early 5-minute preflight and 45-minute full watchdogs did not reflect the genuine CPU cost of 1,000,000 authenticated operations; profiling (`stable-phase-mixed-owners`, ~46.6% canonical) ruled out a single pathological leak and established realistic watchdogs with parent-owned write-once forensics journals.
- **Single-process 64-writer heap pollution:** Running 64 peer instances (1 creator + 63 writers) of one room in a single process mixed creator memory with 63 writer heaps; the 8-process sharded R10 runner (`r10-sharded-runtime.mjs`, [docs/realtime-latency/README.md](../../../docs/realtime-latency/README.md) rows 371–375) subsequently isolated the creator process over real loopback TCP sockets and verified 100 continuous epochs at `+32,691 B/epoch` slope (`5.05×` below the `165,161 B/epoch` cap).
