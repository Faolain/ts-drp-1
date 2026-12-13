# Creator Catch-Up and Dormant Local Custody

## Overview & purpose

Creator catch-up lets a v3 replica jump across arbitrarily many missed epochs using bounded authenticated checkpoint evidence while keeping every accepted local operation either committed, durably pending, or explicitly disposed by policy—even across Writer role removal, same-key re-admission, rollback promotion, and cold reopen.

## The reason

Adjacent successor transitions only bridge one epoch at a time and assume `predecessor` means both the local AHE base and the remote Cut's predecessor. When a peer goes offline across multiple epochs or loses and regains Writer permission, retaining a ring of historical epoch certificates or pinning one AHE generation per pending source epoch would grow unboundedly with room age and violate the 2 MiB journal image and 7-reference AHE closure limits.

The shipped design instead separates **actual local ancestry** (`localBase`) from **remote checkpoint evidence** (`remoteCheckpoint` and `target`):

- One discriminated adjacent/checkpoint transition owner authenticates the remote predecessor/current pair against the room's pinned fixed-creator genesis trust while keeping `baseExpectedHead` pointed at the replica's real local generations.
- Minimal immutable source proofs are transferred into the settlement plan (charged against plan/issuance quotas before acceptance) so old AHE generations can retire without losing custody of unresolved local work.
- Adjacent-membership and checkpoint responses are requested separately so a gap jump never fetches irrelevant final-close membership as if it classified unknown local work.

## Principles & invariants

- **Bounded arbitrary-gap re-attachment:** Rejoining after `k` missed epochs uses bounded current checkpoint proof rather than an age-sized certificate chain, preserving the 7-reference AHE closure limit and 2 MiB journal image ceiling.
- **Membership removal does not erase intent:** Losing Writer permission prevents new writes under the current ACL, while the recovery owner continues to authenticate and expose dormant pending sources independently of current role. Re-admission grants fresh authority without reviving terminal runtime handles.
- **Two usable local rollback generations:** A checkpoint jump keeps two real local rollback generations via `baseExpectedHead`; it never synthesizes fake intermediate snapshots or mislabels remote checkpoint proof as a local generation. Forward rollback promotion advances a usable rollback base to a new epoch while preserving current roles and monotone safety floors.
- **No silent auto-retry on unknown commitment:** When an old Cut is unavailable, no latest frontier or snapshot absence proves non-commitment; uncertain old work remains visible for explicit policy disposition rather than silently retrying non-idempotent operations.
- **Exact signed completion travels in the settlement plan:** For full-removal completion and same-key re-admission, signed completion evidence is stored in the settlement plan, re-verified cryptographically on cold reopen, and released only after its last consumer.
- **Untrusted native bytes (G5–G12, G14–G18, G24):** Native storage supplies immutable carriers and mechanical CAS; reopen reconstructs authority from original signatures and monotone floors, never from cached labels or watermarks.

## Pointers into the code

