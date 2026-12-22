import {
	type DestinationRedeemResult,
	destinationRedeemVerifiedCert,
	type DestinationSagaShardState,
} from "./conservation-saga.js";
import { verifyTransferCert } from "./transfer-cert.js";
import type { ObjectTrustPin, ObservedAuthorityHandoff, TransferCert } from "./types.js";

export {
	authoritySetDigest,
	createObjectTrustPin,
	deriveCreatorBoundObjectId,
	extractObservedAuthorityHandoffs,
	mergeObservedAuthorityHandoffs,
	mintAuthorityHandoffLink,
	mintEpochSealCert,
	verifyAuthorityChain,
	verifyCreatorBoundObjectId,
	verifyEpochSealCert,
	verifyObservedAuthorityHandoffs,
} from "./authority-chain.js";
export type { SignerKeyMaterial } from "./authority-chain.js";
export {
	admitChannelOperation,
	advanceChannelGuildCert,
	applyChannelOperation,
	createDelegatedChannelBlueprintAdapter,
	createDelegatedChannelState,
	hydrateDelegatedChannelState,
} from "./channel-blueprint.js";
export type {
	ChannelAdmissionResult,
	ChannelRejection,
	ChannelRequiredGroups,
	ChannelTransitionResult,
	DelegatedChannelBlueprintAdapter,
	DelegatedChannelConfig,
	DelegatedChannelConfigInput,
	DelegatedChannelMessage,
	DelegatedChannelOperation,
	DelegatedChannelOutput,
	DelegatedChannelReducer,
	DelegatedChannelReducerInput,
	DelegatedChannelReducerResult,
	DelegatedChannelState,
	DelegatedChannelTopic,
	RoleGatedChannelAction,
} from "./channel-blueprint.js";
export {
	checkConservationInvariants,
	createDestinationSagaShard,
	createSourceSagaShard,
	deserializeDestinationSagaShard,
	deserializeSourceSagaShard,
	destinationAdvanceEpoch,
	destinationCompactUpToEpoch,
	destinationMintRedemptionReceipt,
	destinationRecordNonRedemptionAndAttest,
	destinationRedeemVerifiedCert,
	mintDestinationNonRedemptionAttestation,
	mintDestinationRedemptionReceipt,
	sagaReservationDigest,
	sagaTransferKey,
	serializeDestinationSagaShard,
	serializeSourceSagaShard,
	signRequesterAbort,
	sourceAbortReservation,
	sourceCanPruneEpoch,
	sourceCompactUpToEpoch,
	sourceExpiredReservations,
	sourceFinalizeReservation,
	sourceReservations,
	sourceReserveAsset,
	sourceSealEpoch,
	syncObservedPeerHandoffs,
	verifyDestinationNonRedemptionAttestation,
	verifyDestinationRedemptionReceipt,
	verifyRequesterAbort,
} from "./conservation-saga.js";
export type {
	ConservationCheckResult,
	ConservationInvariant,
	ConservationViolation,
	DestinationAttestResult,
	DestinationCompactionResult,
	DestinationProofMintInput,
	DestinationProofVerifyResult,
	DestinationReceiptResult,
	DestinationRedeemResult,
	DestinationRedemptionEntry,
	DestinationSagaShardState,
	DestinationTombstone,
	ObservedPeerHandoffs,
	SagaCheck,
	SagaHistoryEvent,
	SagaShardRestoreOptions,
	SourceAbortInput,
	SourceCompactionResult,
	SourceReserveResult,
	SourceSagaShardState,
	SourceSettleResult,
	VerifiedTransferPayload,
} from "./conservation-saga.js";
export {
	bytesToHex,
	canonicalDomainHashBytes,
	canonicalDomainHashHex,
	copyBytes,
	hexToBytes,
	isDigestHex,
	isValidIdentifier,
	isValidObjectId,
	signDomainPayload,
	validateAuthoritySet,
	verifyDomainPayload,
	verifyQuorumSignatures,
} from "./crypto.js";
export {
	encodeCanonicalGuildAclSnapshot,
	guildAclGroups,
	isAuthorAuthorizedByGuildAcl,
	isAuthorAuthorizedInGuild,
	mintGuildStateCert,
	resolveDelegatedGuildMemberGroups,
	verifyGuildStateCert,
} from "./guild-delegation.js";
export type {
	EncodedGuildAcl,
	GuildStateCertVerifyResult,
	MintGuildStateCertInput,
	ObservedGuildHandoff,
	VerifiedGuildStateCert,
	VerifyGuildStateCertOptions,
} from "./guild-delegation.js";
export {
	archiveEpochAndUpgradeTransferCert,
	encodeSealedEpochAnchor,
	mintEpochSealFromRoomClose,
	mintGuildCertFromRoomClose,
	readClosedRoomEpoch,
} from "./live-room-bridge.js";
export type {
	ArchivedEpochTransfer,
	ArchiveEpochAndUpgradeInput,
	ClosedRoomEpoch,
	MintEpochSealFromRoomCloseInput,
	MintGuildCertFromRoomCloseInput,
	RoomArchiveManifest,
	RoomSuccessorOffer,
} from "./live-room-bridge.js";
export {
	assertGlobalAssetConservation,
	BilateralInventoryTradeCoordinator,
	PlayerInventoryObject,
	verifyInventoryTransferCert,
} from "./player-inventory.js";
export type { InventoryAsset, InventoryTradeTerms, InventoryTransferCert } from "./player-inventory.js";
export {
	assertSnapshotPreservesUnreconciledReserves,
	evaluateSourceEpochPruning,
	evaluateSourceRangePruning,
	unreconciledReserveEpochs,
} from "./pruning-guard.js";
export {
	buildEpochOpMerkleTree,
	computeReservationDigest,
	computeTransferCutDigest,
	computeTransferOpLeafDigest,
	decodeTransferCert,
	encodeTransferCert,
	encodeTransferOpLeaf,
	mintArchivedTransferCert,
	mintLiveTransferCert,
	transferCutRecord,
	upgradeTransferCertToArchived,
	validateTransferReservation,
	verifyTransferCert,
} from "./transfer-cert.js";
export type { TransferArchiveEvidence } from "./transfer-cert.js";
export { SHARDING_DOMAINS } from "./types.js";
export type {
	AuthorityChain,
	AuthorityChainVerifyResult,
	AuthorityHandoffLink,
	AuthorityProfile,
	AuthoritySet,
	AuthoritySignature,
	DestinationNonRedemptionAttestation,
	DestinationRedemptionReceipt,
	EpochSealCert,
	EpochSealVerifyResult,
	GuildStateCert,
	ObjectTrustPin,
	ObservedAuthorityHandoff,
	PruningGuardDecision,
	SagaAssetStatus,
	SagaReservationPhase,
	SagaReservationRecord,
	SignedRequesterAbort,
	TransferArchivedCutProof,
	TransferCert,
	TransferCertVerifyResult,
	TransferCutProof,
	TransferLiveCutProof,
	TransferReservation,
	VerifiedAuthorityState,
} from "./types.js";
export { assertZoneHoldsNoConservedAssets, ZoneCrossingController, ZoneWorldShard } from "./zone-crossing.js";
export type { PlayerPosition, ZoneCrossingReceipt, ZonePosition } from "./zone-crossing.js";

