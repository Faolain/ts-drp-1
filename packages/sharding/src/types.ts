import type { InclusionProof } from "@ts-drp/compaction";

/** Domain-separation tags for Track S cross-object cryptographic artifacts. */
export const SHARDING_DOMAINS = {
	objectId: "ts-drp/sharding-object-id/v1",
	authoritySet: "ts-drp/sharding-authority-set/v1",
	authorityHandoff: "ts-drp/sharding-authority-handoff/v1",
	epochSeal: "ts-drp/sharding-epoch-seal/v1",
	guildStateCert: "ts-drp/sharding-guild-state-cert/v1",
	transferReservation: "ts-drp/sharding-transfer-reservation/v1",
	transferOpLeaf: "ts-drp/sharding-transfer-op-leaf/v1",
	transferCert: "ts-drp/sharding-transfer-cert/v1",
	sagaAbort: "ts-drp/sharding-saga-abort/v1",
	sagaNonRedemption: "ts-drp/sharding-saga-non-redemption/v1",
	sagaFinalize: "ts-drp/sharding-saga-finalize/v1",
} as const;

export type AuthorityProfile = "creator-certified" | "bft-quorum";

export interface AuthoritySigner {
	readonly id: string;
	readonly publicKey: Uint8Array;
}

export interface AuthoritySet {
	readonly profile: AuthorityProfile;
	readonly quorum: number;
	readonly signers: readonly AuthoritySigner[];
}

export interface AuthoritySignature {
	readonly signerId: string;
	readonly signature: Uint8Array;
}

/**
 * Trust root pinned by a referencing object when referencing another DRP object.
 * If `creatorBoundSalt` is present, `objectId` MUST equal the deterministic creator-bound derivation
 * from `(namespace, genesisAuthority.signers[0].publicKey, creatorBoundSalt)`.
 */
export interface ObjectTrustPin {
	readonly objectId: string;
	readonly genesisEpoch: number;
	readonly genesisAuthority: AuthoritySet;
	readonly creatorBoundNamespace?: string;
	readonly creatorBoundSalt?: string;
}

/**
 * Authority-cut handoff link transitioning signing authority from one active set to the next.
 * Verification cost scales with governance changes only (data-cut / authority-cut separation).
 */
export interface AuthorityHandoffLink {
	readonly objectId: string;
	readonly fromAuthorityEpoch: number;
	readonly effectiveEpoch: number;
	readonly previousAuthorityDigest: string;
	readonly nextAuthority: AuthoritySet;
	readonly nextAuthorityDigest: string;
	readonly signatures: readonly AuthoritySignature[];
}

export interface AuthorityChain {
	readonly pin: ObjectTrustPin;
	readonly handoffs: readonly AuthorityHandoffLink[];
}

/**
 * Compact governance watermark remembered by a verifier after observing a valid authority handoff.
 * Prevents a retired authority from omitting a previously observed handoff on later epochs.
 */
export interface ObservedAuthorityHandoff {
	readonly fromAuthorityEpoch: number;
	readonly effectiveEpoch: number;
	readonly previousAuthorityDigest: string;
	readonly nextAuthorityDigest: string;
}

export interface VerifiedAuthorityState {
	readonly objectId: string;
	readonly authorityEpoch: number;
	readonly authority: AuthoritySet;
	readonly authorityDigest: string;
	readonly handoffCount: number;
}

export type AuthorityChainVerifyResult =
	| Readonly<{ readonly ok: true; readonly state: VerifiedAuthorityState }>
	| Readonly<{ readonly ok: false; readonly reason: string }>;

/**
 * Sealed epoch certificate binding an object's sealed cut digest, ACL digest, and archive index root
 * to a verified quorum signature of the object's active authority at `authorityEpoch`.
 */
export interface EpochSealCert {
	readonly kind: "ts-drp-epoch-seal-cert";
	readonly version: 1;
	readonly objectId: string;
	readonly epoch: number;
	readonly cutDigest: string;
	readonly aclDigest: string;
	readonly archiveIndexRoot: string;
	readonly archiveIndexSize: number;
	readonly authorityEpoch: number;
	readonly authorityDigest: string;
	readonly signatures: readonly AuthoritySignature[];
}

export type EpochSealVerifyResult =
	| Readonly<{ readonly ok: true; readonly cert: EpochSealCert; readonly authority: VerifiedAuthorityState }>
	| Readonly<{ readonly ok: false; readonly reason: string }>;

/** S1 — Guild → channel role delegation certificate (guild sealed ACL digest + QC). */
export interface GuildStateCert {
	readonly kind: "ts-drp-guild-state-cert";
	readonly version: 1;
	readonly guildObjectId: string;
	readonly guildEpoch: number;
	readonly aclDigest: string;
	readonly exactCanonicalAclBytes: Uint8Array;
	readonly sealCert: EpochSealCert;
	readonly authorityChain: AuthorityChain;
}

/** S2 — Canonical cross-object transfer reservation payload bound inside a source epoch op. */
export interface TransferReservation {
	readonly assetId: string;
	readonly srcObjectId: string;
	readonly dstObjectId: string;
	readonly owner: string;
	readonly recipient: string;
	readonly nonce: string;
	readonly ttlEpochs: number;
	readonly metadataDigest?: string;
}

