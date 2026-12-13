# DRPObject Specification (Retired Legacy Pre-v3 Architecture)

## Overview & purpose

This document archives the legacy pre-v3 `DRPObject` specification (`IDRPObject`, `DRPObjectStateManager`, `callFnPipeline`, `applyVertexPipeline`, and per-vertex BLS `FinalityStore`). Commit `ea4eb1582` retired and removed the `@ts-drp/object` implementation and package manifest; v3 rooms in `@ts-drp/node/v3-room` and `@ts-drp/protocol-v3` are the sole shipped room and state-transition architecture.

## The reason

The legacy `DRPObject` architecture kept unbounded per-vertex state snapshots in `DRPObjectStateManager`, ran an in-memory proxy interceptor (`callFnPipeline` / `applyVertexPipeline`) coupled to per-vertex BLS threshold finality (`FinalityStore`), and lacked epoch-bounded storage compaction, authenticated hard-epoch sealing, and deterministic canonical blueprint execution.

Protocol v3 replaced that model with:

- **Epoch-bounded rooms (`@ts-drp/node/v3-room` & `v3-live`):** Authenticated hard-epoch cuts, certified sealing (single-creator and multi-signer BFT), and bounded storage retirement across AHE, snapshot, journal, issuance, and signing owners.
- **Deterministic canonical blueprints (`@ts-drp/protocol-v3`, `@ts-drp/blueprints`):** Pure canonical reducers with explicit numeric/resource determinism rules and zero ambient mutable proxy interception.
- **Retired per-vertex BLS finality (Phase 6d):** Per-vertex finality was retired on v3 in favor of Ed25519 operation signing and epoch-boundary certificates.

## Principles & invariants

- **No legacy `DRPObject` or per-vertex finality reactivation on v3:** Shipped v3 rooms refuse obsolete per-vertex finality activation, configuration, and wire paths (see [specs/bounded-storage-lifecycle/slices/06d-v3-only-finality-retirement.md](../../bounded-storage-lifecycle/slices/06d-v3-only-finality-retirement.md)).
- **Post-commit notification & idempotent event disposers:** The durable lesson carried forward from `DRPObject.subscribe()` is that durable state notifications (`onProjection` in `packages/node/src/v3-room.ts`) fire strictly after authenticated `commit()`, while registered room event hooks such as `V3RoomSession.onAdopted()` return idempotent `() => void` disposers.
- **Historical inspection boundary:** The last Git tree containing the complete `@ts-drp/object` implementation and original tests is `ea4eb1582^` (recorded in [packages/object/README.md](../../../packages/object/README.md)).

## Pointers into the code

- Retirement notice & historical checkout pointer: [packages/object/README.md](../../../packages/object/README.md).
- Replacement v3 room & live-plane owners: [packages/node/src/v3-room.ts](../../../packages/node/src/v3-room.ts), [packages/node/src/v3-live.ts](../../../packages/node/src/v3-live.ts), and [packages/protocol-v3/src/index.ts](../../../packages/protocol-v3/src/index.ts).
- Shipped v3 application examples: [examples/grid/src/v3-zone.ts](../../../examples/grid/src/v3-zone.ts), [examples/canvas/src/canvas-room.ts](../../../examples/canvas/src/canvas-room.ts), [examples/chat/src/chat-room.ts](../../../examples/chat/src/chat-room.ts), [examples/richtext-editor/src/richtext-room.ts](../../../examples/richtext-editor/src/richtext-room.ts), and [examples/threejs-arena/src/arena-room.ts](../../../examples/threejs-arena/src/arena-room.ts).

## Dead ends & divergences

- **Per-vertex state snapshotting (`DRPObjectStateManager`):** Snapshotting full DRP and ACL state under every vertex hash scaled linearly with history length and could not meet bounded-heap or long-room endurance requirements.
- **Per-vertex BLS quorum finality (`FinalityStore`):** Per-operation threshold signatures added prohibitive overhead without bounding history; replaced by epoch-level authenticated cuts and certificates.
- **Deprecated `merge()` API:** Already superseded by `applyVertices()` before the entire `@ts-drp/object` package was retired in `ea4eb1582`.
