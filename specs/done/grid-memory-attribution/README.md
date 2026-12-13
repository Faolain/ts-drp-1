# Grid Memory Attribution

## Overview & purpose

This historical investigation attributed retained-memory growth in the fake-IndexedDB multi-transition Grid diagnostic workload, separating test-framework retention, in-process fake-IndexedDB database accumulation, and V8 compiled-code/metadata overhead. Its findings eliminated a Vitest async-matcher retention bug in the diagnostic harness and established that persisted database subgraphs—not a runtime JavaScript leak—drove the remaining fake-IndexedDB growth, handing off whole-storage retention characterization to [specs/done/grid-memory-production/README.md](../grid-memory-production/README.md) and bounded lifecycle implementation to [specs/bounded-storage-lifecycle/README.md](../../bounded-storage-lifecycle/README.md).

## The reason

In Node fake-IndexedDB runs, every durable database row lives on the V8 JS heap alongside live runtime objects and test-runner state. Without strict root-path attribution and separate storage censuses, accumulated durable rows and test-harness closures look identical to a runtime memory leak. Splitting scalar assertions, readonly storage censuses, startup-promise joining, and offline MemLab heap-graph inspection prevented chasing phantom runtime leaks and isolated the real persistence owners.

## Principles & invariants

- **Scalar assertions for expected rejections:** Expected rejection tests capture scalar error results rather than passing rejected promises or Error instances into Vitest async matchers, whose test-end callback registry otherwise retains lazy stacks and room closures across transitions.
- **No overlapping memory arithmetic:** Logical payload bytes, V8 `heapUsed`, `external`/`arrayBuffers`, and OS `rss` measure distinct layers; tooling never sums overlapping categories or subtracts serialized payload bytes from JS heap totals.
- **Readonly, zero-retention census instrumentation:** Storage censuses read existing rows through readonly cursors, close their connections, and release frames before GC without maintaining strong historical registries.
- **Explicit startup-recovery barrier:** Returning a room handle is not a startup-recovery completion signal; profiling joins room-owned startup promises before sampling rather than issuing synthetic work to force quiescence.
- **Node 22 V8 heap-snapshot completion:** Because Node 22's V8 heap-snapshot readable emits `end` without `close`, snapshot capture waits on the destination stream's `finish` event followed by `fsync` and descriptor closure instead of `stream/promises` `pipeline`.

## Pointers into the code

- Profiler, storage census & source custody fixtures:
  - [tests/fixtures/grid-memory-profiler.ts](../../../tests/fixtures/grid-memory-profiler.ts)
  - [tests/fixtures/grid-memory-storage-census.ts](../../../tests/fixtures/grid-memory-storage-census.ts)
  - [tests/fixtures/grid-memory-custody.mjs](../../../tests/fixtures/grid-memory-custody.mjs)
- Pinning tests:
  - [tests/grid-memory-async-assertion-retention.test.ts](../../../tests/grid-memory-async-assertion-retention.test.ts)
  - [tests/grid-memory-attribution-contract.test.ts](../../../tests/grid-memory-attribution-contract.test.ts)
  - [tests/grid-memory-custody.test.ts](../../../tests/grid-memory-custody.test.ts)
  - [tests/grid-memory-runtime-owners.test.ts](../../../tests/grid-memory-runtime-owners.test.ts)
  - [tests/grid-memory-storage-lineage.test.ts](../../../tests/grid-memory-storage-lineage.test.ts)
  - [tests/grid-memory-startup-barrier.test.ts](../../../tests/grid-memory-startup-barrier.test.ts)
  - [tests/grid-memory-snapshot-errors.test.ts](../../../tests/grid-memory-snapshot-errors.test.ts)
  - [tests/grid-memory-growth-horizon.test.ts](../../../tests/grid-memory-growth-horizon.test.ts)

## Dead ends & divergences

- **Fake-IndexedDB heap attribution cannot establish production storage bounds:** Once Vitest's async-matcher retention was fixed, persisted fake-IndexedDB rows explained most remaining heap growth. That proved the bottleneck was unretired durable history rather than a JS closure leak, motivating real-browser native IndexedDB characterization ([specs/done/grid-memory-production/lifecycle-audit.md](../grid-memory-production/lifecycle-audit.md)).
- **Sampling profiler IDs vs. exact heap snapshots:** V8 allocation sampling IDs cannot be joined to heap-snapshot object IDs and cannot be subtracted across separate captures; sampling leads remain directional rather than exact byte attribution.
- **Generic `stream.pipeline` on V8 heap snapshots:** Hung indefinitely on Node 22 because `v8.getHeapSnapshot()` emits `end` without `close`; replaced by explicit destination `finish` + `fsync`.
