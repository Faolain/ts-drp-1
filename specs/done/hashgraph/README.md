# Hashgraph Specification (Retired Legacy Pre-v3 Architecture)

## Overview & purpose

This document archives the legacy pre-v3 `IHashGraph` specification (`HashGraph`, bitset reachability maps, LCA-based conflict linearization, and unbounded in-memory vertex maps) that belonged to the retired `@ts-drp/object` package removed in commit `ea4eb1582`. Protocol v3 supersedes this standalone in-memory DAG with epoch-bounded canonical vertex schemas in `@ts-drp/protocol-v3` and deterministic blueprint folding plus packed causality indexing in `@ts-drp/compaction`.

## The reason

The legacy `HashGraph` stored every vertex, forward edge, distance, and predecessor bitset in unbounded in-memory `Map` structures for the lifetime of an object, with `O(V log V + E)` full-graph linearization and no hard-epoch compaction boundary. That design could not support endless worlds, bounded memory, or age-independent cold join.

Protocol v3 replaced it with:

- **Hard-epoch DAG windows:** Each epoch's DAG is bounded by explicit vertex and byte budgets (`maxEpochVertices`, `maxEpochBytes`, `maxDependencies`) and folded deterministically into an authenticated epoch Cut and snapshot before the next epoch starts.
- **Canonical deterministic folding & packed causality indexing:** Deterministic topological ordering and packed typed-array causality indexing (`CausalityIndex`) operate strictly within an active epoch window without carrying historical vertices forever.

## Principles & invariants

- **Bounded epoch windows:** Causal DAG structures never accumulate unbounded vertices across epochs; epoch cuts fold and retire prior DAG history behind authenticated snapshots.
- **Deterministic canonical ordering:** Conflict resolution and topological linearization depend solely on canonical vertex identities and deterministic blueprint reducers, never on insertion order or local wall-clock timestamps.
- **Historical inspection boundary:** The last Git tree containing the legacy `HashGraph` implementation is `ea4eb1582^` (see [packages/object/README.md](../../../packages/object/README.md)).

## Pointers into the code

- Retirement notice & historical checkout pointer: [packages/object/README.md](../../../packages/object/README.md).
- Replacement v3 protocol, canonical vertex DAG, and deterministic folding owners:
  - Packed causality indexing & linearization: `CausalityIndex`, `linearizeEpoch`, and `topologicalOrder` in [packages/compaction/src/linearize.ts](../../../packages/compaction/src/linearize.ts).
  - Deterministic blueprint folding: [packages/compaction/src/blueprint-fold.ts](../../../packages/compaction/src/blueprint-fold.ts).
  - Canonical vertex/anchor schemas & digests: [packages/protocol-v3/src/index.ts](../../../packages/protocol-v3/src/index.ts).
  - Live-plane epoch consumption: [packages/node/src/v3-live.ts](../../../packages/node/src/v3-live.ts).
- Governing v3 attested hard-epoch protocol spec: [docs/protocol/attested-hard-epochs-v5.md](../../../docs/protocol/attested-hard-epochs-v5.md).

## Dead ends & divergences

- **Unbounded in-memory `HashGraph.vertices` / `reachablePredecessors` bitsets:** Retaining every historical vertex and growing predecessor bitsets per vertex caused super-linear memory and linearization cost on long-lived objects; superseded by epoch-bounded DAGs with hard-epoch compaction.
- **Wall-clock `timestamp` on legacy `Vertex`:** Replaced in v3 by canonical `logicalTime`, per-author monotonic `authorSequence`, and explicit parent dependency digests (`packages/protocol-v3/`).