- Received transition, checkpoint attachment (`CreatorCheckpointAttachmentIdentity` with `localBase`, `remoteCheckpoint`, `target`), adoption & rollback recovery owners: [packages/node/src/internal/creator-transition-advance.ts](../../../packages/node/src/internal/creator-transition-advance.ts), [packages/node/src/creator-adoption.ts](../../../packages/node/src/creator-adoption.ts), [packages/node/src/v3-live.ts](../../../packages/node/src/v3-live.ts), [packages/node/src/v3-room.ts](../../../packages/node/src/v3-room.ts), and [packages/node/src/internal/closed-epoch-cleanup.ts](../../../packages/node/src/internal/closed-epoch-cleanup.ts).
- Explicit local-author source abandonment & removed-author FENCE release: `abandonUnresolvedAcceptedWork` / `abandonV3UnresolvedAcceptedWork` in [packages/node/src/v3-room.ts](../../../packages/node/src/v3-room.ts) and [packages/node/src/v3-live.ts](../../../packages/node/src/v3-live.ts), and `retirementFenceIsReleasable` in [packages/issuance-store/src/retirement.ts](../../../packages/issuance-store/src/retirement.ts).
- Formal models:
  - [packages/protocol-v3/formal/creator-checkpoint-reattachment.qnt](../../../packages/protocol-v3/formal/creator-checkpoint-reattachment.qnt)
  - [packages/protocol-v3/formal/rejoin-unknown-custody.qnt](../../../packages/protocol-v3/formal/rejoin-unknown-custody.qnt)
  - [packages/protocol-v3/formal/rejoin-head-roles.qnt](../../../packages/protocol-v3/formal/rejoin-head-roles.qnt)
  - [packages/protocol-v3/formal/rejoin-pruning-currency.qnt](../../../packages/protocol-v3/formal/rejoin-pruning-currency.qnt)
  - [packages/node/formal/cold-reopen-source-authority.qnt](../../../packages/node/formal/cold-reopen-source-authority.qnt)
  - [packages/node/formal/creator-promotion-generation-lifecycle.qnt](../../../packages/node/formal/creator-promotion-generation-lifecycle.qnt)
  - [packages/node/formal/creator-promotion-retained-source-journal.qnt](../../../packages/node/formal/creator-promotion-retained-source-journal.qnt)
  - [packages/node/formal/slow-member-follow.qnt](../../../packages/node/formal/slow-member-follow.qnt)
  - [packages/issuance-store/formal/removed-author-fence-release.qnt](../../../packages/issuance-store/formal/removed-author-fence-release.qnt)
- Verification suites (rejoin, same-key re-admission, recovery composition, source abandonment, removed-author FENCE release, and real recipient SIGKILL):
  - [tests/creator-rejoin-readmission-native.test.ts](../../../tests/creator-rejoin-readmission-native.test.ts)
  - [tests/creator-rejoin-recovery-composition-native.test.ts](../../../tests/creator-rejoin-recovery-composition-native.test.ts)
  - [tests/creator-rejoin-sigkill-native.test.ts](../../../tests/creator-rejoin-sigkill-native.test.ts)
  - [tests/app-rollover-silent-writer-catchup-native.test.ts](../../../tests/app-rollover-silent-writer-catchup-native.test.ts)
  - [tests/creator-source-abandonment-native.test.ts](../../../tests/creator-source-abandonment-native.test.ts)
  - [tests/creator-source-abandonment-crash-native.test.ts](../../../tests/creator-source-abandonment-crash-native.test.ts)
  - [tests/removed-author-fence-release-native.test.ts](../../../tests/removed-author-fence-release-native.test.ts)
  - [tests/removed-author-fence-release-version-native.test.ts](../../../tests/removed-author-fence-release-version-native.test.ts)
  - [packages/issuance-store/tests/retirement-removed-author-fence.test.ts](../../../packages/issuance-store/tests/retirement-removed-author-fence.test.ts)

## Dead ends & divergences

- **Seven-certificate rejoin ring (rejected):** An earlier proposal retained up to seven historical certificates (~1.8 MB of membership data) to bridge missed installs. It was rejected because seven is an arbitrary horizon, a missing certificate still strands intent, and full membership carriers blow past the journal image ceiling at capacity.
- **Permanent AHE generation pinning per pending source (rejected):** Pinning one full AHE generation per unresolved source epoch breaks bounded storage; moving compact source proof into the settlement plan keeps storage bounded while preserving cryptographic verifiability.
- **Same-floor reconstruction vs. forward promotion:** G18 rollback recovery uses authenticated forward promotion to a new epoch (`epoch = floor + 1`) rather than reconstructing a corrupted head at the same floor, keeping monotone safety floors intact.
- **Removed-author abandonment & join-time FENCE liveness gaps (resolved):** Early catch-up work left a removed author's unresolved never-published sources and join-time FENCE row at sequence 1 unprunable. Explicit policy-driven source abandonment (`abandonV3UnresolvedAcceptedWork`), committed-replacement release for pending replaced sources ([docs/realtime-latency/README.md](../../../docs/realtime-latency/README.md) row 84), and version-gated removed-author FENCE release (`retirementFenceIsReleasable`) subsequently closed these gaps.
