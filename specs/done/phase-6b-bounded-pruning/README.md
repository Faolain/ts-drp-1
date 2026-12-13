# Phase 6b — Bounded Pruning

## Overview & purpose

Phase 6b bounds closed-epoch durable storage and live runtime state for v3 rooms without weakening recovery, availability, publication, or activation authority. Once a closed epoch has a verified commit QC, a durable successor adoption, two complete `baseExpectedHead` rollback ancestors below the active generation, a satisfied availability policy, and a valid outbox classification, each physical storage owner reclaims eligible older rows and unreferenced blobs independently, and the live runtime releases displaced predecessor structures once durable receipts confirm completion.

## The reason

AHE storage, issuance storage, snapshot quarantine, and in-memory runtime registrations are separate physical owners with no cross-database atomic transaction. Treating epoch age, a TTL, a Web Lock, or a cached `adopted: true` flag as deletion authority risks deleting recovery dependencies after a crash or concurrent head swap.

Instead, Phase 6b separates **eligibility planning** from **owner-local transactional enforcement**:

- One pure planner derives eligibility from authenticated facts without mutating any store.
- Each physical owner exposes an identity-gated maintenance capability resolved only from genuine concrete store instances (ordinary stubs cannot mint deletion authority) and rechecks its own monotone preconditions inside its owning write transaction immediately before deleting.
- Durable receipts carry stage outcomes between owners without creating a second truth store. A partial crash may leave extra old data, but it never deletes data whose local preconditions changed.
- Browser primary scheduling reuses the single existing advisory `LockManager` runner extracted from the Phase-5c vote dispatcher rather than inventing a second election protocol.

## Principles & invariants

- **Two-ancestor rollback floor:** Every AHE reclamation preserves the active adopted generation and the two immediate rollback ancestors reached by following `baseExpectedHead` twice, along with every blob in those closures. When deleting a complete older ancestry prefix, the owning transaction rewrites `baseExpectedHead` to `{ kind: "none", objectId }` on the oldest retained lineage ancestor (and on any retained `independentSourceFloors` when detached independent source generations are present) and refuses if any other surviving row points into the deletion set or leaves a dangling parent.
- **Monotone issuance pruning watermark:** Every transaction that deletes a complete closed-epoch issuance prefix records a monotone per-scope inclusive pruning watermark in the same transaction. Terminal classification reads the row and watermark together so consumed-but-absent addresses at or below the watermark classify as `pruned` rather than corruption, and late acknowledgments return `ISSUANCE_RECORD_PRUNED` instead of forging an unverified digest match.
- **Fail-closed local availability check:** Local-only availability checks exact digest equality against the frozen availability-policy digest (`53775c5c1ee01e346f588966d6e7acb876df2bd8b2abcbe2b2591f216f7d4d9b`) rather than decoding policy bytes; mirror-receipt availability policies live in Phase 7b (`packages/compaction/src/archive-availability.ts`).
- **Receipt-gated runtime release:** Installed-v3 runtime reclamation consumes durable receipts and never reconstructs deletion eligibility from in-memory state alone; the active successor remains byte- and identity-stable.
- **Advisory scheduling has zero deletion authority:** Browser lock election affects only who attempts maintenance, never which bytes are eligible. Locks on, off, unavailable, timed out, or taken over converge to the same eligible set.
- **Fail safe by retaining:** Any stale head/revision, missing rollback ancestor, pending or malformed outbox row, or owner lifecycle failure aborts with zero deletions in that owner.

## Pointers into the code

