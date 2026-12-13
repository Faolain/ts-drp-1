# Native-Browser Retention Characterization

## Overview & purpose

This historical characterization (2026-09-07) evaluated real-browser native IndexedDB storage retention, snapshot-transfer TTL expiry, and cold-reopen recovery across persistent Chromium processes without altering production retention policy. Its negative verdict—preserved in [lifecycle-audit.md](lifecycle-audit.md)—proved that partial AHE/issuance cleanup did not bound whole-origin storage and that snapshot-transfer expiry could delete bytes required for cold recovery, directly motivating the bounded storage lifecycle architecture in [specs/bounded-storage-lifecycle/README.md](../../bounded-storage-lifecycle/README.md).

## The reason

Fake-IndexedDB runs in Node cannot measure browser origin quota behavior, persistent-profile cold reopen across real browser-process exits, or how real IndexedDB stores interact with transfer expiry sweeps. Running the genuine Grid application in a persistent Chromium profile established two concrete architectural facts that forced the bounded-storage-lifecycle redesign:

1. **Partial cleanup leaves unbounded stores behind:** While AHE generations stayed bounded at 3 and settled issuance rows stayed bounded at 5, live-journal entries, seal evidence/signer state, and vote slots/outbox grew monotonically every epoch with no retirement path.
2. **Transfer TTL is not recovery retention:** Sweeping expired snapshot-transfer scopes reclaimed bytes, but expiring the remaining active snapshot scope made cold reopen fail closed with `snapshot-unavailable: creator successor snapshot is unavailable`.

## Principles & invariants

- **Never equate logical row deletion with immediate physical disk shrinkage:** Deleting IndexedDB rows proves logical reclamation, not immediate origin-file compaction; logical censuses, `navigator.storage.estimate()`, renderer post-GC heap, and process RSS are recorded separately.
- **Never treat transfer TTL as recovery custody:** Recovery snapshots must remain protected under authenticated recovery ownership rather than relying on temporary transfer expiry windows.
- **Never conflate `pruneAuthenticatedSettledPrefix` with `prunePublishedPrefix`:** Live room retirement gates issuance deletion on the authenticated settlement frontier (admitting settled pending or published rows), not on a publication-only check.
- **True cold reopen uses persistent browser profiles:** Cold-reopen verification terminates the owned browser process tree and relaunches on the same profile directory and origin, never via synthetic database export/import.
- **Age labels are not deletion authority:** Diagnostic `closed-epoch` and `current-epoch` labels describe age relative to a sample, never eligibility to delete.

## Pointers into the code

- Preserved canonical audit & native-browser evidence table: [lifecycle-audit.md](lifecycle-audit.md).
- Native-browser characterization Playwright suite: [packages/storage-browser/tests/grid-memory-production.pw.ts](../../../packages/storage-browser/tests/grid-memory-production.pw.ts).
- Audited storage & lifecycle owners:
  - [packages/node/src/v3-live.ts](../../../packages/node/src/v3-live.ts)
  - [packages/node/src/internal/closed-epoch-cleanup.ts](../../../packages/node/src/internal/closed-epoch-cleanup.ts)
  - [packages/storage-browser/src/live-journal.ts](../../../packages/storage-browser/src/live-journal.ts)
  - [packages/storage-browser/src/snapshot-transfer.ts](../../../packages/storage-browser/src/snapshot-transfer.ts)
  - [packages/storage-browser/src/internal/browser-issuance-store.ts](../../../packages/storage-browser/src/internal/browser-issuance-store.ts)
  - [packages/storage-browser/src/internal/seal-evidence-store.ts](../../../packages/storage-browser/src/internal/seal-evidence-store.ts)
  - [packages/storage-browser/src/internal/seal-vote-store.ts](../../../packages/storage-browser/src/internal/seal-vote-store.ts)
- Subsequent bounded lifecycle implementation & single-database watermark retirement: [specs/bounded-storage-lifecycle/README.md](../../bounded-storage-lifecycle/README.md) and [docs/realtime-latency/README.md](../../../docs/realtime-latency/README.md) (rows 70 and 365–368 for browser and Node single-DB watermark retirement; rows 551–556 for OPFS SQLite single-DB write-barrier coalescing).

## Dead ends & divergences

- **Grid default profile at audit time:** At the time of this characterization, the Grid invite builder used `creator-trusted-v1` (no settlement deleter) while the diagnostic selected `creator-trusted-settlement-v1`. All six v3 example apps (`examples/grid/src/profile.ts`, `examples/canvas/src/profile.ts`, `examples/chat/src/profile.ts`, `examples/v3-chat/src/profile.ts`, `examples/richtext-editor/src/profile.ts`, and `examples/threejs-arena/src/profile.ts`) now sign `creator-trusted-settlement-v1` (`chat` already signed it prior to the audit; `grid`, `canvas`, and `v3-chat` migrated afterward).
- **Same-timestamp completion expiry test bug:** Independent review caught that writing the final chunk and verifying expiry at the same mock timestamp could mask an accidental expiry refresh; advancing the mock clock before verification fixed the discriminating assertion.
- **Browser boot zero-usage artifact:** Fresh persistent-profile launches initially reported zero origin usage from `navigator.storage.estimate()`, confirming that cross-process quota estimates cannot be subtracted blindly as a physical deletion delta.