/**
 * Verifies a raw S2 `TransferCert` (live or post-compaction archived) against `expectedSrcPin`
 * and redeems it into an S3 `DestinationSagaShardState` with full nonce deduplication (I2)
 * and non-redemption tombstone enforcement (I4).
 */
export function destinationRedeemTransferCert(
	state: DestinationSagaShardState,
	cert: TransferCert,
	expectedSrcPin: ObjectTrustPin,
	options?: { observedHandoffs?: readonly ObservedAuthorityHandoff[] }
): DestinationRedeemResult {
	const effectiveObservedHandoffs =
		options?.observedHandoffs ?? state.observedPeerHandoffs.get(expectedSrcPin.objectId);
	const verified = verifyTransferCert(cert, expectedSrcPin, {
		expectedDstObjectId: state.objectId,
		...(effectiveObservedHandoffs !== undefined ? { observedHandoffs: effectiveObservedHandoffs } : {}),
	});
	if (!verified.ok) {
		return { status: "rejected", reason: `transfer-cert-invalid:${verified.reason}` };
	}
	const payload = {
		cert: verified.cert,
		sourceAuthorityChain: verified.cert.authorityChain,
		reservation: verified.cert.reservation,
		reservationDigest: verified.cert.reservationDigest,
		srcEpoch: verified.cert.epoch,
		verifiedSourceAuthority: verified.verifiedAuthority,
	};
	return destinationRedeemVerifiedCert(state, payload);
}