- Cleanup eligibility planner & refusal taxonomy: `planClosedEpochCleanup`, `planClosedEpochRoleCleanup`, `CLOSED_EPOCH_CLEANUP_REFUSALS` in [packages/node/src/internal/closed-epoch-cleanup.ts](../../../packages/node/src/internal/closed-epoch-cleanup.ts).
- Issuance retention & `ISSUANCE_RECORD_PRUNED`: [packages/issuance-store/src/maintenance.ts](../../../packages/issuance-store/src/maintenance.ts), [packages/issuance-store/src/types.ts](../../../packages/issuance-store/src/types.ts), [packages/storage-node/src/internal/node-issuance-store.ts](../../../packages/storage-node/src/internal/node-issuance-store.ts), [packages/storage-browser/src/internal/browser-issuance-store.ts](../../../packages/storage-browser/src/internal/browser-issuance-store.ts), and [packages/storage-browser/src/opfs-sqlite/issuance-store.ts](../../../packages/storage-browser/src/opfs-sqlite/issuance-store.ts).
- Node & browser bounded AHE reclamation: `applyNodeBoundedAheReclamation`, `nodeAheReclamationMaintenanceForStore` in [packages/storage-node/src/internal/ahe-reclamation.ts](../../../packages/storage-node/src/internal/ahe-reclamation.ts), and `browserAheReclamationMaintenanceForStore` in [packages/storage-browser/src/internal/ahe-reclamation.ts](../../../packages/storage-browser/src/internal/ahe-reclamation.ts).
- Receipt-gated runtime reclamation: `reclaimInstalledV3Runtime` in [packages/node/src/internal/runtime-reclamation.ts](../../../packages/node/src/internal/runtime-reclamation.ts).
- Shared browser advisory primary dispatch: `runInternalPrimaryDispatch` in [packages/storage-browser/src/internal/primary-dispatch.ts](../../../packages/storage-browser/src/internal/primary-dispatch.ts) and [packages/storage-browser/src/internal/seal-vote-dispatch.ts](../../../packages/storage-browser/src/internal/seal-vote-dispatch.ts).
- Verification suites:
  - [tests/phase-6b-cleanup-eligibility-red.test.ts](../../../tests/phase-6b-cleanup-eligibility-red.test.ts)
  - [tests/phase-6b-issuance-retention-red.test.ts](../../../tests/phase-6b-issuance-retention-red.test.ts) and [packages/storage-browser/tests/phase-6b-issuance-retention-red.pw.ts](../../../packages/storage-browser/tests/phase-6b-issuance-retention-red.pw.ts)
  - [tests/phase-6b-ahe-reclamation-red.test.ts](../../../tests/phase-6b-ahe-reclamation-red.test.ts)
  - [tests/phase-6b-runtime-reclamation-red.test.ts](../../../tests/phase-6b-runtime-reclamation-red.test.ts)
  - [packages/storage-browser/tests/phase-6b-browser-scheduling-red.pw.ts](../../../packages/storage-browser/tests/phase-6b-browser-scheduling-red.pw.ts)
  - [tests/phase-6b-differential-exit-red.test.ts](../../../tests/phase-6b-differential-exit-red.test.ts)

## Dead ends & divergences

- **Publication-only vs. settled-prefix pruning:** The initial plan emphasized publication-only pruning (`prunePublishedPrefix`), whereas the live settlement room path subsequently converged on authenticated settled-prefix pruning (`pruneAuthenticatedSettledPrefix`) and single-database watermark retirement (documented in [specs/bounded-storage-lifecycle/README.md](../../bounded-storage-lifecycle/README.md) and [docs/realtime-latency/README.md](../../../docs/realtime-latency/README.md) rows 70 and 365–368). Both preserve G8/G9 transactional owner rechecks.
- **Late acknowledgments on pruned rows:** Early drafts lacked an explicit pruned-watermark error code, creating an ambiguity between unverified success and storage corruption. Adding `ISSUANCE_RECORD_PRUNED` to the closed issuance error union resolved that ambiguity cleanly.
- **Global LockManager singleton scans:** An initial browser-scheduling static check scanned globally for `LockManager` calls and falsely caught legitimate callers in other packages; the shipped check is package-internal and identifier-bound.
- **Legacy `@ts-drp/object` plane:** Phase 6b deliberately avoided building a cross-runtime reclamation bridge into the legacy `DRPObject` / `FinalityStore` plane; that legacy package was later retired outright (see [packages/object/README.md](../../../packages/object/README.md)).