/** S2 — Live sealed-epoch proof: inclusion of `opRef` under the sealed cut's op Merkle root. */
export interface TransferLiveCutProof {
	readonly mode: "live";
	readonly opMerkleRoot: string;
	readonly opInclusionProof: InclusionProof;
}

/**
 * S2 — Post-compaction archived-cut proof: proves the source epoch's archived segment entry is
 * included in the certified `archiveIndexRoot` (RFC 9162 CT-Merkle) AND that the op leaf is
 * included in that archived epoch's op Merkle root.
 */
export interface TransferArchivedCutProof {
	readonly mode: "archived";
	readonly archivedEpoch: number;
	readonly archivedCutDigest: string;
	readonly archivedOpMerkleRoot: string;
	readonly opInclusionProof: InclusionProof;
	readonly exactCanonicalArchiveIndexEntryBytes: Uint8Array;
	readonly archiveIndexInclusionProof: InclusionProof;
	/** Seal certificate of a later live epoch whose `archiveIndexRoot` commits to the archived cut. */
	readonly archiveRootSealCert: EpochSealCert;
}

export type TransferCutProof = TransferLiveCutProof | TransferArchivedCutProof;

/** S2 — Cross-object TransferCert minted once the source epoch containing `reserve` seals. */
export interface TransferCert {
	readonly kind: "ts-drp-transfer-cert";
	readonly version: 1;
	readonly srcObjectId: string;
	readonly epoch: number;
	readonly opRef: string;
	readonly reservation: TransferReservation;
	readonly reservationDigest: string;
	readonly exactCanonicalOpLeafBytes: Uint8Array;
	readonly sealCert: EpochSealCert;
	readonly cutProof: TransferCutProof;
	readonly authorityChain: AuthorityChain;
}

export type TransferCertVerifyResult =
	| Readonly<{
			readonly ok: true;
			readonly cert: TransferCert;
			readonly mode: "live" | "archived";
			readonly verifiedAuthority: VerifiedAuthorityState;
	  }>
	| Readonly<{ readonly ok: false; readonly reason: string }>;

/** S3 — Saga asset lifecycle status. */
export type SagaAssetStatus = "src-active" | "src-escrow" | "dst-redeemed" | "aborted";

export type SagaReservationPhase = "reserved" | "finalized" | "aborted";

export interface SagaReservationRecord {
	readonly reservation: TransferReservation;
	readonly reservationDigest: string;
	readonly reserveEpoch: number;
	readonly expiryEpoch: number;
	readonly phase: SagaReservationPhase;
	readonly opRef: string;
	readonly sealedAtEpoch?: number;
}

/** S3 — Requester-signed explicit abort request (only valid before redemption). */
export interface SignedRequesterAbort {
	readonly kind: "ts-drp-saga-requester-abort";
	readonly version: 1;
	readonly srcObjectId: string;
	readonly dstObjectId: string;
	readonly assetId: string;
	readonly nonce: string;
	readonly reservationDigest: string;
	readonly requesterId: string;
	readonly signature: Uint8Array;
}

/**
 * S3 — Destination-certified non-redemption attestation.
 * Once the destination records a tombstone for `(srcObjectId, nonce)` without redeeming it,
 * it refuses any future `redeem` for that nonce and certifies non-redemption so the source
 * may safely `abort` and return the escrowed asset to `src-active` without violating I4.
 */
export interface DestinationNonRedemptionAttestation {
	readonly kind: "ts-drp-saga-non-redemption";
	readonly version: 1;
	readonly srcObjectId: string;
	readonly dstObjectId: string;
	readonly assetId: string;
	readonly nonce: string;
	readonly reservationDigest: string;
	readonly dstEpoch: number;
	readonly authorityEpoch: number;
	readonly authorityDigest: string;
	readonly signatures: readonly AuthoritySignature[];
	readonly dstAuthorityChain: AuthorityChain;
}

/** S3 — Destination-certified redemption receipt enabling source-side `finalize`. */
export interface DestinationRedemptionReceipt {
	readonly kind: "ts-drp-saga-redemption-receipt";
	readonly version: 1;
	readonly srcObjectId: string;
	readonly dstObjectId: string;
	readonly assetId: string;
	readonly nonce: string;
	readonly reservationDigest: string;
	readonly dstEpoch: number;
	readonly authorityEpoch: number;
	readonly authorityDigest: string;
	readonly signatures: readonly AuthoritySignature[];
	readonly dstAuthorityChain: AuthorityChain;
}

/** S3 — Normative compaction pruning guard result. */
export type PruningGuardDecision =
	| Readonly<{ readonly allowPrune: true; readonly unreconciledReserveEpochs: readonly number[] }>
	| Readonly<{
			readonly allowPrune: false;
			readonly reason: "unreconciled-reserve-in-epoch";
			readonly blockedEpoch: number;
			readonly blockingReservationDigests: readonly string[];
			readonly unreconciledReserveEpochs: readonly number[];
	  }>;
