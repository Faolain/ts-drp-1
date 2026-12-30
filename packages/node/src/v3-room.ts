export type {
	RollbackMaintenance,
	RollbackObservation,
	RollbackReleaseRequest,
	ReleaseResult,
} from "./internal/archive-release.js";
export { verifiedSegmentBytes, releaseRollbackGeneration, rollbackPolicyDigest } from "./internal/archive-release.js";
export {
	decodeArchiveWireRequest,
	decodeArchiveWireResponse,
	encodeArchiveWireResponse,
	encodeArchiveWireRequest,
	ARCHIVE_WIRE_REQUEST_PREFIX,
	ARCHIVE_WIRE_RESPONSE_PREFIX,
	type ArchiveWireRequest,
	type ArchiveWireResponse,
} from "./internal/archive-live-bridge.js";
import { publicKeyFromRaw } from "@libp2p/crypto/keys";
import { CanonicalEncodingError, decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	canonicalValuesEqual,
	canonicalWidth,
	decodeCanonicalExactness,
	encodeCanonicalFragment,
	getCanonicalEncodedFragmentBytes,
} from "@ts-drp/canonical/exact";
import {
	applyArchiveOverlayMutation,
	type ArchiveContentRecord,
	type ArchiveLimits,
	type ArchiveOverlayEntry,
	type ArchiveOverlayMutation,
	type ArchivePageReadMode,
	type ArchiveRecord,
	type ArchiveSchemaVersion,
	type ColdJoinArchivePin,
	type ColdJoinPinErrorCode,
	type ColdJoinPinFloor,
	type ColdJoinPinResult,
	CompactMerkleAccumulator,
	createVerifiedArchiveContentPager,
	createVerifiedArchivePager,
	EMPTY_MERKLE_ROOT,
	fetchVerifiedArchiveContentPage,
	fetchVerifiedArchivePage,
	resolveArchivedPageWithOverlay,
	type ResolvedArchivedItem,
	type UntrustedArchivePageFetchResult,
	type UntrustedArchivePageResponse,
	type UntrustedArchivePageSource,
	type VerifiedArchiveContentPage,
	type VerifiedArchiveContentPager,
	type VerifiedArchiveContentPageResult,
	type VerifiedArchiveContentPagerOptions,
	type VerifiedArchiveContentPageViewResult,
	type VerifiedArchivePage,
	type VerifiedArchivePageErrorCode,
	type VerifiedArchivePager,
	type VerifiedArchivePageResult,
	type VerifiedArchivePagerOptions,
	type VerifiedArchivePagerStats,
	type VerifiedArchivePageViewResult,
	verifyColdJoinPin,
} from "@ts-drp/compaction";
import { createCurrentAnchorTrustStore } from "@ts-drp/control-plane";
import type { EphemeralChannel, EphemeralChannelOptions } from "@ts-drp/ephemeral";
import {
	normalizeSettlementSourceAuthorities,
	SETTLEMENT_HAND_BACK_LIMITS,
	SETTLEMENT_REPLACEMENT_DIGEST_LIMITS,
	SETTLEMENT_REPLACEMENT_MAX_INTENTS,
	SETTLEMENT_SOURCE_AUTHORITY_LIMITS,
	settlementBacklogMoves,
	settlementEntryNamesOwnRow,
	settlementEntryNamesRow,
	settlementEntryOwesReplacement,
	settlementEntrySourceRoom,
	type SettlementHandBackReason,
	settlementHandBacksAtOrigin,
	settlementMoveOrigin,
	settlementOwnRowOrigin,
	settlementReissueOriginsUnsettled,
	settlementSourceContextsForEntries,
	settlementWindowHandBacks,
} from "@ts-drp/issuance-store";
import {
	durableIssuancePruningMaintenanceForStore,
	durableIssuanceSequenceBlocksForStore,
	nativeIssuanceSignAdmissionForStore,
	resolveDurableIssuanceRestoredLineageFastForward,
} from "@ts-drp/issuance-store/maintenance";
import { acquireFinalitySigningExclusion, type FinalitySigningExclusion } from "@ts-drp/keychain/finality";
import { MessageQueueManager } from "@ts-drp/message-queue";
import { createSnapshotChunkProtocolPort, CREATOR_SUCCESSOR_PROTOCOL } from "@ts-drp/network/snapshot-transfer";
import {
	captureCreatorSuccessorOffer,
	captureCreatorSuccessorPeers,
	createCreatorSuccessorMaterialServer,
	type CreatorRecipientRecoveryContext,
	creatorRecipientRetirementResumeRequested,
	type CreatorSuccessorDepartedCarrier,
	creatorSuccessorDepartedCarrierOf,
	CreatorSuccessorExportUnavailable,
	type CreatorSuccessorOffer,
	maintainCreatorRecipientRecoveryPool,
	prepareCreatorRecipientRecoveryPoolStep,
	readCreatorSuccessorDepartedCarrier,
	readCreatorSuccessorExport,
	receiveCreatorSuccessorAdoption,
	selectRetainedCreatorSuccessorAdoption,
	stepCreatorRecipientRecoveryPool,
	verifyCreatorSuccessorAdoption,
} from "@ts-drp/node/creator-adoption";
import {
	activateCreatorSuccessorAdoption,
	reopenCreatorSuccessorAdoption,
} from "@ts-drp/node/creator-adoption-activate";
import {
	publishStagedCreatorSuccessorAdoption,
	stageCreatorSuccessorAdoption,
} from "@ts-drp/node/creator-adoption-stage";
import {
	bindCreatorLiveClose,
	type BindCreatorLiveCloseInput,
	type CreatorLiveCloseHandle,
	type CreatorLiveCloseResult,
	type CreatorLiveCloseStatus,
	type CreatorRecoveryPoolResult,
	inspectHead,
	maintainCreatorRecoveryPool,
	prepareCreatorOrdinaryReadiness,
} from "@ts-drp/node/creator-close";
import { consumeCreatorAdoptionPendingRecovery } from "@ts-drp/node/internal/creator-adoption-recover";
import { createV3SnapshotTransferOwner } from "@ts-drp/node/snapshot-transfer";
import {
	abandonV3UnresolvedAcceptedWork,
	activateV3LivePlane,
	authorizeV3NewLocalOperation,
	bindV3BlueprintLivePlane,
	bindV3CreatorSupersession,
	bindV3IngressCapacityRefusalListener,
	bindV3IngressCopyRefusalObserver,
	bindV3IngressPresentation,
	bindV3MissingDependencyRequest,
	bindV3PlaneWriteBehindPolicy,
	bindV3RetainedPrefixClosed,
	bindV3TerminalPreparation,
	carryV3PendingIngress,
	consumeV3WriteBehindPublished,
	deactivateV3LivePlaneJoined,
	diffV3AuthorSequenceVector,
	flushV3PlaneWriteBehind,
	handV3SealIngress,
	inspectV3RetainedWorkFrontier,
	inspectV3UnresolvedAcceptedWork,
	prepareV3LiveGeneration,
	prepareV3TerminalMigrationSource,
	queryV3RetainedHashes,
	readV3ApplicationProjectionOrder,
	readV3ApplicationProjectionOrderTail,
	readV3AuthorSequenceVector,
	readV3PlaneArchiveIndexRoot,
	readV3RetainedSummary,
	readV3RowsBefore,
	recoverV3LiveReplica,
	recoverV3PlaneSequenceBlockGap,
	releaseV3AdoptionIngressHold,
	releaseV3CarriedPendingIngress,
	reofferV3CarriedPendingIngress,
	republishV3RetainedTo,
	requestV3RetainedRepair,
	resolveV3ReplacedSources,
	resolveV3RetainedWorkFromFrontier,
	resumeV3PendingIssuanceIntent,
	ROOM_APPLICATION_STATE_BYTES,
	routeV3Ingress,
	routeV3RetainedIngress,
	routeV3RetainedIngressSettled,
	speculateV3IngressVertex,
	speculateV3SealedIngressVertex,
	takeCreatorRecipientBoundaryIngressWake,
	V3_LOCAL_POLICY_REFUSAL_DETAIL,
	V3_SETTLEMENT_DRAIN_TURN_ROWS,
	V3_SETTLEMENT_OWN_WINDOW_EPOCHS,
	type V3AdmittedVertexSink,
	v3AdoptionIngressHeld,
	type V3ApplicationProjectionOrder,
	type V3ApplicationProjectionOrderCursor,
	type V3ApplicationStateBound,
	type V3ApplicationStateBoundSeed,
	type V3CreatorSupersededVertex,
	type V3DeliveryGap,
	v3InstalledSettlementAdmittedThrough,
	type V3LiveDescriptor,
	type V3LocalSettlementFloor,
	type V3LocalSettlementPolicy,
	type V3MovedRowStanding,
	type V3OperationAdmissionPolicy,
	v3PlaneAuthorSequenceBlocksEnabled,
	type V3PlaneHandle,
	v3PlaneIngressSettled,
	type V3RetainedHashPage,
	type V3RetainedHashQuery,
	type V3RetainedSummary,
	v3RetainedSummaryHeld,
	type V3SettlementSourceSelectionApproval,
	type V3SettlementSourceSelectionRequest,
	type V3SourceAbandonment,
	type V3SourceAbandonmentRequest,
	type V3TerminalMigrationSource,
	type V3UnresolvedAcceptedWork,
	withV3TerminalMigrationTargetFloor,
} from "@ts-drp/node/v3-live";
import {
	type AdmittedReceivedVertexView,
	authenticateCurrentEpochAnchor,
	createAdmissionBoundTransactionalVertexIssuer,
	installCreatorAnchorTrustRoot,
	prepareBlueprintAdmission,
	type SignRegisteredVertexDigest,
} from "@ts-drp/protocol-v3";
import { withAuthoredGenesisSigningRequest } from "@ts-drp/protocol-v3/internal/owned-signing-request";
import { digestReceivedVertexPreimage } from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import { openCanonicalLatchedAclSnapshot } from "@ts-drp/protocol-v3/latched-acl";
import { ROOM_APPLICATION_STATE_DEFAULT_BYTES, roomApplicationStateLimit } from "@ts-drp/protocol-v3/room-parameters";
import { settlementProfileFor } from "@ts-drp/protocol-v3/settlement-profile";
import {
	AHE_BOUNDED_READ_LIMITS,
	type NativeReadReservation,
	parseStorageObjectId,
	type StorageObjectId,
} from "@ts-drp/storage";
import type {
	RoomHead as V3RoomHead,
	RoomHeadAuthority as V3RoomHeadAuthority,
	RoomHeadResult as V3RoomHeadAuthorityResult,
	RoomHeadInitialization as V3RoomHeadInitialization,
	RoomHeadScope as V3RoomHeadScope,
	RoomHeadState as V3RoomHeadState,
} from "@ts-drp/storage/room-head";
import { type DRPNetworkNode, type Message, MessageType, V3Envelope } from "@ts-drp/types";

import {
	type ArchiveManifest,
	archiveManifestToColdJoinPin,
	type ArchiveSegmentFetchRequest,
	type ArchiveSegmentFetchResult,
	type ArchiveSegmentTransport,
	type ArchiveSegmentWireHandler,
	combineMissingSegment,
	type CompositeArchiveSegmentTransport,
	type CompositeArchiveTransportTelemetry,
	createArchiveStorageSegmentProvider,
	createCompositeArchiveSegmentTransport,
	createHttpArchiveMirrorTransport,
	createVerifiedArchivePageSource,
} from "./internal/archive-live-bridge.js";
import {
	type ReleaseResult,
	releaseRollbackGeneration,
	type RollbackMaintenance,
	rollbackPolicyBytes,
	type RollbackReleaseRequest,
} from "./internal/archive-release.js";
import type {
	AuthorSequenceVector,
	AuthorSequenceVectorKind,
	AuthorSvDiffResult,
} from "./internal/author-sequence-vector.js";
import type { CertifiedV3RoomSession, CreateCertifiedV3RoomSessionInput } from "./internal/certified-live.js";
import { beginForegroundWork, createWorkCheckpoint, yieldToHost } from "./internal/cooperative-work.js";
import { permitsStagedCreatorCheckpointFloorAdvance } from "./internal/creator-adoption-intent.js";
import {
	type CreatorArchiveKeeper,
	keepCreatorArchive,
	storageFullReason,
	type V3RoomHistoryStorageStatus,
} from "./internal/creator-archive-keeper.js";
import { CREATOR_BOOTSTRAP_LIMITS } from "./internal/creator-capacity.js";
import {
	createCreatorClosedRollbackProofAccounting,
	CREATOR_MAINTENANCE_PROOF_MAX_BYTES,
	type CreatorLocalSessionWithdrawal,
} from "./internal/creator-closed-rollback-data.js";
import { pauseCreatorSuccessorRetainedReads } from "./internal/creator-successor-live.js";
import {
	creatorDepartedCloseAdopted,
	type CreatorSuccessorServingRouter,
	joinCreatorSuccessorServingRouter,
} from "./internal/creator-successor-serving.js";
import { type InterruptedCloseRetry, startInterruptedCloseRetry } from "./internal/interrupted-close-retry.js";
import { createLullPassScheduler } from "./internal/lull-passes.js";
import { activeMoveTrace, localMoveKey } from "./internal/move-trace.js";
import {
	createOwnMoveLedger,
	type OwnMoveExit,
	type OwnMoveHandBack,
	type OwnMoveLedger,
	type OwnMoveOverlayState,
	type OwnMoveOverlayView,
	ownMoveReplacementIndexes,
	type OwnMoveRow,
	type OwnMoveViewRow,
} from "./internal/own-move-overlay.js";
import {
	bindPeerDurableIngressGuard,
	createNetworkPeerDurableIngressGuard,
	getPeerDurableIngressGuard,
	type PeerDurableIngressGuardDiagnostics,
	type PeerDurableIngressGuardOptions,
} from "./internal/peer-ingress-guard.js";
import {
	attachPresentationIntents,
	createPresentationOverlay,
	type LocalPresentationHooks,
	type PresentationOverlay,
	type PresentationReplacedSource,
	type PresentationRow,
	type V3RoomPendingOperation,
	type V3RoomPresentationOptions,
	type V3RoomPresentationRollbackReason,
} from "./internal/presentation-overlay.js";
import {
	type RecoveryPoolAutoMaintenanceOptions,
	resolveRecoveryPoolAutoMaintenanceOptions,
	startRecoveryPoolAutoScheduler,
} from "./internal/recovery-pool-auto.js";
import { createScheduledRecoveryPoolLull } from "./internal/recovery-pool-scheduled.js";
import {
	acquireBrowserRoomWriterLock,
	type BrowserRoomWriterLockHandle,
	inspectV3PlaneHealingState,
	issueV3RestoredDeviceAuthorFence,
	type ObservedBehindFrontierRecord,
	resolveRestoredDeviceHealingDecision,
	V3RoomRestoredDeviceHealingError,
	type V3RoomRestoredDeviceHealingOptions,
	type V3RoomRestoredDeviceHealingResult,
} from "./internal/restored-device-healing.js";
import { retainedPublicationCancelled } from "./internal/retained-publication.js";
import { noteRoomOrderWork, roomOrderTailFaults } from "./internal/room-order-work.js";
import type {
	CreatorOrdinaryApplicationResourceBoundReader,
	CreatorOrdinaryApplicationResourceProjection,
	CreatorOrdinaryApplicationResourceProjectionInput,
	CreatorOrdinaryFinishingWindowLimits,
} from "./internal/runtime-reclamation.js";
import { v3RoomParametersApplicationStateLimit } from "./internal/v3-room-parameters.js";
import { type WriterChange, writerChangeEpoch, writerChangeHandler } from "./internal/writer-rotation.js";
import {
	captureV3RoomStorageHost,
	type V3RoomLocalSessionLease,
	type V3RoomLocalSessionSelector,
	type V3RoomStorageHost,
} from "./v3-room-host.js";

export type {
	PeerDurableIngressGuardDiagnostics,
	PeerDurableIngressGuardOptions,
} from "./internal/peer-ingress-guard.js";
export type {
	V3RoomPendingOperation,
	V3RoomPresentationEvent,
	V3RoomPresentationOptions,
	V3RoomPresentationRollbackReason,
	V3RoomPresentationSource,
} from "./internal/presentation-overlay.js";
export {
	V3RoomRestoredDeviceHealingError,
	type V3RoomRestoredDeviceHealingOptions,
	type V3RoomRestoredDeviceHealingRefusalReason,
	type V3RoomRestoredDeviceHealingResult,
	V3RoomWriterLockHeldError,
} from "./internal/restored-device-healing.js";

const CREATOR_INVITE_KEYS = Object.freeze([
	"detachedGenesisSignature",
	"exactCanonicalLatchedAclBytes",
	"exactCanonicalGenesisAnchorPreimageBytes",
	"exactCanonicalParametersCarrierBytes",
	"exactCanonicalProfileBytes",
	"exactCanonicalSignerSetBytes",
	"kind",
	"pinnedGenesisAnchorDigest",
	"version",
]);
const CREATOR_INVITE_BYTE_FIELDS = Object.freeze([
	"detachedGenesisSignature",
	"exactCanonicalLatchedAclBytes",
	"exactCanonicalGenesisAnchorPreimageBytes",
	"exactCanonicalParametersCarrierBytes",
	"exactCanonicalProfileBytes",
	"exactCanonicalSignerSetBytes",
] as const);
const CREATOR_INVITE_MATERIAL_KEYS = Object.freeze([...CREATOR_INVITE_BYTE_FIELDS, "pinnedGenesisAnchorDigest"]);
const UNSUPPORTED_LINEAGE_POLICY = "D110C_LINEAGE_POLICY_UNSUPPORTED";
const SETTLEMENT_MANUAL_REVIEW_MESSAGE = "v3 room settlement plan requires manual review";

/**
 * Decision row 126: the source row a durable replacement carries, and which of its moves, from the
 * vertex's authenticated settlement source (absent for an ordinary row).
 * @param vertex - A durably accepted vertex.
 * @returns The replaced source, or undefined.
 */
function replacedPresentationSource(vertex: V3RoomAcceptedVertex): PresentationReplacedSource | undefined {
	const source = vertex.settlementSource;
	if (source === undefined) return undefined;
	const { sourceDigest, fromIntent, throughIntent } = source as Record<string, unknown>;
	return typeof sourceDigest === "string" &&
		typeof fromIntent === "number" &&
		Number.isSafeInteger(fromIntent) &&
		typeof throughIntent === "number" &&
		Number.isSafeInteger(throughIntent)
		? Object.freeze({ sourceDigest, fromIntent, throughIntent })
		: undefined;
}
// Diagnostics (measurement only): wall time of each successor-install and settlement-drain stage, by
// role ("creator." / "member."), summed over this process's rooms. Nested stages overlap their parent.
const v3RoomStageTimes = new Map<string, { ms: number; count: number }>();
/**
 * Reads the stage timing diagnostics (milliseconds and entries per stage since the process started).
 * @returns A snapshot.
 */
export function readV3RoomStageTimes(): Readonly<Record<string, Readonly<{ ms: number; count: number }>>> {
	return Object.freeze(
		Object.fromEntries([...v3RoomStageTimes].map(([stage, row]) => [stage, Object.freeze({ ...row })]))
	);
}
const noteV3RoomStage = (stage: string, started: number): void => {
	const row = v3RoomStageTimes.get(stage);
	if (row === undefined) v3RoomStageTimes.set(stage, { ms: performance.now() - started, count: 1 });
	else {
		row.ms += performance.now() - started;
		row.count += 1;
	}
};
// Diagnostics (measurement only): moves a member's install carried to the next install, and carries
// that went out because no install started within V3_ROOM_ADOPTION_CARRY_START_MS.
const v3RoomCarryCounts = { carried: 0, expired: 0 };
/**
 * Reads the carry diagnostics (since the process started).
 * @returns A snapshot.
 */
export function readV3RoomCarryCounts(): Readonly<{ carried: number; expired: number }> {
	return Object.freeze({ ...v3RoomCarryCounts });
}
// Diagnostics (measurement only): how this process's settlement drains issued their replacement rows, summed
// over its rooms. `batches`/`rowsBatched`: chunks issued as one batched issuance and their rows;
// `journalBatches`: of those chunks, the ones journaled in one native write (appendAcceptedLocalBatch); `rowsSingly`:
// rows the per-row loop issued (a chunk the batch could not carry, a split row, rows the batches left);
// `retries`: a chunk refused by a moved plan and re-checked; `recoveries`: an entered chunk resumed whole;
// `fallbacks`: why a drain stopped batching (the batch's typed detail, or "retry-exhausted");
// `deferredDrains`: install drains that left their remaining replacements to the next install (rule R: the
// caller already held a newer offer, so the epoch installed was sealed); `stoppedChunks`: chunks that offer
// stopped while they signed (only the rows signed before it were committed).
const v3RoomSettlementBatchCounts = {
	batches: 0,
	rowsBatched: 0,
	journalBatches: 0,
	rowsSingly: 0,
	retries: 0,
	recoveries: 0,
	deferredDrains: 0,
	stoppedChunks: 0,
	fallbacks: new Map<string, number>(),
};
/** The settlement batch counters of this process (see v3RoomSettlementBatchCounts). */
export interface V3RoomSettlementBatchCounts {
	readonly batches: number;
	readonly rowsBatched: number;
	readonly journalBatches: number;
	readonly rowsSingly: number;
	readonly retries: number;
	readonly recoveries: number;
	readonly deferredDrains: number;
	readonly stoppedChunks: number;
	readonly fallbacks: Readonly<Record<string, number>>;
}
/**
 * Reads the settlement batch diagnostics (counts since the process started).
 * @returns A snapshot.
 */
export function readV3RoomSettlementBatchCounts(): V3RoomSettlementBatchCounts {
	const { fallbacks, ...counts } = v3RoomSettlementBatchCounts;
	return Object.freeze({ ...counts, fallbacks: Object.freeze(Object.fromEntries(fallbacks)) });
}
const noteV3RoomSettlementFallback = (reason: string): void => {
	v3RoomSettlementBatchCounts.fallbacks.set(reason, (v3RoomSettlementBatchCounts.fallbacks.get(reason) ?? 0) + 1);
};
const settlementManualReviewErrors = new WeakSet<TypeError>();
// Object framing plus the nine encoded keys and the fixed kind, digest and version values.
// The retained exact 65_536/65_537 boundary pair pins this codec-specific arithmetic.
const CREATOR_INVITE_FIXED_CANONICAL_BYTE_LENGTH = 346;
const MIGRATION_RECORD_KEYS = Object.freeze([
	"applicationStateDigest",
	"archivePolicy",
	"authorityKind",
	"exactCanonicalApplicationStateBytes",
	"kind",
	"rehearsalNonce",
	"sourceAcceptedOperationCount",
	"sourceAcceptedOperationsDigest",
	"sourceAnchorDigest",
	"sourceBlueprintDigest",
	"sourceCreatorAuthor",
	"sourceObjectId",
	"targetAnchorDigest",
	"targetBlueprintDigest",
	"targetCreatorAuthor",
	"targetImportOperationCount",
	"targetImportOperationsDigest",
	"targetObjectId",
	"version",
]);
const MIGRATION_INHERITANCE_RECORD_KEYS = Object.freeze([
	...MIGRATION_RECORD_KEYS.map((key) => (key === "exactCanonicalApplicationStateBytes" ? "applicationState" : key)),
	"targetAclDigest",
	"targetEpoch",
]);

function migrationRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
	return exactRecord(value, MIGRATION_RECORD_KEYS) ?? exactRecord(value, MIGRATION_INHERITANCE_RECORD_KEYS);
}

function migrationRecordStateBytes(record: Readonly<Record<string, unknown>>): Uint8Array {
	return normalizeApplicationStateBytes(
		record.version === 2 ? encodeCanonical(record.applicationState) : record.exactCanonicalApplicationStateBytes,
		"migration"
	);
}
const MIGRATION_ACTIVATION_DECISION_KEYS = Object.freeze([
	"activationAuthority",
	"applicationStateDigest",
	"exactCanonicalTargetCreatorInviteBytes",
	"kind",
	"migrationRecordDigest",
	"migrationRecordVertexDigest",
	"rehearsalNonce",
	"sourceAcceptedOperationCount",
	"sourceAcceptedOperationsDigest",
	"sourceAnchorDigest",
	"sourceBlueprintDigest",
	"sourceCreatorAuthor",
	"sourceObjectId",
	"targetAnchorDigest",
	"targetBlueprintDigest",
	"targetCreatorAuthor",
	"targetImportOperationCount",
	"targetImportOperationsDigest",
	"targetObjectId",
	"version",
]);

type RoomTerminalVertexClassifier = (
	input: Readonly<{
		readonly author: string;
		readonly exactReceivedCanonicalPreimageBytes: Uint8Array;
		readonly signature: Uint8Array;
		readonly vertex: AdmittedReceivedVertexView;
	}>
) => "ordinary" | "terminal-authorized" | "reject";

type RoomPlaneHandle = V3PlaneHandle &
	Readonly<{
		beginTerminalTransition(): Promise<
			| Readonly<{
					readonly ok: true;
					readonly capability: Readonly<{
						publishTerminal(
							input: Readonly<{
								readonly operations: readonly Readonly<{
									readonly logicalTime: number;
									readonly operation: Readonly<Record<string, unknown>>;
								}>[];
								readonly signRegisteredVertexDigest: SignRegisteredVertexDigest;
							}>
						): Promise<
							| Readonly<{
									readonly ok: true;
									readonly digest: string;
							  }>
							| Readonly<{
									readonly ok: false;
									readonly kind: string;
									readonly terminalIntent: "absent" | "outcome-unknown";
							  }>
						>;
						resume(): Readonly<{ readonly ok: boolean }>;
					}>;
			  }>
			| Readonly<{ readonly ok: false; readonly kind: string }>
		>;
	}>;

function requiredIntrinsicGetter(prototype: object, property: string): (this: unknown) => unknown {
	const getter = Object.getOwnPropertyDescriptor(prototype, property)?.get;
	if (getter === undefined) throw new TypeError(`required intrinsic getter is unavailable: ${property}`);
	return getter;
}

const INTRINSIC_ARRAY_BUFFER = ArrayBuffer;
const INTRINSIC_ARRAY_BUFFER_PROTOTYPE = ArrayBuffer.prototype;
const INTRINSIC_ARRAY_BUFFER_BYTE_LENGTH_GETTER = requiredIntrinsicGetter(
	INTRINSIC_ARRAY_BUFFER_PROTOTYPE,
	"byteLength"
);
const INTRINSIC_ARRAY_BUFFER_RESIZABLE_GETTER = Object.getOwnPropertyDescriptor(
	INTRINSIC_ARRAY_BUFFER_PROTOTYPE,
	"resizable"
)?.get;
const INTRINSIC_GET_PROTOTYPE_OF = Object.getPrototypeOf;
const INTRINSIC_UINT8_ARRAY = Uint8Array;
const INTRINSIC_UINT8_ARRAY_PROTOTYPE = Uint8Array.prototype;
const INTRINSIC_UINT8_ARRAY_SET = Uint8Array.prototype.set;
const INTRINSIC_TYPED_ARRAY_PROTOTYPE = INTRINSIC_GET_PROTOTYPE_OF(INTRINSIC_UINT8_ARRAY_PROTOTYPE) as object;
const INTRINSIC_TYPED_ARRAY_BUFFER_GETTER = requiredIntrinsicGetter(INTRINSIC_TYPED_ARRAY_PROTOTYPE, "buffer");
const INTRINSIC_TYPED_ARRAY_BYTE_LENGTH_GETTER = requiredIntrinsicGetter(INTRINSIC_TYPED_ARRAY_PROTOTYPE, "byteLength");
const INTRINSIC_TYPED_ARRAY_BYTE_OFFSET_GETTER = requiredIntrinsicGetter(INTRINSIC_TYPED_ARRAY_PROTOTYPE, "byteOffset");

function canonicalVarUintByteLength(value: number): number {
	let width = 1;
	let remaining = value;
	while (remaining >= 128) {
		width += 1;
		remaining = Math.floor(remaining / 128);
	}
	return width;
}

export interface V3RoomCreatorInviteMaterial {
	readonly detachedGenesisSignature: Uint8Array;
	readonly exactCanonicalLatchedAclBytes: Uint8Array;
	readonly exactCanonicalGenesisAnchorPreimageBytes: Uint8Array;
	readonly exactCanonicalParametersCarrierBytes: Uint8Array;
	readonly exactCanonicalProfileBytes: Uint8Array;
	readonly exactCanonicalSignerSetBytes: Uint8Array;
	readonly pinnedGenesisAnchorDigest: string;
}

type GenesisAnchorSigner = (digest: Uint8Array) => Promise<Uint8Array>;

export interface V3RoomCreatorInviteMaterialInput {
	readonly blueprintDigest: string;
	readonly exactCanonicalApplicationStateBytes: Uint8Array;
	readonly exactCanonicalLatchedAclBytes: Uint8Array;
	readonly exactCanonicalParametersCarrierBytes: Uint8Array;
	/**
	 * The signed trust profile, latched for the room's life. Use `creator-trusted-settlement-v1`
	 * (with a version-3 latched ACL): its settlement lets retirement drain old issued rows. The
	 * legacy `creator-trusted-v1` has no settlement and keeps every issued row, so a Writer's
	 * issuance store, seal time and per-move work grow with room age, and at high move rates a
	 * creator's move is eventually refused when its issuance maintenance proof reserve runs out.
	 */
	readonly exactCanonicalProfileBytes: Uint8Array;
	readonly exactCanonicalSignerSetBytes: Uint8Array;
	readonly objectId: string;
	readonly signGenesisAnchorDigest?: GenesisAnchorSigner;
	/** Explicit account creation owner; never an invite-derived freshness decision. */
	readonly ownedGenesis?: Readonly<{ lease: V3RoomLocalSessionLease; roomHeadAuthority: V3RoomHeadAuthority }>;
}

export type V3RoomAcceptedVertex = AdmittedReceivedVertexView;

/**
 * A Writer's own settlement as of its last install or adoption. A row of its own counts as unsettled
 * when the creator's signed settlement frontier closed the row's epoch without it (its moves did not
 * reach the creator in time). Each install re-offers such a move (a replacement in the new epoch); once
 * a move has waited `window` epochs (V3_SETTLEMENT_OWN_WINDOW_EPOCHS) it is not replaced again: its
 * original rows can never be admitted (their epochs are closed and the creator excluded them), and the
 * move is given back here so the application can offer it again as a new move.
 */
export type V3RoomSettlementStatus = Readonly<{
	/** The epoch the status was taken at (the room's epoch after that install or adoption). */
	epoch: number;
	/** Epochs since the oldest own row the creator closed an epoch without; 0 when none is waiting. */
	unsettledEpochs: number;
	window: number;
	/**
	 * Moves given back, oldest first: each was in no closed epoch and is never replaced. Each is one
	 * durable hand-back record (one operation of the last row that carried the move), listed until the
	 * row that offers it again is issued with `issue(operation, { handBack })`, whose issuance
	 * transaction consumes the record: across a crash it is either still listed or never listed again.
	 */
	undelivered: readonly Readonly<{
		/** The digest of the last row that carried the move. */
		vertexDigest: string;
		epoch: number;
		/** Exactly the one handed-back operation. */
		operations: readonly Readonly<Record<string, unknown>>[];
		/** The record's key: pass it back with the operation to consume the record. */
		handBack: V3RoomHandBack;
		/**
		 * Why the room gave it back when its replay was refused by this Writer's own admission at an
		 * install: "application-state-limit" (the room's application state limit), "admission-rejected"
		 * (the room's admission policy), or "transient-exhausted" (a transient refusal, such as input
		 * capacity or snapshot readiness, that its install's retries did not clear; offering it again
		 * later may succeed). Absent: the settlement window or the creator's frontier gave it back.
		 * Never offered again automatically.
		 */
		reason?: SettlementHandBackReason;
		/**
		 * The move's origin: the author sequence of the row the author signed when it asked for the move
		 * (replacements and reissues keep it). The listing is sorted by it, the author's order.
		 */
		originSequence: number;
		/**
		 * For a move with a displacement identity (displacedOperationIdentity of a "rebase" action): the
		 * author's newest own issued move of the same identity with a later origin, when one exists. Offered
		 * again as a new move, this older move would land after it, so the policy offers that newer move again
		 * right after this one. Durable: recomputed from the plan and the issued rows at each plan write (and
		 * after own issues), so it survives a reload. A row carrying this move's own operation is never named
		 * (decision row 120: it is this move, or an older carrier of it whose origin the plan no longer links;
		 * docs/realtime-latency/tracks/46-given-back-author-order/DESIGN.md, known issue), so a newer different
		 * move behind such a carrier is named. The same rule declines a displaced own row in the settlement
		 * drain (never replaced: its entry settles `expire` with handedBack reason "superseded").
		 */
		supersededBy?: Readonly<{ authorSequence: number; operation: Readonly<Record<string, unknown>> }>;
	}>[];
	/**
	 * Safety net (observation only), expected 0: moves the window or the creator's frontier would give
	 * back but no hand-back record was free for. The undelivered-move bound (V3RoomLocalBacklogFull)
	 * counts every move against the records, so a window expiry always fits; a nonzero value means that
	 * bound was broken, and those rows stay live (replaced again) or retained (withholding the author
	 * fence) until records are free. Counts the window's unrecorded moves, plus, while no record is
	 * free, the moves of retained rows still unresolved.
	 */
	deferred: number;
	/**
	 * This epoch's author fence is awaited (settlementAuthorFenceDecision "await-fence"): retained work
	 * waits for a frontier a later install may bring, so the fence is withheld, and new moves are refused
	 * up front with V3RoomAwaitingAuthorFence (not accepted, so not lost) until an install fences.
	 */
	awaitingFence: boolean;
	/**
	 * After a migration: own moves of the source room it can neither prove accepted nor never accepted there
	 * (signed before the author was removed and let in again, retained as unknown work, or half sent again).
	 * They are not sent, since that could put an old move over a newer one.
	 */
	unproven?: readonly Readonly<{
		vertexDigest: string;
		epoch: number;
		operations: readonly Readonly<Record<string, unknown>>[];
	}>[];
}>;

/** The key of one durable hand-back record (V3RoomSettlementStatus.undelivered). */
export type V3RoomHandBack = Readonly<{ sourceSequence: number; intent: number }>;

/**
 * The outcome of declining one given-back move (V3RoomSession.declineHandBack).
 * - "declined": this call dropped the unconsumed record in one durable plan write; the move is no
 *   longer listed and never offered again.
 * - "consumed": a row offering the move again already consumed the record; nothing changed.
 * - "absent": no such record (never given back, or already declined); nothing changed.
 */
export type V3RoomHandBackDecline = Readonly<{ kind: "declined" | "consumed" | "absent"; handBack: V3RoomHandBack }>;

/**
 * Why an application declines a given-back move (V3RoomSession.declineHandBack): "superseded", a newer
 * own move of its identity stands in its place; "application-state-limit" or "admission-rejected", the
 * room refused its reissue for that lasting reason (V3RoomHandBackRefused); "application", any other
 * reason of the application's. The member's view reports it with the move's exit.
 */
export type V3RoomHandBackDeclineReason =
	| "superseded"
	| "application-state-limit"
	| "admission-rejected"
	| "application";
const HAND_BACK_DECLINE_REASONS: readonly V3RoomHandBackDeclineReason[] = Object.freeze([
	"superseded",
	"application-state-limit",
	"admission-rejected",
	"application",
]);

/** Options of one issued move. */
export type V3RoomIssueOptions = Readonly<{
	/** The move is the given-back operation of this record; its row consumes the record. */
	handBack?: V3RoomHandBack;
}>;

export interface V3RoomAcceptedOperation {
	readonly author: string;
	readonly authorSequence: number;
	readonly logicalTime: number;
	readonly operation: Readonly<Record<string, unknown>>;
	readonly operationCount: number;
	readonly operationIndex: number;
	readonly vertexDigest: string;
}

export interface V3RoomProjectionAuthority {
	readonly transportPeerAuthors: readonly Readonly<{ readonly author: string; readonly peerId: string }>[];
	readonly writerAuthors: readonly string[];
}

export interface V3RoomSuccessorAuthority {
	readonly aclDigest: string;
	readonly anchorDigest: string;
	readonly epoch: number;
	readonly genesisAnchorDigest: string;
	readonly lifecycle: "active";
	readonly objectId: string;
	/** The profile the room's genesis signed. */
	readonly profileId: "creator-trusted-v1" | "creator-trusted-settlement-v1";
}

export type {
	V3RoomHead,
	V3RoomHeadAuthority,
	V3RoomHeadAuthorityResult,
	V3RoomHeadInitialization,
	V3RoomHeadScope,
	V3RoomHeadState,
};

export interface V3RoomMigrationProjection {
	readonly exactCanonicalApplicationStateBytes: Uint8Array;
	readonly importOperations: readonly Readonly<Record<string, unknown>>[];
}

export interface V3RoomMigrationCapability<Projection extends V3RoomProjectionAuthority = V3RoomProjectionAuthority> {
	/** Inherit exact creator-authenticated state through the signed migration record, not ordinary import admission. */
	readonly inheritAuthenticatedState?: true;
	/** Explicit, directional upgrade. Both applications must opt in to the digest pair. */
	readonly upgradeTarget?: V3RoomApplication<Projection>;
	readonly upgradeSource?: Readonly<{ blueprintDigest: string }> &
		Pick<V3RoomMigrationCapability<Projection>, "canonicalStateBytes" | "containsInheritedOperation" | "prepare">;
	/** Recognize exact historical work only within already authenticated inherited state. */
	containsInheritedOperation?(
		operation: Readonly<Record<string, unknown>>,
		exactCanonicalStateBytes: Uint8Array,
		context?: Readonly<{ sourceAuthor: string }>
	): boolean;
	canonicalStateBytes(projection: Projection): Uint8Array;
	prepare(
		accepted: readonly V3RoomAcceptedOperation[],
		exactCanonicalSourceStateBytes?: Uint8Array
	): V3RoomMigrationProjection;
}

export interface V3RoomMigrationRehearsalInput {
	readonly rehearsalNonce: Uint8Array;
	readonly targetCreatorInvite: string | V3RoomCreatorInviteMaterial;
}

export interface V3RoomMigrationRehearsalReceipt {
	readonly activated: false;
	readonly applicationStateDigest: string;
	readonly exactCanonicalRecordBytes: Uint8Array;
	readonly importedOperationCount: number;
	readonly recordDigest: string;
	readonly recordVertexDigest: string;
	readonly targetAnchorDigest: string;
}

export interface V3RoomMigrationActivationInput {
	readonly exactCanonicalRecordBytes: Uint8Array;
	readonly recordVertexDigest: string;
	readonly targetCreatorInvite: string | V3RoomCreatorInviteMaterial;
}

export interface V3RoomMigrationActivationReceipt {
	readonly activated: true;
	readonly activationDecisionDigest: string;
	readonly activationVertexDigest: string;
	readonly targetAnchorDigest: string;
}

/**
 * A migrated room's own last epoch, which its session no longer shows (it forwards to the target).
 * The creator keeps offering that epoch's successor: a member still behind it finds the move only there.
 */
export type V3RoomMigrationSource = Readonly<{ objectId: string }> &
	Pick<V3RoomSession, "authority" | "connectedPeers" | "exportCreatorSuccessor"> &
	Required<Pick<V3RoomSession, "currencyStatement">>;

export interface V3RoomEphemeralAuthorizationProvider {
	authorForPeer(peerId: string): string | undefined;
	currentAuthority():
		| Readonly<{
				readonly aclDigest: string;
				readonly anchorDigest: string;
				readonly epoch: number;
				readonly objectId: string;
		  }>
		| undefined;
	isCurrentWriter(author: string): boolean;
}

export interface V3RoomTransport {
	readonly networkNode: DRPNetworkNode;
	/** Optional (SB9): advertise authorSequenceBlocks: 1 support for `author` on live room connections. */
	advertiseAuthorSequenceBlocks?(author: string): void;
	/** Optional (SB9): authors that have advertised authorSequenceBlocks: 1 support on live room connections. */
	peerSequenceBlocksSupport?(): ReadonlySet<string>;
	/** Optional (Phase 7a): register local handler serving bounded archive manifest and segment fetches to peers. */
	setArchiveSegmentHandler?(handler: ArchiveSegmentWireHandler | undefined): void;
	/** Optional (Phase 7a): request a bounded archive manifest from a connected peer (0 segment bytes). */
	requestArchiveManifest?(
		peerId: string,
		options?: Readonly<{ signal?: AbortSignal }>
	): Promise<ArchiveManifest | null>;
	/** Optional (Phase 7a): request one root-pinned archive segment leaf and Merkle inclusion proof from a peer. */
	requestArchiveSegment?(
		peerId: string,
		request: Readonly<{
			archiveRootDigest: string;
			archiveIndexSize: number;
			leafIndex: number;
			expectedSegmentDigest?: string;
			readMode?: ArchivePageReadMode;
		}>,
		options?: Readonly<{ signal?: AbortSignal }>
	): Promise<ArchiveSegmentFetchResult>;
	close(): void | Promise<void>;
	openEphemeral(provider: V3RoomEphemeralAuthorizationProvider, options: EphemeralChannelOptions): EphemeralChannel;
	requestRetainedHistory(): void;
	/**
	 * Optional: ask the creator for its retained history now, rate limited by the transport.
	 * The room asks when a received vertex waits for a missing dependency and after it
	 * installs a successor. A no-op on the creator and after close; it must not throw.
	 */
	requestMissingRetainedHistory?(): void;
	/**
	 * Optional (Track AA): a delivery gap the room's live plane reports (a refused or missing
	 * copy and the peer that sent it, the plane's capacity, its retirement). A bounded,
	 * advisory repair request; it grants nothing and must not throw.
	 */
	requestDeliveryRepair?(gap: V3DeliveryGap): void;
	setIngressHandler(
		ingressId: string,
		liveHandler: (message: Message) => void,
		retainedHandler: (message: Message) => void
	): void;
	setRetainedPublisher(publisher: (targetPeerId?: string, summary?: V3RetainedSummary) => Promise<void>): void;
	/**
	 * Optional (track 51 f): this room's retained summary, which the transport sends with each
	 * retained-history request it makes (`read`), and whether this room already holds every row a
	 * requesting peer's summary says that peer holds (`held`; false asks that peer back).
	 */
	setRetainedSummary?(
		provider: Readonly<{
			read(): V3RetainedSummary | undefined;
			held(summary: V3RetainedSummary): boolean;
			/** Decision row 264: no received row still waits in this room's ingress (its durable admission included). */
			settled?(): boolean;
		}>
	): void;
	/** Optional (Wave 2 Rank 8): negotiated binary AuthorSequenceVector v2 sync with windowed delta batches. */
	setAuthorSequenceVectorSync?(
		provider:
			| Readonly<{
					read(kind: AuthorSequenceVectorKind): AuthorSequenceVector | undefined;
					diff(remoteSv: AuthorSequenceVector): AuthorSvDiffResult | Promise<AuthorSvDiffResult>;
					admitEnvelope?(message: Message): Promise<void>;
			  }>
			| undefined
	): void;
	/** Local health observation only; never portable admission or convergence authority. */
	setControlPlaneObservationProvider?(
		provider: () =>
			| Readonly<{
					objectId: string;
					epoch: number;
					anchorDigest: string;
					aclDigest: string;
					authenticatedPeerIds: readonly string[];
					localState: "installed" | "transitioning";
			  }>
			| undefined
	): void;
	/** Optional: configure per-peer durable vertex DoS guard options on this room transport. */
	configurePeerIngressGuard?(options: PeerDurableIngressGuardOptions): void;
	/** Optional: read detached per-peer durable ingress DoS guard diagnostics. */
	readPeerIngressGuardDiagnostics?(): PeerDurableIngressGuardDiagnostics | undefined;
	requestSettlementSourceAuthorization?(
		request: Readonly<{ exactCanonicalSelectionBytes: Uint8Array; digest: Uint8Array }>,
		options?: Readonly<{ signal?: AbortSignal }>
	): Promise<Uint8Array>;
	setSettlementSourceAuthorizer?(
		authorizer: (
			request: Readonly<{
				exactCanonicalSelectionBytes: Uint8Array;
				digest: Uint8Array;
				authenticatedRequesterPeerId: string;
				signal: AbortSignal;
			}>
		) => Promise<Uint8Array>
	): void;
}

export interface V3RoomApplication<Projection extends V3RoomProjectionAuthority = V3RoomProjectionAuthority> {
	/** Optional pure, artifact-bound LOCAL planning bound. Undefined retains the
	 * exact original forecast; this is not shared operation validity.
	 *
	 * The room's application state limit also reads it: where its incremental projection covers the
	 * epoch's base (its base quote is within the limit), each node's local admission refuses a move
	 * whose quoted bound passes the limit, instead of folding the exact state (the creator's refusal
	 * is the authoritative one; a Writer's is advisory). So the state a room can actually reach near
	 * its limit is bounded by this bound, not by the exact encoding: a conservative bound (Grid's
	 * keeps the widest version of each re-placed block) refuses some moves whose exact state would
	 * fit. A bound must dominate every exact state it covers; one that does not surfaces at the seal
	 * as APPLICATION_STATE_BOUND_UNSOUND. Where the projection is absent or declines (undefined), the
	 * room keeps the exact fold. */
	readonly readOrdinaryApplicationResourceBound?: CreatorOrdinaryApplicationResourceBoundReader;
	/** Local capacity ceilings, not an acceptance promise. Explicit preparation
	 * may certify a smaller window; ordinary calls meter that window and refuse
	 * before effects when exhausted. A synchronous selector runs only when a
	 * genuine epoch is bound/reopened, never on ordinary calls; its result is
	 * captured by that close owner. Does not alter authenticated validity. */
	readonly ordinaryFinishingWindow?:
		| CreatorOrdinaryFinishingWindowLimits
		| ((
				context: Readonly<{
					objectId: string;
					epoch: number;
				}>
		  ) => CreatorOrdinaryFinishingWindowLimits);
	/** Requester access only; snapshot sources and application writes remain separately authenticated. */
	readonly snapshotReadPolicy?: "authenticated-public" | "current-writers";
	readonly batchableOperationActions: readonly string[];
	/**
	 * Optional host-local opt-in (Owner #35, SB4): actions permitted to sign from reserved sequence
	 * blocks and write behind. Must be a frozen subset of `batchableOperationActions` whose
	 * `displacementPolicies[action]` is `"expire"`, `"rebase"`, or `"transform"` (NEVER `"manual-review"`).
	 * Active ONLY when the room's authenticated parameters carry `authorSequenceBlocks === 1`.
	 */
	readonly writeBehindOperationActions?: readonly string[];
	readonly bootstrapOperation: Readonly<Record<string, unknown>>;
	readonly canonicalBlueprintPackageBytes: Uint8Array;
	readonly catalog: Parameters<typeof prepareV3LiveGeneration>[0]["catalog"];
	/** Reconstruct NEW signed genesis only; authenticated inherited state remains separately owned by migration. */
	createGenesisApplicationStateBytes?(
		context: Readonly<{ objectId: string; exactCanonicalLatchedAclBytes: Uint8Array }>
	): Uint8Array;
	displacedOperationIdentity(operation: Readonly<Record<string, unknown>>): string;
	readonly displacementPolicies: Readonly<Record<string, "expire" | "manual-review" | "rebase" | "transform">>;
	/**
	 * Actions the application issues but does not batch, and that are lost when the epoch closes without
	 * them (Grid: a trade, whose proof is signed for one epoch). Without its name here or a policy above, a
	 * displaced operation refuses every later install of the author's room.
	 */
	readonly expiringOperationActions?: readonly string[];
	readonly migration?: V3RoomMigrationCapability<Projection>;
	/** Throw a direct TypeError only when authenticated product fields are invalid. */
	projectAcceptedOperations(input: V3RoomProjectionInput): Projection;
	/**
	 * Optional (P1, docs/realtime-latency/tracks/51-p1-projection-fold): declares the projection a left fold of the
	 * epoch's operations in the room's projection order, and supplies its step. The law: for every authenticated base
	 * and operation lists `a` and `b`,
	 *
	 *   foldAcceptedOperations({ projection: projectAcceptedOperations({ authenticatedBase, currentEpochOperations: a }),
	 *                            operations: b })
	 *   equals projectAcceptedOperations({ authenticatedBase, currentEpochOperations: [...a, ...b] }).
	 *
	 * The step must be deterministic, must not mutate `projection` or the operations (the room may still hold the
	 * projection for readers), and must throw a direct TypeError exactly where the full projection would refuse.
	 *
	 * The room calls it only with the projection it holds for the current epoch's authenticated base, and only when
	 * every operation in `b` sorts after every operation already folded (the steady state: one new move). A late
	 * operation, a throwing step, an epoch change, a reopen, a rebase or displacement, and presentation rows all take
	 * the full `projectAcceptedOperations`. The carried projection lives in memory for one epoch and is never
	 * authority (G10). Declaring this member makes `migration.canonicalStateBytes` required: the room's debug
	 * cross-check (TS_DRP_DEBUG_PROJECTION_FOLD=1) compares each fold's state bytes with the full projection's.
	 */
	foldAcceptedOperations?(input: V3RoomProjectionFoldInput<Projection>): Projection;
	transformDisplacedOperation?(operation: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>>;
}

/** The input of {@link V3RoomApplication.foldAcceptedOperations}. */
export interface V3RoomProjectionFoldInput<Projection> {
	/** A projection the application produced (by projection or fold) over the current authenticated base. */
	readonly projection: Projection;
	/** Operations that sort after every operation already folded into `projection`, in the room's order. */
	readonly operations: readonly V3RoomAcceptedOperation[];
}

export interface V3RoomAuthenticatedProjectionBase {
	readonly blueprintDigest: string;
	readonly epoch: number;
	readonly exactCanonicalApplicationStateBytes: Uint8Array;
	readonly objectId: string;
	readonly stateDigest: string;
}

export interface V3RoomProjectionInput {
	readonly authenticatedBase: V3RoomAuthenticatedProjectionBase | undefined;
	readonly currentEpochOperations: readonly V3RoomAcceptedOperation[];
}

export interface CreateV3RoomSessionInput<Projection extends V3RoomProjectionAuthority = V3RoomProjectionAuthority> {
	/** Narrows local custody; does not grant operation or portable wire authority. */
	readonly receiveOnly?: true;
	readonly storageHost: V3RoomStorageHost;
	readonly application: V3RoomApplication<Projection>;
	readonly author: string;
	readonly creatorFinalitySigner?: BindCreatorLiveCloseInput["signer"];
	/** Trusted companion supplying the committed mirror floor and logical release transaction. */
	readonly rollbackMaintenance?: RollbackMaintenance;
	/** Exclusive local archive custody for this exact session scope; not portable authority.
	 * The room joins admitted work and closes the returned store at shutdown. */
	openCreatorArchive?(
		scope: Readonly<{ databaseName: string; objectId: string; pinnedGenesisAnchorDigest: string }>
	): Promise<NonNullable<BindCreatorLiveCloseInput["archive"]>>;
	/**
	 * Optional (SB9, Owner #35): enables epoch-boundary rollout of `authorSequenceBlocks: 1` for
	 * existing rooms created without it in genesis parameters. Activates ONLY at an epoch boundary
	 * when every current ACL member advertises support.
	 */
	readonly authorSequenceBlocksRollout?: boolean;
	/** Optional (SB9): additional callback reporting authors that advertised sequence-block support. */
	memberSequenceBlocksSupport?(): ReadonlySet<string>;
	readonly creatorInvite: string | V3RoomCreatorInviteMaterial;
	/** Explicit fixed-creator signature over the exact source/target request; independently verified by the source owner. */
	authorizeSettlementSource?(
		request: Readonly<{ exactCanonicalSelectionBytes: Uint8Array; digest: Uint8Array }>
	): Promise<Uint8Array>;
	/** Explicit decision only: this callback must settle when cancellationSignal aborts. */
	approveSettlementSourceSelection?(request: V3SettlementSourceSelectionApproval): Promise<boolean>;
	createOperationAdmissionPolicy?(
		context: Readonly<{
			readonly aclDigest: string;
			readonly anchorDigest: string;
			readonly epoch: number;
			readonly objectId: string;
			readonly authenticatedApplicationStateBytes?: Uint8Array;
			readonly authenticatedClosedApplicationStateBytes?: Uint8Array;
			readonly exactCanonicalLatchedAclBytes?: Uint8Array;
			readonly authenticatedSettlementFrontiers?: readonly (readonly [
				author: string,
				admissionEpoch: number,
				terminalThrough: number | null,
			])[];
			/** The room's application state limit in canonical bytes; the room refuses any operation past it. */
			readonly maxApplicationStateBytes?: number;
		}>
	): V3OperationAdmissionPolicy;
	readonly databaseName: string;
	readonly initialLogicalTime: number;
	readonly issuanceDatabaseName: string;
	readonly migrationDatabaseNamespace?: string;
	readonly objectId: string;
	openTransport(objectId: string): V3RoomTransport;
	/**
	 * Authenticated replayable notification attempt, not an exactly-once external commit.
	 * Persistent consumers deduplicate side effects by authenticated vertex digest.
	 * Rejection fails the current session closed; failure, crash or cold reopen may replay notifications.
	 */
	onAcceptedVertex(vertex: AdmittedReceivedVertexView): void | Promise<void>;
	/**
	 * Creator: a received move was refused at a capacity a rollover clears, with the typed reason
	 * (ISSUANCE_CAPACITY_FORECAST_EXCEEDED, or CREATOR_ARCHIVE_PREDECESSOR_DIFFERS after a reload
	 * inside a rollover). Local observation only: the move stays held and its
	 * Writer offers it again; a rollover policy may seal sooner (examples/v3-room rollover `refused`).
	 */
	onIngressCapacityRefusal?(reason: string): void;
	onMigrationTarget?(session: V3RoomSession<Projection>, objectId: string, source: V3RoomMigrationSource): void;
	/**
	 * Observation only: typed diagnostics of paths the room is not expected to reach
	 * (V3RoomDiagnosticEvent). Never alters the room's behaviour; a throwing hook is ignored.
	 */
	onDiagnostic?(event: V3RoomDiagnosticEvent): void;
	onProjection(projection: Projection): void;
	/**
	 * Opt-in local view (docs/realtime-latency/tracks/47-own-move-overlay): `onProjection`'s projection with
	 * this author's own moves that are not in it yet folded after it, in the order the room will give them:
	 * accepted moves the last epoch closed without (displaced, or given back) until they are signed again,
	 * and the moves its application keeps (setPendingLocalMoves). An accepted move is therefore in every view
	 * until it settles or is declined. `pending` names the moves shown that way: everything else in the view
	 * is in `onProjection`'s projection, and a pending move must not be shown as confirmed. Called after
	 * every `onProjection` (once, after the last, for those of one install or reopening) and whenever those moves
	 * change; with none it is the same projection object. An
	 * application that renders own moves renders this and not `onProjection`, whose projection lacks them
	 * for a moment at every install. Display only: it is never signed, sent, stored or hashed, and never feeds
	 * admission, ACL, migration or any authority check. A pending move the projector refuses is left out and
	 * reported (`view-projection-refused`).
	 */
	onViewProjection?(projection: Projection, pending: readonly V3RoomOwnPendingMove[]): void;
	readonly publicKeyBytes: Uint8Array;
	readonly rebaseSourceInvite?: string | V3RoomCreatorInviteMaterial;
	/** Original host custody for an invite-authorized same-object rebase; names/floors grant no protocol permission. */
	readonly rebaseSourceStorage?: Readonly<{ databaseName: string; roomHeadAuthority: V3RoomHeadAuthority }>;
	readonly roomHeadAuthority: V3RoomHeadAuthority;
	readonly signRegisteredVertexDigest: SignRegisteredVertexDigest;
	/**
	 * Opt-in automatic `maintainRecoveryPool()` at observed idle lulls (creator
	 * only). Activity resets the idle clock and busy results back off; the next
	 * seal keeps its inline maintenance as the hard-cap backstop. Moves that arrive while it
	 * runs wait for its step in flight and are admitted before its next step; none are dropped.
	 */
	readonly recoveryPoolAutoMaintenance?: RecoveryPoolAutoMaintenanceOptions;
	/**
	 * On by default on every host (owner decision 2026-11-22; `false` opts out): run
	 * `maintainRecoveryPool()` once per epoch, queued in the lifecycle FIFO right after this
	 * session's creator adoption or recipient install (receive-only included), before any later
	 * transition. No idle trigger. A later lull call in an epoch whose lull settled gets that
	 * result without a second lull, and the idle scheduler skips that epoch. One lull per close
	 * keeps the pool turnover out of the next close (Track 50). The next seal keeps its inline
	 * maintenance as the hard-cap backstop. Moves that arrive while it runs wait for its step in
	 * flight and are admitted before its next step (decision row 118); none are dropped.
	 */
	readonly recoveryPoolScheduledLull?: boolean;
	/** Sync before sending: how long a not-yet-current move is held (default V3_ROOM_NOT_YET_CURRENT_HOLD_MS). */
	readonly localIssueCurrencyHoldMs?: number;
	/**
	 * Creator restore currency (user decision 2026-11-10): how a creator that reopens from storage asks
	 * the room's members for their view before it signs anything (examples/v3-room successor delivery's
	 * `creatorMemberView`). Without it a reopened creator is current at once, as before.
	 */
	readonly creatorMemberView?: V3RoomCreatorMemberView;
	/**
	 * Creator restore currency: how long a reopened creator holds finality-key signatures (seal,
	 * adoption, recovery) when no member attested a view (default V3_ROOM_CREATOR_RESTORE_CURRENCY_BOUND_MS).
	 */
	readonly creatorRestoreCurrencyBoundMs?: number;
	/**
	 * Creator restore currency: how long a reopened creator gives each peer it asked to answer, from the
	 * ask (default V3_ROOM_CREATOR_RESTORE_ANSWER_BOUND_MS).
	 */
	readonly creatorRestoreCurrencyAnswerBoundMs?: number;
	/**
	 * Creator restore currency: how long, from open, a reopened creator whose stored roster names other
	 * members holds its first move while its connectivity is unresolved (default
	 * V3_ROOM_CREATOR_RESTORE_HOLD_MS).
	 */
	readonly creatorRestoreCurrencyHoldMs?: number;
	/**
	 * Opt-in speculative presentation: local moves show at once, remote moves
	 * show once authenticated (signature + current Writer), both before durable
	 * admission. Memory-only and display-only; projection() stays authoritative.
	 */
	readonly presentation?: V3RoomPresentationOptions<Projection>;
}

export interface V3RoomIssueReceipt {
	/**
	 * Settles when the move is first shown, or with undefined when the move was
	 * not speculated (outside `speculate`, or overlay full) and issue() completed.
	 * Rejects if it rolls back first.
	 */
	readonly visible: Promise<V3RoomPendingOperation | undefined>;
	/** Settles atomically with the durable projection that contains it (undefined as for `visible`). */
	readonly durable: Promise<Readonly<{ vertexDigest: string; authorSequence: number }> | undefined>;
	readonly published: Promise<void>;
}

/**
 * A successor the creator's session adopted by itself, not through a host's `adoptCreatorSuccessor`:
 * `"retry"` is its own retry of an interrupted close (a failed or killed close is sealed again and its
 * successor adopted with no host call). A host that announces successors (the rollover policy's
 * `publishSuccessor`) exports and publishes it, since no host call returned it.
 */
export type V3RoomCreatorAdoption = Readonly<{ epoch: number; source: "retry" }>;

/** Options of one `adoptCreatorSuccessor` call (decision row 117). */
export type V3RoomAdoptionOptions = Readonly<{
	/** Called once with the successor's offer when the adoption opens its serving at activation. */
	onServing?(offer: CreatorSuccessorOffer): void;
}>;

export interface V3RoomSession<Projection extends V3RoomProjectionAuthority = V3RoomProjectionAuthority> {
	/** Ordinary close retains custody; explicit retirement permanently abandons this local incarnation only. */
	readonly localSession?: Readonly<{ selector: V3RoomLocalSessionSelector; retire(): Promise<void> }>;
	readonly invite: string;
	readonly objectId: string;
	readonly roomId: string;
	readonly trustStatus: "Creator-trusted; not Byzantine-fault-tolerant.";
	/**
	 * Adopts the creator's sealed successor. Decision row 117: once the Adopted successor is active
	 * and its projection committed, the room serves its material while the adoption's tail
	 * (publication, settlement drain, readiness) runs behind an ingress hold, and hands the offer of
	 * the serving its seal installed to `onServing` (a host announces it then). The promise settles
	 * after the tail. With no such serving, `onServing` is not called and the host exports after the
	 * adoption.
	 */
	adoptCreatorSuccessor(options?: V3RoomAdoptionOptions): Promise<void>;
	authorizeSettlementSourceSelection(request: V3SettlementSourceSelectionRequest): Promise<Uint8Array>;
	exportCreatorSuccessor(): Promise<CreatorSuccessorOffer>;
	/**
	 * Installs the creator's successor. `currency` is the creator's statement for the offered epoch
	 * (sync before sending, live install rule): a session that is not yet current installs only
	 * with it, and only above this author's live frontier in it; a current session ignores it.
	 */
	installCreatorSuccessor(input: V3RoomCreatorSuccessorInstallRequest): Promise<void>;
	promoteCreatorCheckpoint(input: Readonly<{ closedEpoch: number }>): Promise<void>;
	authority(): V3RoomSuccessorAuthority | null;
	/** Stops this session and its migration target. A failed final save or cleanup
	 * rejects after teardown. Repeated calls join the same terminal result. */
	close(): Promise<void>;
	/** Flushes any unsaved local write-behind rows to durable storage before returning. */
	flushWriteBehind?(): Promise<void>;
	/** Physical peers on this live room topic; routing presence is not protocol authority. */
	connectedPeers(): readonly string[];
	/**
	 * Phase 7a: returns the certified `archiveIndexRoot` digest pinned in this session's active
	 * epoch anchor (empty Merkle root at epoch 0; advances monotonically on archived epoch closes).
	 */
	archiveRootDigest?(): string;
	releaseRollbackGeneration?(request: Omit<RollbackReleaseRequest, "maintenance">): Promise<ReleaseResult>;
	/**
	 * Phase 7a: reads the bounded archive manifest (0 segment bytes) from local archive custody
	 * or connected peers/mirror, verifying that its root matches `archiveRootDigest()`.
	 */
	readArchiveManifest?(
		options?: Readonly<{ peerIds?: readonly string[]; mirror?: ArchiveSegmentTransport; signal?: AbortSignal }>
	): Promise<ArchiveManifest | null>;
	/**
	 * Phase 7a: creates an on-demand, root-pinned `ArchiveSegmentTransport` over live peers
	 * (`room-network`) and/or a pluggable mirror, starting with 0 bootstrap archive bytes.
	 */
	createArchiveSegmentTransport?(
		options?: Readonly<{
			peerIds?: readonly string[];
			mirror?: ArchiveSegmentTransport;
			limits?: ArchiveLimits;
			verifySegmentsBeforeAccept?: boolean;
		}>
	): ArchiveSegmentTransport;
	/** Explicit retained-window coverage; continuation metadata grants no authority. */
	queryRetainedHashes(input: V3RetainedHashQuery): Promise<V3RetainedHashPage>;
	/** Scheduling acknowledgement, not a claim that peers have converged. */
	requestRetainedRepair(input?: Readonly<{ targetPeerId?: string }>): Promise<Readonly<{ kind: "scheduled" }>>;
	activateMigration(input: V3RoomMigrationActivationInput): Promise<V3RoomMigrationActivationReceipt>;
	inspectDurableHead(): ReturnType<CreatorLiveCloseHandle["inspectDurableHead"]>;
	issue(operation: Readonly<Record<string, unknown>>, options?: V3RoomIssueOptions): Promise<void>;
	/**
	 * Opt-in (`presentation`) staged issue: `visible` settles once the move is in
	 * speculativeProjection(), `durable` once the durable projection contains it,
	 * `published` exactly when issue() would. A refused move rejects `durable` and
	 * `published` and rolls back with a reason; the durable path is unchanged.
	 */
	issueWithReceipt(operation: Readonly<Record<string, unknown>>): V3RoomIssueReceipt;
	openEphemeral(options: EphemeralChannelOptions): EphemeralChannel;
	/**
	 * Opt-in: sends display-only intents for local pending moves on an authenticated
	 * ephemeral channel and shows peers' intents as pending. Intents carry no
	 * signature and can never become vertices; they expire or yield to the signed move.
	 */
	bindPresentationIntents(channel: EphemeralChannel, options?: Readonly<{ key?: string }>): () => void;
	/** Memory-only pending moves in speculative order; empty without `presentation`. */
	pendingOperations(): readonly V3RoomPendingOperation[];
	/** Durable accepted work whose commitment is unknown after reattachment. */
	unresolvedAcceptedWork(): Promise<readonly V3UnresolvedAcceptedWork[]>;
	/**
	 * This author's own settlement against the creator, as of the last install or adoption: how many
	 * epochs its oldest own row has waited without the creator's signed settlement, and the moves the
	 * settlement window gave back. Observation only (absent on room stubs). See V3RoomSettlementStatus.
	 */
	settlementStatus?(): V3RoomSettlementStatus;
	/**
	 * Declines one given-back move (a record of settlementStatus().undelivered) the application will not
	 * offer again, typically after `issue(operation, { handBack })` was refused for a lasting reason
	 * (V3RoomHandBackRefused.reason). One durable settlement plan write drops exactly that unconsumed
	 * record: the move is never listed or offered again, and its backlog slot is free. Across a crash the
	 * record is either still listed or gone. A record already consumed by a reissued row, or absent, is
	 * left as it is and reported ("consumed" / "absent"). Absent on room stubs.
	 */
	declineHandBack?(
		handBack: V3RoomHandBack,
		options?: Readonly<{ reason?: V3RoomHandBackDeclineReason }>
	): Promise<V3RoomHandBackDecline>;
	/**
	 * Explicit, terminal local-author abandonment of one durable unresolved,
	 * never-published accepted source. Owned local sessions only; it signs an
	 * exact expiry receipt with the session key and records it in the native
	 * settlement plan. It never publishes, fences, or grants Writer.
	 */
	abandonUnresolvedAcceptedWork(input: V3SourceAbandonmentRequest): Promise<V3SourceAbandonment>;
	/** Admin-only. Stage writer replacement or emergency removal for the next epoch. */
	stageWriterChange(change: WriterChange): Promise<void>;
	previewLatchedAcl(): Readonly<Record<string, unknown>>;
	projection(): Projection;
	/**
	 * Display-only view: projection() followed by memory-only pending moves.
	 * Those are pendingOperations() and, with it, this author's own moves of `onViewProjection` (named there).
	 * It never feeds admission, ACL, ephemeral or seal authority, and it is the
	 * same object as projection() whenever nothing is pending.
	 */
	speculativeProjection(): Projection;
	/**
	 * The moves the application keeps and has not offered to the room (a rollover policy's kept
	 * moves), in its request order, for `onViewProjection`. Replaces the previous list. Display only:
	 * nothing is issued, signed or stored. Absent on room stubs.
	 */
	setPendingLocalMoves?(moves: readonly V3RoomPendingLocalMove[]): void;
	rehearseMigration(input: V3RoomMigrationRehearsalInput): Promise<V3RoomMigrationRehearsalReceipt>;
	/**
	 * Optional early bounded-recovery turnover at a caller-chosen lull (soft
	 * watermark). It starts only on a quiescent room (no pending remote ingress)
	 * and otherwise reports `deferred`. Local issues and remote moves arriving
	 * while it runs wait in order and are admitted right after it with the full
	 * original checks. The next seal keeps its inline maintenance as backstop.
	 */
	maintainRecoveryPool(): Promise<CreatorRecoveryPoolResult>;
	sealEpoch(): Promise<CreatorLiveCloseResult>;
	status(): CreatorLiveCloseStatus;
	/**
	 * Creator: every successor this session adopts by itself (V3RoomCreatorAdoption), reported once
	 * the adoption completed, to each listener registered then. A listener's throw is contained.
	 * @returns Unsubscribe.
	 */
	onAdopted?(listener: (adoption: V3RoomCreatorAdoption) => void): () => void;
	/**
	 * Creator: whether the room's history can still be saved. While it cannot, the room accepts no message, from
	 * anyone, and closes no epoch; nothing is lost, and it continues by itself once there is room again (received
	 * moves it had to refuse are kept, within its input bounds, and admitted then).
	 */
	historyStorage?(): V3RoomHistoryStorageStatus;
	/**
	 * Every change of `historyStorage()`. A listener's throw is contained.
	 * @returns Unsubscribe.
	 */
	onHistoryStorage?(listener: (status: V3RoomHistoryStorageStatus) => void): () => void;
	/**
	 * Sync before sending: "current" once this session may sign new moves. A writer that reopened
	 * its own lineage from storage is "not-yet-current" until it installs a creator successor in this
	 * session or confirms the creator's currency statement.
	 */
	localIssueCurrency?(): "current" | "not-yet-current";
	/** Creator: its currency statement (current epoch and admitted frontiers) for a member to confirm. */
	currencyStatement?(): V3RoomCurrencyStatement;
	/** Member: confirms the creator's statement (see V3RoomCurrencyStatement for its authenticity). */
	confirmCurrent?(statement: V3RoomCurrencyStatement): Promise<V3RoomCurrencyResult>;
	/**
	 * Creator restore currency: "checking" while a creator that reopened from storage waits for its
	 * connected members' view (it signs nothing); "provisional" when no member attested a view yet (no
	 * peer connected, or none answered within the answer bound): it signs moves but not with the
	 * finality key, and a member's later view is still checked; "refused" once a member proved newer
	 * creator-signed state (it signs nothing more in this session); "current" otherwise.
	 */
	creatorCurrency?(): "current" | "provisional" | "checking" | "refused";
	/** Member: the creator-signed material this replica holds, for a reopened creator's check. */
	creatorCurrencyEvidence?(): Promise<V3RoomCreatorCurrencyEvidence>;
	/**
	 * Creator move equivocation recovery: set once this creator saw another incarnation of its key (a
	 * member's newer creator-signed view, or a vertex under its key that it did not sign). See
	 * V3RoomCreatorSupersession.
	 */
	creatorSupersession?(): V3RoomCreatorSupersession | undefined;
	/**
	 * Operator only, and only once the other device is retired (signed data cannot prove that it is):
	 * re-issues the other incarnation's moves this creator holds on its own chain (the same operations),
	 * then resumes signing; its next close cuts its own chain and members converge on it. Rejects with
	 * V3RoomNotYetCurrent "creator-superseded" after an epoch-level supersession (retire this storage),
	 * or while the other incarnation's moves this creator holds do not reach back to its own chain.
	 */
	resumeAfterSupersession?(): Promise<V3RoomCreatorSupersession>;
	/**
	 * Explicit opt-in restored-device writer healing: called ONLY after the operator/user confirms
	 * this restored device replaces the previous device holding the same key (the previous device
	 * must already be retired/offline). Durably advances the local issuance floor to `admitted + 1`
	 * and issues an author fence at `admitted + 1` on the active epoch before unlocking local writes.
	 * Default behavior without calling this method remains strictly fail-closed.
	 */
	healRestoredDevice?(options?: V3RoomRestoredDeviceHealingOptions): Promise<V3RoomRestoredDeviceHealingResult>;
}

export type CreateV3LocalRoomSessionInput<Projection extends V3RoomProjectionAuthority = V3RoomProjectionAuthority> =
	Omit<
		CreateV3RoomSessionInput<Projection>,
		"storageHost" | "author" | "publicKeyBytes" | "creatorFinalitySigner" | "signRegisteredVertexDigest"
	> &
		Readonly<{
			localSession: Readonly<{
				/** Acquire before authenticated application/ACL enrollment, then hand
				 * the exact lease to the existing room owner. Root/account freshness
				 * remains in required external roomHeadAuthority, never this slot. */
				lease: V3RoomLocalSessionLease;
			}>;
		}>;

interface LocalRoomAcquisitionOwner {
	readonly lease: V3RoomLocalSessionLease;
	readonly control: NonNullable<V3RoomSession["localSession"]>;
	assertCurrent(): void;
	closeRoot?(): Promise<void>;
	closed: boolean;
	closeTask?: Promise<void>;
	bindingDigest?: Uint8Array;
	prepareTerminal?(): Promise<CreatorLocalSessionWithdrawal>;
	retireTask?: Promise<void>;
}

const startupWaiters = new WeakMap<V3RoomSession, () => Promise<void>>();

/**
 * Waits for this session's original startup recovery, not later queue quiescence.
 * @param session
 */
export async function waitForV3RoomStartupForDiagnostics(session: V3RoomSession): Promise<void> {
	await waitForRoomStartup(session);
}

async function waitForRoomStartup(session: V3RoomSession): Promise<void> {
	const wait = startupWaiters.get(session);
	if (wait === undefined) throw new TypeError("v3 room diagnostic session is unknown");
	await wait();
}

function unavailableCreatorCloseStatus(
	trustProfile: V3LiveDescriptor["trustProfile"],
	continuity: CreatorLiveCloseStatus["continuity"] = "continuous"
): CreatorLiveCloseStatus {
	if (trustProfile !== "creator-only") throw new TypeError("v3 room creator trust profile is unavailable");
	return Object.freeze({
		closeAuthority: "unavailable" as const,
		continuity,
		lifecycle: "active" as const,
		trust: Object.freeze({
			byzantineFaultTolerant: false as const,
			kind: "creator-certified" as const,
			quorum: 1 as const,
			signerCount: 1 as const,
			text: "Creator-certified; one of one; not Byzantine-fault-tolerant." as const,
		}),
	});
}

/**
 * Captures the options of one issued move.
 * @param options - Caller options.
 * @returns The hand-back record key, if any.
 */
function issueHandBack(options: V3RoomIssueOptions | undefined): V3RoomHandBack | undefined {
	if (options === undefined) return undefined;
	const handBack = options.handBack;
	if (handBack === undefined) return undefined;
	const sourceSequence = handBack.sourceSequence,
		intent = handBack.intent;
	if (!Number.isSafeInteger(sourceSequence) || sourceSequence < 0 || !Number.isSafeInteger(intent) || intent < 0)
		throw new TypeError("v3 room hand-back is invalid");
	return Object.freeze({ sourceSequence, intent });
}

function hex(value: Uint8Array): string {
	return Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function bytes(value: string): Uint8Array {
	if (value.length === 0 || value.length % 2 !== 0 || !/^[0-9a-f]+$/u.test(value)) {
		throw new TypeError("v3 room hex value is invalid");
	}
	return Uint8Array.from(value.match(/.{2}/gu) ?? [], (pair) => Number.parseInt(pair, 16));
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
	return left.byteLength === right.byteLength && left.every((value, index) => value === right[index]);
}

/**
 * Joins native historical readers owned by one received adoption attempt.
 * @param received
 * @param operation
 */
async function withCreatorReceivedPromotionDependencies<T>(
	received: Readonly<{ releasePromotionDependencies?(): Promise<void> }>,
	operation: () => Promise<T>
): Promise<T> {
	let failed = false;
	let primary: unknown;
	try {
		return await operation();
	} catch (error) {
		failed = true;
		primary = error;
		throw error;
	} finally {
		await releaseCreatorReceivedPromotionDependencies(received, failed, primary);
	}
}

async function releaseCreatorReceivedPromotionDependencies(
	received: Readonly<{ releasePromotionDependencies?(): Promise<void> }>,
	failed: boolean,
	primary: unknown
): Promise<void> {
	try {
		await received.releasePromotionDependencies?.();
	} catch (cleanupError) {
		if (failed)
			throw new AggregateError([primary, cleanupError], "v3 room received promotion cleanup failed", {
				cause: primary,
			});
		throw cleanupError;
	}
}

function successorAuthority(trust: unknown, handle: RoomPlaneHandle): V3RoomSuccessorAuthority {
	if (trust === null || typeof trust !== "object" || Array.isArray(trust)) {
		throw new TypeError("v3 room successor trust is invalid");
	}
	const current = handle.currentEphemeralAuthority();
	const currentAnchorDigest = Reflect.get(trust, "currentAnchorDigest");
	const currentEpoch = Reflect.get(trust, "currentEpoch");
	const genesisAnchorDigest = Reflect.get(trust, "genesisAnchorDigest");
	const objectId = Reflect.get(trust, "objectId");
	const profileId = Reflect.get(trust, "profileId");
	if (
		current === undefined ||
		typeof current.aclDigest !== "string" ||
		!/^[0-9a-f]{64}$/u.test(current.aclDigest) ||
		typeof currentAnchorDigest !== "string" ||
		!/^[0-9a-f]{64}$/u.test(currentAnchorDigest) ||
		typeof currentEpoch !== "number" ||
		!Number.isSafeInteger(currentEpoch) ||
		currentEpoch < 1 ||
		typeof genesisAnchorDigest !== "string" ||
		!/^[0-9a-f]{64}$/u.test(genesisAnchorDigest) ||
		typeof objectId !== "string" ||
		(profileId !== "creator-trusted-v1" &&
			(typeof profileId !== "string" || settlementProfileFor(profileId) === "none")) ||
		current.anchorDigest !== currentAnchorDigest ||
		current.epoch !== currentEpoch ||
		current.objectId !== objectId
	) {
		throw new TypeError("v3 room successor authority differs");
	}
	return Object.freeze({
		aclDigest: current.aclDigest,
		anchorDigest: currentAnchorDigest,
		epoch: currentEpoch,
		genesisAnchorDigest,
		lifecycle: "active" as const,
		objectId,
		// Checked above: creator-trusted-v1 or the one settlement profile (settlementProfileFor).
		profileId: profileId as V3RoomSuccessorAuthority["profileId"],
	});
}

function digest(domain: string, value: Uint8Array): string {
	return hex(hashDomain(domain, value));
}

// Creator restore currency (user decision 2026-11-10) -----------------------------------------
// A creator that reopens from storage, with a member-view channel wired (creatorMemberView), asks
// the room's members for their creator-signed view before it signs. Evidence counts only when this
// creator verifies it under its own keys: a later epoch's anchor signed by its finality key, or a
// vertex signed by its author key at or above its local next sequence. A forged or unsigned claim
// never refuses it, and counts as no answer. Peers it asked answering is what it waits for, each for
// at most the answer bound. Its first move is also held while its connectivity is unresolved: unless
// the stored roster names nobody else, until the hold passes from open or the transport reports
// that it reached nobody. Then it signs moves (not the finality key, until a member attests or the
// bound passes) and keeps checking members that connect later. Once refused it stays refused.

const CREATOR_EVIDENCE_DECODE_LIMITS = Object.freeze({ maxBytes: 1 << 20, maxDepth: 32, maxItems: 8192 });

/** Whether `haystack` contains `needle` (a short byte pattern). */
function containsBytes(haystack: Uint8Array, needle: Uint8Array): boolean {
	const first = needle[0];
	if (first === undefined) return true;
	const last = haystack.byteLength - needle.byteLength;
	outer: for (
		let start = haystack.indexOf(first);
		start !== -1 && start <= last;
		start = haystack.indexOf(first, start + 1)
	) {
		for (let offset = 1; offset < needle.byteLength; offset++)
			if (haystack[start + offset] !== needle[offset]) continue outer;
		return true;
	}
	return false;
}

/** Ed25519 over a registered digest; any malformed input is simply not verified. */
async function verifyCreatorSignature(
	publicKey: Uint8Array,
	registeredDigest: Uint8Array,
	signature: Uint8Array
): Promise<boolean> {
	try {
		if (publicKey.byteLength !== 32 || signature.byteLength !== 64 || registeredDigest.byteLength !== 32) return false;
		return (await publicKeyFromRaw(publicKey).verify(registeredDigest, signature)) === true;
	} catch {
		return false;
	}
}

type CreatorRestoreLocalView = Readonly<{
	objectId: string;
	author: string;
	authorPublicKey: Uint8Array;
	finalityPublicKey: Uint8Array | undefined;
	signerSetDigest: string;
	epoch: number;
	anchorDigest: string;
	/** The creator's next author sequence (its local lineage). */
	next: number;
	/** This creator's own durable vertex digest at a sequence, if it signed one (read when checked). */
	ownVertexDigest?(sequence: number): Promise<string | undefined>;
}>;

function creatorRestoreLocalView(
	input: Pick<CreateV3RoomSessionInput, "author" | "objectId" | "publicKeyBytes">,
	material: Pick<V3RoomCreatorInviteMaterial, "exactCanonicalSignerSetBytes">,
	head: Readonly<{ epoch: number; currentAnchorDigest: string }>,
	lineage: Readonly<{ next: number; exhausted: boolean }>
): CreatorRestoreLocalView {
	let finalityPublicKey: Uint8Array | undefined;
	try {
		const signers = decodeCanonical(material.exactCanonicalSignerSetBytes) as unknown;
		const key =
			Array.isArray(signers) && signers.length === 1 ? Reflect.get(signers[0] as object, "publicKey") : undefined;
		finalityPublicKey = typeof key === "string" && /^[0-9a-f]{64}$/u.test(key) ? bytes(key) : undefined;
	} catch {
		finalityPublicKey = undefined;
	}
	return Object.freeze({
		objectId: input.objectId,
		author: input.author,
		authorPublicKey: new Uint8Array(input.publicKeyBytes),
		finalityPublicKey,
		signerSetDigest: digest("ts-drp/signer-set/v3", material.exactCanonicalSignerSetBytes),
		epoch: head.epoch,
		anchorDigest: head.currentAnchorDigest,
		next: lineage.exhausted || !Number.isSafeInteger(lineage.next) ? Number.MAX_SAFE_INTEGER : lineage.next,
	});
}

/**
 * Whether the room's genesis roster (its latched ACL) names no member but the creator: not
 * permissionless, and every member is the creator. Anything unreadable is "not solo" (wait). Used
 * only at epoch 0 (a later epoch's ACL may have granted members; this open does not read it). Not
 * covered: receive-only peers outside the ACL, and members granted after this storage was written.
 */
function creatorRestoreRosterSolo(
	material: Pick<V3RoomCreatorInviteMaterial, "exactCanonicalLatchedAclBytes">,
	creator: string
): boolean {
	try {
		const acl = decodeCanonical(material.exactCanonicalLatchedAclBytes) as unknown;
		if (acl === null || typeof acl !== "object" || Reflect.get(acl, "permissionless") !== false) return false;
		const members = Reflect.get(acl, "members") as unknown;
		return (
			Array.isArray(members) &&
			members.every(
				(member) => member !== null && typeof member === "object" && Reflect.get(member, "author") === creator
			)
		);
	} catch {
		return false;
	}
}

function signedPair(value: unknown): Readonly<{ preimage: Uint8Array; signature: Uint8Array }> | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const preimage = Reflect.get(value, "preimage");
	const signature = Reflect.get(value, "signature");
	return preimage instanceof Uint8Array &&
		signature instanceof Uint8Array &&
		preimage.byteLength <= CREATOR_EVIDENCE_DECODE_LIMITS.maxBytes
		? { preimage, signature }
		: undefined;
}

function evidenceRecord(preimage: Uint8Array): Record<string, unknown> | undefined {
	try {
		const value = decodeCanonical(preimage, CREATOR_EVIDENCE_DECODE_LIMITS);
		return value !== null && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

type CreatorEvidenceVerdict = Readonly<{
	/** Set when the evidence proves newer creator-signed state than this creator's local view. */
	newer?: string;
	/** What the newer state is: a later or different epoch anchor, or a creator move (its sequence). */
	superseded?: CreatorSupersededBy;
	/** True when at least one item verified under this creator's keys (the member attests a view). */
	attested: boolean;
}>;

/**
 * What a member's evidence proves against this creator's local view, after verifying it under the
 * creator's own keys: newer creator-signed state (a detail), an attested view that is not newer, or
 * nothing verifiable (treated as no answer).
 */
async function creatorEvidenceVerdict(
	evidence: unknown,
	local: CreatorRestoreLocalView
): Promise<CreatorEvidenceVerdict> {
	if (evidence === null || typeof evidence !== "object" || Reflect.get(evidence, "objectId") !== local.objectId)
		return { attested: false };
	let attested = false;
	const anchor = signedPair(Reflect.get(evidence, "anchor"));
	if (anchor !== undefined && local.finalityPublicKey !== undefined) {
		const record = evidenceRecord(anchor.preimage);
		const epoch = record?.epoch;
		if (
			record?.kind === "drp-epoch-anchor" &&
			record.protocolMajor === 3 &&
			record.objectId === local.objectId &&
			record.signerSetDigest === local.signerSetDigest &&
			Number.isSafeInteger(epoch) &&
			(epoch as number) >= 0
		) {
			const anchorDigest = hashDomain("ts-drp/epoch-anchor/v3", anchor.preimage);
			if (await verifyCreatorSignature(local.finalityPublicKey, anchorDigest, anchor.signature)) {
				attested = true;
				if ((epoch as number) > local.epoch)
					return {
						attested,
						newer: `a member holds this creator's signed anchor for epoch ${String(epoch)}; this creator reopened at epoch ${local.epoch}`,
						superseded: { level: "epoch", epoch: epoch as number },
					};
				if (epoch === local.epoch && hex(anchorDigest) !== local.anchorDigest)
					return {
						attested,
						newer: `a member holds a different anchor this creator signed for epoch ${local.epoch}`,
						superseded: { level: "epoch", epoch: local.epoch },
					};
			}
		}
	}
	const vertex = signedPair(Reflect.get(evidence, "creatorVertex"));
	if (vertex !== undefined) {
		const record = evidenceRecord(vertex.preimage);
		const sequence = record?.authorSequence;
		const epoch = record?.epoch;
		const newer =
			Number.isSafeInteger(sequence) &&
			Number.isSafeInteger(epoch) &&
			((sequence as number) >= local.next || (epoch as number) > local.epoch);
		if (
			record?.kind === "drp-vertex" &&
			record.protocolMajor === 3 &&
			record.objectId === local.objectId &&
			record.author === local.author &&
			Number.isSafeInteger(sequence) &&
			Number.isSafeInteger(epoch) &&
			// A vertex that cannot be newer is verified only when nothing else attested the view.
			(newer || !attested) &&
			(await verifyCreatorSignature(
				local.authorPublicKey,
				digestReceivedVertexPreimage(vertex.preimage),
				vertex.signature
			))
		) {
			attested = true;
			// This creator's own vertex, signed since it reopened (a provisional move a member received),
			// is not another incarnation's.
			const own =
				newer &&
				epoch === local.epoch &&
				local.ownVertexDigest !== undefined &&
				(await local.ownVertexDigest(sequence as number)) === hex(digestReceivedVertexPreimage(vertex.preimage));
			if (newer && !own)
				return {
					attested,
					newer: `a member holds this creator's signed vertex at sequence ${String(sequence)} (epoch ${String(epoch)}); this creator reopened with next sequence ${local.next} at epoch ${local.epoch}`,
					superseded:
						(epoch as number) > local.epoch
							? { level: "epoch", epoch: epoch as number }
							: { level: "move", epoch: epoch as number, sequence: sequence as number },
				};
		}
	}
	return { attested };
}

type CreatorRestoreState = "checking" | "provisional" | "current" | "refused";
/** What superseded this creator: another anchor (epoch level) or another incarnation's move. */
type CreatorSupersededBy = Readonly<{ level: "epoch" | "move"; epoch: number; sequence?: number }>;

interface CreatorRestoreCurrencyGate {
	state(): CreatorRestoreState;
	refusal(): V3RoomNotYetCurrent | undefined;
	/** Vertex signatures (moves, fences): resolves once provisional or current; rejects with the refusal or the close. */
	admit(): Promise<void>;
	/** Finality-key signatures (seal, adoption, recovery): resolves once current; rejects with the refusal or the close. */
	admitFinality(): Promise<void>;
	/** Runs `listener` once moves may be signed (at once when they already may). */
	onAdmitted(listener: () => void): void;
	/** Runs `listener` once the check refuses, also after it had admitted moves (a late member's view). */
	onRefused(listener: (refusal: V3RoomNotYetCurrent) => void): void;
	/** The refusal's evidence, when the check refused on a member's view. */
	supersededBy(): CreatorSupersededBy | undefined;
	/** Refuses for another incarnation's vertex seen outside the view (creator move equivocation R1). */
	supersede(detail: string): void;
	/** After the operator's confirmation: "moves" admits vertex signatures again (re-issue); "finality" ends the refusal. */
	resume(stage: "moves" | "finality"): void;
	close(): void;
}

/**
 * Starts one reopened creator's check (see above).
 *
 * - "checking": nothing is signed. Every connected peer is asked, and each peer as it connects.
 * - A peer asked gets `answerBoundMs` from its ask to answer (a non-member never answers).
 * - Some peer attested a view, none is newer, and no asked peer is still inside its answer window:
 *   "current" (everything may be signed).
 * - No attested view: "provisional" once the stored roster names no member but this creator (at
 *   once), or once connectivity is resolved (`holdMs` from open passed, or the transport reported
 *   that its first attempts reached nobody) and no asked peer is still inside its answer window.
 *   Moves (vertex signatures) may be signed; the finality key is not, until a member attests a view
 *   or `boundMs` from open passes ("current").
 * - Verified newer state, at any point while the view is watched: "refused" for the session; the
 *   finality signing exclusion is (re)taken and kept until the session closes.
 *
 * The view is watched until a member attests a view, the check refuses, or the session closes. A move
 * signed while provisional precedes every view this creator has seen; that is the residual risk of not
 * blocking a lone creator: a member that connects only after the hold.
 */
function startCreatorRestoreCurrencyGate(
	input: Readonly<{
		view: V3RoomCreatorMemberView;
		boundMs: number;
		answerBoundMs: number;
		holdMs: number;
		/** The stored roster names no member but this creator: nothing to wait for. */
		rosterSolo: boolean;
		local: CreatorRestoreLocalView;
		finalitySigner?: NonNullable<CreateV3RoomSessionInput["creatorFinalitySigner"]>;
	}>
): CreatorRestoreCurrencyGate {
	let state: CreatorRestoreState = "checking";
	let refusal: V3RoomNotYetCurrent | undefined;
	let supersededBy: CreatorSupersededBy | undefined;
	let resumingMoves = false;
	let closedError: Error | undefined;
	let connectivityResolved = input.rosterSolo;
	let attested = false;
	let verifying = 0;
	let releasing = false;
	// Peers asked and not yet answered: when each answer window closes.
	const awaiting = new Map<string, number>();
	const admittedListeners: (() => void)[] = [];
	const refusedListeners: ((refusal: V3RoomNotYetCurrent) => void)[] = [];
	const deferred = (): { promise: Promise<void>; resolve(): void; reject(error: Error): void } => {
		let resolve!: () => void;
		let reject!: (error: Error) => void;
		const promise = new Promise<void>((done, fail) => {
			resolve = done;
			reject = fail;
		});
		// Observed: a rejection nobody awaited is not unhandled.
		promise.catch(() => undefined);
		return { promise, resolve, reject };
	};
	const moves = deferred();
	const finality = deferred();
	const lifetime = new AbortController();
	const timers: ReturnType<typeof setTimeout>[] = [];
	// Unref'd: a pending check never keeps a host process alive.
	const after = (delayMs: number, run: () => void): void => {
		const timer = setTimeout(run, delayMs);
		(timer as { unref?(): void }).unref?.();
		timers.push(timer);
	};
	const clearTimers = (): void => {
		for (const timer of timers.splice(0)) clearTimeout(timer);
	};
	const acquire = (): Promise<FinalitySigningExclusion | undefined> =>
		input.finalitySigner === undefined
			? Promise.resolve(undefined)
			: // A signer outside the keychain's custody (a test double) has no exclusion; the session's
				// own choke points still hold.
				acquireFinalitySigningExclusion({ signer: input.finalitySigner }).catch(() => undefined);
	let exclusion: Promise<FinalitySigningExclusion | undefined> | undefined = acquire();
	const release = (): Promise<void> => {
		const held = exclusion;
		exclusion = undefined;
		return (held ?? Promise.resolve(undefined))
			.then((value) => value?.release())
			.then(
				() => undefined,
				() => undefined
			);
	};
	const admitMoves = (): void => {
		moves.resolve();
		for (const listener of admittedListeners.splice(0)) listener();
	};
	const becomeProvisional = (): void => {
		if (state !== "checking" || closedError !== undefined) return;
		state = "provisional";
		admitMoves();
	};
	const becomeCurrent = (): void => {
		if ((state !== "checking" && state !== "provisional") || releasing || closedError !== undefined) return;
		releasing = true;
		// A member attested: nothing more to watch. The bound passed without one: keep watching.
		if (attested) {
			clearTimers();
			lifetime.abort();
		}
		void release().then(() => {
			releasing = false;
			if (closedError !== undefined || state === "refused") return;
			const wasChecking = state === "checking";
			state = "current";
			finality.resolve();
			if (wasChecking) admitMoves();
		});
	};
	const refuse = (detail: string, by?: CreatorSupersededBy): void => {
		if (state === "refused" || closedError !== undefined) return;
		state = "refused";
		supersededBy = by;
		refusal = new V3RoomNotYetCurrent("creator-superseded", detail);
		clearTimers();
		lifetime.abort();
		// A creator that had released the finality key takes it back; it is kept until the session closes.
		exclusion ??= acquire();
		moves.reject(refusal);
		finality.reject(refusal);
		admittedListeners.splice(0);
		for (const listener of refusedListeners.splice(0)) listener(refusal);
	};
	/** Whether some asked peer may still answer (its window is open). */
	const answerPending = (): boolean => {
		const now = Date.now();
		for (const [peerId, closesAt] of awaiting) if (closesAt <= now) awaiting.delete(peerId);
		return awaiting.size > 0;
	};
	const decide = (): void => {
		if (state === "refused" || state === "current" || closedError !== undefined || verifying > 0) return;
		if (answerPending()) return;
		if (attested) return becomeCurrent();
		if (connectivityResolved && state === "checking") becomeProvisional();
	};
	after(input.holdMs, () => {
		connectivityResolved = true;
		decide();
	});
	after(input.boundMs, () => {
		if (verifying === 0) becomeCurrent();
	});
	try {
		void Promise.resolve(
			input.view.ask(
				Object.freeze({
					objectId: input.local.objectId,
					signal: lifetime.signal,
					asked: (peerId: string): void => {
						if (state === "refused" || state === "current" || closedError !== undefined) return;
						awaiting.set(peerId, Date.now() + input.answerBoundMs);
						after(input.answerBoundMs, decide);
					},
					unreachable: (): void => {
						if (connectivityResolved) return;
						connectivityResolved = true;
						decide();
					},
					// The view names the sender right after its answer; the decision waits for the verdict (verifying).
					answered: (peerId: string): void => {
						awaiting.delete(peerId);
					},
					answer: (evidence: V3RoomCreatorCurrencyEvidence): void => {
						if (state === "refused" || closedError !== undefined) return;
						verifying++;
						void creatorEvidenceVerdict(evidence, input.local).then(
							(verdict) => {
								verifying--;
								if (verdict.newer !== undefined) return refuse(verdict.newer, verdict.superseded);
								if (verdict.attested) attested = true;
								decide();
							},
							() => {
								verifying--;
								decide();
							}
						);
					},
				})
			)
		).catch(
			// A failed ask is "no answer": the bounds decide.
			() => undefined
		);
		// Nothing to wait for: the stored roster names nobody else.
		if (input.rosterSolo) decide();
	} catch {
		// A throwing member view is "no answer": the bounds decide.
	}
	return Object.freeze({
		state: () => state,
		refusal: () => refusal,
		admit: (): Promise<void> => {
			if (refusal !== undefined && resumingMoves && closedError === undefined) return Promise.resolve();
			if (refusal !== undefined) return Promise.reject(refusal);
			if (closedError !== undefined) return Promise.reject(closedError);
			if (state === "provisional" || state === "current") return Promise.resolve();
			return moves.promise;
		},
		admitFinality: (): Promise<void> => {
			if (refusal !== undefined) return Promise.reject(refusal);
			if (closedError !== undefined) return Promise.reject(closedError);
			if (state === "current") return Promise.resolve();
			return finality.promise;
		},
		onAdmitted: (listener: () => void): void => {
			if (state === "provisional" || state === "current") listener();
			else if (state === "checking") admittedListeners.push(listener);
		},
		onRefused: (listener: (refusal: V3RoomNotYetCurrent) => void): void => {
			if (refusal !== undefined) listener(refusal);
			else refusedListeners.push(listener);
		},
		supersededBy: () => supersededBy,
		supersede: (detail: string): void => refuse(detail),
		resume: (stage: "moves" | "finality"): void => {
			if (state !== "refused" || closedError !== undefined) return;
			resumingMoves = true;
			if (stage === "moves") return;
			refusal = undefined;
			attested = true;
			state = "current";
			void release();
		},
		close: (): void => {
			if (closedError !== undefined) return;
			closedError = new TypeError("v3 room session is closed");
			lifetime.abort();
			clearTimers();
			admittedListeners.splice(0);
			refusedListeners.splice(0);
			moves.reject(refusal ?? closedError);
			finality.reject(refusal ?? closedError);
			void release();
		},
	});
}

function strictDetachedBytes(value: unknown, name: string, expectedLength?: number): Uint8Array {
	let backing: unknown;
	let backingByteLength: unknown;
	let byteLength: unknown;
	let byteOffset: unknown;
	let resizable = false;
	try {
		backing = Reflect.apply(INTRINSIC_TYPED_ARRAY_BUFFER_GETTER, value, []);
		backingByteLength = Reflect.apply(INTRINSIC_ARRAY_BUFFER_BYTE_LENGTH_GETTER, backing, []);
		byteLength = Reflect.apply(INTRINSIC_TYPED_ARRAY_BYTE_LENGTH_GETTER, value, []);
		byteOffset = Reflect.apply(INTRINSIC_TYPED_ARRAY_BYTE_OFFSET_GETTER, value, []);
		if (INTRINSIC_ARRAY_BUFFER_RESIZABLE_GETTER !== undefined) {
			resizable = Reflect.apply(INTRINSIC_ARRAY_BUFFER_RESIZABLE_GETTER, backing, []) === true;
		}
	} catch {
		throw new TypeError(`${name} must be an ordinary detached Uint8Array`);
	}
	if (
		INTRINSIC_GET_PROTOTYPE_OF(value) !== INTRINSIC_UINT8_ARRAY_PROTOTYPE ||
		!(backing instanceof INTRINSIC_ARRAY_BUFFER) ||
		INTRINSIC_GET_PROTOTYPE_OF(backing) !== INTRINSIC_ARRAY_BUFFER_PROTOTYPE ||
		resizable ||
		byteOffset !== 0 ||
		typeof byteLength !== "number" ||
		byteLength !== backingByteLength ||
		(expectedLength !== undefined && byteLength !== expectedLength)
	) {
		throw new TypeError(`${name} must be an ordinary detached Uint8Array`);
	}
	const output = new INTRINSIC_UINT8_ARRAY(byteLength);
	Reflect.apply(INTRINSIC_UINT8_ARRAY_SET, output, [new INTRINSIC_UINT8_ARRAY(backing, 0, byteLength)]);
	return output;
}

function strictCanonicalBytes(value: unknown, name: string): Uint8Array {
	const output = strictDetachedBytes(value, name);
	if (output.byteLength === 0 || output.byteLength > 65_536) throw new TypeError(`${name} is invalid`);
	let decoded: unknown;
	try {
		decoded = decodeCanonical(output, { maxBytes: 65_536, maxDepth: 16, maxItems: 16_384 });
	} catch {
		throw new TypeError(`${name} is invalid`);
	}
	if (!sameBytes(encodeCanonical(decoded), output)) throw new TypeError(`${name} is not canonical`);
	return output;
}

/**
 * The application state a genesis or a migration record carries, at most: 32,768 bytes, whatever the
 * room's own limit. A migration record holds the state inline under its committed 49,152-byte record
 * bound, so a room whose state has grown past 32,768 bytes cannot migrate it (the migration is refused
 * before anything is signed) until its state is back within it. Every room's limit is at least this.
 */
const MIGRATION_RECORD_STATE_BYTES = ROOM_APPLICATION_STATE_DEFAULT_BYTES;

/**
 * The exact canonical application state, copied and checked.
 * @param value - The candidate state bytes.
 * @param purpose - Genesis or migration (the error label).
 * @param maxBytes - The byte bound. MIGRATION_RECORD_STATE_BYTES (32,768) by default: a migration
 * record carries the state inline and is itself bounded (49,152 bytes), and a genesis state is at most
 * that too; both are within every room's limit (whose floor is 32,768). A successor's projection base is
 * not carried in any record; it takes the room's own application state limit.
 * @returns The detached exact state.
 */
function normalizeApplicationStateBytes(
	value: unknown,
	purpose: "genesis" | "migration",
	maxBytes: number = MIGRATION_RECORD_STATE_BYTES
): Uint8Array {
	let backing: unknown;
	let backingByteLength: unknown;
	let byteLength: unknown;
	let byteOffset: unknown;
	let resizable = false;
	try {
		backing = Reflect.apply(INTRINSIC_TYPED_ARRAY_BUFFER_GETTER, value, []);
		backingByteLength = Reflect.apply(INTRINSIC_ARRAY_BUFFER_BYTE_LENGTH_GETTER, backing, []);
		byteLength = Reflect.apply(INTRINSIC_TYPED_ARRAY_BYTE_LENGTH_GETTER, value, []);
		byteOffset = Reflect.apply(INTRINSIC_TYPED_ARRAY_BYTE_OFFSET_GETTER, value, []);
		if (INTRINSIC_ARRAY_BUFFER_RESIZABLE_GETTER !== undefined) {
			resizable = Reflect.apply(INTRINSIC_ARRAY_BUFFER_RESIZABLE_GETTER, backing, []) === true;
		}
	} catch {
		throw new TypeError(`v3 room ${purpose} state is invalid`);
	}
	if (
		INTRINSIC_GET_PROTOTYPE_OF(value) !== INTRINSIC_UINT8_ARRAY_PROTOTYPE ||
		!(backing instanceof INTRINSIC_ARRAY_BUFFER) ||
		INTRINSIC_GET_PROTOTYPE_OF(backing) !== INTRINSIC_ARRAY_BUFFER_PROTOTYPE ||
		resizable ||
		byteOffset !== 0 ||
		typeof byteLength !== "number" ||
		byteLength !== backingByteLength
	) {
		throw new TypeError(`v3 room ${purpose} state is invalid`);
	}
	const exactState = new INTRINSIC_UINT8_ARRAY(byteLength);
	Reflect.apply(INTRINSIC_UINT8_ARRAY_SET, exactState, [new INTRINSIC_UINT8_ARRAY(backing, byteOffset, byteLength)]);
	if (exactState.byteLength > maxBytes) throw new TypeError(`v3 room ${purpose} state is unbounded`);
	let decodedState: unknown;
	try {
		decodedState = decodeCanonical(exactState, { maxBytes, maxDepth: 16, maxItems: 16_384 });
	} catch {
		throw new TypeError(`v3 room ${purpose} state is invalid`);
	}
	if (!sameBytes(encodeCanonical(decodedState), exactState)) {
		throw new TypeError(`v3 room ${purpose} state is not canonical`);
	}
	if (
		purpose === "genesis" &&
		decodedState !== null &&
		typeof decodedState === "object" &&
		!Array.isArray(decodedState) &&
		Object.hasOwn(decodedState, "context")
	) {
		throw new TypeError("v3 room genesis state contains replica-local context");
	}
	return exactState;
}

function encodeCreatorInvite(material: V3RoomCreatorInviteMaterial): string {
	return hex(
		encodeCanonical(
			{
				detachedGenesisSignature: material.detachedGenesisSignature,
				exactCanonicalLatchedAclBytes: material.exactCanonicalLatchedAclBytes,
				exactCanonicalGenesisAnchorPreimageBytes: material.exactCanonicalGenesisAnchorPreimageBytes,
				exactCanonicalParametersCarrierBytes: material.exactCanonicalParametersCarrierBytes,
				exactCanonicalProfileBytes: material.exactCanonicalProfileBytes,
				exactCanonicalSignerSetBytes: material.exactCanonicalSignerSetBytes,
				kind: "ts-drp-example-v3-room-creator-invite",
				pinnedGenesisAnchorDigest: material.pinnedGenesisAnchorDigest,
				version: 1,
			},
			{ maxBytes: 65_536, maxDepth: 4, maxItems: 128 }
		)
	);
}

function assertSupportedGenesisLineagePolicy(exactCanonicalParametersCarrierBytes: Uint8Array): void {
	const parameters = decodeCanonical(exactCanonicalParametersCarrierBytes);
	if (parameters === null || typeof parameters !== "object" || Array.isArray(parameters)) return;
	if (!Object.hasOwn(parameters, "lineagePolicy")) return;
	const lineagePolicy = (parameters as Readonly<Record<string, unknown>>).lineagePolicy;
	if (lineagePolicy === null || typeof lineagePolicy !== "object" || Array.isArray(lineagePolicy)) {
		throw new TypeError("v3 room genesis lineage policy is invalid");
	}
	const mode = (lineagePolicy as Readonly<Record<string, unknown>>).mode;
	if (mode === "fixed-creator") return;
	if (mode === "ephemeral-chain" || mode === "durable-pinned" || mode === "durable-recursive") {
		throw new TypeError(UNSUPPORTED_LINEAGE_POLICY);
	}
	throw new TypeError("v3 room genesis lineage policy is invalid");
}

/**
 * The room's application state limit, declared at creation in its signed parameters
 * (`maxApplicationStateBytes`, protocol-v3 room-parameters): 32,768 bytes when absent. The creator refuses
 * to build, and every member refuses to read, an invite whose declared limit is outside [32,768, the
 * library ceiling]; the parameters digest the creator signs makes the value the same for every member,
 * and no signed path changes it for the room's life.
 * @param exactCanonicalParametersCarrierBytes - The room's exact parameters carrier.
 * @returns The limit in canonical bytes.
 */
function roomApplicationStateLimitOf(exactCanonicalParametersCarrierBytes: Uint8Array): number {
	let limit: number | undefined;
	try {
		const parameters = decodeCanonical(exactCanonicalParametersCarrierBytes);
		limit =
			parameters !== null && typeof parameters === "object" && !Array.isArray(parameters)
				? roomApplicationStateLimit(parameters as Readonly<Record<string, unknown>>)
				: undefined;
	} catch {
		limit = undefined;
	}
	if (limit === undefined) throw new TypeError("v3 room application state limit is invalid");
	return limit;
}

function inviteBytes(values: Record<string, unknown>, field: string): Uint8Array {
	const value = values[field];
	if (!(value instanceof Uint8Array) || value.byteLength === 0) {
		throw new TypeError(`v3 room creator invite ${field} is invalid`);
	}
	return new Uint8Array(value);
}

function decodeCreatorInvite(invite: string): V3RoomCreatorInviteMaterial {
	// Refuse before converting an untrusted hex string into an allocated byte array.
	if (typeof invite !== "string" || invite.length === 0 || invite.length > 131_072) {
		throw new TypeError("v3 room creator invite size is invalid");
	}
	const encoded = bytes(invite);
	const decoded = decodeCanonical(encoded, { maxBytes: 65_536, maxDepth: 4, maxItems: 128 });
	if (
		typeof decoded !== "object" ||
		decoded === null ||
		Object.getPrototypeOf(decoded) !== null ||
		!sameBytes(encodeCanonical(decoded), encoded)
	) {
		throw new TypeError("v3 room creator invite is invalid");
	}
	const keys = Reflect.ownKeys(decoded);
	if (
		keys.length !== CREATOR_INVITE_KEYS.length ||
		keys.some((key) => typeof key !== "string" || !CREATOR_INVITE_KEYS.includes(key))
	) {
		throw new TypeError("v3 room creator invite fields are invalid");
	}
	const record = decoded as Record<string, unknown>;
	const values = Object.fromEntries(
		CREATOR_INVITE_KEYS.map((key) => {
			const descriptor = Object.getOwnPropertyDescriptor(record, key);
			if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true) {
				throw new TypeError("v3 room creator invite field ownership is invalid");
			}
			return [key, descriptor.value] as const;
		})
	) as Record<(typeof CREATOR_INVITE_KEYS)[number], unknown>;
	if (values.kind !== "ts-drp-example-v3-room-creator-invite" || values.version !== 1) {
		throw new TypeError("v3 room creator invite version is invalid");
	}
	if (
		typeof values.pinnedGenesisAnchorDigest !== "string" ||
		!/^[0-9a-f]{64}$/u.test(values.pinnedGenesisAnchorDigest)
	) {
		throw new TypeError("v3 room creator invite anchor is invalid");
	}
	const detachedGenesisSignature = inviteBytes(values, "detachedGenesisSignature");
	if (detachedGenesisSignature.byteLength !== 64) {
		throw new TypeError("v3 room creator invite signature is invalid");
	}
	const exactCanonicalParametersCarrierBytes = inviteBytes(values, "exactCanonicalParametersCarrierBytes");
	assertSupportedGenesisLineagePolicy(exactCanonicalParametersCarrierBytes);
	roomApplicationStateLimitOf(exactCanonicalParametersCarrierBytes);
	return Object.freeze({
		detachedGenesisSignature,
		exactCanonicalLatchedAclBytes: inviteBytes(values, "exactCanonicalLatchedAclBytes"),
		exactCanonicalGenesisAnchorPreimageBytes: inviteBytes(values, "exactCanonicalGenesisAnchorPreimageBytes"),
		exactCanonicalParametersCarrierBytes,
		exactCanonicalProfileBytes: inviteBytes(values, "exactCanonicalProfileBytes"),
		exactCanonicalSignerSetBytes: inviteBytes(values, "exactCanonicalSignerSetBytes"),
		pinnedGenesisAnchorDigest: values.pinnedGenesisAnchorDigest,
	});
}

function authenticateCreatorInviteMaterial(
	material: V3RoomCreatorInviteMaterial,
	application: Pick<V3RoomApplication, "catalog" | "canonicalBlueprintPackageBytes">
): Readonly<{
	readonly objectId: string;
	readonly blueprintDigest: string;
	readonly maxApplicationStateBytes: number;
}> {
	// Reuse the protocol's genuine signature/pin/profile owner without installing
	// anything in a native store. This local trust object never leaves this check.
	const installed = installCreatorAnchorTrustRoot({
		detachedGenesisSignature: material.detachedGenesisSignature,
		exactCanonicalGenesisAnchorPreimageBytes: material.exactCanonicalGenesisAnchorPreimageBytes,
		exactCanonicalProfileBytes: material.exactCanonicalProfileBytes,
		exactCanonicalSignerSetBytes: material.exactCanonicalSignerSetBytes,
		pinnedGenesisAnchorDigest: material.pinnedGenesisAnchorDigest,
	});
	if (!installed.ok) throw new TypeError(`v3 room creator invite authentication failed: ${installed.reason}`);
	const authenticated = authenticateCurrentEpochAnchor({
		detachedSignature: material.detachedGenesisSignature,
		exactCanonicalAnchorPreimageBytes: material.exactCanonicalGenesisAnchorPreimageBytes,
		trust: installed.trust,
	});
	if (!authenticated.ok) throw new TypeError(`v3 room creator invite authentication failed: ${authenticated.reason}`);
	const { provenance } = authenticated;
	const parameters = strictCanonicalBytes(material.exactCanonicalParametersCarrierBytes, "creator invite parameters");
	if (digest("ts-drp/parameters/v3", parameters) !== provenance.parametersDigest) {
		throw new TypeError("v3 room creator invite parameters are invalid");
	}
	// The parameters as the native plane opens them (the registry fields and the room's limit): an
	// invite the plane would refuse is refused here, before any host acquisition.
	const maxApplicationStateBytes = v3RoomParametersApplicationStateLimit(parameters);
	if (maxApplicationStateBytes === undefined) throw new TypeError("v3 room creator invite parameters are invalid");
	const anchor = decodeCanonical(material.exactCanonicalGenesisAnchorPreimageBytes);
	const acl = openCanonicalLatchedAclSnapshot({
		exactCanonicalLatchedAclBytes: material.exactCanonicalLatchedAclBytes,
		expectedAclDigest: Reflect.get(anchor as object, "aclDigest") as string,
		expectedEpoch: provenance.epoch,
		expectedObjectId: provenance.objectId,
		expectedProfileId: installed.trust.profileId,
	});
	if (!acl.ok) throw new TypeError(`v3 room creator invite ACL is invalid: ${acl.reason}`);
	const resolved = application.catalog.resolve(provenance.blueprintDigest);
	if (
		resolved.blueprintDigest !== provenance.blueprintDigest ||
		!sameBytes(resolved.canonicalBlueprintPackageBytes, application.canonicalBlueprintPackageBytes)
	) {
		throw new TypeError("v3 room creator invite application is invalid");
	}
	prepareBlueprintAdmission({
		canonicalBlueprintPackageBytes: application.canonicalBlueprintPackageBytes,
		expectedBlueprintDigest: provenance.blueprintDigest,
	});
	return Object.freeze({
		objectId: provenance.objectId,
		blueprintDigest: provenance.blueprintDigest,
		maxApplicationStateBytes,
	});
}

/**
 * A member's successor install request. `newest`, when given, is asked once, right before the
 * install fetches the creator's material, for the newest offer its caller knows of then (undefined:
 * keep `offer`). The creator serves only its latest successor, so an install that waited (in the
 * room's lifecycle queue, a recovery, slow storage) while the creator rolled over again fetches the
 * newest offer instead of a successor the creator no longer serves. Whatever it returns is
 * authenticated by the install exactly as `offer` would be. `currency` (here and in the newest
 * answer) is the creator's statement for that offer's epoch (sync before sending).
 */
export type V3RoomCreatorSuccessorInstallRequest = Readonly<{
	offer: CreatorSuccessorOffer;
	peers: readonly string[];
	currency?: V3RoomCurrencyStatement;
	newest?():
		| Readonly<{ offer: CreatorSuccessorOffer; peers: readonly string[]; currency?: V3RoomCurrencyStatement }>
		| undefined;
	/**
	 * Asked without consuming anything: whether the caller already holds a newer offer it will install next.
	 * The creator has then sealed the epoch this install reaches, and ingress admits only the current anchor.
	 * Asked by the install's settlement drain before each replacement batch (each row when issued singly): a
	 * replacement signed into that epoch could never be admitted, so the drain still merges the plan, expires
	 * the window, resolves retained work and signs the author fence, and leaves the remaining rows eligible for
	 * the next install's drain (rule R). Asked once more when the install has succeeded: the moves held for it
	 * would only be displaced there, so they wait for that next install instead, once
	 * (V3_ROOM_ADOPTION_CARRY_START_MS; rule C). Model: packages/node/formal/slow-member-follow.qnt.
	 */
	queued?(): boolean;
}>;

/**
 * Asks an install request's `newest` for a later offer; a failure or a malformed answer keeps the
 * original (never fails the install by itself).
 * @param newest - The request's `newest`, if any.
 * @returns The captured newer offer, its peers and its statement if given, or undefined.
 */
function selectNewestCreatorSuccessorOffer(
	newest: (() => unknown) | undefined
):
	| Readonly<{ offer: CreatorSuccessorOffer; peers: readonly string[]; currency: V3RoomCurrencyStatement | undefined }>
	| undefined {
	if (newest === undefined) return undefined;
	try {
		const answer = newest();
		const fields = exactRecord(answer, ["offer", "peers"]) ?? exactRecord(answer, ["currency", "offer", "peers"]);
		if (fields === undefined) return undefined;
		return Object.freeze({
			offer: captureCreatorSuccessorOffer(fields.offer),
			peers: captureCreatorSuccessorPeers(fields.peers),
			currency: fields.currency === undefined ? undefined : captureCurrencyStatement(fields.currency),
		});
	} catch {
		return undefined;
	}
}

/**
 * How long a move made while a creator-successor adoption owns the room's plane (a creator's own
 * adoption, or a member's install, under the settlement profile) is held before it is refused with
 * V3RoomAdoptionHoldExpired. Held moves are issued as soon as that adoption settles; only an
 * adoption that has not settled within this bound refuses them. Two minutes: an install measured
 * up to ~60 s in a loaded browser.
 */
export const V3_ROOM_ADOPTION_ISSUE_HOLD_MS = 120_000;
/**
 * Moves held for a member's install whose epoch the creator has already closed (a newer offer is
 * queued: `queued`) wait for the next install, once; they go out as before if no install starts
 * within this bound. Each move is carried at most once and stays under its
 * V3_ROOM_ADOPTION_ISSUE_HOLD_MS bound.
 */
export const V3_ROOM_ADOPTION_CARRY_START_MS = 1_000;

/**
 * How many closed epochs' departed-scope carriers a creator keeps in memory (fix/skip-scope-carrier).
 * A member skipping from an older epoch gets none, and that one scope keeps today's retention.
 * At most 16 x (3 x 65,536 + CREATOR_CLOSE_MEMBERSHIP_MAX_BYTES) bytes.
 */
export const CREATOR_DEPARTED_CARRIERS_RETAINED = 16;

/**
 * A move held for a creator-successor adoption that did not settle within
 * V3_ROOM_ADOPTION_ISSUE_HOLD_MS. The move was not issued; the caller still owns it. Its message
 * keeps the room's closing wording ("live plane is unavailable"), so an application policy that
 * waits through a closing treats it as one.
 */
/**
 * Row 72, the owner's decision (2026-10-27): the total time a member's successor install may wait
 * for the creator's material (all retries of the fetch, decision row 61 option E, included). An
 * install that reaches it ends with V3RoomSuccessorInstallExpired and changes nothing; its caller
 * (the page's delivery) re-targets the newest offer, the same one included.
 */
export const V3_ROOM_SUCCESSOR_INSTALL_DEADLINE_MS = 120_000;
/** A recipient lull whose boundary was unavailable (nothing ran) is tried again after this, in the same epoch. */
const LULL_RETRY_MS = 500;

/** A member's successor install that the creator's material did not reach within the deadline. */
export class V3RoomSuccessorInstallExpired extends TypeError {
	/** The install stage that expired. */
	readonly stage = "material" as const;
	/**
	 * @param deadlineMs - The deadline that passed.
	 * @param options - The material fetch's last failure.
	 */
	constructor(
		readonly deadlineMs: number,
		options?: ErrorOptions
	) {
		super(`v3 room successor install expired: the creator's material did not arrive within ${deadlineMs} ms`, options);
		this.name = "V3RoomSuccessorInstallExpired";
	}
}

export class V3RoomAdoptionHoldExpired extends TypeError {
	/**
	 * @param heldMs - How long the move was held.
	 */
	constructor(readonly heldMs: number) {
		super(`v3 room live plane is unavailable: a successor adoption held this move for ${heldMs} ms`);
		this.name = "V3RoomAdoptionHoldExpired";
	}
}

/**
 * Stable marker of the creator's close-pending refusal. Its cause clears on its
 * own: the creator session retries its interrupted epoch close itself, and once
 * that close adopts, reissued work is admitted. Callers wait and reissue; they
 * need not (and must not) treat it as a closing epoch to seal.
 */
export const V3_ROOM_CLOSE_PENDING = "close-pending";

/**
 * Whether a room issue refusal is the creator's close-pending refusal (see V3_ROOM_CLOSE_PENDING).
 * @param error - A rejection from a room issue.
 * @returns True for the retryable close-pending refusal only.
 */
export function isV3RoomClosePendingRefusal(error: unknown): boolean {
	return error instanceof Error && error.message.includes(`: ${V3_ROOM_CLOSE_PENDING}: `);
}

/**
 * Sync before sending (owner decision B, 2026-10-28): how long a move made by a writer that is not
 * yet current waits before it is refused with V3RoomNotYetCurrent. The bound of a member's install.
 */
export const V3_ROOM_NOT_YET_CURRENT_HOLD_MS = 120_000;

/**
 * A move refused because this writer reopened its own lineage from storage and is not current: it
 * did not catch up to the room's current epoch within the hold ("hold-expired"), or the creator
 * admitted this author's work above its lineage in that epoch ("behind-frontier": a stale copy, such
 * as a restored backup). Nothing was signed; the caller still owns the move.
 * "creator-superseded" (creator restore currency): this creator reopened from storage and a member
 * holds creator-signed state newer than its own (a later epoch's anchor, or a creator vertex at or
 * above its next sequence): it is a stale copy of the creator, such as a restored backup. It signs
 * nothing (moves, seals, adoptions) for the rest of the session; the session stays readable.
 */
/**
 * A creator that saw another incarnation of its key. "awaiting-resume": it signs nothing until the
 * operator calls resumeAfterSupersession(). "resuming": re-issuing the other incarnation's moves.
 * "resumed": done; it signs again. "epoch-superseded": the other incarnation sealed a later epoch (or
 * another anchor for this one): this storage cannot resume; retire it, then recover the original device
 * or restore a backup at least as new as the room's current epoch.
 */
export type V3RoomCreatorSupersession = Readonly<{
	state: "awaiting-resume" | "resuming" | "resumed" | "epoch-superseded";
	/** The highest author sequence the other incarnation is known to have signed. */
	highestSequence: number;
	epoch: number;
	/** The other incarnation's moves this creator holds (to re-issue on resume). */
	staged: number;
}>;

export class V3RoomNotYetCurrent extends TypeError {
	readonly code = "V3_ROOM_NOT_YET_CURRENT";
	/**
	 * @param reason - Why the move was refused.
	 * @param detail - What the writer waited for, or the frontier it is behind.
	 */
	constructor(
		readonly reason: "hold-expired" | "behind-frontier" | "statement-required" | "creator-superseded",
		detail: string
	) {
		super(`V3_ROOM_NOT_YET_CURRENT: ${reason}: ${detail}`);
		this.name = "V3RoomNotYetCurrent";
	}
}

/**
 * The most undelivered own moves a Writer keeps: the settlement plan's hand-back record bound
 * (SETTLEMENT_HAND_BACK_LIMITS.maxRecords), so the window can give back every move it holds.
 *
 * Between installs a Writer counts each new own move until it has authenticated evidence that the
 * creator admitted it: a received creator row whose causal past reaches the move's row (an admitted
 * row is in the epoch's seal and never needs a hand-back record). So the documented bound is 64 own
 * moves without admission evidence between installs. Every install's plan write clears the count, and
 * shipped apps roll over every few moves per author (budget.movesPerAuthor), so a healthy Writer stays
 * far below it; a single-epoch run whose creator never moves reaches it at the 65th move. The creator's
 * own moves are admitted when issued and never count. The refusal is the typed V3RoomLocalBacklogFull.
 */
export const V3_ROOM_LOCAL_BACKLOG_LIMIT = SETTLEMENT_HAND_BACK_LIMITS.maxRecords;
/** Attempts of a drain's one transform-refusal plan CAS before it fails (each retry prepares again). */
const V3_SETTLEMENT_REFUSAL_CAS_ATTEMPTS = 3;

/**
 * A new local move refused up front because the Writer's undelivered own moves have reached
 * V3_ROOM_LOCAL_BACKLOG_LIMIT: its moves are not reaching the host. The backlog is the Writer's live
 * replaced moves (displaced rows the room re-offers), its retained work, and the settlement plan's
 * hand-back records, as of the last install, plus the moves accepted since then that have no admission
 * evidence yet (a received creator row reaching them). Nothing is accepted, so nothing can be lost later.
 * It clears as creator rows prove moves admitted, once an install settles delivered moves, or once a
 * given-back move's reissued row settles. A given-back move offered again with its hand-back record is
 * never refused here. Apps match it by class (or name "V3RoomLocalBacklogFull") and re-offer the move later.
 */
export class V3RoomLocalBacklogFull extends Error {
	/**
	 * @param backlog - The Writer's undelivered moves.
	 * @param bound - V3_ROOM_LOCAL_BACKLOG_LIMIT.
	 * @param handBackSlots - How many of them are given-back moves still listed (unconsumed hand-back
	 * records): they free their slots only when offered again (`issue(operation, { handBack })`) or
	 * declined (`declineHandBack`), never by delivery.
	 */
	constructor(
		readonly backlog: number,
		readonly bound: number,
		readonly handBackSlots = 0
	) {
		super(
			`v3 room local backlog is full: ${backlog} of ${bound} own moves are not reaching the host` +
				(handBackSlots === 0 ? "" : ` (${handBackSlots} are given-back moves to offer again or decline)`)
		);
		this.name = "V3RoomLocalBacklogFull";
	}
}

/**
 * A given-back move offered again with its hand-back record (`issue(operation, { handBack })`) that the
 * room refused: the record is NOT consumed and the move stays listed, holding one backlog slot. The
 * message is the room's ordinary issue failure ("v3 room issue failed: <kind>: <detail>").
 * `reason` is set when the refusal is this Writer's own lasting decision about the operation: the room's
 * application state limit ("application-state-limit") or the room's admission policy refusing it
 * ("admission-rejected"). Offering it again in the same state would be refused again; an app that will
 * not change it declines the record (`declineHandBack(handBack)`) and tells its user. Without `reason`
 * the refusal is transient (capacity, readiness, recovery) and the move may be offered again later.
 */
export class V3RoomHandBackRefused extends TypeError {
	readonly reason: "application-state-limit" | "admission-rejected" | undefined;
	/**
	 * @param handBack - The record the refused issue carried.
	 * @param kind - The local issue failure kind.
	 * @param detail - The local issue failure detail.
	 */
	constructor(
		readonly handBack: V3RoomHandBack,
		readonly kind: string,
		readonly detail: string
	) {
		super(`v3 room issue failed: ${kind}: ${detail}`);
		this.name = "V3RoomHandBackRefused";
		this.reason = lastingLocalRefusal(kind, detail);
	}
}

/**
 * A new move the room refused because it would pass the room's application state limit (row 96):
 * nothing was signed or written, and the move is not admitted. The state only shrinks when the app
 * changes it (a move that does not grow it is still admitted), so offering the same move again is
 * refused again; the app tells its user. The message is the room's ordinary issue failure ("v3 room
 * issue failed: application-state-limit: <detail>"). A given-back move refused at the limit is
 * V3RoomHandBackRefused instead (it carries the hand-back record).
 */
export class V3RoomStateLimitRefused extends TypeError {
	readonly kind = "application-state-limit" as const;
	/**
	 * @param detail - The local issue failure detail.
	 * @param limitBytes - The room's application state limit, in canonical bytes (the room's own; the
	 * default limit when not given).
	 */
	constructor(
		readonly detail: string,
		readonly limitBytes: number = ROOM_APPLICATION_STATE_BYTES
	) {
		super(`v3 room issue failed: application-state-limit: ${detail}`);
		this.name = "V3RoomStateLimitRefused";
	}
}

/**
 * Whether a local issue failure is this Writer's own lasting refusal of the operation: the room's
 * application state limit, or the admission policy's rejection (V3_LOCAL_POLICY_REFUSAL_DETAIL). Other
 * "admission-rejected" failures are capacity, readiness or recovery refusals a retry can clear.
 * @param kind - The local issue failure kind.
 * @param detail - Its detail.
 * @returns The refusal reason, or undefined when it is not lasting.
 */
function lastingLocalRefusal(
	kind: string,
	detail: string
): "application-state-limit" | "admission-rejected" | undefined {
	if (kind === "application-state-limit") return "application-state-limit";
	if (kind === "admission-rejected" && detail === V3_LOCAL_POLICY_REFUSAL_DETAIL) return "admission-rejected";
	return undefined;
}

/**
 * Whether a local issue failure is a transient admission refusal (input capacity, snapshot readiness,
 * admission halted or awaiting recovery or classification): "admission-rejected" without the policy's
 * own rejection.
 * @param kind - The local issue failure kind.
 * @param detail - Its detail.
 * @returns Whether a retry may clear it.
 */
function transientLocalRefusal(kind: string, detail: string): boolean {
	return kind === "admission-rejected" && detail !== V3_LOCAL_POLICY_REFUSAL_DETAIL;
}

/** The first backoff of a settlement replay refused transiently, in ms (doubling per retry). */
export const SETTLEMENT_TRANSIENT_RETRY_MS = 10;
/** The retries of a settlement replay refused transiently, in its install (10 + 20 + ... + 640 ms). */
export const SETTLEMENT_TRANSIENT_RETRIES = 7;

/**
 * A new local move refused up front because this epoch's author fence is awaited
 * (settlementAuthorFenceDecision "await-fence"): the Writer's retained work waits for a creator
 * frontier a later install may bring, so the fence is withheld, and a move signed now would be in an
 * epoch with no own fence before it, which no frontier could ever prove never admitted. Nothing is
 * accepted, so nothing can be lost. It clears at the next install that fences. Apps match it by class
 * (or name "V3RoomAwaitingAuthorFence") and re-offer the move after the room installs a later epoch,
 * as for V3RoomLocalBacklogFull.
 */
export class V3RoomAwaitingAuthorFence extends Error {
	/**
	 * @param epoch - The epoch whose author fence is awaited.
	 */
	constructor(readonly epoch: number) {
		super(
			`v3 room author fence is awaited in epoch ${epoch}: retained work waits for the creator's frontier; the move is not accepted`
		);
		this.name = "V3RoomAwaitingAuthorFence";
	}
}

/**
 * The author-fence decision of one settlement drain (drainSettlementOutbox) after its merge and its
 * retained-work frontier resolution.
 * - "fence": nothing withholds the fence: no retained work, a replacement to issue (eligible), or a
 *   current member whose unresolved retained rows no frontier can ever prove (unproven "never": a fence
 *   cannot make them less provable; they stay manual-review for the user).
 * - "await-fence": a current member's unresolved retained row waits for a frontier a later install may
 *   bring ("awaiting-frontier"): the fence stays withheld (a fence admitted first would carry
 *   terminalThrough past the row and leave it unprovable), and new moves are refused until it lands.
 * - "withhold": as before this decision existed: the fence stays withheld (a non-member, or retained
 *   work that is provable but unresolved now, or that the inspection could not read).
 * @param input - The plan's retained entries with their frontier classification, whether any entry is
 * eligible for a replacement, and whether the author is a current member.
 * @returns The decision.
 */
export function settlementAuthorFenceDecision(
	input: Readonly<{
		retained: readonly Readonly<{
			disposition: string;
			unproven: "awaiting-frontier" | "never" | "provable" | undefined;
		}>[];
		eligible: boolean;
		currentMember: boolean;
	}>
): "fence" | "await-fence" | "withhold" {
	if (input.retained.length === 0 || input.eligible) return "fence";
	if (!input.currentMember) return "withhold";
	const unresolved = input.retained.filter(
		(entry) => entry.disposition !== "committed" && entry.disposition !== "expire"
	);
	if (unresolved.every((entry) => entry.unproven === "never")) return "fence";
	return unresolved.some((entry) => entry.unproven === "awaiting-frontier") ? "await-fence" : "withhold";
}

/**
 * A settlement drain awaited this epoch's author fence ("await-fence": a retained row is
 * "awaiting-frontier", which a native room is not expected to reach) while a completed replacement
 * entry still pins a source more than `generationBound` installs old. Without a plan fence that entry
 * keeps its source retained, and if a lull falls in this awaited epoch the source's anchor may no
 * longer be covered by the retained AHE generations (held-anchor-retention.qnt p6). Observation only.
 */
export type V3RoomAwaitingFencePinnedSourceDiagnostic = Readonly<{
	kind: "awaiting-fence-pinned-source";
	/** The epoch whose author fence is awaited. */
	epoch: number;
	/** The retained rows waiting for a frontier (author sequences). */
	awaitingSequences: readonly number[];
	/** The completed replacement entries' sources older than the bound, oldest first. */
	pinnedSources: readonly Readonly<{ sourceSequence: number; sourceEpoch: number }>[];
	/** AHE_BOUNDED_READ_LIMITS.maxObjectGenerations: the retained AHE generations (the model's CAP). */
	generationBound: number;
}>;

/**
 * A move of the application the room has not accepted (V3RoomSession.setPendingLocalMoves), at its place in
 * the order the application was asked for moves. `kept`: refused for now; `offered`: kept, and in `issue()`
 * again; both are shown. `issuing`: a new move in `issue()`; not shown until it is accepted, and from then on
 * the older kept moves of its identity are not. Every listed move in `issue()` is named so: a row that commits
 * is then never taken for an equal move that only waits.
 */
export type V3RoomPendingLocalMove = Readonly<{
	order: number;
	operation: Readonly<Record<string, unknown>>;
	state: "kept" | "offered" | "issuing";
}>;

/**
 * An own move the view (`onViewProjection`) shows and the authoritative projection does not: "displaced" or
 * "given-back", accepted and waiting to be signed again in this epoch or a later one; "kept", refused for
 * now and kept by the application. Never confirmed.
 */
export type V3RoomOwnPendingMove = Readonly<{
	operation: Readonly<Record<string, unknown>>;
	state: OwnMoveOverlayState;
}>;

/**
 * The application's projector refused a pending own move of the view (`onViewProjection`): the view leaves
 * it out. The authoritative projection is unaffected. Reported once per move. Observation only.
 */
export type V3RoomViewProjectionRefusedDiagnostic = Readonly<{
	kind: "view-projection-refused";
	operation: Readonly<Record<string, unknown>>;
	/** The projector's error, as `name: message`. */
	reason: string;
}>;

/**
 * An accepted own move left the view (`onViewProjection`) without settling: `expired`, the application's
 * expire policy ended it in the settlement plan; `superseded`, the room ended it there because a newer own
 * move of its identity stands; `declined`, its given-back record was declined (declineHandBack), with
 * `cause` the decline's reason, or "absent" when the record left the plan without this session being told;
 * `abandoned`, abandonUnresolvedAcceptedWork ended its row;
 * or `evicted`, the view's bound (a safety net, expected never). Observation only.
 */
export type V3RoomOwnMoveLeftViewDiagnostic = Readonly<{
	kind: "own-move-left-view";
	reason: OwnMoveExit["reason"];
	/** Only for "declined". */
	cause?: V3RoomHandBackDeclineReason | "absent";
	operation: Readonly<Record<string, unknown>>;
	/** The move's first own row: its author sequence and operation index. */
	origin: Readonly<{ sequence: number; index: number }>;
}>;

/** Typed diagnostics a room reports through `onDiagnostic` (CreateV3RoomSessionInput). */
export type V3RoomDiagnosticEvent =
	| V3RoomAwaitingFencePinnedSourceDiagnostic
	| V3RoomViewProjectionRefusedDiagnostic
	| V3RoomOwnMoveLeftViewDiagnostic;

/**
 * The diagnostic of one settlement drain's author-fence decision, if any (pure).
 * @param input - The decision, the room's epoch, the awaiting rows, the completed replacement entries'
 * sources with their epochs, and the generation bound.
 * @returns The event when the fence is awaited and a pinned source is more than the bound old.
 */
export function awaitingFencePinnedSourceDiagnostic(
	input: Readonly<{
		decision: "fence" | "await-fence" | "withhold";
		epoch: number;
		awaitingSequences: readonly number[];
		pinnedSources: readonly Readonly<{ sourceSequence: number; sourceEpoch: number }>[];
		generationBound: number;
	}>
): V3RoomAwaitingFencePinnedSourceDiagnostic | undefined {
	if (input.decision !== "await-fence") return undefined;
	const old = input.pinnedSources
		.filter((source) => input.epoch - source.sourceEpoch > input.generationBound)
		.sort((left, right) => left.sourceEpoch - right.sourceEpoch || left.sourceSequence - right.sourceSequence);
	if (old.length === 0) return undefined;
	return Object.freeze({
		kind: "awaiting-fence-pinned-source",
		epoch: input.epoch,
		awaitingSequences: Object.freeze([...input.awaitingSequences]),
		pinnedSources: Object.freeze(old.map((source) => Object.freeze({ ...source }))),
		generationBound: input.generationBound,
	});
}

/**
 * The creator's statement of the room's current epoch (the creator defines it) and of each author's
 * highest admitted sequence in that epoch. It carries no signature: the room accepts it only from its
 * own application, which received it from the creator's authenticated peer in answer to this
 * session's request (examples/v3-room successor delivery).
 */
export type V3RoomCurrencyStatement = Readonly<{
	objectId: string;
	epoch: number;
	anchorDigest: string;
	/** [author, highest admitted authorSequence in `epoch`] for each author with admitted work in it. */
	frontiers: readonly (readonly [author: string, admittedThrough: number])[];
}>;

/** What confirmCurrent concluded. Only "current" lets held and later moves be signed. */
export type V3RoomCurrencyResult = "current" | "other-epoch" | "behind-frontier";

/**
 * Creator restore currency (user decision 2026-11-10, wait cut 2026-11-11): how long a creator that
 * reopened from storage holds finality-key signatures (seal, adoption, recovery maintenance) when no
 * member has attested a view. Its moves are held only while its connectivity is unresolved
 * (V3_ROOM_CREATOR_RESTORE_HOLD_MS) and while a peer it asked may still answer
 * (V3_ROOM_CREATOR_RESTORE_ANSWER_BOUND_MS). A member that connects later is still asked, and its
 * verified newer view refuses the creator from then on.
 */
export const V3_ROOM_CREATOR_RESTORE_CURRENCY_BOUND_MS = 5_000;

/**
 * Creator restore currency: how long a reopened creator gives each peer it asked to answer, from the
 * ask (peers that are not room members never answer; every asked peer answering ends it at once).
 * Measured: ask to answer 55-295 ms with a 20 ms one-way delay (in-memory channel, the measurement
 * agent's 7 reopens whose first ask was answered); a frame sent on genuine libp2p's connection event
 * was delivered in 20/20 fresh connections, echoed in 12-30 ms on loopback
 * (tests/creator-restore-connect-native.test.ts).
 */
export const V3_ROOM_CREATOR_RESTORE_ANSWER_BOUND_MS = 1_000;

/**
 * Creator restore currency (connectivity-unresolved hold, 2026-11-11): how long from open a reopened
 * creator whose stored roster names another member holds its first move while nobody has answered and
 * its transport has not reported that it reached nobody. A peer that connects inside it is asked, and
 * given V3_ROOM_CREATOR_RESTORE_ANSWER_BOUND_MS, before anything is signed. About four times the
 * measured p99 of open to a connected member's first answer (125-356 ms, 7 reopens, 20 ms one-way
 * delay); genuine libp2p loopback adds 11-46 ms open to connected (20/20). Not measured: how long a
 * real member takes to learn that the creator is back and dial it.
 */
export const V3_ROOM_CREATOR_RESTORE_HOLD_MS = 1_500;

/**
 * A member's view of the room for a reopened creator: only material the creator's own keys signed,
 * so the creator verifies it itself and a member cannot forge it. Either part may be absent; an
 * answer with neither is "nothing newer". A member that withholds material only reduces to "no
 * answer".
 */
export type V3RoomCreatorCurrencyEvidence = Readonly<{
	objectId: string;
	/** The member's current epoch anchor (exact preimage and the creator's detached signature); absent at epoch 0. */
	anchor?: Readonly<{ preimage: Uint8Array; signature: Uint8Array }>;
	/** The highest creator-authored vertex this replica accepted in this session (exact envelope preimage and signature). */
	creatorVertex?: Readonly<{ preimage: Uint8Array; signature: Uint8Array }>;
}>;

/** How a reopened creator asks its room's members (examples/v3-room successor delivery wires it). */
export interface V3RoomCreatorMemberView {
	/**
	 * Asks the room's connected peers (and each peer as it connects) for their view until `signal`
	 * aborts (the room aborts once a member attested a view, once it refused, or at close), and settles
	 * then. `asked` names each peer at its first ask on a connection; `answer` hands over each answer
	 * as it arrives, and `answered` then names its sender; `unreachable` reports that the transport's
	 * own first connection attempts reached nobody and nobody is connected. The room decides how long
	 * to wait.
	 */
	ask(
		input: Readonly<{
			objectId: string;
			signal: AbortSignal;
			answer(evidence: V3RoomCreatorCurrencyEvidence): void;
			answered?(peerId: string): void;
			asked?(peerId: string): void;
			unreachable?(): void;
		}>
	): Promise<void>;
}

/**
 * Authenticates a bounded signed invite against a host-registered application before host acquisition.
 * Does not authorize writes, establish freshness or replace native open/recovery checks.
 * @param input - Exact wire invite and trusted local catalog/package selection.
 * @returns Detached authenticated identity metadata, not a portable authority capability.
 */
export function authenticateV3RoomCreatorInvite(
	input: Readonly<{
		readonly creatorInvite: string;
		readonly application: Pick<V3RoomApplication, "catalog" | "canonicalBlueprintPackageBytes">;
	}>
): Readonly<{
	readonly objectId: string;
	readonly blueprintDigest: string;
	readonly creatorInvite: string;
	readonly pinnedGenesisAnchorDigest: string;
}> {
	const record = exactRecord(input, ["application", "creatorInvite"]);
	if (
		record === undefined ||
		typeof record.creatorInvite !== "string" ||
		record.application === null ||
		typeof record.application !== "object"
	) {
		throw new TypeError("v3 room creator invite authentication input is invalid");
	}
	const material = decodeCreatorInvite(record.creatorInvite);
	const identity = authenticateCreatorInviteMaterial(
		material,
		record.application as Pick<V3RoomApplication, "catalog" | "canonicalBlueprintPackageBytes">
	);
	return Object.freeze({
		objectId: identity.objectId,
		blueprintDigest: identity.blueprintDigest,
		creatorInvite: record.creatorInvite,
		pinnedGenesisAnchorDigest: material.pinnedGenesisAnchorDigest,
	});
}

/**
 * The application state limit of the room a signed invite creates, authenticated exactly as
 * authenticateV3RoomCreatorInvite authenticates the invite: the value the creator signed into the room's
 * parameters (32,768 bytes when it declares none), the same for every member, fixed for the room's life.
 * An invite whose limit is outside [32,768, the library ceiling] is refused.
 * @param input - Exact wire invite and trusted local catalog/package selection.
 * @returns The room's limit in canonical bytes.
 */
export function authenticateV3RoomApplicationStateLimit(
	input: Readonly<{
		readonly creatorInvite: string;
		readonly application: Pick<V3RoomApplication, "catalog" | "canonicalBlueprintPackageBytes">;
	}>
): number {
	const record = exactRecord(input, ["application", "creatorInvite"]);
	if (
		record === undefined ||
		typeof record.creatorInvite !== "string" ||
		record.application === null ||
		typeof record.application !== "object"
	) {
		throw new TypeError("v3 room creator invite authentication input is invalid");
	}
	return authenticateCreatorInviteMaterial(
		decodeCreatorInvite(record.creatorInvite),
		record.application as Pick<V3RoomApplication, "catalog" | "canonicalBlueprintPackageBytes">
	).maxApplicationStateBytes;
}

/**
 * Builds the one creator-signed genesis invite material shared by room products.
 * @param input - Closed product-owned blueprint, authority and signer evidence.
 * @returns Detached exact genesis material for the room session.
 */
export async function createV3RoomCreatorInviteMaterial(
	input: V3RoomCreatorInviteMaterialInput
): Promise<V3RoomCreatorInviteMaterial> {
	const owned = input !== null && typeof input === "object" && Object.hasOwn(input, "ownedGenesis");
	const record = exactRecord(input, [
		"blueprintDigest",
		"exactCanonicalApplicationStateBytes",
		"exactCanonicalLatchedAclBytes",
		"exactCanonicalParametersCarrierBytes",
		"exactCanonicalProfileBytes",
		"exactCanonicalSignerSetBytes",
		"objectId",
		owned ? "ownedGenesis" : "signGenesisAnchorDigest",
	]);
	if (
		record === undefined ||
		typeof record.blueprintDigest !== "string" ||
		!/^[0-9a-f]{64}$/u.test(record.blueprintDigest) ||
		typeof record.objectId !== "string" ||
		!parseStorageObjectId(record.objectId).ok ||
		(!owned && typeof record.signGenesisAnchorDigest !== "function")
	) {
		throw new TypeError("v3 room creator invite input is invalid");
	}
	const blueprintDigest = record.blueprintDigest;
	const objectId = record.objectId;
	const ownedGenesis = owned ? exactRecord(record.ownedGenesis, ["lease", "roomHeadAuthority"]) : undefined;
	if (
		owned &&
		(ownedGenesis === undefined ||
			ownedGenesis.lease === null ||
			typeof ownedGenesis.lease !== "object" ||
			ownedGenesis.roomHeadAuthority === null ||
			typeof ownedGenesis.roomHeadAuthority !== "object")
	)
		throw new TypeError("OWNED_GENESIS_ACCOUNT_OWNER_REQUIRED");
	const lease = ownedGenesis?.lease as V3RoomLocalSessionLease | undefined;
	lease?.assertCurrent();
	const signGenesisAnchorDigest = record.signGenesisAnchorDigest as GenesisAnchorSigner;
	const exactCanonicalApplicationStateBytes = normalizeApplicationStateBytes(
		record.exactCanonicalApplicationStateBytes,
		"genesis"
	);
	const stateDigest = digest("ts-drp/state/v3", exactCanonicalApplicationStateBytes);
	const exactCanonicalLatchedAclBytes = strictCanonicalBytes(
		record.exactCanonicalLatchedAclBytes,
		"exactCanonicalLatchedAclBytes"
	);
	const exactCanonicalParametersCarrierBytes = strictCanonicalBytes(
		record.exactCanonicalParametersCarrierBytes,
		"exactCanonicalParametersCarrierBytes"
	);
	assertSupportedGenesisLineagePolicy(exactCanonicalParametersCarrierBytes);
	roomApplicationStateLimitOf(exactCanonicalParametersCarrierBytes);
	const exactCanonicalProfileBytes = strictCanonicalBytes(
		record.exactCanonicalProfileBytes,
		"exactCanonicalProfileBytes"
	);
	const exactCanonicalSignerSetBytes = strictCanonicalBytes(
		record.exactCanonicalSignerSetBytes,
		"exactCanonicalSignerSetBytes"
	);
	const emptyRoot = hex(new CompactMerkleAccumulator().root());
	const exactCanonicalGenesisAnchorPreimageBytes = encodeCanonical({
		aclDigest: digest("ts-drp/latched-acl/v3", exactCanonicalLatchedAclBytes),
		archiveIndexRoot: emptyRoot,
		blueprintDigest,
		cryptoSuiteId: "ed25519-sha256-v3",
		cutDigest: "0".repeat(64),
		epoch: 0,
		historyRoot: emptyRoot,
		historySize: 0,
		kind: "drp-epoch-anchor",
		objectId,
		parametersDigest: digest("ts-drp/parameters/v3", exactCanonicalParametersCarrierBytes),
		previousAnchor: "0".repeat(64),
		profileDigest: digest("ts-drp/profile/v3", exactCanonicalProfileBytes),
		protocolMajor: 3,
		signerSetDigest: digest("ts-drp/signer-set/v3", exactCanonicalSignerSetBytes),
		stateDigest,
	});
	const anchorDigest = hashDomain("ts-drp/epoch-anchor/v3", exactCanonicalGenesisAnchorPreimageBytes);
	const detachedGenesisSignature = strictDetachedBytes(
		lease === undefined || ownedGenesis === undefined
			? await signGenesisAnchorDigest(new Uint8Array(anchorDigest))
			: await withAuthoredGenesisSigningRequest(
					{
						exactCanonicalAnchorPreimageBytes: exactCanonicalGenesisAnchorPreimageBytes,
						exactCanonicalProfileBytes,
						exactCanonicalSignerSetBytes,
						exactCanonicalLatchedAclBytes,
						signerPublicKey: lease.signing.publicKeyBytes,
					},
					(request) => lease.signing.signGenesisRequest(request, ownedGenesis.roomHeadAuthority as V3RoomHeadAuthority)
				),
		"genesis anchor signature",
		64
	);
	return Object.freeze({
		detachedGenesisSignature,
		exactCanonicalGenesisAnchorPreimageBytes: new Uint8Array(exactCanonicalGenesisAnchorPreimageBytes),
		exactCanonicalLatchedAclBytes: new Uint8Array(exactCanonicalLatchedAclBytes),
		exactCanonicalParametersCarrierBytes: new Uint8Array(exactCanonicalParametersCarrierBytes),
		exactCanonicalProfileBytes: new Uint8Array(exactCanonicalProfileBytes),
		exactCanonicalSignerSetBytes: new Uint8Array(exactCanonicalSignerSetBytes),
		pinnedGenesisAnchorDigest: hex(anchorDigest),
	});
}

const APPLICATION_BATCH_LIMITS = Object.freeze({ maxBytes: 65_536, maxDepth: 8, maxItems: 1_024 });
const APPLICATION_BATCH_ENTRY_KEYS = Object.freeze(["logicalTime", "operation"]);
const APPLICATION_BATCH_KEYS = Object.freeze(["action", "batch"]);
const APPLICATION_BATCH_PAYLOAD_KEYS = Object.freeze(["entries", "version"]);

function captureRoomOperation(
	value: unknown,
	maxBytes?: number
):
	| Readonly<{
			operation: Readonly<Record<string, unknown>>;
			byteCharge: number;
	  }>
	| undefined {
	const limits = maxBytes === undefined ? undefined : { maxBytes };
	const existingBytes = getCanonicalEncodedFragmentBytes(value, limits);
	if (
		existingBytes !== undefined &&
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Object.getPrototypeOf(value) === Object.prototype
	) {
		return Object.freeze({
			operation: value as Readonly<Record<string, unknown>>,
			byteCharge: existingBytes.byteLength,
		});
	}
	const fragment = encodeCanonicalFragment(value, limits, { plainPrototype: true });
	if (
		getCanonicalEncodedFragmentBytes(fragment.value, limits) !== undefined &&
		fragment.value !== null &&
		typeof fragment.value === "object" &&
		!Array.isArray(fragment.value) &&
		Object.getPrototypeOf(fragment.value) === Object.prototype
	) {
		return Object.freeze({
			operation: fragment.value as Readonly<Record<string, unknown>>,
			byteCharge: fragment.bytes.byteLength,
		});
	}
	const decoded = Object.hasOwn(fragment, "decoded") ? fragment.decoded : decodeCanonical(fragment.bytes);
	if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) return undefined;
	return Object.freeze({
		operation: Object.freeze({ ...(decoded as Record<string, unknown>) }),
		byteCharge: fragment.bytes.byteLength,
	});
}

function detachedRoomOperation(value: unknown): Readonly<Record<string, unknown>> | undefined {
	try {
		return captureRoomOperation(value)?.operation;
	} catch {
		return undefined;
	}
}

function exactRecord(value: unknown, expectedKeys: readonly string[]): Readonly<Record<string, unknown>> | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== null && prototype !== Object.prototype) return undefined;
	const keys = Reflect.ownKeys(value);
	if (
		keys.length !== expectedKeys.length ||
		keys.some((key) => typeof key !== "string" || !expectedKeys.includes(key))
	) {
		return undefined;
	}
	const output: Record<string, unknown> = {};
	for (const key of expectedKeys) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor === undefined || descriptor.enumerable !== true || !("value" in descriptor)) return undefined;
		output[key] = descriptor.value;
	}
	return Object.freeze(output);
}

/** A currency statement handed in from outside (delivery or a test), captured exactly. */
function captureCurrencyStatement(value: unknown): V3RoomCurrencyStatement {
	const fields = exactRecord(value, ["anchorDigest", "epoch", "frontiers", "objectId"]);
	if (
		fields === undefined ||
		typeof fields.objectId !== "string" ||
		typeof fields.anchorDigest !== "string" ||
		!Number.isSafeInteger(fields.epoch) ||
		Number(fields.epoch) < 0 ||
		!Array.isArray(fields.frontiers)
	)
		throw new TypeError("v3 room currency statement is invalid");
	const frontiers = (fields.frontiers as unknown[]).map((entry) => {
		if (!Array.isArray(entry) || entry.length !== 2) throw new TypeError("v3 room currency statement is invalid");
		const [author, admittedThrough] = entry as unknown[];
		if (typeof author !== "string" || !Number.isSafeInteger(admittedThrough) || Number(admittedThrough) < 0)
			throw new TypeError("v3 room currency statement is invalid");
		return Object.freeze([author, Number(admittedThrough)] as const);
	});
	return Object.freeze({
		objectId: fields.objectId,
		epoch: Number(fields.epoch),
		anchorDigest: fields.anchorDigest,
		frontiers: Object.freeze(frontiers),
	});
}

const ROOM_HEAD_KEYS = Object.freeze(["currentAnchorDigest", "epoch", "objectId"]);
const ROOM_HEAD_STATE_KEYS = Object.freeze(["pending", "stable"]);
const ROOM_HEAD_PENDING_KEYS = Object.freeze(["next", "previous"]);
const ROOM_HEAD_INITIALIZATION_KEYS = Object.freeze(["kind"]);
const ROOM_HEAD_MIGRATION_KEYS = Object.freeze(["head", "kind"]);
const ROOM_HEAD_RESULT_FAILURE_KEYS = Object.freeze(["ok", "reason"]);
const ROOM_HEAD_RESULT_SUCCESS_KEYS = Object.freeze(["ok", "state"]);
const PROJECTION_BASE_RESULT_KEYS = Object.freeze([
	"blueprintDigest",
	"epoch",
	"exactCanonicalApplicationStateBytes",
	"objectId",
	"ok",
	"stateDigest",
]);
const LOWER_HEX_256 = /^[0-9a-f]{64}$/u;

/** A validated frozen application projection order: its exact digests and the tables built from them. */
type ValidatedProjectionOrder = Readonly<{
	anchor: string;
	digests: readonly string[];
	controlDigests: readonly string[];
	ranks: Map<string, number>;
	controls: Set<string>;
}>;

/** True when both digest lists hold the identical strings in the identical order. */
function sameDigestList(left: readonly unknown[], right: readonly string[]): boolean {
	if (left.length !== right.length) return false;
	for (let index = 0; index < right.length; index += 1) if (left[index] !== right[index]) return false;
	return true;
}

/** The order's digest ranks and sorted control set, exactly as validated before use. */
function validateProjectionOrder(
	order: Readonly<{ digests: readonly unknown[]; controlDigests: readonly unknown[] }>,
	expectedAnchor: string
): Readonly<{ ranks: Map<string, number>; controls: Set<string> }> {
	const ranks = new Map<string, number>();
	for (const [index, digest] of order.digests.entries()) {
		if (typeof digest !== "string" || !LOWER_HEX_256.test(digest) || digest === expectedAnchor || ranks.has(digest)) {
			throw new TypeError("v3 room application projection order is invalid");
		}
		ranks.set(digest, index);
	}
	const controls = new Set<string>();
	for (const [index, digest] of order.controlDigests.entries()) {
		if (
			typeof digest !== "string" ||
			!LOWER_HEX_256.test(digest) ||
			digest === expectedAnchor ||
			ranks.has(digest) ||
			(index > 0 && (order.controlDigests[index - 1] as string) >= digest)
		) {
			throw new TypeError("v3 room application projection order controls are invalid");
		}
		controls.add(digest);
	}
	return { ranks, controls };
}
const PROJECTION_REFUSED_ISSUE = "v3 room issued operation was not accepted by projection";
const V3_LOCAL_ISSUE_MALFORMED_INDEX_SYMBOL = Symbol.for("ts-drp.node.v3LocalIssueMalformedIndex.v1");

function roomHeadFailure(code: string): never {
	throw new TypeError(code);
}

function captureRoomHead(value: unknown): V3RoomHead | undefined {
	const record = exactRecord(value, ROOM_HEAD_KEYS);
	return record !== undefined &&
		typeof record.currentAnchorDigest === "string" &&
		LOWER_HEX_256.test(record.currentAnchorDigest) &&
		Number.isSafeInteger(record.epoch) &&
		(record.epoch as number) >= 0 &&
		typeof record.objectId === "string" &&
		record.objectId.length > 0
		? Object.freeze({
				currentAnchorDigest: record.currentAnchorDigest,
				epoch: record.epoch as number,
				objectId: record.objectId,
			})
		: undefined;
}

function sameRoomHead(left: V3RoomHead, right: V3RoomHead): boolean {
	return (
		left.currentAnchorDigest === right.currentAnchorDigest &&
		left.epoch === right.epoch &&
		left.objectId === right.objectId
	);
}

function captureRoomHeadState(value: unknown, scope: V3RoomHeadScope): V3RoomHeadState | undefined {
	const record = exactRecord(value, ROOM_HEAD_STATE_KEYS);
	const stable = captureRoomHead(record?.stable);
	if (
		record === undefined ||
		stable === undefined ||
		stable.objectId !== scope.objectId ||
		(stable.epoch === 0 && stable.currentAnchorDigest !== scope.pinnedGenesisAnchorDigest)
	) {
		return undefined;
	}
	if (record.pending === null) return Object.freeze({ pending: null, stable });
	const pending = exactRecord(record.pending, ROOM_HEAD_PENDING_KEYS);
	const previous = captureRoomHead(pending?.previous);
	const next = captureRoomHead(pending?.next);
	return pending !== undefined &&
		previous !== undefined &&
		next !== undefined &&
		sameRoomHead(previous, stable) &&
		next.objectId === scope.objectId &&
		next.epoch > stable.epoch &&
		next.currentAnchorDigest !== stable.currentAnchorDigest
		? Object.freeze({ pending: Object.freeze({ next, previous }), stable })
		: undefined;
}

function sameRoomHeadState(left: V3RoomHeadState, right: V3RoomHeadState): boolean {
	return (
		sameRoomHead(left.stable, right.stable) &&
		(left.pending === null
			? right.pending === null
			: right.pending !== null &&
				sameRoomHead(left.pending.previous, right.pending.previous) &&
				sameRoomHead(left.pending.next, right.pending.next))
	);
}

function captureRoomHeadInitialization(value: unknown): V3RoomHeadInitialization | undefined {
	const createOrReopen = exactRecord(value, ROOM_HEAD_INITIALIZATION_KEYS);
	if (createOrReopen?.kind === "create" || createOrReopen?.kind === "reopen") {
		return Object.freeze({ kind: createOrReopen.kind });
	}
	const migration = exactRecord(value, ROOM_HEAD_MIGRATION_KEYS);
	const head = captureRoomHead(migration?.head);
	return migration?.kind === "migrate" && head !== undefined
		? Object.freeze({ head, kind: "migrate" as const })
		: undefined;
}

async function callRoomHeadAuthority(
	operation: () => Promise<V3RoomHeadAuthorityResult>,
	scope: V3RoomHeadScope
): Promise<V3RoomHeadState | null> {
	let result: unknown;
	try {
		result = await operation();
	} catch {
		return roomHeadFailure("D110C_FLOOR_UNAVAILABLE");
	}
	const failure = exactRecord(result, ROOM_HEAD_RESULT_FAILURE_KEYS);
	if (failure?.ok === false) {
		if (failure.reason === "conflict") return roomHeadFailure("D110C_FLOOR_CONFLICT");
		if (failure.reason === "unavailable") return roomHeadFailure("D110C_FLOOR_UNAVAILABLE");
		return roomHeadFailure("D110C_FLOOR_INVALID");
	}
	const success = exactRecord(result, ROOM_HEAD_RESULT_SUCCESS_KEYS);
	if (success?.ok !== true) return roomHeadFailure("D110C_FLOOR_INVALID");
	if (success.state === null) return null;
	return captureRoomHeadState(success.state, scope) ?? roomHeadFailure("D110C_FLOOR_INVALID");
}

async function initializeRoomHeadAuthority(
	authority: V3RoomHeadAuthority,
	scope: V3RoomHeadScope,
	genesis: V3RoomHead
): Promise<V3RoomHeadState> {
	const initialization = captureRoomHeadInitialization(Reflect.get(authority, "initialization"));
	if (initialization === undefined) return roomHeadFailure("D110C_FLOOR_INVALID");
	let state: V3RoomHeadState | null;
	if (initialization.kind === "create") {
		state = await callRoomHeadAuthority(() => authority.create(Object.freeze({ scope, stable: genesis })), scope);
	} else if (initialization.kind === "migrate") {
		if (initialization.head.objectId !== scope.objectId) return roomHeadFailure("D110C_FLOOR_INVALID");
		state = await callRoomHeadAuthority(
			() => authority.migrate(Object.freeze({ scope, stable: initialization.head })),
			scope
		);
	} else {
		state = await callRoomHeadAuthority(() => authority.read(Object.freeze({ scope })), scope);
	}
	if (state === null) {
		return roomHeadFailure(
			initialization.kind === "reopen" ? "D110C_FLOOR_MIGRATION_REQUIRED" : "D110C_FLOOR_CONFLICT"
		);
	}
	return state;
}

async function readRoomHeadAuthority(authority: V3RoomHeadAuthority, scope: V3RoomHeadScope): Promise<V3RoomHeadState> {
	return (
		(await callRoomHeadAuthority(() => authority.read(Object.freeze({ scope })), scope)) ??
		roomHeadFailure("D110C_FLOOR_MIGRATION_REQUIRED")
	);
}

async function beginRoomHeadAdvance(
	authority: V3RoomHeadAuthority,
	scope: V3RoomHeadScope,
	current: V3RoomHead,
	next: V3RoomHead,
	stagedCheckpoint?: Readonly<{ capability: unknown; owner: unknown }>
): Promise<V3RoomHeadState> {
	if (
		current.objectId !== scope.objectId ||
		next.objectId !== scope.objectId ||
		(next.epoch !== current.epoch + 1 &&
			(stagedCheckpoint === undefined ||
				!permitsStagedCreatorCheckpointFloorAdvance(
					stagedCheckpoint.capability,
					stagedCheckpoint.owner,
					current,
					next
				))) ||
		next.currentAnchorDigest === current.currentAnchorDigest
	) {
		return roomHeadFailure("D110C_FLOOR_REGRESSION");
	}
	const observed = await readRoomHeadAuthority(authority, scope);
	if (observed.pending !== null) {
		if (sameRoomHead(observed.pending.previous, current) && sameRoomHead(observed.pending.next, next)) return observed;
		return roomHeadFailure("D110C_FLOOR_PENDING_INVALID");
	}
	if (!sameRoomHead(observed.stable, current)) {
		return roomHeadFailure(observed.stable.epoch < current.epoch ? "D110C_FLOOR_HEAD_AHEAD" : "D110C_FLOOR_MISMATCH");
	}
	const expected = Object.freeze({ pending: null, stable: current });
	const selected = await callRoomHeadAuthority(() => authority.begin(Object.freeze({ expected, next, scope })), scope);
	const pending = Object.freeze({ next, previous: current });
	const desired = Object.freeze({ pending, stable: current });
	if (selected === null || !sameRoomHeadState(selected, desired)) return roomHeadFailure("D110C_FLOOR_CONFLICT");
	return selected;
}

async function commitRoomHeadAdvance(
	authority: V3RoomHeadAuthority,
	scope: V3RoomHeadScope,
	pending: V3RoomHeadState
): Promise<V3RoomHeadState> {
	if (pending.pending === null) return roomHeadFailure("D110C_FLOOR_PENDING_INVALID");
	const selected = await callRoomHeadAuthority(
		() => authority.commit(Object.freeze({ expected: pending, scope })),
		scope
	);
	const desired = Object.freeze({ pending: null, stable: pending.pending.next });
	if (selected === null || !sameRoomHeadState(selected, desired)) return roomHeadFailure("D110C_FLOOR_CONFLICT");
	const reopened = await readRoomHeadAuthority(authority, scope);
	if (!sameRoomHeadState(reopened, desired)) return roomHeadFailure("D110C_FLOOR_MISMATCH");
	return reopened;
}

function expectedRoomHeadFromDescriptor(descriptor: Readonly<Record<string, unknown>>): V3RoomHead {
	return (
		captureRoomHead({
			currentAnchorDigest: descriptor.anchorDigest,
			epoch: descriptor.epoch,
			objectId: descriptor.objectId,
		}) ?? roomHeadFailure("D110C_FLOOR_INVALID")
	);
}

function exactDenseArray(value: unknown): readonly unknown[] | undefined {
	if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
	const keys = Reflect.ownKeys(value);
	if (keys.length !== value.length + 1 || keys[value.length] !== "length") return undefined;
	for (let index = 0; index < value.length; index += 1) {
		if (keys[index] !== String(index)) return undefined;
		const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		if (descriptor === undefined || descriptor.enumerable !== true || !("value" in descriptor)) return undefined;
	}
	return value;
}

function applicationDigest(application: Pick<V3RoomApplication, "canonicalBlueprintPackageBytes">): string {
	return digest("ts-drp/blueprint-admission/v3", application.canonicalBlueprintPackageBytes);
}
function migrationTarget<P extends V3RoomProjectionAuthority>(
	source: V3RoomApplication<P>,
	targetDigest: string
): V3RoomApplication<P> {
	const sourceDigest = applicationDigest(source);
	if (sourceDigest === targetDigest) return source;
	const target = source.migration?.upgradeTarget;
	if (
		!target ||
		source.migration?.inheritAuthenticatedState !== true ||
		target.migration?.inheritAuthenticatedState !== true ||
		target.migration.upgradeSource?.blueprintDigest !== sourceDigest ||
		applicationDigest(target) !== targetDigest
	)
		throw new TypeError("v3 room migration target authority is invalid");
	return target;
}

interface MigrationRecordAuthority {
	readonly upgradeSourceDigest?: string;
	readonly upgradeTargetDigest?: string;
	readonly aclDigest?: string;
	readonly epoch?: number;
	readonly anchorDigest: string;
	readonly blueprintDigest: string;
	readonly creatorAuthor: string;
	readonly objectId: string;
}

interface MigrationActivationAuthority extends MigrationRecordAuthority {
	readonly signerSetDigest: string;
}

interface ValidMigrationActivation {
	readonly decision: Readonly<Record<string, unknown>>;
	readonly decisionDigest: string;
	readonly targetCreatorInvite: V3RoomCreatorInviteMaterial;
}

interface AuthenticatedMigrationActivation extends ValidMigrationActivation {
	readonly activationVertexDigest: string;
}

interface RedirectSourceRecovery {
	readonly sourceCatalog: V3RoomApplication["catalog"];
	readonly sourcePolicy: V3LocalSettlementPolicy;
	readonly currentSource?: V3TerminalMigrationSource;
	prepareCurrentSource?(): Promise<V3TerminalMigrationSource>;
	readonly roomHeadAuthority: V3RoomHeadAuthority;
	readonly activation: AuthenticatedMigrationActivation;
	readonly cancelled: Promise<void>;
	readonly issuanceStore: Awaited<ReturnType<V3RoomStorageHost["openIssuance"]>>;
	readonly journalStore: Awaited<ReturnType<V3RoomStorageHost["openJournal"]>>;
	/** The rows of the source's last epoch that the move took over. */
	readonly acceptedRows: MigrationAcceptedRows;
	onRetainedBootstrapHold(): void;
}

/**
 * The source's last epoch as the creator moved it: the rows its signed move follows. `complete` when they are
 * exactly the rows the decision signs (sourceAcceptedOperationsDigest), so that a row missing here is proven
 * never accepted, not merely unseen.
 */
interface MigrationAcceptedRows {
	readonly complete: boolean;
	readonly vertexDigests: ReadonlySet<string>;
}

function authenticatedMigrationActivation(
	activation: ValidMigrationActivation,
	activationVertexDigest: string
): AuthenticatedMigrationActivation {
	if (!/^[0-9a-f]{64}$/u.test(activationVertexDigest)) {
		throw new TypeError("v3 room migration activation vertex is invalid");
	}
	return Object.freeze({ ...activation, activationVertexDigest });
}

function migrationActivationOperation(
	operation: Readonly<Record<string, unknown>>,
	author: string,
	authority: MigrationActivationAuthority
): ValidMigrationActivation | undefined {
	if (Reflect.get(operation, "action") !== "migrationActivation") return undefined;
	const outer = exactRecord(operation, ["action", "decision"]);
	const decision = exactRecord(outer?.decision, MIGRATION_ACTIVATION_DECISION_KEYS);
	if (outer === undefined || decision === undefined) return undefined;
	const nonce = decision.rehearsalNonce;
	const inviteBytesValue = decision.exactCanonicalTargetCreatorInviteBytes;
	const sourceCount = decision.sourceAcceptedOperationCount;
	const targetCount = decision.targetImportOperationCount;
	const digestFields = [
		"applicationStateDigest",
		"migrationRecordDigest",
		"migrationRecordVertexDigest",
		"sourceAcceptedOperationsDigest",
		"sourceAnchorDigest",
		"sourceBlueprintDigest",
		"sourceCreatorAuthor",
		"targetAnchorDigest",
		"targetBlueprintDigest",
		"targetCreatorAuthor",
		"targetImportOperationsDigest",
	] as const;
	if (
		decision.kind !== "ts-drp-v3-room-migration-activation" ||
		decision.version !== 1 ||
		decision.activationAuthority !== "creator-ed25519-registered-vertex-v1" ||
		author !== authority.creatorAuthor ||
		decision.sourceObjectId !== authority.objectId ||
		decision.sourceAnchorDigest !== authority.anchorDigest ||
		decision.sourceBlueprintDigest !== authority.blueprintDigest ||
		decision.sourceCreatorAuthor !== authority.creatorAuthor ||
		!(nonce instanceof Uint8Array) ||
		Object.getPrototypeOf(nonce) !== Uint8Array.prototype ||
		!(nonce.buffer instanceof ArrayBuffer) ||
		nonce.byteOffset !== 0 ||
		nonce.byteLength !== 32 ||
		nonce.buffer.byteLength !== 32 ||
		!(inviteBytesValue instanceof Uint8Array) ||
		Object.getPrototypeOf(inviteBytesValue) !== Uint8Array.prototype ||
		!(inviteBytesValue.buffer instanceof ArrayBuffer) ||
		inviteBytesValue.byteOffset !== 0 ||
		inviteBytesValue.buffer.byteLength !== inviteBytesValue.byteLength ||
		inviteBytesValue.byteLength === 0 ||
		inviteBytesValue.byteLength > 32_768 ||
		!Number.isSafeInteger(sourceCount) ||
		(sourceCount as number) < 0 ||
		(sourceCount as number) > 8192 ||
		!Number.isSafeInteger(targetCount) ||
		(targetCount as number) < 0 ||
		(targetCount as number) > 8192 ||
		typeof decision.targetObjectId !== "string" ||
		!parseStorageObjectId(decision.targetObjectId).ok ||
		digestFields.some(
			(field) => typeof decision[field] !== "string" || !/^[0-9a-f]{64}$/u.test(decision[field] as string)
		) ||
		canonicalWidth(decision) > 49_152 ||
		canonicalWidth(operation) > 65_536
	) {
		return undefined;
	}
	try {
		const targetCreatorInvite = decodeCreatorInvite(hex(inviteBytesValue));
		if (!sameBytes(bytes(encodeCreatorInvite(targetCreatorInvite)), inviteBytesValue)) return undefined;
		const targetAuthority = migrationInviteAuthority(targetCreatorInvite);
		if (
			targetAuthority.objectId !== decision.targetObjectId ||
			targetAuthority.creatorAuthor !== authority.creatorAuthor ||
			targetAuthority.creatorAuthor !== decision.targetCreatorAuthor ||
			(targetAuthority.blueprintDigest !== authority.blueprintDigest &&
				targetAuthority.blueprintDigest !== authority.upgradeTargetDigest) ||
			targetAuthority.blueprintDigest !== decision.targetBlueprintDigest ||
			targetAuthority.signerSetDigest !== authority.signerSetDigest ||
			targetCreatorInvite.pinnedGenesisAnchorDigest !== decision.targetAnchorDigest ||
			migrationTargetObjectId(authority.objectId, nonce) !== decision.targetObjectId ||
			decision.targetAnchorDigest === authority.anchorDigest
		) {
			return undefined;
		}
		return Object.freeze({
			decision,
			decisionDigest: digest("ts-drp/v3-room-migration-activation/v1", encodeCanonical(decision)),
			targetCreatorInvite,
		});
	} catch {
		return undefined;
	}
}

function migrationActivationClassifier(authority: MigrationActivationAuthority): RoomTerminalVertexClassifier {
	return ({ author, vertex }) => {
		const operation = detachedRoomOperation(vertex.operation);
		if (operation === undefined) return "reject";
		if (Reflect.get(operation, "action") !== "migrationActivation") return "ordinary";
		// The runtime calls this only after current-generation signature, anchor
		// and ACL authentication. Bind the decision to that admitted scope, not
		// the invitation's genesis epoch. This callback does not admit a vertex.
		if (vertex.objectId !== authority.objectId) return "reject";
		return migrationActivationOperation(operation, author, { ...authority, anchorDigest: vertex.anchor }) === undefined
			? "reject"
			: "terminal-authorized";
	};
}

function validMigrationRecordOperation(
	operation: Readonly<Record<string, unknown>>,
	author: string,
	authority: MigrationRecordAuthority
): boolean {
	if (Reflect.get(operation, "action") !== "migrationRecord") return true;
	const outer = exactRecord(operation, ["action", "record"]);
	const record = migrationRecord(outer?.record);
	if (outer === undefined || record === undefined) return false;
	if (
		record.version === 2 &&
		(record.targetEpoch !== 0 || authority.epoch !== 0 || record.targetAclDigest !== authority.aclDigest)
	)
		return false;
	const nonce = record.rehearsalNonce;
	let stateBytes: Uint8Array;
	try {
		stateBytes = migrationRecordStateBytes(record);
	} catch {
		return false;
	}
	const sourceCount = record.sourceAcceptedOperationCount;
	const targetCount = record.targetImportOperationCount;
	const sourceObjectId = record.sourceObjectId;
	const targetObjectId = record.targetObjectId;
	const digestFields = [
		"applicationStateDigest",
		"sourceAcceptedOperationsDigest",
		"sourceAnchorDigest",
		"sourceBlueprintDigest",
		"sourceCreatorAuthor",
		"targetAnchorDigest",
		"targetBlueprintDigest",
		"targetCreatorAuthor",
		"targetImportOperationsDigest",
	] as const;
	if (
		record.kind !== "ts-drp-v3-room-migration-record" ||
		(record.version !== 1 && record.version !== 2) ||
		record.archivePolicy !== "retain-source" ||
		record.authorityKind !== "creator-ed25519-registered-vertex-v1" ||
		!(nonce instanceof Uint8Array) ||
		Object.getPrototypeOf(nonce) !== Uint8Array.prototype ||
		!(nonce.buffer instanceof ArrayBuffer) ||
		nonce.byteOffset !== 0 ||
		nonce.byteLength !== 32 ||
		nonce.buffer.byteLength !== 32 ||
		!(stateBytes instanceof Uint8Array) ||
		Object.getPrototypeOf(stateBytes) !== Uint8Array.prototype ||
		!(stateBytes.buffer instanceof ArrayBuffer) ||
		stateBytes.byteOffset !== 0 ||
		stateBytes.buffer.byteLength !== stateBytes.byteLength ||
		stateBytes.byteLength > MIGRATION_RECORD_STATE_BYTES ||
		!Number.isSafeInteger(sourceCount) ||
		(sourceCount as number) < 0 ||
		(sourceCount as number) > 8192 ||
		!Number.isSafeInteger(targetCount) ||
		(targetCount as number) < 0 ||
		(targetCount as number) > 8192 ||
		typeof sourceObjectId !== "string" ||
		!parseStorageObjectId(sourceObjectId).ok ||
		typeof targetObjectId !== "string" ||
		sourceObjectId === targetObjectId ||
		targetObjectId !== authority.objectId ||
		record.targetAnchorDigest !== authority.anchorDigest ||
		record.targetBlueprintDigest !== authority.blueprintDigest ||
		(record.sourceBlueprintDigest !== authority.blueprintDigest &&
			(record.version !== 2 || record.sourceBlueprintDigest !== authority.upgradeSourceDigest)) ||
		record.sourceCreatorAuthor !== authority.creatorAuthor ||
		record.targetCreatorAuthor !== authority.creatorAuthor ||
		author !== authority.creatorAuthor ||
		digestFields.some((field) => typeof record[field] !== "string" || !/^[0-9a-f]{64}$/u.test(record[field] as string))
	) {
		return false;
	}
	try {
		const decodedState = decodeCanonical(stateBytes, {
			maxBytes: MIGRATION_RECORD_STATE_BYTES,
			maxDepth: 16,
			maxItems: 16_384,
		});
		return (
			sameBytes(encodeCanonical(decodedState), stateBytes) &&
			migrationTargetObjectId(sourceObjectId, nonce) === targetObjectId &&
			record.sourceAnchorDigest !== record.targetAnchorDigest &&
			record.applicationStateDigest === digest("ts-drp/v3-room-migration-state/v1", stateBytes) &&
			canonicalWidth(record) <= 49_152
		);
	} catch {
		return false;
	}
}

/** LOCAL configuration only, selected once per genuine plane binding. The
 * existing close owner immediately captures/validates the returned DATA before
 * awaiting storage. No selector or mutable result survives into ordinary calls.
 * Startup and successor workloads may differ; epoch selection grants no wire,
 * signing, retirement or protocol-validity authority. */
function roomOrdinaryFinishingWindowForEpoch(
	application: V3RoomApplication,
	context: Readonly<{ objectId: string; epoch: number }>,
	roomStateLimitBytes: number
): CreatorOrdinaryFinishingWindowLimits | undefined {
	const policy = application.ordinaryFinishingWindow;
	const selected =
		typeof policy !== "function"
			? policy
			: (Reflect.apply(policy, application, [Object.freeze({ objectId: context.objectId, epoch: context.epoch })]) as
					| CreatorOrdinaryFinishingWindowLimits
					| undefined);
	if (typeof policy === "function" && selected === undefined)
		throw new TypeError("v3 room finishing window selector did not return limits");
	// A window can never describe a state past the room's application state limit (admission refuses
	// any fold past it), and the creator's window capture declines one that declares more: refused here,
	// at the close binding, rather than opening a room whose every ordinary move is refused.
	if (selected !== undefined && !(selected.maxApplicationBytes <= roomStateLimitBytes))
		throw new TypeError("v3 room finishing window passes the room's application state limit");
	return selected;
}

/**
 * The application's own state bound (readOrdinaryApplicationResourceBound, the bound the creator's
 * ordinary proof book charges) seeded with a plane's exact base state, as the live plane's admission
 * reads it: the canonical byte length of every state reachable from the base and the operations advanced
 * into it. Undefined when the application has no incremental bound for this blueprint; the live plane
 * then judges the exact fold.
 * @param application - The room's application.
 * @param blueprintDigest - The room's blueprint.
 * @param exactCanonicalBaseStateBytes - The plane's exact base state.
 * @returns The bound, or undefined.
 */
function createRoomApplicationStateBound(
	application: V3RoomApplication,
	blueprintDigest: string,
	exactCanonicalBaseStateBytes: Uint8Array
): V3ApplicationStateBound | undefined {
	const create = application.readOrdinaryApplicationResourceBound?.createIncrementalProjection;
	if (typeof create !== "function") return undefined;
	const input = roomApplicationStateBoundInput(application, blueprintDigest, exactCanonicalBaseStateBytes);
	return input === undefined ? undefined : roomApplicationStateBoundFacade(create(input));
}

/**
 * The resumable form of {@link createRoomApplicationStateBound}: the application's own resumable seed of
 * the same projection over the same input (beginIncrementalProjection), so the live plane seeds the
 * bound in bounded turns. Undefined when the application has no resumable form.
 */
function beginRoomApplicationStateBound(
	application: V3RoomApplication,
	blueprintDigest: string,
	exactCanonicalBaseStateBytes: Uint8Array
): V3ApplicationStateBoundSeed | undefined {
	const begin = application.readOrdinaryApplicationResourceBound?.beginIncrementalProjection;
	if (typeof begin !== "function") return undefined;
	const input = roomApplicationStateBoundInput(application, blueprintDigest, exactCanonicalBaseStateBytes);
	const seed = input === undefined ? undefined : begin(input);
	if (seed === undefined) return undefined;
	return Object.freeze({
		step: (byteBudget: number) => seed.step(byteBudget) === true,
		finish: () => roomApplicationStateBoundFacade(seed.finish()),
	});
}

/** The catalog-bound projection input over one exact base state, or undefined when the blueprint does not resolve. */
function roomApplicationStateBoundInput(
	application: V3RoomApplication,
	blueprintDigest: string,
	exactCanonicalBaseStateBytes: Uint8Array
): CreatorOrdinaryApplicationResourceProjectionInput | undefined {
	let resolved: ReturnType<V3RoomApplication["catalog"]["resolve"]>;
	try {
		resolved = application.catalog.resolve(blueprintDigest);
	} catch {
		return undefined;
	}
	if (resolved.blueprintDigest !== blueprintDigest) return undefined;
	return {
		catalog: Object.freeze({
			blueprintDigest: resolved.blueprintDigest,
			artifactId: resolved.artifactId,
			artifactDigest: resolved.artifactDigest,
			catalogDigest: resolved.evidence.catalogDigest,
			runtimeProfile: resolved.runtimeProfile,
			exactArtifactBytes: resolved.exactArtifactBytes,
			canonicalBlueprintPackageBytes: resolved.canonicalBlueprintPackageBytes,
		}),
		material: Object.freeze({
			exactCanonicalBaseStateBytes: Object.freeze([new Uint8Array(exactCanonicalBaseStateBytes)]),
			currentOperations: Object.freeze([]),
			protectedOperations: Object.freeze([]),
			recoveryOperations: Object.freeze([]),
		}),
	} as CreatorOrdinaryApplicationResourceProjectionInput;
}

function roomApplicationStateBoundFacade(
	projection: CreatorOrdinaryApplicationResourceProjection | undefined
): V3ApplicationStateBound | undefined {
	if (projection === undefined) return undefined;
	return Object.freeze({
		advance: (operations: readonly unknown[]) => projection.advance(operations),
		quote: (candidateOperation: unknown) => projection.quote(candidateOperation)?.byteLength,
		quoteBase: () => projection.quoteWithoutApplicationCandidate?.()?.byteLength,
	});
}

function createRoomOperationAdmissionPolicy(
	input: CreateV3RoomSessionInput,
	material: V3RoomCreatorInviteMaterial,
	context: Parameters<NonNullable<CreateV3RoomSessionInput["createOperationAdmissionPolicy"]>>[0]
): V3OperationAdmissionPolicy {
	const authority = migrationInviteAuthority(material);
	const applicationPolicy = input.createOperationAdmissionPolicy?.(
		Object.freeze({
			...context,
			maxApplicationStateBytes: roomApplicationStateLimitOf(material.exactCanonicalParametersCarrierBytes),
		})
	);
	let inherited = false;
	let migrationPrefixOnly = context.epoch === 0 && context.authenticatedApplicationStateBytes === undefined;
	const imports: Readonly<Record<string, unknown>>[] = [];
	const prefix: V3RoomAcceptedOperation[] = [];
	let importBytes = 0;
	const parameters = decodeCanonical(material.exactCanonicalParametersCarrierBytes) as Readonly<
		Record<string, unknown>
	>;
	const maxImportBytes = parameters.maxEpochBytes as number;
	const maxImports = (parameters.maxEpochVertices as number) * 16;
	return Object.freeze({
		createApplicationStateBound: (exactCanonicalBaseStateBytes: Uint8Array) =>
			createRoomApplicationStateBound(input.application, authority.blueprintDigest, exactCanonicalBaseStateBytes),
		// Only for an application with a resumable seed: otherwise the plane seeds at install, as before.
		...(typeof input.application.readOrdinaryApplicationResourceBound?.beginIncrementalProjection !== "function"
			? {}
			: {
					beginApplicationStateBound: (exactCanonicalBaseStateBytes: Uint8Array) =>
						beginRoomApplicationStateBound(input.application, authority.blueprintDigest, exactCanonicalBaseStateBytes),
				}),
		reserve(operation: Readonly<Record<string, unknown>>, authenticated?: Readonly<{ author: string }>) {
			const expanded =
				operation.action === "applicationBatch"
					? exactDenseArray(Reflect.get(operation.batch as object, "entries"))?.map(
							(entry) => Reflect.get(entry as object, "operation") as Readonly<Record<string, unknown>>
						)
					: [operation];
			const additions = inherited
				? []
				: expanded?.filter((op) => input.application.batchableOperationActions.includes(op.action as string));
			if (additions === undefined) return Object.freeze({ kind: "rejected" as const });
			let additionBytes = 0;
			try {
				additionBytes = additions.reduce((sum, op) => sum + canonicalWidth(op), 0);
			} catch {
				return Object.freeze({ kind: "rejected" as const });
			}
			if (
				!inherited &&
				(imports.length + additions.length > maxImports || importBytes + additionBytes > maxImportBytes)
			)
				return Object.freeze({ kind: "rejected" as const });
			if (operation.action === "migrationRecord") {
				const record = migrationRecord(operation.record);
				if (
					inherited ||
					!migrationPrefixOnly ||
					authenticated === undefined ||
					input.application.migration === undefined ||
					!validMigrationRecordOperation(operation, authenticated.author, {
						...context,
						upgradeSourceDigest: input.application.migration.upgradeSource?.blueprintDigest,
						blueprintDigest: authority.blueprintDigest,
						creatorAuthor: authority.creatorAuthor,
					}) ||
					record === undefined
				)
					return Object.freeze({ kind: "rejected" as const });
				try {
					if (
						record.targetImportOperationCount !== imports.length ||
						record.targetImportOperationsDigest !==
							digest("ts-drp/v3-room-migration-import/v1", encodeCanonical(imports))
					)
						return Object.freeze({ kind: "rejected" as const });
					const stateBytes = migrationRecordStateBytes(record);
					// Exercise the same pure reducer against the exact already-admitted
					// bootstrap/import prefix before signing or journaling the record.
					const inheritedProjection = input.application.projectAcceptedOperations({
						authenticatedBase: undefined,
						currentEpochOperations: Object.freeze([
							...prefix,
							Object.freeze({
								author: authenticated.author,
								authorSequence: prefix.length,
								logicalTime: prefix.length,
								operation,
								operationCount: 1,
								operationIndex: 0,
								vertexDigest: digest("ts-drp/v3-room-migration-prefix-check/v1", encodeCanonical(operation)),
							}),
						]),
					});
					if (record.sourceBlueprintDigest !== record.targetBlueprintDigest) {
						const source = input.application.migration.upgradeSource;
						if (!source || !sameBytes(stateBytes, source.canonicalStateBytes(inheritedProjection)))
							return Object.freeze({ kind: "rejected" as const });
					} else {
						const projection = input.application.projectAcceptedOperations(
							Object.freeze({
								authenticatedBase: Object.freeze({
									blueprintDigest: authority.blueprintDigest,
									epoch: context.epoch,
									exactCanonicalApplicationStateBytes: stateBytes,
									objectId: context.objectId,
									stateDigest: digest("ts-drp/state/v3", stateBytes),
								}),
								currentEpochOperations: Object.freeze([]),
							})
						);
						if (!sameBytes(stateBytes, input.application.migration.canonicalStateBytes(projection)))
							return Object.freeze({ kind: "rejected" as const });
					}
				} catch {
					return Object.freeze({ kind: "rejected" as const });
				}
			}
			const reservation = applicationPolicy?.reserve(operation, authenticated);
			if (reservation !== undefined && reservation.kind !== "fresh") return reservation;
			let active = true;
			return Object.freeze({
				kind: "fresh" as const,
				commit(): "committed" {
					if (!active) throw new TypeError("room admission reservation was consumed");
					if (reservation !== undefined && reservation.commit() !== "committed")
						throw new TypeError("room admission failed");
					active = false;
					if (operation.action === "migrationRecord") inherited = true;
					if (!inherited) {
						// Bootstrap payloads are replica-local construction inputs (for
						// example, a joining Grid recipient knows only its own enrollment).
						// Recognize only the first, standalone creator-authenticated bootstrap
						// action in this scope, not equality to the recipient's local payload.
						// The signed record still checks the exact admitted prefix with the
						// application reducer and binds its imports and canonical state.
						// A noncreator may already have its exact local construction bootstrap;
						// that remains ordinary signed work, not portable import authority.
						const localRecipientBootstrap =
							input.author !== authority.creatorAuthor &&
							authenticated?.author === input.author &&
							prefix.every(
								(entry) =>
									entry.operation.action === "$drp.author-fence.v1" || entry.operation.action === "$drp.author-gap.v1"
							) &&
							canonicalValuesEqual(operation, input.application.bootstrapOperation);
						const creatorBootstrap =
							authenticated?.author === authority.creatorAuthor &&
							operation.action === input.application.bootstrapOperation.action &&
							operation.action !== "applicationBatch" &&
							prefix.every(
								(entry) =>
									entry.operation.action === "$drp.author-fence.v1" ||
									entry.operation.action === "$drp.author-gap.v1" ||
									(entry.author === input.author &&
										input.author !== authority.creatorAuthor &&
										canonicalValuesEqual(entry.operation, input.application.bootstrapOperation))
							);
						imports.push(...additions);
						importBytes += additionBytes;
						if (migrationPrefixOnly && authenticated !== undefined)
							for (const op of expanded ?? [])
								prefix.push(
									Object.freeze({
										author: authenticated.author,
										authorSequence: prefix.length,
										logicalTime: prefix.length,
										operation: op,
										operationCount: 1,
										operationIndex: 0,
										vertexDigest: digest(
											"ts-drp/v3-room-migration-prefix-check/v1",
											getCanonicalEncodedFragmentBytes(op) ?? encodeCanonical(op)
										),
									})
								);
						if (
							expanded?.some(
								(op) =>
									!input.application.batchableOperationActions.includes(op.action as string) &&
									op.action !== "$drp.author-fence.v1" &&
									op.action !== "$drp.author-gap.v1" &&
									!creatorBootstrap &&
									!localRecipientBootstrap
							)
						)
							migrationPrefixOnly = false;
					} else {
						imports.length = 0;
						prefix.length = 0;
						importBytes = 0;
					}
					return "committed";
				},
				release(): void {
					active = false;
					reservation?.release();
				},
			});
		},
	});
}

function acceptedOperationsForVertex(
	application: V3RoomApplication,
	vertex: V3RoomAcceptedVertex,
	migrationAuthority?: MigrationRecordAuthority
): readonly V3RoomAcceptedOperation[] | undefined {
	const vertexDigest = hex(vertex.digest);
	const operation = detachedRoomOperation(vertex.operation);
	if (operation === undefined) return undefined;
	if (
		migrationAuthority !== undefined &&
		Reflect.get(operation, "action") === "migrationRecord" &&
		!validMigrationRecordOperation(operation, vertex.author, {
			...migrationAuthority,
			upgradeSourceDigest: application.migration?.upgradeSource?.blueprintDigest,
		})
	) {
		return undefined;
	}
	if (Reflect.get(operation, "action") !== "applicationBatch") {
		return Object.freeze([
			Object.freeze({
				author: vertex.author,
				authorSequence: vertex.authorSequence,
				logicalTime: vertex.logicalTime,
				operation,
				operationCount: 1,
				operationIndex: 0,
				vertexDigest,
			}),
		]);
	}
	try {
		decodeCanonical(encodeCanonical(operation, APPLICATION_BATCH_LIMITS), APPLICATION_BATCH_LIMITS);
	} catch {
		return undefined;
	}
	const outer = exactRecord(operation, APPLICATION_BATCH_KEYS);
	const batch = exactRecord(outer?.batch, APPLICATION_BATCH_PAYLOAD_KEYS);
	const entries = exactDenseArray(batch?.entries);
	if (outer === undefined || batch === undefined || batch.version !== 1 || entries === undefined) return undefined;
	if (entries.length < 2 || entries.length > 16) return undefined;
	let priorLogicalTime = -1;
	const accepted: V3RoomAcceptedOperation[] = [];
	for (let operationIndex = 0; operationIndex < entries.length; operationIndex += 1) {
		const entry = exactRecord(entries[operationIndex], APPLICATION_BATCH_ENTRY_KEYS);
		const child = detachedRoomOperation(entry?.operation);
		const action = child === undefined ? undefined : Reflect.get(child, "action");
		if (
			entry === undefined ||
			!Number.isSafeInteger(entry.logicalTime) ||
			(entry.logicalTime as number) < 0 ||
			(entry.logicalTime as number) <= priorLogicalTime ||
			child === undefined ||
			typeof action !== "string" ||
			!application.batchableOperationActions.includes(action)
		) {
			return undefined;
		}
		priorLogicalTime = entry.logicalTime as number;
		accepted.push(
			Object.freeze({
				author: vertex.author,
				authorSequence: vertex.authorSequence,
				logicalTime: priorLogicalTime,
				operation: child,
				operationCount: entries.length,
				operationIndex,
				vertexDigest,
			})
		);
	}
	return Object.freeze(accepted);
}

/**
 * Debug mode (TS_DRP_DEBUG_PROJECTION_FOLD=1): every projection fold step is also projected in full and compared
 * by canonical state bytes; a divergence refuses.
 * @returns Whether the debug cross-check is on.
 */
function projectionFoldDebug(): boolean {
	const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
	return env?.TS_DRP_DEBUG_PROJECTION_FOLD === "1";
}

function validateDisplacementPolicy(application: V3RoomApplication): void {
	const policies = application.displacementPolicies;
	if (
		policies === null ||
		typeof policies !== "object" ||
		Array.isArray(policies) ||
		!Object.isFrozen(policies) ||
		(Object.getPrototypeOf(policies) !== Object.prototype && Object.getPrototypeOf(policies) !== null)
	) {
		throw new TypeError("v3 room displacement policy is invalid");
	}
	const keys = Reflect.ownKeys(policies);
	if (
		keys.length !== application.batchableOperationActions.length ||
		keys.some((key, index) => key !== application.batchableOperationActions[index])
	) {
		throw new TypeError("v3 room displacement policy is invalid");
	}
	for (const key of keys) {
		if (typeof key !== "string") throw new TypeError("v3 room displacement policy is invalid");
		const descriptor = Object.getOwnPropertyDescriptor(policies, key);
		const value = descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
		if (
			descriptor?.enumerable !== true ||
			(value !== "expire" && value !== "manual-review" && value !== "rebase" && value !== "transform")
		) {
			throw new TypeError("v3 room displacement policy is invalid");
		}
	}
	if (typeof application.displacedOperationIdentity !== "function") {
		throw new TypeError("v3 room displacement authority is invalid");
	}
	const expiring = application.expiringOperationActions;
	if (
		expiring !== undefined &&
		(!Array.isArray(expiring) ||
			!Object.isFrozen(expiring) ||
			new Set(expiring).size !== expiring.length ||
			expiring.some((action) => typeof action !== "string" || action.length === 0 || Object.hasOwn(policies, action)))
	) {
		throw new TypeError("v3 room expiring operation actions are invalid");
	}
	if (application.writeBehindOperationActions !== undefined) {
		const wb = application.writeBehindOperationActions;
		if (!Array.isArray(wb) || !Object.isFrozen(wb)) {
			throw new TypeError("v3 room write-behind operation actions are invalid");
		}
		const seen = new Set<string>();
		for (const action of wb) {
			if (
				typeof action !== "string" ||
				action.length === 0 ||
				seen.has(action) ||
				!application.batchableOperationActions.includes(action) ||
				application.displacementPolicies[action] === "manual-review" ||
				(application.displacementPolicies[action] !== "expire" &&
					application.displacementPolicies[action] !== "rebase" &&
					application.displacementPolicies[action] !== "transform")
			) {
				throw new TypeError("v3 room write-behind operation actions are invalid");
			}
			seen.add(action);
		}
	}
}

function displacementPolicyOf(
	application: Pick<V3RoomApplication, "displacementPolicies" | "expiringOperationActions">,
	action: string
): V3RoomApplication["displacementPolicies"][string] | undefined {
	return (
		application.displacementPolicies[action] ??
		(application.expiringOperationActions?.includes(action) === true ? "expire" : undefined)
	);
}

/**
 * Captures the trusted local room policy once; signatures do not verify this premise.
 * @param application
 */
function localSettlementPolicy(
	application: V3RoomApplication,
	invite: V3RoomCreatorInviteMaterial
): V3LocalSettlementPolicy {
	validateDisplacementPolicy(application);
	const policies = Object.freeze({
		...application.displacementPolicies,
		...Object.fromEntries((application.expiringOperationActions ?? []).map((action) => [action, "expire" as const])),
	});
	const identityFor = application.displacedOperationIdentity;
	const transform = application.transformDisplacedOperation;
	const blueprintDigest = hex(hashDomain("ts-drp/blueprint-admission/v3", application.canonicalBlueprintPackageBytes));
	return Object.freeze({
		blueprintDigest,
		...(application.migration?.upgradeSource === undefined
			? {}
			: { upgradeSourceDigest: application.migration.upgradeSource.blueprintDigest }),
		inheritedImportActions: Object.freeze([...application.batchableOperationActions]),
		verifyInherited(context: Parameters<NonNullable<V3LocalSettlementPolicy["verifyInherited"]>>[0]): boolean {
			const authority = migrationInviteAuthority(invite);
			const record = migrationRecord(context.operation.record);
			const migration = application.migration;
			const checks = {
				record: record !== undefined,
				version: record?.version === 2,
				inherits: migration?.inheritAuthenticatedState === true,
				validTarget: validMigrationRecordOperation(context.operation, context.targetAuthor, {
					upgradeSourceDigest: migration?.upgradeSource?.blueprintDigest,
					objectId: context.targetObjectId,
					anchorDigest: context.targetAnchorDigest,
					epoch: context.targetEpoch,
					aclDigest: digest("ts-drp/latched-acl/v3", invite.exactCanonicalLatchedAclBytes),
					creatorAuthor: authority.creatorAuthor,
					blueprintDigest: authority.blueprintDigest,
				}),
				// The original record binds the exact source anchor, whose authenticated
				// preimage binds its epoch; there is no sourceEpoch carrier in this codec.
				sourceObject: record?.sourceObjectId === context.sourceObjectId,
				sourceAnchor: record?.sourceAnchorDigest === context.sourceAnchorDigest,
			};
			if (record === undefined || migration === undefined || Object.values(checks).some((value) => !value)) {
				context.onRefusal?.(`policy-context:${JSON.stringify(checks)}`);
				return false;
			}
			try {
				const state = migrationRecordStateBytes(record);
				const codec =
					record.sourceBlueprintDigest === record.targetBlueprintDigest ? migration : migration.upgradeSource;
				if (!codec) return false;
				const prepared = codec.prepare(Object.freeze([]), state);
				const preparation = {
					state: sameBytes(state, prepared.exactCanonicalApplicationStateBytes),
					count: record.targetImportOperationCount === prepared.importOperations.length,
					commitment:
						record.targetImportOperationsDigest ===
						digest("ts-drp/v3-room-migration-import/v1", encodeCanonical(prepared.importOperations)),
				};
				if (Object.values(preparation).some((value) => !value)) {
					context.onRefusal?.(`policy-preparation:${JSON.stringify(preparation)}`);
					return false;
				}
				const membership = context.sourceOperations.map(
					(operation) =>
						codec.containsInheritedOperation?.(operation, state, { sourceAuthor: context.sourceAuthor }) === true ||
						prepared.importOperations.some((imported) => canonicalValuesEqual(imported, operation))
				);
				if (membership.length === 0 || membership.some((value) => !value)) {
					context.onRefusal?.(
						`policy-membership:${JSON.stringify({ membership, actions: context.sourceOperations.map((op) => op.action) })}`
					);
					return false;
				}
				return true;
			} catch (error) {
				context.onRefusal?.(`policy-decode:${error instanceof Error ? error.message : "unknown"}`);
				return false;
			}
		},
		derive(operations: Parameters<V3LocalSettlementPolicy["derive"]>[0]) {
			if (operations.length === 0) throw new TypeError("v3 room settlement source is empty");
			const originals = operations.map((raw) => {
				const operation = detachedRoomOperation(raw);
				const action = operation === undefined ? undefined : Reflect.get(operation, "action");
				if (operation === undefined || typeof action !== "string")
					throw new TypeError("v3 room displaced operation is invalid");
				const policy = policies[action];
				if (policy === undefined) throw new TypeError("v3 room settlement policy is unavailable");
				const identity = identityFor(operation);
				if (typeof identity !== "string" || identity.length === 0 || identityFor(operation) !== identity)
					throw new TypeError("v3 room displaced operation identity is invalid");
				return { operation, action, policy, identity };
			});
			if (originals.some((value) => value.policy === "manual-review"))
				return Object.freeze({ disposition: "manual-review" as const, operations: Object.freeze([]) });
			if (originals.every((value) => value.policy === "expire"))
				return Object.freeze({ disposition: "expire" as const, operations: Object.freeze([]) });
			let transformed = false;
			const selected = originals.flatMap(({ operation, action, policy, identity }) => {
				if (policy === "expire") return [];
				let candidate = operation;
				if (policy === "transform") {
					const first = transform === undefined ? undefined : detachedRoomOperation(transform(operation));
					const second = transform === undefined ? undefined : detachedRoomOperation(transform(operation));
					if (
						first === undefined ||
						second === undefined ||
						!canonicalValuesEqual(first, second) ||
						Reflect.get(first, "action") !== action ||
						identityFor(first) !== identity
					)
						throw new TypeError("v3 room displaced transform is unstable");
					candidate = first;
					transformed = true;
				}
				decodeCanonical(encodeCanonical(candidate, { maxBytes: 65536, maxDepth: 8, maxItems: 1024 }), {
					maxBytes: 65536,
					maxDepth: 8,
					maxItems: 1024,
				});
				return [candidate];
			});
			if (selected.length < 1 || selected.length > SETTLEMENT_REPLACEMENT_MAX_INTENTS)
				throw new TypeError("v3 room settlement replacement intent count is invalid");
			return Object.freeze({
				disposition: transformed ? ("transform" as const) : ("rebase" as const),
				operations: Object.freeze(selected),
			});
		},
	});
}

function migrationLatchedAcl(material: V3RoomCreatorInviteMaterial): unknown {
	const profile = decodeCanonical(material.exactCanonicalProfileBytes);
	const anchor = decodeCanonical(material.exactCanonicalGenesisAnchorPreimageBytes);
	const acl = openCanonicalLatchedAclSnapshot({
		exactCanonicalLatchedAclBytes: material.exactCanonicalLatchedAclBytes,
		expectedAclDigest: Reflect.get(anchor as object, "aclDigest") as string,
		expectedEpoch: Reflect.get(anchor as object, "epoch") as number,
		expectedObjectId: Reflect.get(anchor as object, "objectId") as string,
		expectedProfileId: Reflect.get(profile as object, "profileId") as string,
	});
	if (!acl.ok) throw new TypeError(`v3 room migration invite ACL is invalid: ${acl.reason}`);
	return acl.snapshot;
}

function migrationCreatorAuthor(material: V3RoomCreatorInviteMaterial): string {
	// Genesis creator identity is not ordinary-operation admission: a creator
	// may administer the ACL without Writer. Current writes still require the
	// latched ACL owner's independent Writer decision.
	const decoded = migrationLatchedAcl(material);
	const members = exactDenseArray(
		decoded !== null && typeof decoded === "object" ? Reflect.get(decoded, "members") : undefined
	);
	const candidates = (members ?? []).flatMap((value) => {
		const member = exactRecord(value, ["author", "finalityKey", "groups"]);
		const groups = exactDenseArray(member?.groups);
		return member !== undefined &&
			typeof member.author === "string" &&
			/^[0-9a-f]{64}$/u.test(member.author) &&
			member.finalityKey === member.author &&
			groups?.includes("admin") === true &&
			groups.includes("finality")
			? [member.author]
			: [];
	});
	if (candidates.length !== 1) {
		throw new TypeError("v3 room migration creator application author is invalid");
	}
	return candidates[0] as string;
}

function migrationInviteAuthority(material: V3RoomCreatorInviteMaterial): Readonly<{
	readonly blueprintDigest: string;
	readonly creatorAuthor: string;
	readonly objectId: string;
	readonly signerSetDigest: string;
}> {
	const preimage = decodeCanonical(material.exactCanonicalGenesisAnchorPreimageBytes, {
		maxBytes: 65_536,
		maxDepth: 4,
		maxItems: 128,
	});
	const blueprintDigest =
		preimage !== null && typeof preimage === "object" ? Reflect.get(preimage, "blueprintDigest") : undefined;
	const objectId = preimage !== null && typeof preimage === "object" ? Reflect.get(preimage, "objectId") : undefined;
	const acl = migrationLatchedAcl(material);
	const aclObjectId = acl !== null && typeof acl === "object" ? Reflect.get(acl, "objectId") : undefined;
	if (
		preimage === null ||
		typeof preimage !== "object" ||
		typeof blueprintDigest !== "string" ||
		!/^[0-9a-f]{64}$/u.test(blueprintDigest) ||
		typeof objectId !== "string" ||
		aclObjectId !== objectId
	) {
		throw new TypeError("v3 room migration invite authority is invalid");
	}
	return Object.freeze({
		blueprintDigest,
		creatorAuthor: migrationCreatorAuthor(material),
		objectId,
		signerSetDigest: digest("ts-drp/signer-set/v3", material.exactCanonicalSignerSetBytes),
	});
}

function migrationTargetObjectId(sourceObjectId: string, rehearsalNonce: Uint8Array): string {
	const separator = sourceObjectId.indexOf(":");
	if (separator <= 0 || separator === sourceObjectId.length - 1) {
		throw new TypeError("v3 room migration source object id is invalid");
	}
	const identity = hashDomain(
		"ts-drp/v3-room-migration-target-object/v1",
		encodeCanonical({ rehearsalNonce: new Uint8Array(rehearsalNonce), sourceObjectId })
	);
	const targetObjectId = `${sourceObjectId.slice(0, separator)}:${hex(identity.subarray(0, 16))}`;
	if (targetObjectId === sourceObjectId) throw new TypeError("v3 room migration target object id is invalid");
	return targetObjectId;
}

function migrationTransport(): V3RoomTransport {
	const topics = new Set<string>();
	const networkNode = {
		peerId: "peer:v3-room-migration-local",
		broadcastMessage: (): Promise<never> =>
			Promise.reject(new TypeError("v3 room migration transport cannot broadcast messages")),
		changeTopicScoreParams: (): void => undefined,
		connect: (): Promise<void> => Promise.reject(new TypeError("v3 room migration transport cannot connect")),
		connectToBootstraps: (): Promise<void> =>
			Promise.reject(new TypeError("v3 room migration transport cannot dial bootstraps")),
		disconnect: (): Promise<void> => Promise.resolve(),
		getAllPeers: (): [] => [],
		getBootstrapNodes: (): [] => [],
		getGroupPeers: (): [] => [],
		getMultiaddrs: (): [] => [],
		getPeerMultiaddrs: (): Promise<[]> => Promise.resolve([]),
		getSubscribedTopics: (): string[] => [...topics],
		gossipTopicFor: (): undefined => undefined,
		isDialable: (): Promise<boolean> => Promise.resolve(false),
		publishMessage: (): Promise<true> => Promise.resolve(true),
		removeTopicScoreParams: (): void => undefined,
		restart: (): Promise<void> => Promise.resolve(),
		sendGroupMessageRandomPeer: (): Promise<void> =>
			Promise.reject(new TypeError("v3 room migration transport cannot send group messages")),
		sendMessage: (): Promise<void> => Promise.reject(new TypeError("v3 room migration transport cannot send messages")),
		start: (): Promise<void> => Promise.resolve(),
		stop: (): Promise<void> => Promise.resolve(),
		subscribe: (topic: string): void => {
			topics.add(topic);
		},
		subscribeToMessageQueue: (): void => undefined,
		unsubscribe: (topic: string): void => {
			topics.delete(topic);
		},
	} as unknown as DRPNetworkNode;
	return Object.freeze({
		close(): void {
			topics.clear();
		},
		networkNode,
		openEphemeral(): never {
			throw new TypeError("v3 room migration transport has no ephemeral plane");
		},
		requestRetainedHistory(): void {
			// The migration target is intentionally local-only.
		},
		setIngressHandler(): void {
			// The migration target accepts no remote ingress.
		},
		setRetainedPublisher(): void {
			// The genuine live plane still installs its local publisher.
		},
	});
}

/**
 * Opens one host-backed v3 room from application material and a real transport adapter.
 * @param input - Closed application, identity, durable-store and transport bindings.
 * @returns The active room session after durable recovery and live activation.
 */
type OwnedLocalRoomBindingFacts = Readonly<{
	lease: V3RoomLocalSessionLease;
	bindingDigest: Uint8Array;
	scope: Readonly<{ objectId: string; pinnedGenesisAnchorDigest: string }>;
	publicKey: Uint8Array;
}>;
const ownedLocalRoomBindingRequests = new WeakMap<object, OwnedLocalRoomBindingFacts>();
type OwnedLocalTerminalFacts = CreatorLocalSessionWithdrawal &
	Readonly<{
		lease: V3RoomLocalSessionLease;
		selector: V3RoomLocalSessionSelector;
		bindingDigest: Uint8Array;
	}>;
const ownedLocalTerminalRequests = new WeakMap<object, { facts: OwnedLocalTerminalFacts; admission?: object }>();
const ownedLocalTerminalAdmissions = new WeakMap<object, OwnedLocalTerminalFacts>();
/** Native consumer only: request provenance belongs to this actual SDK owner. */
export function consumeOwnedLocalSessionTerminalRequest(
	request: unknown,
	expectedLease: V3RoomLocalSessionLease
): object | undefined {
	const entry = request !== null && typeof request === "object" ? ownedLocalTerminalRequests.get(request) : undefined;
	if (entry === undefined || entry.facts.lease !== expectedLease) return undefined;
	expectedLease.assertCurrent();
	if (
		entry.facts.author !== expectedLease.signing.author ||
		entry.facts.selector.slot !== expectedLease.selector.slot ||
		entry.facts.selector.incarnation !== expectedLease.selector.incarnation
	)
		throw new TypeError("LOCAL_SESSION_TERMINAL_CONTEXT_CHANGED");
	ownedLocalTerminalRequests.delete(request as object);
	const admission = Object.freeze({});
	entry.admission = admission;
	ownedLocalTerminalAdmissions.set(admission, entry.facts);
	return admission;
}
/** Same genuine admission for host and catalog. After fencing, the independent
 * account's exact durable intent, not this in-process object, owns recovery. */
export function resolveOwnedLocalSessionTerminalAdmission(admission: unknown): OwnedLocalTerminalFacts | undefined {
	return admission !== null && typeof admission === "object" ? ownedLocalTerminalAdmissions.get(admission) : undefined;
}
/** Native consumer only. Caller-authored records and copied requests have no
 * provenance. Authentication and exact ACL enrollment stay with this SDK owner. */
export function consumeOwnedLocalRoomBindingRequest(
	request: unknown,
	expectedLease: V3RoomLocalSessionLease
): Omit<OwnedLocalRoomBindingFacts, "lease"> | undefined {
	const facts =
		request !== null && typeof request === "object" ? ownedLocalRoomBindingRequests.get(request) : undefined;
	if (facts === undefined || facts.lease !== expectedLease) return undefined;
	expectedLease.assertCurrent();
	if (!sameBytes(facts.publicKey, expectedLease.signing.publicKeyBytes))
		throw new TypeError("LOCAL_SESSION_ROOM_KEY_CHANGED");
	ownedLocalRoomBindingRequests.delete(request as object);
	return Object.freeze({
		bindingDigest: Uint8Array.from(facts.bindingDigest),
		scope: facts.scope,
		publicKey: Uint8Array.from(facts.publicKey),
	});
}

/**
 *
 * @param input
 */
export function createV3RoomSession(input: CreateCertifiedV3RoomSessionInput): Promise<CertifiedV3RoomSession>;
export function createV3RoomSession<Projection extends V3RoomProjectionAuthority>(
	input: CreateV3RoomSessionInput<Projection> | CreateV3LocalRoomSessionInput<Projection>
): Promise<V3RoomSession<Projection>>;
export async function createV3RoomSession<Projection extends V3RoomProjectionAuthority>(
	input:
		| CreateV3RoomSessionInput<Projection>
		| CreateV3LocalRoomSessionInput<Projection>
		| CreateCertifiedV3RoomSessionInput
): Promise<V3RoomSession<Projection> | CertifiedV3RoomSession> {
	if ("certifiedRoom" in input) {
		const live = await recoverV3LiveReplica(input);
		return Object.freeze({ ...live, objectId: live.currentTrust().objectId, authority: live.currentTrust });
	}
	if (!("localSession" in input)) {
		const browserWriterLock = await acquireBrowserRoomWriterLock({
			author: input.author,
			objectId: input.objectId,
			receiveOnly: input.receiveOnly === true,
		});
		try {
			return await createV3RoomSessionOwned(
				input,
				false,
				undefined,
				false,
				undefined,
				undefined,
				false,
				browserWriterLock
			);
		} catch (error) {
			await browserWriterLock?.release();
			throw error;
		}
	}
	const { localSession, ...applicationInput } = input;
	const lease = localSession.lease;
	lease.assertCurrent();
	const signing = lease.signing;

	const control = Object.freeze({
		selector: lease.selector,
		retire: (): Promise<void> => {
			const join = owner.closeRoot;
			if (join === undefined) return Promise.reject(new TypeError("v3 local room acquisition is not complete"));
			if (lease.requiresAuthenticatedDisposition !== true) return lease.retire({ join });
			if (owner.retireTask !== undefined) return owner.retireTask;
			const task = (async (): Promise<void> => {
				owner.assertCurrent();
				const prepare = owner.prepareTerminal,
					binding = owner.bindingDigest;
				if (prepare === undefined || binding === undefined)
					throw new TypeError("LOCAL_SESSION_PROTOCOL_DISPOSITION_REQUIRED");
				const proof = await prepare();
				const request = Object.freeze({});
				const entry = {
					facts: Object.freeze({
						...proof,
						lease,
						selector: Object.freeze({ ...lease.selector }),
						bindingDigest: Uint8Array.from(binding),
					}),
					admission: undefined as object | undefined,
				};
				ownedLocalTerminalRequests.set(request, entry);
				let failed = false,
					primary: unknown;
				try {
					await lease.retire({ join, disposition: request });
				} catch (cause) {
					failed = true;
					primary = cause;
					throw cause;
				} finally {
					ownedLocalTerminalRequests.delete(request);
					if (entry.admission !== undefined) ownedLocalTerminalAdmissions.delete(entry.admission);
					const releaseProof = async (): Promise<void> => {
						try {
							await proof.release();
						} catch (cleanup) {
							// Original admitted native reads/signing join.
							if (failed)
								throw new AggregateError([primary, cleanup], "terminal disposition and joined proof release failed", {
									cause: primary,
								});
							throw cleanup;
						}
					};
					await releaseProof();
				}
			})();
			owner.retireTask = task;
			void task.catch(() => {
				if (!owner.closed && owner.retireTask === task) owner.retireTask = undefined;
			});
			return task;
		},
	});
	const owner: LocalRoomAcquisitionOwner = {
		lease,
		control,
		closed: false,
		assertCurrent: (): void => {
			if (owner.closed) throw new TypeError("v3 local room session is closed");
			lease.assertCurrent();
		},
	};
	const sign = signing.signRequest;
	const accept = applicationInput.onAcceptedVertex,
		project = applicationInput.onProjection,
		projectView = applicationInput.onViewProjection;
	const migrate = applicationInput.onMigrationTarget,
		openTransport = applicationInput.openTransport;
	const authorize = applicationInput.authorizeSettlementSource;
	try {
		lease.assertCurrent();
		const material = decodeCreatorInvite(
			typeof applicationInput.creatorInvite === "string"
				? applicationInput.creatorInvite
				: encodeCreatorInvite(applicationInput.creatorInvite)
		);
		const authenticated = authenticateCreatorInviteMaterial(material, applicationInput.application);
		if (authenticated.objectId !== applicationInput.objectId)
			throw new TypeError("LOCAL_SESSION_ROOM_BINDING_CONFLICT");
		const acl = migrationLatchedAcl(material) as Readonly<{
			members?: readonly Readonly<{ author?: string; finalityKey?: string; groups?: readonly string[] }>[];
		}>;
		const member = acl.members?.find((candidate) => candidate.author === signing.author);
		// Acquisition authenticates exact enrollment, not permission to issue an
		// arbitrary ordinary operation. The original latched-operation owner
		// independently enforces Writer; an admin/finality creator need not be one.
		if (member === undefined) throw new TypeError("LOCAL_SESSION_OWNED_IDENTITY_NOT_ENROLLED");
		const isCreator = migrationCreatorAuthor(material) === signing.author;
		if (isCreator && member.finalityKey !== signing.author)
			throw new TypeError("LOCAL_SESSION_OWNED_IDENTITY_NOT_ENROLLED");
		// Bind exact authenticated root before the SDK opens any owned family or
		// writes a floor. This does not establish latestness: external account
		// roomHeadAuthority remains required and untouched by terminal cleanup.
		const roomBinding = Object.freeze({});
		const bindingDigest = hashDomain(
			"ts-drp/local-session-authenticated-root/v1",
			encodeCanonical({ creatorInvite: encodeCreatorInvite(material) })
		);
		ownedLocalRoomBindingRequests.set(
			roomBinding,
			Object.freeze({
				lease,
				bindingDigest,
				scope: Object.freeze({
					objectId: authenticated.objectId,
					pinnedGenesisAnchorDigest: material.pinnedGenesisAnchorDigest,
				}),
				publicKey: Uint8Array.from(signing.publicKeyBytes),
			})
		);
		try {
			lease.bindAuthenticatedRoom(roomBinding);
		} finally {
			ownedLocalRoomBindingRequests.delete(roomBinding);
		}
		owner.bindingDigest = bindingDigest;
		const browserWriterLock = await acquireBrowserRoomWriterLock({
			author: signing.author,
			objectId: applicationInput.objectId,
			receiveOnly: applicationInput.receiveOnly === true,
		});
		let session: V3RoomSession<Projection>;
		try {
			session = await createV3RoomSessionOwned(
				{
					...applicationInput,
					author: signing.author,
					publicKeyBytes: signing.publicKeyBytes,
					creatorFinalitySigner:
						applicationInput.receiveOnly !== true && isCreator ? signing.finalitySigner : undefined,
					storageHost: lease.storageHost,
					signRegisteredVertexDigest: (_registeredDigest, request): Promise<Uint8Array> => {
						owner.assertCurrent();
						if (request === undefined) throw new TypeError("OWNED_SIGNING_SEMANTIC_REQUEST_REQUIRED");
						return lease.admit(async () => {
							owner.assertCurrent();
							const signature = await sign(request);
							owner.assertCurrent();
							return signature;
						});
					},
					onAcceptedVertex: (vertex): Promise<void> => {
						owner.assertCurrent();
						return lease.admit(async () => {
							owner.assertCurrent();
							await accept(vertex);
							owner.assertCurrent();
						});
					},
					onProjection: (projection): void => {
						owner.assertCurrent();
						project(projection);
						owner.assertCurrent();
					},
					...(projectView === undefined
						? {}
						: {
								onViewProjection: (projection: Projection, pending: readonly V3RoomOwnPendingMove[]): void => {
									owner.assertCurrent();
									projectView(projection, pending);
									owner.assertCurrent();
								},
							}),
					...(authorize === undefined
						? {}
						: {
								authorizeSettlementSource: (
									request: Parameters<NonNullable<CreateV3RoomSessionInput["authorizeSettlementSource"]>>[0]
								): Promise<Uint8Array> => {
									owner.assertCurrent();
									return lease.admit(async () => {
										owner.assertCurrent();
										const result = await authorize(request);
										owner.assertCurrent();
										return result;
									});
								},
							}),
					...(migrate === undefined
						? {}
						: {
								onMigrationTarget: (
									target: V3RoomSession<Projection>,
									objectId: string,
									source: V3RoomMigrationSource
								): void => {
									owner.assertCurrent();
									migrate(target, objectId, source);
									owner.assertCurrent();
								},
							}),
					openTransport: (objectId): V3RoomTransport => {
						owner.assertCurrent();
						return openTransport(objectId);
					},
				},
				false,
				undefined,
				false,
				undefined,
				owner,
				true,
				browserWriterLock
			);
		} catch (error) {
			await browserWriterLock?.release();
			throw error;
		}
		owner.assertCurrent();
		return session;
	} catch (primary) {
		owner.closed = true;
		try {
			await lease.close();
		} catch (cleanup) {
			throw new AggregateError([primary, cleanup], "v3 local room acquisition and native close failed", {
				cause: primary,
			});
		}
		throw primary; // Retain recoverable identity/files. Never implicitly retire a failed acquisition.
	}
}

async function createV3RoomSessionOwned<Projection extends V3RoomProjectionAuthority>(
	input: CreateV3RoomSessionInput<Projection>,
	requireFreshTrust: boolean,
	redirectSource?: RedirectSourceRecovery,
	skipRoomHeadAuthority = false,
	releaseOwnedRoomHeadAuthority?: () => Promise<void>,
	localOwner?: LocalRoomAcquisitionOwner,
	ownsLocalSession = false,
	browserWriterLock?: BrowserRoomWriterLockHandle
): Promise<V3RoomSession<Projection>> {
	localOwner?.assertCurrent();
	// The trusted application owns displacement semantics for this room lifetime.
	if (input.receiveOnly !== undefined && input.receiveOnly !== true)
		throw new TypeError("v3 room receive-only restriction is invalid");
	if (input.receiveOnly && input.creatorFinalitySigner !== undefined)
		throw new TypeError("v3 receive-only room cannot own creator signing custody");
	if (
		input.openCreatorArchive !== undefined &&
		(typeof input.openCreatorArchive !== "function" || input.creatorFinalitySigner === undefined)
	)
		throw new TypeError("v3 creator archive requires the original creator close owner");
	if (input.recoveryPoolAutoMaintenance !== undefined)
		resolveRecoveryPoolAutoMaintenanceOptions(input.recoveryPoolAutoMaintenance);
	if (input.recoveryPoolScheduledLull !== undefined && typeof input.recoveryPoolScheduledLull !== "boolean")
		throw new TypeError("v3 room scheduled recovery-pool lull option is invalid");
	if (
		input.application.snapshotReadPolicy !== undefined &&
		input.application.snapshotReadPolicy !== "authenticated-public" &&
		input.application.snapshotReadPolicy !== "current-writers"
	)
		throw new TypeError("v3 room snapshot reader policy is invalid");
	if (
		input.application.foldAcceptedOperations !== undefined &&
		(typeof input.application.foldAcceptedOperations !== "function" ||
			typeof input.application.migration?.canonicalStateBytes !== "function")
	)
		throw new TypeError("v3 room projection fold requires a function and canonical state bytes");
	// Copy its data/functions once; later caller property replacement is not policy.
	if (input.rebaseSourceInvite !== undefined) validateDisplacementPolicy(input.application);
	if (input.rebaseSourceStorage !== undefined) {
		const source = exactRecord(input.rebaseSourceStorage, ["databaseName", "roomHeadAuthority"]);
		if (
			input.rebaseSourceInvite === undefined ||
			source === undefined ||
			typeof source.databaseName !== "string" ||
			source.databaseName.length === 0 ||
			source.databaseName === input.databaseName ||
			source.roomHeadAuthority === null ||
			typeof source.roomHeadAuthority !== "object"
		)
			throw new TypeError("v3 room rebase source storage is invalid");
		input = {
			...input,
			rebaseSourceStorage: Object.freeze({
				databaseName: source.databaseName,
				roomHeadAuthority: source.roomHeadAuthority as V3RoomHeadAuthority,
			}),
		};
	}
	// Creator restore currency (user decision 2026-11-10): a creator that reopens from storage may be a
	// stale copy of the creator (a restored backup that still holds its keys). When the application
	// wired a way to ask the room's members (creatorMemberView), the session checks their
	// creator-signed view before it signs anything (startCreatorRestoreCurrencyGate). Every vertex
	// signature of this session passes this one signer (moves, fences, replacements, resumed intents,
	// approvals); the finality key's choke points are below (seal, adoption, recovery pool) plus the
	// keychain's signing exclusion while the check runs or after a refusal.
	let creatorRestoreGate: CreatorRestoreCurrencyGate | undefined;
	const creatorRestoreEligible =
		input.creatorFinalitySigner !== undefined &&
		input.receiveOnly !== true &&
		input.creatorMemberView !== undefined &&
		!requireFreshTrust &&
		!skipRoomHeadAuthority &&
		redirectSource === undefined;
	for (const bound of [
		input.creatorRestoreCurrencyBoundMs,
		input.creatorRestoreCurrencyAnswerBoundMs,
		input.creatorRestoreCurrencyHoldMs,
	])
		if (bound !== undefined && (!Number.isSafeInteger(bound) || bound < 0))
			throw new TypeError("v3 room creator restore currency bound is invalid");
	const ungatedVertexSigner = input.signRegisteredVertexDigest;
	input = Object.freeze({
		...input,
		storageHost: captureV3RoomStorageHost(input.storageHost),
		application: Object.freeze({
			...input.application,
			displacementPolicies: Object.freeze({ ...input.application.displacementPolicies }),
		}),
		...(creatorRestoreEligible
			? {
					signRegisteredVertexDigest: async (...args: Parameters<SignRegisteredVertexDigest>): Promise<Uint8Array> => {
						if (creatorRestoreGate !== undefined) await creatorRestoreGate.admit();
						return Reflect.apply(ungatedVertexSigner, undefined, args) as Promise<Uint8Array>;
					},
				}
			: {}),
	});
	const captureInvite = (
		creatorInvite: string | V3RoomCreatorInviteMaterial
	): {
		invite: string;
		material: V3RoomCreatorInviteMaterial;
		settlementProfile: ReturnType<typeof settlementProfileFor>;
	} => {
		const invite = typeof creatorInvite === "string" ? creatorInvite : encodeCreatorInvite(creatorInvite);
		const material = decodeCreatorInvite(invite);
		authenticateCreatorInviteMaterial(material, input.application);
		const profileCarrier = decodeCanonical(material.exactCanonicalProfileBytes, {
			maxBytes: 65_536,
			maxDepth: 4,
			maxItems: 128,
		});
		const profileId =
			profileCarrier !== null && typeof profileCarrier === "object" && !Array.isArray(profileCarrier)
				? Reflect.get(profileCarrier, "profileId")
				: undefined;
		const settlementProfile = typeof profileId === "string" ? settlementProfileFor(profileId) : "none";
		return { invite, material, settlementProfile };
	};
	const exactCanonicalPinnedGenesisBootstrapOperationBytes = encodeCanonical(
		input.application.bootstrapOperation,
		CREATOR_BOOTSTRAP_LIMITS
	);
	decodeCanonical(exactCanonicalPinnedGenesisBootstrapOperationBytes, CREATOR_BOOTSTRAP_LIMITS);
	const { invite, material, settlementProfile } = captureInvite(input.creatorInvite);
	const ownedSettlementPolicy = localSettlementPolicy(input.application, material);
	// The room's own application state limit, authenticated in its signed parameters (32,768 when the
	// room declares none) and fixed for its life.
	const roomStateLimitBytes = roomApplicationStateLimitOf(material.exactCanonicalParametersCarrierBytes);
	// A fixed finishing window past the room's application state limit is refused before anything opens
	// (a selector's window is refused at each close binding, roomOrdinaryFinishingWindowForEpoch).
	const fixedWindow = input.application.ordinaryFinishingWindow;
	if (
		fixedWindow !== undefined &&
		typeof fixedWindow !== "function" &&
		!(fixedWindow.maxApplicationBytes <= roomStateLimitBytes)
	)
		throw new TypeError(
			"CREATOR_ORDINARY_FINISHING_WINDOW_INVALID: the finishing window passes the room's application state limit"
		);
	// A successor's projection base comes from the native plane, whose fold carries the room's
	// application state limit and whose admission refuses any operation past it (with at most 16,384
	// items); the room accepts every state it seals, and no state past its limit.
	const successorStateMaxBytes = roomStateLimitBytes;
	if (
		input.createOperationAdmissionPolicy !== undefined &&
		typeof input.createOperationAdmissionPolicy !== "function"
	) {
		throw new TypeError("v3 room operation admission factory is invalid");
	}
	if (
		!Array.isArray(input.application.batchableOperationActions) ||
		!Object.isFrozen(input.application.batchableOperationActions) ||
		input.application.batchableOperationActions.length === 0 ||
		input.application.batchableOperationActions.some(
			(action, index, actions) =>
				typeof action !== "string" || action.length === 0 || (index > 0 && (actions[index - 1] as string) >= action)
		)
	) {
		throw new TypeError("v3 room batchable operation actions are invalid");
	}
	if (input.rebaseSourceInvite !== undefined) validateDisplacementPolicy(input.application);
	const issuanceDatabaseName =
		input.issuanceDatabaseName ?? (input.rebaseSourceInvite === undefined ? input.databaseName : undefined);
	if (typeof issuanceDatabaseName !== "string" || issuanceDatabaseName.length === 0) {
		throw new TypeError("v3 room issuance database name is invalid");
	}
	if (
		input.migrationDatabaseNamespace !== undefined &&
		(typeof input.migrationDatabaseNamespace !== "string" || input.migrationDatabaseNamespace.length === 0)
	) {
		throw new TypeError("v3 room migration database namespace is invalid");
	}
	const migrationScratchDatabaseName = (scratchDigest: string): string =>
		input.migrationDatabaseNamespace === undefined
			? `ts-drp-v3-room-migration--${scratchDigest}`
			: `ts-drp-v3-room-migration--${digest(
					"ts-drp/v3-room-migration-local-store/v1",
					encodeCanonical({ localNamespace: input.migrationDatabaseNamespace, scratchDigest })
				)}`;
	const sourceInvite = input.rebaseSourceInvite;
	const sourceMaterial =
		sourceInvite === undefined
			? undefined
			: decodeCreatorInvite(typeof sourceInvite === "string" ? sourceInvite : encodeCreatorInvite(sourceInvite));
	const objectIdResult = parseStorageObjectId(input.objectId);
	if (!objectIdResult.ok) throw new TypeError("v3 room object id is invalid");
	const inviteAuthority = migrationInviteAuthority(material);
	if (inviteAuthority.objectId !== input.objectId) {
		throw new TypeError("v3 room creator invite object is invalid");
	}
	const roomHeadScope = Object.freeze({
		objectId: input.objectId,
		pinnedGenesisAnchorDigest: material.pinnedGenesisAnchorDigest,
	});
	const genesisRoomHead = Object.freeze({
		currentAnchorDigest: material.pinnedGenesisAnchorDigest,
		epoch: 0,
		objectId: input.objectId,
	});
	let roomHeadAuthority: V3RoomHeadAuthority | undefined;
	let openedRoomHeadState: V3RoomHeadState | undefined;
	if (!requireFreshTrust && !skipRoomHeadAuthority) {
		const candidate = input.roomHeadAuthority;
		if (
			candidate === undefined ||
			candidate === null ||
			typeof candidate !== "object" ||
			!["begin", "commit", "create", "migrate", "read"].every(
				(method) => typeof Reflect.get(candidate, method) === "function"
			)
		) {
			return roomHeadFailure("D110C_FLOOR_MIGRATION_REQUIRED");
		}
		roomHeadAuthority = candidate;
		// Redirect creation already owns and initializes an independent target
		// floor. Retain/read that actual owner for later healthy adoption; never
		// reuse the source floor or create a replacement to bypass currency.
		openedRoomHeadState =
			redirectSource === undefined
				? await initializeRoomHeadAuthority(candidate, roomHeadScope, genesisRoomHead)
				: await readRoomHeadAuthority(candidate, roomHeadScope);
	}
	const selectRoomStartup = (): "genesis" | "internal" | "successor" => {
		if (requireFreshTrust || skipRoomHeadAuthority) return "internal";
		if (openedRoomHeadState === undefined) return roomHeadFailure("D110C_FLOOR_MIGRATION_REQUIRED");
		if (openedRoomHeadState.pending !== null) return "successor";
		if (redirectSource !== undefined && sameRoomHead(openedRoomHeadState.stable, genesisRoomHead)) return "internal";
		return sameRoomHead(openedRoomHeadState.stable, genesisRoomHead) ? "genesis" : "successor";
	};
	if (selectRoomStartup() === "successor" && input.rebaseSourceInvite !== undefined && redirectSource === undefined) {
		throw new TypeError("v3 room successor authority composition is unsupported");
	}
	const {
		rebaseSourceInvite: _rebaseSourceInvite,
		rebaseSourceStorage: _rebaseSourceStorage,
		...inputWithoutRebase
	} = input;
	// This author's authenticated settlement frontier (terminalThrough) of each successor epoch's
	// admission context, for the own-move view at that epoch's install: rows of the closed epoch at or
	// below it were admitted, rows above it are displaced. Undefined when the context carries none.
	const ownSettlementFrontiers = new Map<number, number | null | undefined>();
	const successorAdmissionFactory: NonNullable<CreateV3RoomSessionInput["createOperationAdmissionPolicy"]> = (
		context
	) => {
		const frontier = context.authenticatedSettlementFrontiers?.find(([author]) => author === input.author);
		ownSettlementFrontiers.set(context.epoch, frontier === undefined ? undefined : frontier[2]);
		for (const epoch of [...ownSettlementFrontiers.keys()])
			if (epoch < context.epoch - 2) ownSettlementFrontiers.delete(epoch);
		return createRoomOperationAdmissionPolicy(input, material, context);
	};
	const roomInviteAuthority = input.application.migration === undefined ? undefined : inviteAuthority;
	const upgradeTarget = input.application.migration?.upgradeTarget;
	const upgradeAuthority = {
		upgradeSourceDigest: input.application.migration?.upgradeSource?.blueprintDigest,
		upgradeTargetDigest: upgradeTarget && applicationDigest(upgradeTarget),
	};
	const migrationActivationAuthority =
		roomInviteAuthority === undefined
			? undefined
			: Object.freeze({
					...upgradeAuthority,
					anchorDigest: material.pinnedGenesisAnchorDigest,
					blueprintDigest: roomInviteAuthority.blueprintDigest,
					creatorAuthor: roomInviteAuthority.creatorAuthor,
					aclDigest: digest("ts-drp/latched-acl/v3", material.exactCanonicalLatchedAclBytes),
					epoch: 0,
					objectId: roomInviteAuthority.objectId,
					signerSetDigest: roomInviteAuthority.signerSetDigest,
				});
	const sourceMigrationActivationAuthority =
		redirectSource === undefined || sourceMaterial === undefined
			? undefined
			: ((): MigrationActivationAuthority => {
					const authority = migrationInviteAuthority(sourceMaterial);
					return Object.freeze({
						upgradeTargetDigest: inviteAuthority.blueprintDigest,
						anchorDigest: redirectSource.currentSource?.anchorDigest ?? sourceMaterial.pinnedGenesisAnchorDigest,
						blueprintDigest: authority.blueprintDigest,
						creatorAuthor: authority.creatorAuthor,
						objectId: authority.objectId,
						signerSetDigest: authority.signerSetDigest,
					});
				})();
	if (
		redirectSource !== undefined &&
		(migrationActivationAuthority === undefined ||
			sourceMigrationActivationAuthority === undefined ||
			redirectSource.activation.decision.sourceObjectId !== sourceMigrationActivationAuthority.objectId ||
			redirectSource.activation.decision.sourceAnchorDigest !== sourceMigrationActivationAuthority.anchorDigest ||
			redirectSource.activation.decision.sourceBlueprintDigest !== sourceMigrationActivationAuthority.blueprintDigest ||
			redirectSource.activation.decision.sourceCreatorAuthor !== sourceMigrationActivationAuthority.creatorAuthor ||
			redirectSource.activation.decision.targetObjectId !== migrationActivationAuthority.objectId ||
			redirectSource.activation.decision.targetAnchorDigest !== migrationActivationAuthority.anchorDigest ||
			redirectSource.activation.decision.targetBlueprintDigest !== migrationActivationAuthority.blueprintDigest ||
			redirectSource.activation.decision.targetCreatorAuthor !== migrationActivationAuthority.creatorAuthor ||
			sourceMigrationActivationAuthority.signerSetDigest !== migrationActivationAuthority.signerSetDigest)
	) {
		throw new TypeError("v3 room redirect authority is invalid");
	}
	const terminalVertexClassifier: RoomTerminalVertexClassifier | undefined =
		migrationActivationAuthority === undefined
			? undefined
			: sourceMigrationActivationAuthority === undefined
				? migrationActivationClassifier(migrationActivationAuthority)
				: (((
						classificationInput: Parameters<RoomTerminalVertexClassifier>[0]
					): ReturnType<RoomTerminalVertexClassifier> => {
						const objectId = classificationInput.vertex.objectId;
						const authority =
							objectId === migrationActivationAuthority.objectId
								? migrationActivationAuthority
								: objectId === sourceMigrationActivationAuthority.objectId
									? sourceMigrationActivationAuthority
									: undefined;
						if (authority === undefined) return "reject";
						return migrationActivationClassifier(authority)(classificationInput);
					}) satisfies RoomTerminalVertexClassifier);
	// The epoch in which this room moved to another one: once that row is in, its plane signs nothing more.
	let movedInAnchor: string | undefined;
	const classifyTerminalVertex: RoomTerminalVertexClassifier | undefined =
		terminalVertexClassifier === undefined
			? undefined
			: (classificationInput): ReturnType<RoomTerminalVertexClassifier> => {
					const classification = terminalVertexClassifier(classificationInput);
					if (classification === "terminal-authorized" && classificationInput.vertex.objectId === input.objectId)
						movedInAnchor = classificationInput.vertex.anchor;
					return classification;
				};
	const redirectHistoryComplete =
		redirectSource === undefined || migrationActivationAuthority === undefined
			? undefined
			: (vertices: readonly V3RoomAcceptedVertex[]): boolean => {
					const decision = redirectSource.activation.decision;
					const ordered = [...vertices].sort(compareAcceptedVertices);
					const recordIndexes = ordered.flatMap((vertex, index) => {
						const operation = detachedRoomOperation(vertex.operation);
						return operation !== undefined &&
							Reflect.get(operation, "action") === "migrationRecord" &&
							hex(vertex.digest) === decision.migrationRecordVertexDigest
							? [index]
							: [];
					});
					const recordIndex = recordIndexes[0];
					if (recordIndexes.length !== 1 || recordIndex === undefined) return false;
					const recordVertex = ordered[recordIndex] as V3RoomAcceptedVertex;
					const recordOperation = detachedRoomOperation(recordVertex.operation);
					const record = migrationRecord(
						recordOperation === undefined ? undefined : Reflect.get(recordOperation, "record")
					);
					if (
						recordOperation === undefined ||
						record === undefined ||
						!validMigrationRecordOperation(recordOperation, recordVertex.author, migrationActivationAuthority) ||
						digest("ts-drp/v3-room-migration-record/v1", encodeCanonical(record)) !== decision.migrationRecordDigest
					) {
						return false;
					}
					const imports = ordered
						.slice(0, recordIndex + 1)
						.flatMap(
							(vertex) => acceptedOperationsForVertex(input.application, vertex, migrationActivationAuthority) ?? []
						)
						.filter(({ operation }) => {
							const action = Reflect.get(operation, "action");
							return typeof action === "string" && input.application.batchableOperationActions.includes(action);
						});
					return (
						imports.length === decision.targetImportOperationCount &&
						digest("ts-drp/v3-room-migration-import/v1", encodeCanonical(imports.map(({ operation }) => operation))) ===
							decision.targetImportOperationsDigest
					);
				};
	type PreparedRoomState = Extract<Awaited<ReturnType<typeof prepareV3LiveGeneration>>, { readonly ok: true }>;
	type RecoveredRoomState = Extract<Awaited<ReturnType<typeof recoverV3LiveReplica>>, { readonly ok: true }>;
	let aheStores: readonly Awaited<ReturnType<V3RoomStorageHost["openAhe"]>>[];
	let issuanceStore: Awaited<ReturnType<V3RoomStorageHost["openIssuance"]>>;
	let journalStore: Awaited<ReturnType<V3RoomStorageHost["openJournal"]>>;
	let sourceJournalStores: readonly Awaited<ReturnType<V3RoomStorageHost["openJournal"]>>[] = [];
	let prepared: PreparedRoomState | undefined;
	let recovered: RecoveredRoomState | undefined;
	let retainedBootstrapHeld = false;
	let freshLocalLineage = false;
	const creatorCloseStoreClosers: Array<() => Promise<void>> = [];
	if (releaseOwnedRoomHeadAuthority !== undefined) creatorCloseStoreClosers.push(releaseOwnedRoomHeadAuthority);
	if (browserWriterLock !== undefined) creatorCloseStoreClosers.push(() => browserWriterLock.release());
	let creatorArchiveTask: Promise<NonNullable<BindCreatorLiveCloseInput["archive"]>> | undefined;
	let creatorArchiveKeeper: CreatorArchiveKeeper | undefined;
	let writeBehindFull = false;
	const localHistoryStorage = (): V3RoomHistoryStorageStatus =>
		writeBehindFull
			? Object.freeze({ state: "full", reason: "device-storage" })
			: (creatorArchiveKeeper?.status() ?? Object.freeze({ state: "ready" }));
	const reportWriteBehindStorage = (full: boolean): void => {
		if (full === writeBehindFull) return;
		writeBehindFull = full;
		reportStorage();
	};
	let localArchiveProvider: ArchiveSegmentTransport | undefined;
	const genesisArchiveRootDigest = ((): string => {
		try {
			const anchor = decodeCanonical(material.exactCanonicalGenesisAnchorPreimageBytes) as Record<string, unknown>;
			if (typeof anchor.archiveIndexRoot === "string" && /^[0-9a-f]{64}$/u.test(anchor.archiveIndexRoot)) {
				return anchor.archiveIndexRoot;
			}
		} catch {
			// Fall back to empty Merkle root.
		}
		return hex(EMPTY_MERKLE_ROOT);
	})();
	// Existing room lifetime owns the entire admitted archive recovery workflow,
	// including startup export. Public exports are already dispatched by its FIFO.
	const creatorArchiveRecoveryTasks = new Set<Promise<unknown>>();
	const ownCreatorArchive = (): Promise<NonNullable<BindCreatorLiveCloseInput["archive"]> | undefined> => {
		const factory = input.openCreatorArchive;
		if (factory === undefined) return Promise.resolve(undefined);
		if (creatorArchiveTask !== undefined) return creatorArchiveTask;
		creatorArchiveTask = Promise.resolve().then(async () => {
			const opened = await factory(
				Object.freeze({
					databaseName: input.databaseName,
					objectId: input.objectId,
					pinnedGenesisAnchorDigest: material.pinnedGenesisAnchorDigest,
				})
			);
			const record =
				exactRecord(opened, ["store", "limits"]) ?? exactRecord(opened, ["store", "limits", "schemaVersion"]);
			if (record === undefined || record.store === null || typeof record.store !== "object")
				throw new TypeError("v3 creator archive custody is unavailable");
			const archive = record.store as NonNullable<BindCreatorLiveCloseInput["archive"]>["store"];
			if (typeof archive.close !== "function") throw new TypeError("v3 creator archive cannot join close");
			// Every use of the archive by this room passes through its keeper.
			const keeper = keepCreatorArchive(archive);
			const store = keeper.store;
			creatorCloseStoreClosers.push(() => store.close());
			creatorArchiveKeeper = keeper;
			const rawSchemaVersion = record.schemaVersion;
			if (rawSchemaVersion !== undefined && rawSchemaVersion !== 1 && rawSchemaVersion !== 2) {
				throw new TypeError("v3 creator archive schemaVersion is invalid");
			}
			// Capture only the bounded local construction policy. The original native
			// store remains the sole capacity/currency owner; no wire authority is minted.
			const limits = decodeCanonical(
				encodeCanonical(record.limits, { maxBytes: 1024, maxDepth: 4, maxItems: 32 })
			) as NonNullable<BindCreatorLiveCloseInput["archive"]>["limits"];
			return Object.freeze({
				store,
				limits: Object.freeze(limits),
				...(rawSchemaVersion === undefined ? {} : { schemaVersion: rawSchemaVersion }),
			});
		});
		return creatorArchiveTask;
	};
	let creatorSigningStores:
		| Readonly<{
				vote: Pick<Awaited<ReturnType<V3RoomStorageHost["openSealVote"]>>, "observation" | "store">;
				evidence: Pick<Awaited<ReturnType<V3RoomStorageHost["openSealEvidence"]>>, "observation" | "store">;
		  }>
		| undefined;
	const ownCreatorSigningStores = async (): Promise<NonNullable<typeof creatorSigningStores>> => {
		if (creatorSigningStores !== undefined) return creatorSigningStores;
		if (input.storageHost.openCreatorSigningStores !== undefined) {
			const opened = await input.storageHost.openCreatorSigningStores(input.databaseName);
			creatorCloseStoreClosers.push(() => opened.close());
			if (opened.vote.observation.incarnation !== opened.evidence.observation.incarnation)
				throw new TypeError("v3 room creator-close storage incarnation differs");
			creatorSigningStores = Object.freeze({ vote: opened.vote, evidence: opened.evidence });
			return creatorSigningStores;
		}
		const vote = await input.storageHost.openSealVote(input.databaseName);
		creatorCloseStoreClosers.push(vote.close);
		const evidence = await input.storageHost.openSealEvidence(input.databaseName);
		creatorCloseStoreClosers.push(evidence.close);
		if (vote.observation.incarnation !== evidence.observation.incarnation)
			throw new TypeError("v3 room creator-close storage incarnation differs");
		creatorSigningStores = Object.freeze({ vote, evidence });
		return creatorSigningStores;
	};
	const retainedPromotionDependencies: Readonly<{ releasePromotionDependencies(): Promise<void> }>[] = [];
	const releaseRetainedPromotionDependencies = async (): Promise<void> => {
		const owned = retainedPromotionDependencies.splice(0);
		const joined = await Promise.allSettled(
			owned.map((source) => Promise.resolve().then(() => source.releasePromotionDependencies()))
		);
		const errors = joined.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
		if (errors.length === 1) throw errors[0];
		if (errors.length > 1) throw new AggregateError(errors, "v3 room retained promotion cleanup failed");
	};
	let recipientSnapshotStore: Awaited<ReturnType<V3RoomStorageHost["openSnapshots"]>> | undefined;
	// The newest successor serving and, once adopted, the one it replaced
	// (CREATOR_SUCCESSOR_SERVINGS_RETAINED), on one protocol port routed by manifest.
	type SuccessorServing = {
		readonly manifestDigest: string;
		readonly closedEpoch: number;
		owner?: ReturnType<typeof createV3SnapshotTransferOwner>;
		scope?: Awaited<ReturnType<NonNullable<typeof recipientSnapshotStore>["openScope"]>>;
		adopted: boolean;
	};
	let successorServing: SuccessorServing | undefined;
	let retainedSuccessorServing: SuccessorServing | undefined;
	let successorServingRouter: CreatorSuccessorServingRouter | undefined;
	const closeSuccessorServing = async (serving: SuccessorServing | undefined): Promise<void> => {
		if (serving === undefined) return;
		try {
			await serving.owner?.close();
		} finally {
			await serving.scope?.release();
		}
	};
	const ownRecipientSnapshots = async (): Promise<NonNullable<typeof recipientSnapshotStore>> => {
		if (recipientSnapshotStore === undefined) {
			recipientSnapshotStore = await input.storageHost.openSnapshots(input.databaseName);
			creatorCloseStoreClosers.push(async () => {
				const failures: unknown[] = [];
				try {
					await releaseRetainedPromotionDependencies();
				} catch (error) {
					failures.push(error);
				}
				for (const serving of [successorServing, retainedSuccessorServing]) {
					try {
						await closeSuccessorServing(serving);
					} catch (error) {
						failures.push(error);
					}
				}
				try {
					await successorServingRouter?.close();
				} catch (error) {
					failures.push(error);
				}
				try {
					await recipientSnapshotStore?.close();
				} catch (error) {
					failures.push(error);
				}
				if (failures.length === 1) throw failures[0];
				if (failures.length > 1) throw new AggregateError(failures, "v3 room recipient snapshot cleanup failed");
			});
		}
		return recipientSnapshotStore;
	};
	let discoveredStores:
		| Readonly<{
				ahe: Awaited<ReturnType<V3RoomStorageHost["openAhe"]>>;
				issuance: Awaited<ReturnType<V3RoomStorageHost["openIssuance"]>>;
				journal: Awaited<ReturnType<V3RoomStorageHost["openJournal"]>>;
		  }>
		| undefined;
	const selectRetainedRoomCustody = async (stores: NonNullable<typeof discoveredStores>): Promise<void> => {
		if (
			openedRoomHeadState === undefined ||
			roomHeadAuthority === undefined ||
			(openedRoomHeadState.pending !== null && input.openCreatorArchive === undefined)
		)
			return;
		const previous = openedRoomHeadState.pending?.previous ?? openedRoomHeadState.stable;
		const archive = await ownCreatorArchive();
		const task = selectRetainedCreatorSuccessorAdoption({
			authenticationProfile: "creator-only",
			catalog: input.application.catalog,
			detachedSignature: material.detachedGenesisSignature,
			exactCanonicalAnchorPreimageBytes: material.exactCanonicalGenesisAnchorPreimageBytes,
			exactCanonicalParametersCarrierBytes: material.exactCanonicalParametersCarrierBytes,
			exactCanonicalGenesisLatchedAclBytes: material.exactCanonicalLatchedAclBytes,
			exactCanonicalPinnedGenesisBootstrapOperationBytes,
			expectedPreviousRoomHead: previous,
			pinnedGenesisAnchorDigest: material.pinnedGenesisAnchorDigest,
			snapshotStore: await ownRecipientSnapshots(),
			store: stores.ahe,
			issuanceStore: stores.issuance,
			liveJournalStore: stores.journal,
			author: input.author,
			roomHeadAuthority,
			...(archive === undefined
				? {}
				: {
						archiveRecovery: {
							store: archive.store,
							accounting: createCreatorClosedRollbackProofAccounting([], true),
							roomHeadAuthority,
						},
					}),
		});
		creatorArchiveRecoveryTasks.add(task);
		let selected: Awaited<typeof task>;
		try {
			selected = await task;
		} finally {
			creatorArchiveRecoveryTasks.delete(task);
		}
		if (selected === null) return;
		if (openedRoomHeadState.pending !== null && !sameRoomHead(openedRoomHeadState.pending.next, selected.head))
			throw new TypeError("v3 archive startup original pending target conflicts with retained custody");
		if (selected.received !== undefined) {
			const received = selected.received;
			let transferred = false;
			await withCreatorReceivedPromotionDependencies(
				{
					releasePromotionDependencies: () =>
						transferred ? Promise.resolve() : (received.releasePromotionDependencies?.() ?? Promise.resolve()),
				},
				async () => {
					const staged = await stageCreatorSuccessorAdoption({
						handle: received.handle,
						intent: received.verified.intent,
					});
					if (staged.ok !== true)
						throw new TypeError(`v3 room retained successor staging failed: ${String(staged.kind)}`, {
							cause: staged.cause,
						});
					if (roomHeadAuthority === undefined || openedRoomHeadState === undefined)
						return roomHeadFailure("D110C_FLOOR_MIGRATION_REQUIRED");
					if (openedRoomHeadState.pending === null)
						openedRoomHeadState = await beginRoomHeadAdvance(
							roomHeadAuthority,
							roomHeadScope,
							openedRoomHeadState.stable,
							selected.head,
							{ capability: staged.capability, owner: received.handle }
						);
					if (received.releasePromotionDependencies !== undefined) {
						retainedPromotionDependencies.push({ releasePromotionDependencies: received.releasePromotionDependencies });
						transferred = true;
					}
				}
			);
			return;
		}
		if (openedRoomHeadState.pending === null)
			openedRoomHeadState = await beginRoomHeadAdvance(
				roomHeadAuthority,
				roomHeadScope,
				openedRoomHeadState.stable,
				selected.head
			);
	};
	// No genesis preparation, fence acquisition, journal import or old writer may
	// precede native retained-custody selection under the original bootstrap.
	// A room that another one moved to is no exception: its first successor may be stored ahead of its floor.
	if (
		openedRoomHeadState !== undefined &&
		roomHeadAuthority !== undefined &&
		(openedRoomHeadState.pending === null || input.openCreatorArchive !== undefined)
	) {
		const ahe = await input.storageHost.openAhe(`${input.databaseName}--ahe`);
		let issuance: Awaited<ReturnType<V3RoomStorageHost["openIssuance"]>> | undefined;
		let journal: Awaited<ReturnType<V3RoomStorageHost["openJournal"]>> | undefined;
		try {
			issuance = await input.storageHost.openIssuance(issuanceDatabaseName);
			journal = await input.storageHost.openJournal(input.databaseName);
			await selectRetainedRoomCustody(Object.freeze({ ahe, issuance, journal }));
			if (openedRoomHeadState?.pending !== null) {
				discoveredStores = Object.freeze({ ahe, issuance, journal });
			} else {
				await Promise.all([ahe.close(), issuance.close(), journal.close()]);
			}
		} catch (error) {
			// Join the admitted original recovery and its acquisition before any
			// source/native port closes; retained books do not keep native custody.
			const admittedJoins = await Promise.allSettled([
				...creatorArchiveRecoveryTasks,
				...(creatorArchiveTask === undefined ? [] : [creatorArchiveTask]),
			]);
			const dependencyJoins = await Promise.allSettled([releaseRetainedPromotionDependencies()]);
			const cleanup = await Promise.allSettled([
				ahe.close(),
				issuance?.close(),
				journal?.close(),
				...creatorCloseStoreClosers.map((closeStore) => Promise.resolve().then(closeStore)),
			]);
			const errors = [...admittedJoins, ...dependencyJoins, ...cleanup].flatMap((result) =>
				result.status === "rejected" ? [result.reason] : []
			);
			if (errors.length > 0)
				throw new AggregateError([error, ...errors], "v3 room retained recovery cleanup failed", { cause: error });
			throw error;
		}
	}
	if (selectRoomStartup() !== "successor") {
		const durable = await prepareDurableRoomState(
			Object.freeze({ ...input, issuanceDatabaseName }),
			material,
			sourceMaterial,
			objectIdResult.value,
			requireFreshTrust,
			classifyTerminalVertex,
			redirectSource,
			redirectHistoryComplete,
			undefined,
			ownedSettlementPolicy
		);
		aheStores = durable.aheStores;
		issuanceStore = durable.issuanceStore;
		journalStore = durable.journalStore;
		sourceJournalStores = durable.sourceJournalStores;
		prepared = durable.prepared;
		recovered = durable.recovered;
		retainedBootstrapHeld = durable.retainedBootstrapHeld;
		freshLocalLineage = durable.freshLineage;
	} else if (discoveredStores !== undefined) {
		aheStores = Object.freeze([discoveredStores.ahe]);
		issuanceStore = discoveredStores.issuance;
		journalStore = discoveredStores.journal;
	} else {
		const aheStore = await input.storageHost.openAhe(`${input.databaseName}--ahe`);
		let openedIssuanceStore: Awaited<ReturnType<V3RoomStorageHost["openIssuance"]>> | undefined;
		try {
			openedIssuanceStore = await input.storageHost.openIssuance(issuanceDatabaseName);
			journalStore = await input.storageHost.openJournal(input.databaseName);
		} catch (error) {
			await Promise.allSettled([aheStore.close(), openedIssuanceStore?.close()]);
			throw error;
		}
		aheStores = Object.freeze([aheStore]);
		issuanceStore = openedIssuanceStore;
	}
	const roomDescriptor = Object.freeze({
		anchorDigest: prepared?.descriptor.anchorDigest ?? material.pinnedGenesisAnchorDigest,
		blueprintDigest: prepared?.descriptor.blueprintDigest ?? inviteAuthority.blueprintDigest,
		signerSetDigest: prepared?.descriptor.signerSetDigest ?? inviteAuthority.signerSetDigest,
		trustProfile: prepared?.descriptor.trustProfile ?? ("creator-only" as const),
	});
	if (retainedBootstrapHeld) redirectSource?.onRetainedBootstrapHold();
	const recoveredActivations =
		migrationActivationAuthority === undefined || recovered === undefined
			? []
			: recovered.descriptor.recoveredVertices.flatMap((vertex) => {
					const operation = detachedRoomOperation(vertex.operation);
					if (operation === undefined || Reflect.get(operation, "action") !== "migrationActivation") return [];
					const activation = migrationActivationOperation(operation, vertex.author, migrationActivationAuthority);
					return activation === undefined ? [] : [authenticatedMigrationActivation(activation, hex(vertex.digest))];
				});
	if (recoveredActivations.length > 1) {
		await Promise.allSettled([
			issuanceStore.close(),
			journalStore.close(),
			...sourceJournalStores.map((store) => store.close()),
			...aheStores.map((store) => store.close()),
		]);
		throw new TypeError("v3 room migration activation history is invalid");
	}
	let recoveredActivation = recoveredActivations[0];
	const acceptedVertices = new Map<string, V3RoomAcceptedVertex>();
	const acceptedOperationRows = new Map<string, readonly V3RoomAcceptedOperation[] | null>();
	let projection!: Projection;
	// P1 (row 181): the application's fold step, captured once, and what the room last committed with it: the
	// projection, the exact rows it covers (the frozen `expand` records, so identity proves a prefix) and the
	// authenticated base it was projected over. In memory for one epoch; never persisted and never authority (G10).
	const foldAcceptedOperations = input.application.foldAcceptedOperations;
	// P3 (row 184): the committed ordering, carried across commits for one epoch: the ordered accepted vertices,
	// their hex identities and their rows (the frozen `expand` records), append-only. In memory, never persisted and
	// never authority (G10); cleared at every epoch change and absent after a reopen.
	type OrderLog = Readonly<{
		vertices: V3RoomAcceptedVertex[];
		identities: string[];
		rows: V3RoomAcceptedOperation[];
	}>;
	let orderLog: OrderLog | undefined;
	type StageAddition = Readonly<{ readonly identity: string; readonly vertex: V3RoomAcceptedVertex }>;
	// The plane order lineage the room last validated: the plane's cursor, every order digest validated in that
	// lineage and its control digests. Inside one lineage the plane's order changes only by insertion.
	type OrderLineage = {
		readonly handle: RoomPlaneHandle;
		readonly epoch: number;
		readonly anchor: string;
		cursor: V3ApplicationProjectionOrderCursor;
		readonly known: Set<string>;
		readonly controls: ReadonlySet<string>;
	};
	let orderLineage: OrderLineage | undefined;
	// P1: the committed projection, the rows it covers (the first rowCount rows of the order log, so identity proves
	// a prefix) and the authenticated base it was projected over.
	let projectionCarry:
		| Readonly<{
				projection: Projection;
				log: OrderLog;
				rowCount: number;
				base: V3RoomAuthenticatedProjectionBase | undefined;
		  }>
		| undefined;
	// Opt-in display overlay. It receives copies and notifications only; every
	// call is isolated so a presentation fault can never fail a durable step.
	let presentation: PresentationOverlay<Projection> | undefined;
	const presentationHook = (action: (overlay: PresentationOverlay<Projection>) => void): void => {
		if (presentation === undefined) return;
		try {
			action(presentation);
		} catch {
			// Display-only failure; the durable projection is already final.
		}
	};
	let activeHandle: RoomPlaneHandle | undefined;
	let authenticatedProjectionBase: V3RoomAuthenticatedProjectionBase | undefined;
	let successorProjectionAuthority: V3RoomSuccessorAuthority | null = null;
	const refreshRoomHeadState = async (): Promise<void> => {
		if (selectRoomStartup() === "internal") return;
		if (roomHeadAuthority === undefined) return roomHeadFailure("D110C_FLOOR_MIGRATION_REQUIRED");
		const refreshed = await readRoomHeadAuthority(roomHeadAuthority, roomHeadScope);
		const current = activeHandle?.currentEphemeralAuthority() ?? successorProjectionAuthority;
		const expected = refreshed.pending?.next ?? refreshed.stable;
		if (current !== undefined && current !== null) {
			if (expected.epoch < current.epoch) return roomHeadFailure("D110C_FLOOR_REGRESSION");
			if (
				expected.objectId !== current.objectId ||
				(expected.epoch === current.epoch && expected.currentAnchorDigest !== current.anchorDigest)
			) {
				return roomHeadFailure("D110C_FLOOR_MISMATCH");
			}
		}
		openedRoomHeadState = refreshed;
	};
	let logicalTime = input.initialLogicalTime;
	const roomCreatorAuthor = roomInviteAuthority === undefined ? input.author : roomInviteAuthority.creatorAuthor;
	const stageRole = input.author === roomCreatorAuthor ? "creator" : "member";
	const timedStage = async <T>(stage: string, run: () => Promise<T>): Promise<T> => {
		const started = performance.now();
		try {
			return await run();
		} finally {
			noteV3RoomStage(`${stageRole}.${stage}`, started);
		}
	};
	// Admission evidence for the local backlog (V3RoomLocalBacklogFull): the rows of this epoch in the
	// causal past of a received creator row. The creator signed a row depending on them, so it admitted
	// them and they are in this epoch's seal. Cleared with acceptedVertices; each row is walked once.
	const creatorReachedRows = new Set<string>();
	// The own rows among them, by author sequence: a consumed hand-back record whose reissued row is
	// here is delivered and leaves the backlog (settlementBacklogNow).
	const creatorReachedOwnSequences = new Set<number>();

	// Recovery can mark creator rows while committing a successor projection during open.
	// New own moves the plan does not count yet: a move is in no plan until the first install after its
	// epoch settles it, but it is undelivered until then, and an offline Writer's next skip install
	// needs one hand-back record for each (a retained row past the record bound stays unresolved,
	// withholds the author fence, and leaves the Writer's later rows unprovable). Counted by the epoch
	// the room was in when the move was accepted (never earlier than the epoch it was signed in), plus
	// those still in flight; an epoch leaves the count once a plan write at a later epoch counts it. A
	// move leaves it earlier once a received creator row reaches its row (markCreatorReached): the
	// creator admitted it, so no window expiry can hold it. Moves without that evidence keep counting.
	const uncountedLocalMoves = new Map<number, number>();
	// The counted moves of each own row (by identity), for the evidence that removes them.
	const uncountedLocalRows = new Map<string, Readonly<{ epoch: number; moves: number }>>();
	let uncountedLocalMovesInFlight = 0;
	let localMovesCountedBelow = 0;
	const undeliveredLocalMoves = (): number => {
		let count = uncountedLocalMovesInFlight;
		for (const [epoch, moves] of uncountedLocalMoves) if (epoch >= localMovesCountedBelow) count += moves;
		return count;
	};
	const localMovesCountedFrom = (epoch: number): void => {
		if (epoch <= localMovesCountedBelow) return;
		localMovesCountedBelow = epoch;
		for (const counted of [...uncountedLocalMoves.keys()]) if (counted < epoch) uncountedLocalMoves.delete(counted);
		for (const [row, counted] of [...uncountedLocalRows]) if (counted.epoch < epoch) uncountedLocalRows.delete(row);
	};
	const noteCreatorReachedOwnRow = (row: string): void => {
		const counted = uncountedLocalRows.get(row);
		if (counted === undefined) return;
		uncountedLocalRows.delete(row);
		const left = (uncountedLocalMoves.get(counted.epoch) ?? 0) - counted.moves;
		if (left > 0) uncountedLocalMoves.set(counted.epoch, left);
		else uncountedLocalMoves.delete(counted.epoch);
	};
	// The own-move view (onViewProjection; docs/realtime-latency/tracks/47-own-move-overlay): this
	// author's own accepted moves not yet settled, and the moves its application keeps. Memory only;
	// it feeds nothing but the view input. Members of the v1 settlement profile hold accepted moves
	// (the creator's own moves are admitted with its rows); every session with the view holds kept moves.
	const ownMoveSignedAgain = (operation: Readonly<Record<string, unknown>>): boolean => {
		const action = Reflect.get(operation, "action");
		const policy = typeof action === "string" ? input.application.displacementPolicies[action] : undefined;
		return policy !== undefined && policy !== "expire";
	};
	// The ledger's sequence of an own row. The rows of a room this one was moved from (settlementEntrySourceRoom)
	// share ordinals with this room's: they get a range of their own below it, so they are older too.
	const ownMoveRooms: string[] = [];
	const ownMoveSequence = (room: string | undefined, sequence: number): number => {
		if (room === undefined) return sequence;
		if (!ownMoveRooms.includes(room)) ownMoveRooms.push(room);
		return sequence - (ownMoveRooms.indexOf(room) + 1) * 2 ** 40;
	};
	const ownMoves: OwnMoveLedger | undefined =
		(input.onViewProjection === undefined && input.presentation === undefined) || input.receiveOnly === true
			? undefined
			: createOwnMoveLedger({
					author: input.author,
					// A safety net: the room refuses new moves past the undelivered-move bound itself.
					limit: V3_ROOM_LOCAL_BACKLOG_LIMIT * 4,
					signedAgain: ownMoveSignedAgain,
					identityOf: (operation) => {
						const action = Reflect.get(operation, "action");
						if (typeof action !== "string" || input.application.displacementPolicies[action] !== "rebase")
							return undefined;
						return `${action}\u0000${input.application.displacedOperationIdentity(operation)}`;
					},
				});
	const ownMovesAccepted = ownMoves !== undefined && input.author !== roomCreatorAuthor && settlementProfile === "v1";
	// The own rows being issued that carry an older move: the drain's replacements (one, or a batched
	// chunk's rows in order) and a given-back move's reissue. The own-move ledger is told as the row
	// commits, before the view is published, so in one step the row shows the move and the overlay stops.
	// Armed before the issue: the live plane commits the rows (admitted sink) before the issue returns.
	// Local issues are serialized by the plane, so an own row committed meanwhile with exactly an armed row's
	// operations is that row; each is armed once and taken once, in order.
	type OwnRowCarrier = Readonly<{ operations: Uint8Array }> &
		(
			| Readonly<{ sourceSequence: number; replacedIndexes: readonly number[]; fromIntent: number }>
			| Readonly<{ handBack: OwnMoveHandBack }>
		);
	let issuingOwnRows: readonly OwnRowCarrier[] = Object.freeze([]);
	const issueCarrying = async <Issued>(
		carriers: readonly OwnRowCarrier[],
		issue: () => Promise<Issued>
	): Promise<Issued> => {
		issuingOwnRows = Object.freeze([...issuingOwnRows, ...carriers]);
		try {
			return await issue();
		} finally {
			issuingOwnRows = Object.freeze(issuingOwnRows.filter((row) => !carriers.includes(row)));
		}
	};
	const noteOwnRowCommitted = (vertex: V3RoomAcceptedVertex): readonly OwnMoveExit[] => {
		const row = ownMovesAccepted ? ownRowOf(vertex) : undefined;
		if (row === undefined || ownMoves === undefined) return [];
		if (issuingOwnRows.length !== 0) {
			const bytes = encodeCanonical(row.operations.map(({ operation }) => operation));
			const position = issuingOwnRows.findIndex((armed) => sameBytes(bytes, armed.operations));
			const armed = issuingOwnRows[position];
			if (armed !== undefined) {
				issuingOwnRows = Object.freeze(issuingOwnRows.filter((_, index) => index !== position));
				if ("handBack" in armed) return ownMoves.accepted(row, [armed.handBack]);
				ownMoves.carried(armed.sourceSequence, armed.replacedIndexes, armed.fromIntent, row);
			}
		}
		// A row the ledger knows (a carried one) is left as it is.
		const exits = ownMoves.accepted(row);
		if (creatorReachedOwnSequences.has(row.sequence)) ownMoves.reached(row.sequence);
		return exits;
	};
	const markCreatorReached = (creatorRow: V3RoomAcceptedVertex): void => {
		const pending = [hex(creatorRow.digest)];
		for (let identity = pending.pop(); identity !== undefined; identity = pending.pop()) {
			if (creatorReachedRows.has(identity)) continue;
			const reached = acceptedVertices.get(identity);
			if (reached === undefined) continue;
			creatorReachedRows.add(identity);
			if (reached.author === input.author) {
				creatorReachedOwnSequences.add(reached.authorSequence);
				noteCreatorReachedOwnRow(identity);
				if (ownMovesAccepted) ownMoves?.reached(reached.authorSequence);
			}
			pending.push(...reached.dependencies);
		}
	};
	// Creator restore currency, member side: the highest creator-authored vertex this replica received
	// in this session (exact envelope, its creator signature verified), for a reopened creator's check.
	let heldCreatorVertex: Readonly<{ preimage: Uint8Array; signature: Uint8Array; sequence: number }> | undefined;
	let heldCreatorAnchor:
		| Readonly<{
				authority: V3RoomSuccessorAuthority;
				anchor: Readonly<{ preimage: Uint8Array; signature: Uint8Array }> | undefined;
		  }>
		| undefined;
	const creatorAuthorBytes = new TextEncoder().encode(roomCreatorAuthor);
	const creatorAuthorKey = /^[0-9a-f]{64}$/u.test(roomCreatorAuthor) ? bytes(roomCreatorAuthor) : undefined;
	const observeCreatorVertex = (message: Message): void => {
		if (input.author === roomCreatorAuthor || creatorAuthorKey === undefined) return;
		if (message.type !== MessageType.MESSAGE_TYPE_V3_ENVELOPE || !(message.data instanceof Uint8Array)) return;
		// Cheap filter first: only an envelope that carries the creator's author text is decoded.
		if (!containsBytes(message.data, creatorAuthorBytes)) return;
		try {
			const envelope = V3Envelope.decode(message.data);
			const preimage = decodeCanonical(envelope.canonicalPreimage, CREATOR_EVIDENCE_DECODE_LIMITS) as Record<
				string,
				unknown
			>;
			const sequence = preimage.authorSequence;
			if (
				preimage.author !== roomCreatorAuthor ||
				preimage.objectId !== input.objectId ||
				!Number.isSafeInteger(sequence)
			)
				return;
			if (heldCreatorVertex !== undefined && (sequence as number) <= heldCreatorVertex.sequence) return;
			const candidate = Object.freeze({
				preimage: new Uint8Array(envelope.canonicalPreimage),
				signature: new Uint8Array(envelope.signature),
				sequence: sequence as number,
			});
			void verifyCreatorSignature(
				creatorAuthorKey,
				digestReceivedVertexPreimage(candidate.preimage),
				candidate.signature
			).then((verified) => {
				if (verified && (heldCreatorVertex === undefined || candidate.sequence > heldCreatorVertex.sequence))
					heldCreatorVertex = candidate;
			});
		} catch {
			// Not a creator vertex this replica can attest: nothing is kept.
		}
	};
	const currentMigrationRecordAuthority = (): MigrationRecordAuthority | undefined =>
		input.application.migration === undefined
			? undefined
			: Object.freeze({
					...upgradeAuthority,
					aclDigest:
						successorProjectionAuthority?.aclDigest ??
						digest("ts-drp/latched-acl/v3", material.exactCanonicalLatchedAclBytes),
					epoch: successorProjectionAuthority?.epoch ?? 0,
					anchorDigest: successorProjectionAuthority?.anchorDigest ?? roomDescriptor.anchorDigest,
					blueprintDigest: roomDescriptor.blueprintDigest,
					creatorAuthor: roomCreatorAuthor,
					objectId: input.objectId,
				});
	const currentMigrationActivationAuthority = (): MigrationActivationAuthority | undefined => {
		const current = currentMigrationRecordAuthority();
		return current === undefined || migrationActivationAuthority === undefined
			? undefined
			: Object.freeze({
					...current,
					signerSetDigest: migrationActivationAuthority.signerSetDigest,
				});
	};
	let lastValidatedProjectionOrder: ValidatedProjectionOrder | undefined;
	const orderedProjectionVertices = (
		selected: ReadonlyMap<string, V3RoomAcceptedVertex>,
		recoveryOrder?: V3ApplicationProjectionOrder
	): readonly V3RoomAcceptedVertex[] => {
		const activeOrder =
			recoveryOrder === undefined && activeHandle !== undefined
				? readV3ApplicationProjectionOrder({ plane: activeHandle })
				: undefined;
		if (activeOrder !== undefined && !activeOrder.ok) {
			throw new TypeError(`v3 room application projection order is unavailable: ${activeOrder.kind}`);
		}
		const order =
			recoveryOrder ??
			(activeOrder?.ok === true ? activeOrder.order : recovered?.descriptor.applicationProjectionOrder);
		const expectedEpoch = successorProjectionAuthority?.epoch ?? 0;
		const expectedAnchor = successorProjectionAuthority?.anchorDigest ?? roomDescriptor.anchorDigest;
		if (
			order === undefined ||
			exactRecord(order, ["objectId", "epoch", "anchorDigest", "digests", "controlDigests"]) === undefined ||
			order.objectId !== input.objectId ||
			order.epoch !== expectedEpoch ||
			order.anchorDigest !== expectedAnchor ||
			!Array.isArray(order.digests) ||
			!Array.isArray(order.controlDigests)
		) {
			throw new TypeError("v3 room application projection order scope differs");
		}
		// The validated rank and control tables are a pure function of the order's digest lists and the
		// expected anchor: a frozen order whose lists hold exactly the strings last validated (same
		// anchor) reuses that validation; any other order is validated in full.
		const frozenOrder =
			Object.isFrozen(order) && Object.isFrozen(order.digests) && Object.isFrozen(order.controlDigests);
		const validated = lastValidatedProjectionOrder;
		let ranks: Map<string, number>;
		let controls: Set<string>;
		if (
			frozenOrder &&
			validated !== undefined &&
			validated.anchor === expectedAnchor &&
			sameDigestList(order.digests, validated.digests) &&
			sameDigestList(order.controlDigests, validated.controlDigests)
		)
			({ ranks, controls } = validated);
		else {
			noteRoomOrderWork("validated", order.digests.length + order.controlDigests.length);
			({ ranks, controls } = validateProjectionOrder(order, expectedAnchor));
			if (frozenOrder)
				lastValidatedProjectionOrder = {
					anchor: expectedAnchor,
					digests: order.digests as readonly string[],
					controlDigests: order.controlDigests as readonly string[],
					ranks,
					controls,
				};
		}
		for (const [digest, vertex] of selected) {
			if (
				(!ranks.has(digest) && !controls.has(digest)) ||
				vertex.objectId !== input.objectId ||
				vertex.epoch !== expectedEpoch
			) {
				throw new TypeError("v3 room application projection order omits an accepted vertex");
			}
		}
		noteRoomOrderWork("ordered", selected.size);
		// One hex identity per vertex (not one per comparison).
		return [...selected.values()]
			.map((vertex) => ({ identity: hex(vertex.digest), vertex }))
			.filter(({ identity }) => !controls.has(identity))
			.sort((left, right) => (ranks.get(left.identity) as number) - (ranks.get(right.identity) as number))
			.map(({ vertex }) => vertex);
	};
	const expand = (vertex: V3RoomAcceptedVertex): readonly V3RoomAcceptedOperation[] | undefined => {
		const identity = hex(vertex.digest);
		const cached = acceptedOperationRows.get(identity);
		if (cached !== undefined) return cached === null ? undefined : cached;
		const expanded = acceptedOperationsForVertex(input.application, vertex, currentMigrationRecordAuthority());
		acceptedOperationRows.set(identity, expanded ?? null);
		return expanded;
	};
	/**
	 * P1: the staged projection as one fold step from the committed one, or undefined for the full projection.
	 * It folds only when the application declares the step, the stage adds something, the room still holds the
	 * carried projection over the same authenticated base, and the carried rows are exactly a prefix of the
	 * candidate's rows (every new row sorts after every folded one). A late row, a removed or replaced row, an epoch
	 * change and a throwing step all return undefined: the caller projects in full, and its contained re-projection
	 * keeps deciding which operation is dropped. Debug (TS_DRP_DEBUG_PROJECTION_FOLD=1): the full projection is also
	 * computed, and a different state, or a refusal on one side only, throws (not a TypeError, so nothing is dropped).
	 * @param candidate - The staged accepted vertices.
	 * @param additions - How many vertices the stage adds.
	 * @param base - The authenticated base the stage projects over.
	 * @param recoveryOrder - The stage's recovery order, if any.
	 * @param project - The stage's full projection (the debug cross-check).
	 * @returns The folded projection and the rows it covers, or undefined.
	 */
	const foldStaged = (
		candidate: ReadonlyMap<string, V3RoomAcceptedVertex>,
		additions: number,
		base: V3RoomAuthenticatedProjectionBase | undefined,
		recoveryOrder: V3ApplicationProjectionOrder | undefined,
		project: (selected: ReadonlyMap<string, V3RoomAcceptedVertex>) => Projection
	): Readonly<{ projection: Projection; rows: readonly V3RoomAcceptedOperation[] }> | undefined => {
		const carry = projectionCarry;
		if (
			foldAcceptedOperations === undefined ||
			additions === 0 ||
			carry === undefined ||
			carry.projection !== projection ||
			carry.base !== base
		)
			return undefined;
		let rows: readonly V3RoomAcceptedOperation[];
		let folded: Projection | undefined;
		try {
			rows = Object.freeze(
				orderedProjectionVertices(candidate, recoveryOrder).flatMap((vertex) => expand(vertex) ?? [])
			);
			noteRoomOrderWork("expanded", rows.length);
			if (rows.length < carry.rowCount) return undefined;
			noteRoomOrderWork("compared", carry.rowCount);
			for (let index = 0; index < carry.rowCount; index++) if (rows[index] !== carry.log.rows[index]) return undefined;
			const operations = Object.freeze(rows.slice(carry.rowCount));
			try {
				folded =
					operations.length === 0
						? carry.projection
						: (Reflect.apply(foldAcceptedOperations, input.application, [
								Object.freeze({ projection: carry.projection, operations }),
							]) as Projection);
			} catch {
				// A refused step: the full projection decides (below, and in the caller).
				folded = undefined;
			}
		} catch {
			return undefined;
		}
		if (projectionFoldDebug()) crossCheckFold(folded, () => project(candidate));
		return folded === undefined ? undefined : Object.freeze({ projection: folded, rows });
	};
	/**
	 * P1 debug cross-check: the full projection is also computed, and a different state, or a refusal on one side
	 * only, throws (not a TypeError, so nothing is dropped and the move is refused).
	 * @param folded - The fold step's projection, or undefined when it refused.
	 * @param full - Computes the full projection.
	 */
	const crossCheckFold = (folded: Projection | undefined, full: () => Projection): void => {
		const migration = input.application.migration;
		let projected: Projection | undefined;
		try {
			projected = full();
		} catch {
			projected = undefined;
		}
		if (
			(projected === undefined) !== (folded === undefined) ||
			(projected !== undefined &&
				folded !== undefined &&
				(migration === undefined ||
					!sameBytes(migration.canonicalStateBytes(folded), migration.canonicalStateBytes(projected))))
		)
			throw new Error("v3 room projection fold diverged from the full projection");
	};
	/**
	 * P3 (row 184): the new vertices of a stage as the carried ordering's tail, or undefined for the full ordering.
	 * It reads only what the plane's order changed since the lineage cursor the room validated: the inserted digests
	 * (validated as the full validation would: lowercase 256-bit hex, not the anchor, not a control, not already in
	 * the order) and the ranks of the new vertices. It answers the tail only when the plane's order is the same
	 * lineage (old digests kept their relative order), the carried log is the committed accepted set, and every new
	 * vertex is ranked after the carried last vertex; the tail is the new vertices in rank order. Anything else (a
	 * vertex ranked before the carried last one, a re-derived order, an epoch change, a reopen, a recovery order, an
	 * unranked vertex) answers undefined, and the caller orders in full and reseeds the carry.
	 * @param vertices - The stage's vertices.
	 * @returns The carried log and the tail, or undefined.
	 */
	const orderTail = (
		vertices: readonly V3RoomAcceptedVertex[]
	): Readonly<{ log: OrderLog; ranked: readonly StageAddition[] }> | undefined => {
		const log = orderLog,
			lineage = orderLineage,
			handle = activeHandle;
		if (log === undefined || lineage === undefined || handle === undefined || lineage.handle !== handle)
			return undefined;
		const expectedEpoch = successorProjectionAuthority?.epoch ?? 0;
		const expectedAnchor = successorProjectionAuthority?.anchorDigest ?? roomDescriptor.anchorDigest;
		if (
			lineage.epoch !== expectedEpoch ||
			lineage.anchor !== expectedAnchor ||
			log.vertices.length !== acceptedVertices.size
		)
			return undefined;
		const read = readV3ApplicationProjectionOrderTail({ plane: handle, since: lineage.cursor });
		if (
			!read.ok ||
			!read.continued ||
			read.objectId !== input.objectId ||
			read.epoch !== expectedEpoch ||
			read.anchorDigest !== expectedAnchor
		)
			return undefined;
		noteRoomOrderWork("validated", read.inserted.length);
		for (const digest of read.inserted) {
			if (
				typeof digest !== "string" ||
				!LOWER_HEX_256.test(digest) ||
				digest === expectedAnchor ||
				lineage.controls.has(digest) ||
				lineage.known.has(digest)
			) {
				orderLineage = undefined;
				return undefined;
			}
			lineage.known.add(digest);
		}
		lineage.cursor = read.cursor;
		const last = log.identities.at(-1);
		const lastRank = last === undefined ? -1 : read.rank(last);
		if (lastRank === undefined) return undefined;
		const fresh = new Map<string, V3RoomAcceptedVertex>();
		for (const vertex of vertices) {
			const identity = hex(vertex.digest);
			if (!acceptedVertices.has(identity)) fresh.set(identity, vertex);
		}
		const ranked: { identity: string; vertex: V3RoomAcceptedVertex; rank: number }[] = [];
		for (const [identity, vertex] of fresh) {
			if (vertex.objectId !== input.objectId || vertex.epoch !== expectedEpoch) return undefined;
			if (lineage.controls.has(identity)) continue;
			const rank = read.rank(identity);
			if (rank === undefined || (rank <= lastRank && !roomOrderTailFaults.tailOnly)) return undefined;
			ranked.push({ identity, vertex, rank });
		}
		ranked.sort((left, right) => left.rank - right.rank);
		noteRoomOrderWork("tail", ranked.length);
		return Object.freeze({
			log,
			ranked: Object.freeze(ranked.map(({ identity, vertex }) => Object.freeze({ identity, vertex }))),
		});
	};
	/**
	 * P3 debug cross-check (TS_DRP_DEBUG_PROJECTION_FOLD=1): the stage is also ordered in full; a different vertex
	 * order or different rows than the carried log plus its tail throws (not a TypeError: the move is refused).
	 * @param vertices - The stage's vertices.
	 * @param tail - The carried log and the tail the stage took.
	 */
	const crossCheckOrderTail = (
		vertices: readonly V3RoomAcceptedVertex[],
		tail: Readonly<{ log: OrderLog; ranked: readonly StageAddition[] }>
	): void => {
		noteRoomOrderWork("crossChecked", 1);
		const selected = new Map(acceptedVertices);
		for (const vertex of vertices) selected.set(hex(vertex.digest), vertex);
		const full = orderedProjectionVertices(selected);
		const expected = [...tail.log.identities, ...tail.ranked.map(({ identity }) => identity)];
		const fullRows = full.flatMap((vertex) => expand(vertex) ?? []);
		const expectedRows = [...tail.log.rows, ...tail.ranked.flatMap(({ vertex }) => expand(vertex) ?? [])];
		if (
			full.length !== expected.length ||
			full.some((vertex, index) => hex(vertex.digest) !== expected[index]) ||
			fullRows.length !== expectedRows.length ||
			fullRows.some((row, index) => row !== expectedRows[index])
		) {
			noteRoomOrderWork("diverged", 1);
			throw new Error("v3 room order tail diverged from the full ordering");
		}
	};
	/**
	 * P3: the lineage the room validated with its last full ordering of the active plane, or undefined. Called
	 * synchronously right after that ordering, so the plane's order is the one validated.
	 * @param cursor - The plane's tail read taken just before the full ordering.
	 * @returns The lineage to carry, or undefined.
	 */
	const validatedOrderLineage = (
		cursor: ReturnType<typeof readV3ApplicationProjectionOrderTail> | undefined
	): OrderLineage | undefined => {
		const validated = lastValidatedProjectionOrder,
			handle = activeHandle;
		const expectedEpoch = successorProjectionAuthority?.epoch ?? 0;
		const expectedAnchor = successorProjectionAuthority?.anchorDigest ?? roomDescriptor.anchorDigest;
		if (
			cursor === undefined ||
			!cursor.ok ||
			handle === undefined ||
			validated === undefined ||
			validated.anchor !== expectedAnchor ||
			cursor.anchorDigest !== expectedAnchor ||
			cursor.epoch !== expectedEpoch ||
			cursor.objectId !== input.objectId ||
			validated.digests.length !== cursor.size ||
			(cursor.size > 0 &&
				(cursor.rank(validated.digests[0] as string) !== 0 ||
					cursor.rank(validated.digests[cursor.size - 1] as string) !== cursor.size - 1))
		)
			return undefined;
		return {
			handle,
			epoch: expectedEpoch,
			anchor: expectedAnchor,
			cursor: cursor.cursor,
			known: new Set(validated.digests),
			controls: validated.controls,
		};
	};
	type StagedOrder =
		| Readonly<{ kind: "tail"; log: OrderLog; from: number }>
		| Readonly<{
				kind: "full";
				ordered: readonly V3RoomAcceptedVertex[];
				lineage: OrderLineage | undefined;
		  }>;
	const stage = (
		vertices: readonly V3RoomAcceptedVertex[],
		recoveryOrder?: V3ApplicationProjectionOrder
	): Readonly<{
		readonly additions: readonly StageAddition[];
		readonly projection: Projection;
		/** The base it was projected over, and how the committed ordering is carried (P1/P3). */
		readonly base: V3RoomAuthenticatedProjectionBase | undefined;
		readonly order: StagedOrder;
	}> => {
		const base = authenticatedProjectionBase;
		const project = (selected: ReadonlyMap<string, V3RoomAcceptedVertex>): Projection => {
			const currentEpochOperations = Object.freeze(
				orderedProjectionVertices(selected, recoveryOrder).flatMap((vertex) => expand(vertex) ?? [])
			);
			const baseBytes =
				authenticatedProjectionBase === undefined
					? undefined
					: new INTRINSIC_UINT8_ARRAY(authenticatedProjectionBase.exactCanonicalApplicationStateBytes);
			const authenticatedBase =
				authenticatedProjectionBase === undefined || baseBytes === undefined
					? undefined
					: Object.freeze({
							blueprintDigest: authenticatedProjectionBase.blueprintDigest,
							epoch: authenticatedProjectionBase.epoch,
							exactCanonicalApplicationStateBytes: baseBytes,
							objectId: authenticatedProjectionBase.objectId,
							stateDigest: authenticatedProjectionBase.stateDigest,
						});
			const projected = input.application.projectAcceptedOperations(
				Object.freeze({ authenticatedBase, currentEpochOperations })
			);
			if (
				authenticatedProjectionBase !== undefined &&
				(baseBytes === undefined ||
					!sameBytes(baseBytes, authenticatedProjectionBase.exactCanonicalApplicationStateBytes))
			) {
				throw new TypeError("v3 room authenticated projection base was mutated");
			}
			return projected;
		};
		// The full projection of the candidate; on a refusal, the contained re-projection keeps the additions it
		// can and drops (marks refused) the rest.
		const projectContained = (
			candidate: Map<string, V3RoomAcceptedVertex>,
			additions: readonly StageAddition[]
		): Readonly<{ additions: readonly StageAddition[]; projection: Projection }> => {
			try {
				return Object.freeze({ additions: Object.freeze([...additions]), projection: project(candidate) });
			} catch {
				const contained = new Map(acceptedVertices);
				const acceptedAdditions: Readonly<{
					readonly identity: string;
					readonly vertex: V3RoomAcceptedVertex;
				}>[] = [];
				let containedProjection: Projection | undefined;
				for (const addition of additions) {
					contained.set(addition.identity, addition.vertex);
					try {
						containedProjection = project(contained);
						acceptedAdditions.push(addition);
					} catch (error) {
						const action = Reflect.get(addition.vertex.operation, "action");
						if (
							Object.getPrototypeOf(error) !== TypeError.prototype ||
							(action !== "applicationBatch" &&
								action !== "migrationRecord" &&
								(typeof action !== "string" || !input.application.batchableOperationActions.includes(action)))
						) {
							throw error;
						}
						contained.delete(addition.identity);
						acceptedOperationRows.set(addition.identity, null);
					}
				}
				return Object.freeze({
					additions: Object.freeze(acceptedAdditions),
					projection: containedProjection ?? project(contained),
				});
			}
		};
		const tail = recoveryOrder === undefined ? orderTail(vertices) : undefined;
		if (tail !== undefined) {
			if (projectionFoldDebug()) crossCheckOrderTail(vertices, tail);
			const additions: StageAddition[] = [];
			const tailRows: V3RoomAcceptedOperation[] = [];
			for (const addition of tail.ranked) {
				const expanded = expand(addition.vertex);
				if (expanded === undefined) continue;
				additions.push(addition);
				for (const row of expanded) tailRows.push(row);
			}
			noteRoomOrderWork("expanded", tailRows.length);
			// A stage that adds nothing keeps the full path below (as before).
			if (additions.length !== 0) {
				const order: StagedOrder = Object.freeze({ kind: "tail", log: tail.log, from: tail.log.vertices.length });
				const candidate = (): Map<string, V3RoomAcceptedVertex> => {
					noteRoomOrderWork("copied", acceptedVertices.size);
					const selected = new Map(acceptedVertices);
					for (const { identity, vertex } of additions) selected.set(identity, vertex);
					return selected;
				};
				const carry = projectionCarry;
				if (
					foldAcceptedOperations !== undefined &&
					carry !== undefined &&
					carry.projection === projection &&
					carry.base === base &&
					carry.log === tail.log &&
					carry.rowCount === tail.log.rows.length
				) {
					let folded: Projection | undefined;
					try {
						folded = Reflect.apply(foldAcceptedOperations, input.application, [
							Object.freeze({ projection: carry.projection, operations: Object.freeze(tailRows) }),
						]) as Projection;
					} catch {
						// A refused step: the full projection decides (below).
						folded = undefined;
					}
					if (projectionFoldDebug()) crossCheckFold(folded, () => project(candidate()));
					if (folded !== undefined)
						return Object.freeze({ additions: Object.freeze(additions), projection: folded, base, order });
				}
				return Object.freeze({ ...projectContained(candidate(), additions), base, order });
			}
		} else if (recoveryOrder === undefined && orderLog !== undefined) noteRoomOrderWork("rebuilt", 1);
		noteRoomOrderWork("copied", 2 * acceptedVertices.size);
		const candidate = new Map(acceptedVertices);
		const additions: StageAddition[] = [];
		const selected = new Map(acceptedVertices);
		for (const vertex of vertices) selected.set(hex(vertex.digest), vertex);
		// The plane's cursor, read just before the full ordering reads (and validates) the same order.
		const cursor =
			recoveryOrder === undefined && activeHandle !== undefined
				? readV3ApplicationProjectionOrderTail({ plane: activeHandle, since: undefined })
				: undefined;
		const ordered = orderedProjectionVertices(selected, recoveryOrder);
		const lineage = recoveryOrder === undefined ? validatedOrderLineage(cursor) : undefined;
		for (const vertex of ordered) {
			const identity = hex(vertex.digest);
			if (candidate.has(identity)) continue;
			const expanded = expand(vertex);
			if (expanded === undefined) continue;
			candidate.set(identity, vertex);
			additions.push(Object.freeze({ identity, vertex }));
		}
		const order: StagedOrder = Object.freeze({ kind: "full", ordered, lineage });
		const folded = foldStaged(candidate, additions.length, base, recoveryOrder, project);
		if (folded !== undefined)
			return Object.freeze({ additions: Object.freeze(additions), projection: folded.projection, base, order });
		return Object.freeze({ ...projectContained(candidate, additions), base, order });
	};
	/**
	 * P1/P3: carries what a stage committed. A carried tail appends to the log it extended (when the log is still
	 * the committed one); a full ordering reseeds the log from its committed vertices and carries its lineage.
	 * @param staged - The committed stage.
	 * @param committed - The projection it committed.
	 */
	const carryCommitted = (staged: ReturnType<typeof stage>, committed: Projection): void => {
		const order = staged.order;
		if (order.kind === "tail") {
			const log = order.log;
			if (orderLog === log && log.vertices.length === order.from)
				for (const { identity, vertex } of staged.additions) {
					log.vertices.push(vertex);
					log.identities.push(identity);
					for (const row of expand(vertex) ?? []) log.rows.push(row);
				}
			else {
				orderLog = undefined;
				orderLineage = undefined;
			}
		} else {
			const log: OrderLog = Object.freeze({ vertices: [], identities: [], rows: [] });
			for (const vertex of order.ordered) {
				const identity = hex(vertex.digest);
				const accepted = acceptedVertices.get(identity);
				if (accepted === undefined) continue;
				log.vertices.push(accepted);
				log.identities.push(identity);
				for (const row of expand(accepted) ?? []) log.rows.push(row);
			}
			noteRoomOrderWork("expanded", log.rows.length);
			orderLog = log;
			orderLineage = order.lineage;
		}
		projectionCarry =
			orderLog === undefined
				? undefined
				: Object.freeze({ projection: committed, log: orderLog, rowCount: orderLog.rows.length, base: staged.base });
	};
	const installSuccessorProjectionBase = (plane: RoomPlaneHandle, authority: V3RoomSuccessorAuthority): void => {
		const projectionBaseResult = bindV3BlueprintLivePlane({ plane, purpose: "projection-base" });
		if (!projectionBaseResult.ok) {
			throw new TypeError(`v3 room successor projection base failed: ${projectionBaseResult.kind}`);
		}
		if (exactRecord(projectionBaseResult, PROJECTION_BASE_RESULT_KEYS) === undefined) {
			throw new TypeError("v3 room successor projection base differs");
		}
		const exactCanonicalApplicationStateBytes = normalizeApplicationStateBytes(
			projectionBaseResult.exactCanonicalApplicationStateBytes,
			"migration",
			successorStateMaxBytes
		);
		if (
			projectionBaseResult.objectId !== input.objectId ||
			projectionBaseResult.epoch !== authority.epoch ||
			projectionBaseResult.blueprintDigest !== roomDescriptor.blueprintDigest ||
			projectionBaseResult.stateDigest !== digest("ts-drp/state/v3", exactCanonicalApplicationStateBytes)
		) {
			throw new TypeError("v3 room successor projection base differs");
		}
		const base = Object.freeze({
			blueprintDigest: projectionBaseResult.blueprintDigest,
			epoch: projectionBaseResult.epoch,
			exactCanonicalApplicationStateBytes,
			objectId: projectionBaseResult.objectId,
			stateDigest: projectionBaseResult.stateDigest,
		});
		const baseProjection = input.application.projectAcceptedOperations(
			Object.freeze({ authenticatedBase: base, currentEpochOperations: Object.freeze([]) })
		);
		const canonicalStateBytes = input.application.migration?.canonicalStateBytes;
		if (typeof canonicalStateBytes !== "function") {
			throw new TypeError("v3 room successor projection state is unavailable");
		}
		const projectedStateBytes = normalizeApplicationStateBytes(
			Reflect.apply(canonicalStateBytes, input.application.migration, [baseProjection]) as Uint8Array,
			"migration",
			successorStateMaxBytes
		);
		if (!sameBytes(projectedStateBytes, exactCanonicalApplicationStateBytes)) {
			throw new TypeError("v3 room successor projection state differs");
		}
		authenticatedProjectionBase = base;
		// The own moves of the closed epochs: admitted (settled) at or below this author's frontier,
		// displaced above it. The view waits for the successor projection (commitSuccessorProjection).
		if (ownMovesAccepted) ownMoves?.installed(authority.epoch, ownSettlementFrontiers.get(authority.epoch));
		viewSuspended = true;
		acceptedVertices.clear();
		creatorReachedRows.clear();
		creatorReachedOwnSequences.clear();
		acceptedOperationRows.clear();
		projectionCarry = undefined;
		orderLog = undefined;
		orderLineage = undefined;
		presentationHook((overlay) => overlay.epochChanged(authority.epoch));
	};
	// The own-move view (onViewProjection): the authoritative projection with the own-move ledger's overlay
	// rows folded after it. Recomputed when either changes, and it costs the overlay's rows only: with the
	// application's fold step the epoch's rows are not read again.
	let viewSuspended = false;
	let ownView:
		| Readonly<{
				authoritative: Projection;
				overlay: OwnMoveOverlayView;
				/** The overlay rows the projector took. */
				rows: readonly OwnMoveViewRow[];
				pending: readonly V3RoomOwnPendingMove[];
				view: Projection;
		  }>
		| undefined;
	const NO_OWN_OVERLAY: OwnMoveOverlayView = Object.freeze({ rows: Object.freeze([]), states: Object.freeze([]) });
	const NO_OWN_PENDING: readonly V3RoomOwnPendingMove[] = Object.freeze([]);
	const refusedOwnRows = new WeakSet<object>();
	// Display rows of the committed projection, derived only when it or its authenticated base changes.
	let displayRows: readonly V3RoomAcceptedOperation[] = Object.freeze([]);
	let displayRowsKey: readonly [Projection, V3RoomAuthenticatedProjectionBase | undefined] | undefined;
	const authoritativeRows = (): readonly V3RoomAcceptedOperation[] => {
		if (displayRowsKey?.[0] !== projection || displayRowsKey[1] !== authenticatedProjectionBase) {
			displayRows = Object.freeze(
				orderedProjectionVertices(acceptedVertices).flatMap((vertex) => expand(vertex) ?? [])
			);
			displayRowsKey = [projection, authenticatedProjectionBase];
		}
		return displayRows;
	};
	const reportDiagnostic = (event: V3RoomDiagnosticEvent): void => {
		try {
			input.onDiagnostic?.(event);
		} catch {
			// Observation only: a throwing hook is ignored.
		}
	};
	const reportOwnMoveExits = (exits: readonly OwnMoveExit[]): void => {
		for (const exit of exits)
			reportDiagnostic(
				Object.freeze({
					kind: "own-move-left-view" as const,
					reason: exit.reason,
					...(exit.cause === undefined ? {} : { cause: exit.cause as V3RoomHandBackDeclineReason | "absent" }),
					operation: exit.operation,
					origin: exit.origin,
				})
			);
	};
	const projectViewRows = (rows: readonly V3RoomAcceptedOperation[]): Projection => {
		const base = authenticatedProjectionBase;
		const baseBytes =
			base === undefined ? undefined : new INTRINSIC_UINT8_ARRAY(base.exactCanonicalApplicationStateBytes);
		return input.application.projectAcceptedOperations(
			Object.freeze({
				authenticatedBase:
					base === undefined || baseBytes === undefined
						? undefined
						: Object.freeze({
								blueprintDigest: base.blueprintDigest,
								epoch: base.epoch,
								exactCanonicalApplicationStateBytes: baseBytes,
								objectId: base.objectId,
								stateDigest: base.stateDigest,
							}),
				currentEpochOperations: rows,
			})
		);
	};
	/**
	 * Folds overlay rows after the authoritative rows.
	 * @param authoritative - The committed projection.
	 * @param rows - The overlay rows, in order.
	 * @returns The projection of both.
	 */
	const foldOverlayRows = (authoritative: Projection, rows: readonly OwnMoveViewRow[]): Projection =>
		foldAcceptedOperations === undefined
			? projectViewRows(Object.freeze([...authoritativeRows(), ...rows]))
			: (Reflect.apply(foldAcceptedOperations, input.application, [
					Object.freeze({ projection: authoritative, operations: rows }),
				]) as Projection);
	const reportRefusedOwnRow = (row: OwnMoveViewRow, error: unknown): void => {
		if (refusedOwnRows.has(row)) return;
		refusedOwnRows.add(row);
		reportDiagnostic(
			Object.freeze({
				kind: "view-projection-refused" as const,
				operation: row.operation,
				reason: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
			})
		);
	};
	/**
	 * Recomputes the own-move view and hands it to `onViewProjection` when it changed.
	 * @param projected - `onProjection` was just called: the view follows it, changed or not.
	 * @returns Whether it changed.
	 */
	const publishView = (projected = false): boolean => {
		// The view follows the authoritative projection (commit emits it with no terminal check, also at
		// open before the session's terminal state exists), so it has none either.
		if (viewSuspended || (input.onViewProjection === undefined && ownMoves === undefined)) return false;
		const authoritative = projection;
		if (authoritative === undefined) return false;
		const ownOverlay = ownMoves?.overlay() ?? NO_OWN_OVERLAY;
		if (ownView !== undefined && ownView.authoritative === authoritative && ownView.overlay === ownOverlay) {
			if (projected) input.onViewProjection?.(ownView.view, ownView.pending);
			return false;
		}
		let view = authoritative;
		let rows = ownOverlay.rows;
		// Reported once the view is out: the application may change its moves from the report.
		const refused: (readonly [OwnMoveViewRow, unknown])[] = [];
		if (rows.length > 0) {
			try {
				view = foldOverlayRows(authoritative, rows);
			} catch {
				// Contained, as the durable fold is: each move the projector takes stays, the others are left out.
				const taken: OwnMoveViewRow[] = [];
				view = authoritative;
				for (const row of rows) {
					try {
						view =
							foldAcceptedOperations === undefined
								? foldOverlayRows(authoritative, Object.freeze([...taken, row]))
								: foldOverlayRows(view, Object.freeze([row]));
						taken.push(row);
					} catch (error) {
						refused.push([row, error]);
					}
				}
				rows = Object.freeze(taken);
			}
		}
		const pending =
			rows.length === 0
				? NO_OWN_PENDING
				: Object.freeze(
						rows.map((row) =>
							Object.freeze({
								operation: row.operation,
								state: ownOverlay.states[ownOverlay.rows.indexOf(row)] as OwnMoveOverlayState,
							})
						)
					);
		ownView = Object.freeze({ authoritative, overlay: ownOverlay, rows, pending, view });
		input.onViewProjection?.(view, pending);
		for (const [row, error] of refused) reportRefusedOwnRow(row, error);
		return true;
	};
	/** After a change of the own moves alone: the view, then presentation's pending entries over it. */
	const refreshView = (): void => {
		if (publishView()) presentationHook((overlay) => overlay.durableChanged());
	};
	/**
	 * One own accepted vertex as a ledger row: its author sequence, epoch and operations.
	 * @param vertex - An accepted vertex, or undefined.
	 * @returns The row, or undefined when the vertex is absent, another author's, or unexpandable.
	 */
	const ownRowOf = (vertex: V3RoomAcceptedVertex | undefined): OwnMoveRow | undefined => {
		if (vertex === undefined || vertex.author !== input.author) return undefined;
		const rows = expand(vertex);
		if (rows === undefined) return undefined;
		return Object.freeze({
			sequence: vertex.authorSequence,
			epoch: vertex.epoch,
			operations: Object.freeze(
				rows.map((row) =>
					Object.freeze({ operation: row.operation, operationIndex: row.operationIndex, logicalTime: row.logicalTime })
				)
			),
		});
	};
	const commit = async (
		vertices: readonly V3RoomAcceptedVertex[],
		recoveryOrder?: V3ApplicationProjectionOrder
	): Promise<boolean> => {
		const traceStart = activeMoveTrace === undefined ? undefined : performance.now();
		for (const vertex of vertices) {
			const expanded = expand(vertex);
			const latestChild = expanded?.at(-1)?.logicalTime ?? vertex.logicalTime;
			logicalTime = Math.max(logicalTime, vertex.logicalTime + 2, latestChild + 2);
		}
		const candidate = stage(vertices, recoveryOrder);
		presentationHook((overlay) =>
			overlay.durableRefused(
				vertices.map((vertex) => hex(vertex.digest)).filter((identity) => acceptedOperationRows.get(identity) === null)
			)
		);
		if (candidate.additions.length === 0) return false;
		if (!input.receiveOnly && input.creatorFinalitySigner === undefined && activeHandle !== undefined) {
			const planeHealing = inspectV3PlaneHealingState(activeHandle);
			const peerAdmitted = planeHealing?.admittedFrontier ?? null;
			if (
				planeHealing !== undefined &&
				peerAdmitted !== null &&
				candidate.additions.some(({ vertex }) => vertex.author === input.author && vertex.epoch === planeHealing.epoch)
			) {
				const lineage = await readRestoreCurrencyLineage(settlementScope);
				if (lineage.exhausted || !Number.isSafeInteger(lineage.next) || lineage.next <= peerAdmitted) {
					recordObservedBehindFrontier({
						admittedAuthorSequence: peerAdmitted,
						anchorDigest: planeHealing.anchorDigest,
						epoch: planeHealing.epoch,
						source: "peer-vertex",
					});
					localIssueCurrent = false;
					localIssueRefusal ??= new V3RoomNotYetCurrent(
						"behind-frontier",
						`peer-authenticated vertex admitted sequence ${peerAdmitted} of this author in epoch ${planeHealing.epoch}; local lineage is at ${lineage.next}`
					);
					refuseHeldUntilCurrent(localIssueRefusal);
				}
			}
		}
		for (const { vertex } of candidate.additions) await input.onAcceptedVertex(vertex);
		input.onProjection(candidate.projection);
		if (traceStart !== undefined && activeMoveTrace !== undefined) {
			// The rows are in the projection the application renders from: the move is visible here.
			try {
				activeMoveTrace.span({
					peer: input.author.slice(0, 8),
					moves: candidate.additions.map(({ identity }) => identity),
					name: "room.commit-visible",
					kind: "cpu",
					start: traceStart,
					end: performance.now(),
					args: { vertices: vertices.length, additions: candidate.additions.length },
				});
			} catch {
				// Measurement never affects the traced work.
			}
		}
		for (const { identity, vertex } of candidate.additions) {
			acceptedVertices.set(identity, vertex);
			logicalTime = Math.max(logicalTime, vertex.logicalTime + 2);
		}
		if (input.author !== roomCreatorAuthor)
			for (const { vertex } of candidate.additions) if (vertex.author === roomCreatorAuthor) markCreatorReached(vertex);
		projection = candidate.projection;
		carryCommitted(candidate, projection);
		const ownExits = candidate.additions.flatMap(({ vertex }) => noteOwnRowCommitted(vertex));
		// The view first: presentation folds its pending entries over it.
		publishView(true);
		// Confirmation is atomic with the durable projection that now contains the
		// move: one synchronous step removes the pending copy and re-bases the rest.
		presentationHook((overlay) =>
			overlay.durableCommitted(
				candidate.additions.map(({ identity, vertex }) => {
					const replaces = replacedPresentationSource(vertex);
					return Object.freeze({
						identity,
						rows: expand(vertex) ?? [],
						...(replaces === undefined ? {} : { replaces }),
					});
				})
			)
		);
		reportOwnMoveExits(ownExits);
		return true;
	};
	const acceptedOperationSnapshot = (
		selected: ReadonlyMap<string, V3RoomAcceptedVertex> = acceptedVertices
	): readonly V3RoomAcceptedOperation[] =>
		Object.freeze(
			orderedProjectionVertices(selected)
				.flatMap((vertex) => expand(vertex) ?? [])
				.map((row) => {
					const operation = detachedRoomOperation(row.operation);
					if (operation === undefined) throw new TypeError("v3 room migration operation is invalid");
					return Object.freeze({ ...row, operation });
				})
		);
	const acceptedRowsEvidence = (rows: readonly V3RoomAcceptedOperation[]): Uint8Array =>
		encodeCanonical(
			rows.map((row) =>
				Object.freeze({
					author: row.author,
					authorSequence: row.authorSequence,
					exactCanonicalOperationBytes: encodeCanonical(row.operation),
					logicalTime: row.logicalTime,
					operationCount: row.operationCount,
					operationIndex: row.operationIndex,
					vertexDigest: row.vertexDigest,
				})
			)
		);
	if (selectRoomStartup() !== "successor") {
		try {
			if (
				!(await commit(
					recovered?.descriptor.recoveredVertices ?? Object.freeze([]),
					recovered?.descriptor.applicationProjectionOrder
				))
			) {
				projection = input.application.projectAcceptedOperations(
					Object.freeze({ authenticatedBase: undefined, currentEpochOperations: Object.freeze([]) })
				);
				input.onProjection(projection);
				publishView(true);
			}
		} catch (error) {
			await Promise.all([
				issuanceStore.close(),
				journalStore.close(),
				...sourceJournalStores.map((store) => store.close()),
				...aheStores.map((store) => store.close()),
			]);
			throw error;
		}
	}
	const recoveredProjectionRejected = (recovered?.descriptor.recoveredVertices ?? Object.freeze([])).some(
		(vertex) =>
			!recovered?.descriptor.applicationProjectionOrder.controlDigests.includes(hex(vertex.digest)) &&
			vertex.author === input.author &&
			acceptedOperationRows.get(hex(vertex.digest)) === null
	);
	if (input.presentation !== undefined) {
		// Its durable rows are the own-move view's: the authoritative rows, then this author's own moves not
		// settled yet. Re-derived only when the view changes, never per pending move.
		let durableRows: readonly PresentationRow[] = Object.freeze([]);
		let durableRowsKey: readonly [readonly PresentationRow[], readonly PresentationRow[]] | undefined;
		const settledView = (): typeof ownView => (ownView?.authoritative === projection ? ownView : undefined);
		presentation = createPresentationOverlay<Projection>({
			localAuthor: input.author,
			options: input.presentation,
			batchableOperationActions: input.application.batchableOperationActions,
			durable: () =>
				Object.freeze({
					projection: settledView()?.view ?? projection,
					epoch: successorProjectionAuthority?.epoch ?? 0,
					rows: (): readonly PresentationRow[] => {
						const accepted = authoritativeRows(),
							own = settledView()?.rows ?? NO_OWN_OVERLAY.rows;
						if (durableRowsKey?.[0] !== accepted || durableRowsKey[1] !== own) {
							durableRows = own.length === 0 ? accepted : Object.freeze([...accepted, ...own]);
							durableRowsKey = [accepted, own];
						}
						return durableRows;
					},
				}),
			held: () => viewSuspended,
			project: projectViewRows,
			now: () => performance.now(),
			setTimer: (callback, milliseconds) => {
				const handle = setTimeout(callback, milliseconds);
				(handle as { unref?(): void }).unref?.();
				return handle;
			},
			clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
		});
	}
	// Display authentication costs one more signature check, so it runs in its own
	// task after the durable ingress step is queued and overlaps admission's
	// storage wait instead of delaying it. A stale plane refuses as inactive.
	const presentRemoteIngress = (message: Message): void => {
		const plane = activeHandle;
		if (plane === undefined || presentation === undefined) return;
		setTimeout(() => presentSignedIngress(plane, message), 0);
	};
	const presentSignedIngress = (plane: V3PlaneHandle, message: Message): void => {
		presentationHook((overlay) => {
			// The overlay's memo comes before any signature check: a re-delivered row it already shows or
			// withdrew is refused as "known" for the cost of one hash.
			const known = (vertexDigest: string): boolean => overlay.knowsRemote(vertexDigest);
			let speculated = speculateV3IngressVertex({ plane, message, known });
			// Decision row 126: a row the active plane will not queue (its seal began, or the row is anchored
			// to the just-closed epoch) is shown when the sealed creator plane it was signed for authenticates
			// it and has not admitted it.
			let closedEpoch = false;
			if (
				!speculated.ok &&
				speculated.reason !== "admitted" &&
				speculated.reason !== "not-application" &&
				speculated.reason !== "known"
			) {
				for (const sealed of [plane, sealedDisplayPlane]) {
					if (sealed === undefined) continue;
					const fromSealed = speculateV3SealedIngressVertex({ plane: sealed, message, known });
					if (!fromSealed.ok && fromSealed.reason === "known") break;
					if (!fromSealed.ok) continue;
					speculated = fromSealed;
					closedEpoch = true;
					break;
				}
			}
			// Measurement: why a received row was (not) shown on arrival.
			if (activeMoveTrace !== undefined) {
				const now = performance.now();
				activeMoveTrace.span({
					peer: input.author.slice(0, 8),
					moves: [speculated.ok ? speculated.vertexDigest : "~present"],
					name: "room.present.speculate",
					kind: "cpu",
					start: now,
					end: now,
					args: { outcome: speculated.ok ? "ok" : speculated.reason },
				});
			}
			if (!speculated.ok || overlay.hasRemoteSigned(speculated.vertexDigest)) return;
			const rows = acceptedOperationsForVertex(input.application, speculated.vertex, currentMigrationRecordAuthority());
			if (rows === undefined) return;
			overlay.addRemoteVertex(
				Object.freeze({
					author: speculated.vertex.author,
					epoch: speculated.vertex.epoch,
					logicalTime: speculated.vertex.logicalTime,
					vertexDigest: speculated.vertexDigest,
					rows,
					...(closedEpoch ? { closedEpoch: true as const } : {}),
				})
			);
		});
	};
	// Decision row 126: the creator's just-closed plane, kept for display authentication only until the
	// next adoption replaces it.
	let sealedDisplayPlane: V3PlaneHandle | undefined;
	const presentationIntentBindings = new Set<() => void>();
	const messageQueueManager = new MessageQueueManager<Message>({ logConfig: { level: "silent" } });
	let recoverStartupPlane: (() => Promise<void>) | undefined;
	let creatorCloseHandle: CreatorLiveCloseHandle | undefined;
	let bindCurrentCreatorClose: ((plane: RoomPlaneHandle) => ReturnType<typeof bindCreatorLiveClose>) | undefined;
	let creatorCloseUnavailableContinuity: CreatorLiveCloseStatus["continuity"] = "continuous";
	const readSuccessorExportMaterial = async (): ReturnType<typeof readCreatorSuccessorExport> => {
		const store = aheStores[0];
		if (store === undefined) throw new TypeError("creator successor native store is unavailable");
		const archive = await ownCreatorArchive();
		return readCreatorSuccessorExport({
			...(archive === undefined
				? {}
				: {
						archiveRecovery: {
							store: archive.store,
							// Same original complete accounting owner, one fresh maintenance/recovery
							// call. Original export and promotion reads share this ledger and charge PRE.
							accounting: createCreatorClosedRollbackProofAccounting([], true),
							roomHeadAuthority: input.roomHeadAuthority,
						},
					}),
			store,
			catalog: input.application.catalog,
			journalStore,
			snapshotStore: await ownRecipientSnapshots(),
			objectId: objectIdResult.value,
			pinnedGenesisAnchorDigest: material.pinnedGenesisAnchorDigest,
			exactCanonicalGenesisAnchorPreimageBytes: material.exactCanonicalGenesisAnchorPreimageBytes,
			detachedGenesisSignature: material.detachedGenesisSignature,
		});
	};
	const readSuccessorExport = (): ReturnType<typeof readCreatorSuccessorExport> => {
		if (input.openCreatorArchive === undefined) return readSuccessorExportMaterial();
		assertSessionOpen(); // New recovery admissions revoke with the original room.
		const task = readSuccessorExportMaterial();
		creatorArchiveRecoveryTasks.add(task);
		void task.then(
			() => creatorArchiveRecoveryTasks.delete(task),
			() => creatorArchiveRecoveryTasks.delete(task)
		);
		return task;
	};
	// Decision row 61, gate serving: this room's successor server answers only once the creator has
	// adopted the successor it serves, the adoption tail (publication, settlement drain, readiness)
	// and the startup readiness included. A Writer's install does not retry a refused material
	// fetch, so an early material request is held, not refused: the material server first
	// authenticates it and admits its requester under its own session ceiling, and only its
	// signed response waits here (the server's admitResponse gate), one per peer (a newer request from the same peer supersedes),
	// within the server's own response deadline. A request the server will never answer (an
	// unauthorized reader, a successor it no longer serves) is refused at once, explicitly.
	// Manifest and chunk requests need an admitted requester, and none is reported before the adoption.
	// A Writer's install retries a held request that ended at that deadline (option E), so the gate
	// never fails an install by itself. A held response belongs to one serving generation: a room
	// close or a serving replacement cancels it before the old port joins its handlers, and a newly
	// admitted request releases the held requests of peers that are no longer connected.
	// Decision row 117 amends row 61: the creator's own adoption opens serving once it has activated
	// the Adopted successor and committed its projection, while the successor plane's ingress is held
	// (holdV3IngressThroughAdoption) until the adoption tail (publication, settlement drain, readiness)
	// completes. activatedServingEpoch is the latest successor epoch whose serving an adoption opened
	// that way; a successor whose adoption took no hold is served only after the adoption settles.
	let activatedServingEpoch = 0;
	let startupServingReady = false;
	let successorServingGeneration = 0;
	const successorServingHolds = new Map<string, (recheck: boolean) => void>();
	const releaseSuccessorServingHolds = (): void => {
		for (const release of [...successorServingHolds.values()]) release(true);
	};
	const cancelSuccessorServingHolds = (): void => {
		successorServingGeneration += 1;
		releaseSuccessorServingHolds();
	};
	const releaseDisconnectedSuccessorServingHolds = (connectedPeers: readonly string[]): void => {
		const connected = new Set(connectedPeers);
		for (const [peerId, release] of [...successorServingHolds]) if (!connected.has(peerId)) release(false);
	};
	const successorAdopted = (closedEpoch: number): boolean =>
		!closed &&
		terminalFailure === undefined &&
		startupServingReady &&
		(creatorSuccessorAdoptionTask === undefined || activatedServingEpoch > closedEpoch) &&
		successorProjectionAuthority !== null &&
		successorProjectionAuthority.epoch > closedEpoch;
	const holdUntilSuccessorAdopted = async (
		closedEpoch: number,
		peerId: string,
		signal: AbortSignal,
		generation = successorServingGeneration
	): Promise<void> => {
		for (;;) {
			signal.throwIfAborted();
			if (closed || terminalFailure !== undefined || generation !== successorServingGeneration)
				throw new TypeError("creator successor serving is closed");
			if (successorAdopted(closedEpoch)) return;
			successorServingHolds.get(peerId)?.(false);
			const recheck = await new Promise<boolean>((resolve) => {
				const release = (again: boolean): void => {
					signal.removeEventListener("abort", aborted);
					if (successorServingHolds.get(peerId) === release) successorServingHolds.delete(peerId);
					resolve(again);
				};
				const aborted = (): void => release(true);
				signal.addEventListener("abort", aborted, { once: true });
				successorServingHolds.set(peerId, release);
			});
			if (!recheck) throw new TypeError("creator successor request was superseded");
		}
	};
	// fix/skip-scope-carrier: the departed-scope carriers of this creator's last closes, for a
	// member's skip install from one of those epochs. The in-memory list is a cache: on a miss (a
	// restarted creator, or a close older than the list) the carrier is rebuilt from the native
	// generations the store still retains and this creator's journal, and cached.
	const departedCarriers = new Map<string, Readonly<{ epoch: number; carrier: CreatorSuccessorDepartedCarrier }>>();
	const holdDepartedCarrier = (
		scope: Readonly<{ epoch: number; anchorDigest: string }>,
		carrier: CreatorSuccessorDepartedCarrier
	): void => {
		const key = `${scope.epoch}:${scope.anchorDigest}`;
		departedCarriers.delete(key);
		departedCarriers.set(key, Object.freeze({ epoch: scope.epoch, carrier }));
		for (const oldest of departedCarriers.keys()) {
			if (departedCarriers.size <= CREATOR_DEPARTED_CARRIERS_RETAINED) break;
			departedCarriers.delete(oldest);
		}
	};
	const readDurableDepartedCarrier = async (
		scope: Readonly<{ epoch: number; anchorDigest: string }>
	): Promise<CreatorSuccessorDepartedCarrier | undefined> => {
		const store = aheStores[0];
		if (closed || terminalFailure !== undefined || store === undefined) return undefined;
		const task = readCreatorSuccessorDepartedCarrier({
			store,
			journalStore,
			objectId: objectIdResult.value,
			pinnedGenesisAnchorDigest: material.pinnedGenesisAnchorDigest,
			scope,
		});
		// Same close ordering as the successor export: a room close waits for this native read.
		if (input.openCreatorArchive !== undefined) {
			creatorArchiveRecoveryTasks.add(task);
			void task.then(
				() => creatorArchiveRecoveryTasks.delete(task),
				() => creatorArchiveRecoveryTasks.delete(task)
			);
		}
		return task.catch(() => undefined);
	};
	const departedCarrier = async (
		scope: Readonly<{ epoch: number; anchorDigest: string }>
	): Promise<CreatorSuccessorDepartedCarrier | undefined> => {
		const held = departedCarriers.get(`${scope.epoch}:${scope.anchorDigest}`);
		// Only a close whose successor this creator adopted: never a carrier it may still abandon.
		const adopted = (): boolean =>
			creatorDepartedCloseAdopted(scope.epoch, {
				serving: !closed && terminalFailure === undefined && startupServingReady,
				projectionEpoch: successorProjectionAuthority?.epoch ?? null,
				// An adoption that opened serving at activation (row 117) no longer abandons this close.
				adopting: creatorSuccessorAdoptionTask !== undefined && !(activatedServingEpoch > scope.epoch),
			});
		let served = held !== undefined && adopted() ? held.carrier : undefined;
		let outcome = served !== undefined ? "served" : held === undefined ? "not-held" : "not-adopted";
		// The rebuilt carrier passes the same adoption check (its native generation may already be
		// Adopted while that successor's adoption tail still runs).
		if (held === undefined && adopted()) {
			served = await readDurableDepartedCarrier(scope);
			if (served !== undefined) {
				holdDepartedCarrier(scope, served);
				outcome = "served-durable";
			} else outcome = "durable-miss"; // not in the ring, and not rebuildable from native generations
		}
		// Observation only (the "__warmProofEvent" proof hook); never alters the answer.
		try {
			const observer = Reflect.get(globalThis, "__warmProofEvent");
			if (typeof observer === "function")
				observer({
					kind: "creator-departed-carrier",
					departedEpoch: scope.epoch,
					outcome,
					ring: [...departedCarriers.values()].map((value) => value.epoch),
				});
		} catch {
			/* Diagnostics never alter the original owner outcome. */
		}
		return served;
	};
	const successorServingAdopted = (serving: SuccessorServing): boolean => {
		if (closed || terminalFailure !== undefined) return false;
		// Adoption is permanent: a later adoption in progress does not withdraw a retained serving.
		if (!serving.adopted && successorAdopted(serving.closedEpoch)) serving.adopted = true;
		return serving.adopted;
	};
	const serveSuccessor = async (): Promise<CreatorSuccessorOffer> => {
		if (transport === undefined || activeHandle === undefined)
			throw new TypeError("creator successor transport is unavailable");
		const exported = await readSuccessorExport();
		const departed = creatorSuccessorDepartedCarrierOf(exported);
		if (departed !== undefined) holdDepartedCarrier(departed.scope, departed.carrier);
		const manifestDigest = exported.declaration.scope.manifestDigest;
		const closedEpoch = exported.declaration.scope.epoch;
		// The replaced serving's held responses end before its port joins their handlers (row 61).
		// An adopted serving holds none, so it is kept, and the serving it replaced is closed.
		cancelSuccessorServingHolds();
		const previous = successorServing;
		successorServing = undefined;
		const evicted: (SuccessorServing | undefined)[] = [];
		if (previous !== undefined && previous.manifestDigest !== manifestDigest && successorServingAdopted(previous)) {
			evicted.push(retainedSuccessorServing);
			retainedSuccessorServing = previous;
		} else evicted.push(previous);
		if (retainedSuccessorServing?.manifestDigest === manifestDigest) {
			evicted.push(retainedSuccessorServing);
			retainedSuccessorServing = undefined;
		}
		for (const serving of evicted) await closeSuccessorServing(serving);
		const router = (successorServingRouter ??= joinCreatorSuccessorServingRouter(transport.networkNode));
		await router.attach(createSnapshotChunkProtocolPort(transport.networkNode, CREATOR_SUCCESSOR_PROTOCOL));
		const serving: SuccessorServing = { manifestDigest, closedEpoch, adopted: false };
		successorServing = serving;
		serving.scope = await (await ownRecipientSnapshots()).openScope(exported.declaration);
		const port = router.port(manifestDigest);
		router.setCurrent(manifestDigest);
		const generation = successorServingGeneration;
		const server = createCreatorSuccessorMaterialServer({
			...(input.application.snapshotReadPolicy === "authenticated-public"
				? { isAuthorizedReader: (): boolean => true }
				: {}),
			identity: {
				author: input.author,
				sign: input.signRegisteredVertexDigest,
				isAuthorizedAuthor: (author): boolean =>
					activeHandle?.currentEphemeralAuthority()?.isCurrentWriter(author) === true,
			},
			localPeerId: port.localPeerId,
			manifestDigest,
			material: exported.material,
			departed: departedCarrier,
			chunkCount: exported.declaration.chunks.length,
			connectedPeers: () => port.connectedPeers(),
			// Only an authorized request's response waits for the adoption; a refusal is written at once.
			admitResponse: async (peerId: string, signal: AbortSignal): Promise<void> => {
				if (successorServingAdopted(serving)) return;
				releaseDisconnectedSuccessorServingHolds(port.connectedPeers());
				await holdUntilSuccessorAdopted(closedEpoch, peerId, signal, generation);
				serving.adopted = true;
			},
		});
		serving.owner = createV3SnapshotTransferOwner({ transport: port });
		serving.owner.serve({
			authorization: Object.freeze({
				authorForPeer: (peer: string): string | undefined =>
					successorServingAdopted(serving) ? server.authorization.authorForPeer(peer) : undefined,
				isAuthorizedAuthor: (author: string): boolean => server.authorization.isAuthorizedAuthor(author),
			}),
			// A member's session is complete once every chunk has been served to it: it keeps authorizing
			// that member, and a new requester may take its place (concurrent bound, decision row 150).
			onServed: (peerId, indices) => server.served(peerId, indices),
			control: (stream, bytes) =>
				server.control(
					Object.freeze({
						peerId: stream.peerId,
						...(stream.connection === undefined ? {} : { connection: stream.connection }),
						abort: (reason?: Error): void => stream.abort(reason),
						close: (): Promise<void> => stream.close(),
						read: (maxBytes: number, options: Readonly<{ readonly signal: AbortSignal }>): Promise<Uint8Array> =>
							stream.read(maxBytes, options),
						write: (bytes: Uint8Array, options: Readonly<{ readonly signal: AbortSignal }>): Promise<void> =>
							stream.write(bytes, options),
					}),
					bytes
				),
			descriptors: exported.declaration.chunks,
			exactCanonicalManifestBytes: exported.offer.exactCanonicalSnapshotManifestBytes,
			quarantine: serving.scope,
		});
		return exported.offer;
	};
	const serveAvailableSuccessor = async (): Promise<void> => {
		// Serving is optional for a field-free local close. An explicit public export
		// still calls serveSuccessor and requires the real protocol owner. A receive-only
		// session never serves: a recipient accepts material only from the creator or a current
		// Writer, so its server could answer no one, and a reopened observer whose received
		// predecessor is no longer retained must still open.
		if (
			input.receiveOnly === true ||
			transport === undefined ||
			typeof Reflect.get(transport.networkNode, "createSnapshotChunkProtocolHost") !== "function"
		)
			return;
		try {
			await serveSuccessor();
		} catch (error) {
			if (!(error instanceof CreatorSuccessorExportUnavailable)) throw error;
		}
	};
	// Decision row 117: the creator's adoption opens serving at activation (its projection committed,
	// the successor plane's ingress held). The successor is exported again from the Adopted generation
	// (durable by then), as the export after the adoption did before row 117: that material carries the
	// reattachment checkpoint a member's recovery install asks for, which the serving its seal installed
	// cannot. Held material responses are then released and the offer is announced (onServing). If the
	// export fails, the seal's serving stays, nothing is announced, and the host exports after the
	// adoption as before.
	const openActivatedServing = async (
		successorEpoch: number,
		onServing?: (offer: CreatorSuccessorOffer) => void
	): Promise<void> => {
		let offer: CreatorSuccessorOffer | undefined;
		if (successorServing?.closedEpoch === successorEpoch - 1) {
			try {
				offer = await serveSuccessor();
			} catch {
				offer = undefined;
			}
			if (successorServing?.closedEpoch !== successorEpoch - 1) offer = undefined;
		}
		activatedServingEpoch = Math.max(activatedServingEpoch, successorEpoch);
		releaseSuccessorServingHolds();
		if (offer === undefined || onServing === undefined) return;
		try {
			onServing(offer);
		} catch {
			// The host's announcement is its own; the adoption continues.
		}
	};
	let transport: V3RoomTransport | undefined;
	const explicitSettlementSourceAuthorization = input.authorizeSettlementSource !== undefined;
	let authorizeSettlementSource = input.authorizeSettlementSource;
	let terminalFailure: unknown = recoveredProjectionRejected
		? new TypeError("v3 room recovered operation was not accepted by projection")
		: undefined;
	let closed = false;
	// Ends this session's open-ended waits (option E: a Writer's successor material fetch) when the
	// session closes, before the close joins the work that owns them.
	const sessionLifetime = new AbortController();
	const endSessionWaits = (): void => {
		sessionLifetime.abort(new TypeError("v3 room session is closed"));
		cancelSuccessorServingHolds();
	};
	let creatorCloseRebindFailure: TypeError | undefined;
	let cancelRedirectCreation!: () => void;
	const redirectCancellation = new Promise<void>((resolve) => {
		cancelRedirectCreation = resolve;
	});
	let reportRedirectBootstrapHold!: () => void;
	const redirectBootstrapHold = new Promise<void>((resolve) => {
		reportRedirectBootstrapHold = resolve;
	});
	let closePromise: Promise<void> | undefined;
	let sessionCloseTask: Promise<void> | undefined;
	const assertSessionOpen = (): void => {
		localOwner?.assertCurrent();
		if (closed) {
			// Automatic terminal cleanup must not erase the original failed close
			// binding. An explicit caller close still has ordinary closed precedence.
			if (
				sessionCloseTask === undefined &&
				creatorCloseRebindFailure !== undefined &&
				terminalFailure === creatorCloseRebindFailure
			)
				throw creatorCloseRebindFailure;
			throw new TypeError("v3 room session is closed");
		}
	};
	let creatorSuccessorAdoptionTask: Promise<void> | undefined;
	let creatorRecipientRecoveryRequired = false;
	let redirectedSession: V3RoomSession<Projection> | undefined;
	// Subscriptions on the original session follow the same room as the getter, including
	// a move during open and a failed redirect that hands control back to the source.
	const storageListeners = new Set<(status: V3RoomHistoryStorageStatus) => void>();
	const historyStorage = (): V3RoomHistoryStorageStatus =>
		redirectedSession?.historyStorage?.() ?? localHistoryStorage();
	let reportedStorage: V3RoomHistoryStorageStatus | undefined;
	let stopStorage: (() => void) | undefined;
	const reportStorage = (): void => {
		if (storageListeners.size === 0) return;
		const status = historyStorage();
		if (
			status.state === reportedStorage?.state &&
			(status.state === "ready" || (reportedStorage.state === "full" && status.reason === reportedStorage.reason))
		)
			return;
		reportedStorage = status;
		for (const listener of [...storageListeners]) {
			try {
				listener(status);
			} catch {
				// A listener cannot change the result of a save or a move.
			}
		}
	};
	const followHistoryStorage = (): void => {
		stopStorage?.();
		stopStorage = undefined;
		if (storageListeners.size === 0) return;
		stopStorage =
			redirectedSession === undefined
				? creatorArchiveKeeper?.subscribe(reportStorage)
				: redirectedSession.onHistoryStorage?.(reportStorage);
		reportStorage();
	};
	let redirectPromise: Promise<V3RoomSession<Projection>> | undefined;
	let preparingMigrationTargetFloorScope: Readonly<{ objectId: string; pinnedGenesisAnchorDigest: string }> | undefined;
	let preparingMigrationTargetFloorBorrow: (() => Promise<NativeReadReservation | undefined>) | undefined;
	let settlementHeld = false;
	let settlementAuthorizationHeld = false;
	const assertSettlementUnheld = (): void => {
		if (settlementAuthorizationHeld)
			throw new TypeError(
				"v3 room exact source-to-target creator authorization is required; protected work remains recoverable"
			);
		if (settlementHeld) {
			const error = new TypeError(SETTLEMENT_MANUAL_REVIEW_MESSAGE);
			settlementManualReviewErrors.add(error);
			throw error;
		}
	};
	let retainedBootstrapReady = !retainedBootstrapHeld;
	// The hold ended because the creator closed the target's first epoch, not because its prefix arrived.
	let retainedPrefixClosed = false;
	let resolveRetainedBootstrap: (() => void) | undefined;
	let rejectRetainedBootstrap: ((reason: unknown) => void) | undefined;
	const retainedBootstrapBarrier = retainedBootstrapHeld
		? new Promise<void>((resolve, reject) => {
				resolveRetainedBootstrap = resolve;
				rejectRetainedBootstrap = reject;
			})
		: Promise.resolve();
	const waitForRetainedBootstrap = async (): Promise<void> => {
		const outcome = await Promise.race([
			retainedBootstrapBarrier.then(() => "ready" as const),
			...(redirectSource === undefined ? [] : [redirectSource.cancelled.then(() => "cancelled" as const)]),
		]);
		if (outcome === "cancelled") throw new TypeError("v3 room retained bootstrap was cancelled");
	};
	const combineFailures = (primary: unknown, cleanup: unknown): AggregateError =>
		new AggregateError([primary, cleanup], primary instanceof Error ? primary.message : String(primary));
	const throwAfterJoinedCleanup = async (
		primary: unknown,
		cleanup: readonly (() => void | Promise<void>)[]
	): Promise<never> => {
		const outcomes = await Promise.allSettled(cleanup.map((release) => Promise.resolve().then(release)));
		const failures = outcomes.flatMap((outcome) => (outcome.status === "rejected" ? [outcome.reason] : []));
		if (failures.length > 0)
			throw new AggregateError([primary, ...failures], primary instanceof Error ? primary.message : String(primary));
		throw primary;
	};
	const selectionApprovalControllers = new Set<AbortController>();
	let transportCloseTask: Promise<void> | undefined;
	let unbindMissingDependencyRequest: (() => void) | undefined;
	let unbindIngressPresentation: (() => void) | undefined;
	let unbindCreatorSupersession: (() => void) | undefined;
	let unbindRetainedPrefixClosed: (() => void) | undefined;
	let unbindPeerIngressGuard: (() => void) | undefined;
	// Track X (decision row 51): a gossip republication of retained history waits for
	// a subscriber inside the plane's FIFO. On a settlement creator it runs after the startup
	// barrier, so the barrier's local drain and readiness never queue behind it. A reply to a
	// requesting peer (a direct stream, no subscriber wait) is not held.
	let startupGossipRepublicationBarrier: Promise<void> | undefined;
	let heldStartupGossipRepublication: Promise<void> | undefined;
	// Ask the creator for retained history now (Track X). The transport bounds it; a refusal
	// is not a room failure: the next vertex that waits for a missing dependency asks again.
	// Track AA: the plane's delivery gaps also reach the transport's bounded repair. A
	// missing dependency still asks the creator exactly as before.
	const requestMissingRetainedHistory = (gap?: V3DeliveryGap): void => {
		if (closed || transportCloseTask !== undefined) return;
		const request = gap === undefined || gap.kind === "missing" ? transport?.requestMissingRetainedHistory : undefined;
		const repair = gap === undefined ? undefined : transport?.requestDeliveryRepair;
		const calls: (readonly [unknown, readonly unknown[]])[] = [
			[request, []],
			[repair, [gap]],
		];
		for (const [call, args] of calls) {
			if (typeof call !== "function") continue;
			try {
				Reflect.apply(call, transport, args);
			} catch {
				// Bounded transport refusal; nothing was admitted or released.
			}
		}
	};
	const revokeTransport = (): void => {
		for (const controller of selectionApprovalControllers) controller.abort();
		unbindMissingDependencyRequest?.();
		unbindMissingDependencyRequest = undefined;
		unbindIngressPresentation?.();
		unbindIngressPresentation = undefined;
		unbindCreatorSupersession?.();
		unbindCreatorSupersession = undefined;
		unbindRetainedPrefixClosed?.();
		unbindRetainedPrefixClosed = undefined;
		unbindPeerIngressGuard?.();
		unbindPeerIngressGuard = undefined;
		try {
			transport?.setArchiveSegmentHandler?.(undefined);
		} catch {
			// Closing transport revokes archive handlers anyway.
		}
		if (transportCloseTask !== undefined) return;
		try {
			// close revokes/cancels synchronously; its promise joins admitted work.
			transportCloseTask = Promise.resolve(transport?.close());
		} catch (error) {
			transportCloseTask = Promise.reject(error);
		}
		void transportCloseTask.catch(() => undefined);
	};
	const closePresentation = (): void => {
		for (const unbind of [...presentationIntentBindings]) unbind();
		presentationHook((overlay) => overlay.close());
	};
	const shutdown = (): Promise<void> => {
		if (closePromise !== undefined) return closePromise;
		closed = true;
		endSessionWaits();
		creatorRestoreGate?.close();
		storageListeners.clear();
		stopStorage?.();
		stopStorage = undefined;
		closePresentation();
		revokeTransport();
		cancelRedirectCreation();
		if (!retainedBootstrapReady) {
			rejectRetainedBootstrap?.(new TypeError("v3 room session closed before retained bootstrap completed"));
		}
		closePromise = (async (): Promise<void> => {
			const failures: unknown[] = [];
			// closed=true already revoked new entries. Join admitted commit -> original
			// head-CAS -> readback before closing ANY of this workflow's native stores.
			await Promise.allSettled([...creatorArchiveRecoveryTasks]);
			if (creatorCloseHandle !== undefined) {
				try {
					await creatorCloseHandle.stop();
				} catch (error) {
					failures.push(error);
				}
			}
			try {
				if (activeHandle !== undefined) await deactivateV3LivePlaneJoined(activeHandle);
			} catch (error) {
				failures.push(error);
			}
			try {
				messageQueueManager.closeAll();
			} catch (error) {
				failures.push(error);
			}
			try {
				await transportCloseTask;
			} catch (error) {
				failures.push(error);
			}
			// A pending factory may have entered before shutdown. Join it before
			// taking the closer list so a late-acquired native handle cannot escape.
			if (creatorArchiveTask !== undefined) {
				try {
					await creatorArchiveTask;
				} catch (error) {
					failures.push(error);
				}
			}
			for (const result of await Promise.allSettled([
				...creatorCloseStoreClosers.map((closeStore) => closeStore()),
				issuanceStore.close(),
				journalStore.close(),
				...sourceJournalStores.map((store) => store.close()),
				...aheStores.map((store) => store.close()),
			])) {
				if (result.status === "rejected") failures.push(result.reason);
			}
			if (failures.length === 1) throw failures[0];
			if (failures.length > 1) throw new AggregateError(failures, "v3 room shutdown failed");
		})();
		return closePromise;
	};
	// Which of this epoch's rows the move took over: the creator's signed move follows every row it had
	// accepted, so they are the ones before it. This Writer's unsent moves are not.
	const movedRows = ({ activationVertexDigest, decision }: AuthenticatedMigrationActivation): MigrationAcceptedRows => {
		const before =
			activeHandle === undefined
				? new Set<string>()
				: readV3RowsBefore(activeHandle, activationVertexDigest, acceptedVertices.keys());
		const rows = acceptedOperationSnapshot(new Map([...acceptedVertices].filter(([identity]) => before.has(identity))));
		return Object.freeze({
			complete:
				rows.length === decision.sourceAcceptedOperationCount &&
				digest("ts-drp/v3-room-migration-source/v1", acceptedRowsEvidence(rows)) ===
					decision.sourceAcceptedOperationsDigest,
			vertexDigests: before,
		});
	};
	// The new room's floor is made before the move to it is journaled, by the creator and by a member. A
	// journaled move therefore always has one, and a missing floor is a lost floor, never recreated.
	const createMigrationTargetFloor = async (
		rehearsalNonce: Uint8Array,
		head: V3RoomHead
	): Promise<Readonly<{ floor: Awaited<ReturnType<V3RoomStorageHost["openRoomHead"]>>; state: V3RoomHeadState }>> => {
		const scratchDigest = digest(
			"ts-drp/v3-room-migration-scratch/v1",
			encodeCanonical({ rehearsalNonce, sourceObjectId: input.objectId, targetObjectId: head.objectId })
		);
		const floor = await input.storageHost.openRoomHead(`${migrationScratchDatabaseName(scratchDigest)}--room-head`, {
			kind: "create",
		});
		try {
			const scope = { objectId: head.objectId, pinnedGenesisAnchorDigest: head.currentAnchorDigest };
			const existing = await callRoomHeadAuthority(() => floor.read({ scope }), scope);
			return Object.freeze({ floor, state: existing ?? (await initializeRoomHeadAuthority(floor, scope, head)) });
		} catch (error) {
			await floor.close().catch(() => undefined);
			throw error;
		}
	};
	const createRedirectSession = async (
		activation: AuthenticatedMigrationActivation
	): Promise<
		Readonly<{
			activateMigrationTargetCallbacks(): void;
			migrationTargetObjectId(): string;
			releaseCallbacks(): Promise<void>;
			session: V3RoomSession<Projection>;
		}>
	> => {
		const sourcePlane = activeHandle;
		const prepareCurrentSource =
			authenticatedProjectionBase === undefined
				? undefined
				: (): Promise<V3TerminalMigrationSource> => {
						if (sourcePlane === undefined || activeHandle !== sourcePlane)
							return Promise.reject(new TypeError("migration source owner changed"));
						return prepareV3TerminalMigrationSource(sourcePlane, activation.activationVertexDigest);
					};
		const currentSource = await prepareCurrentSource?.();
		if (
			currentSource !== undefined &&
			(currentSource.anchorDigest !== activation.decision.sourceAnchorDigest ||
				currentSource.objectId !== activation.decision.sourceObjectId ||
				currentSource.blueprintDigest !== activation.decision.sourceBlueprintDigest ||
				currentSource.signerSetDigest !== migrationActivationAuthority?.signerSetDigest)
		)
			throw new TypeError("migration current source authority differs");
		const rehearsalNonce = activation.decision.rehearsalNonce as Uint8Array;
		const targetObjectId = activation.decision.targetObjectId as string;
		const scratchDigest = digest(
			"ts-drp/v3-room-migration-scratch/v1",
			encodeCanonical({ rehearsalNonce, sourceObjectId: input.objectId, targetObjectId })
		);
		const scratchDatabaseName = migrationScratchDatabaseName(scratchDigest);
		// The redirected object has an independent whole-floor identity. Sharing
		// the source's single-object native floor breaks exclusion and scope checks.
		const targetMaterial = activation.targetCreatorInvite;
		const preparedTargetFloor =
			preparingMigrationTargetFloorScope?.objectId === targetObjectId &&
			preparingMigrationTargetFloorScope.pinnedGenesisAnchorDigest === targetMaterial.pinnedGenesisAnchorDigest;
		// createMigrationTargetFloor made it before the move was journaled: one that is missing now was lost.
		const targetFloor = await input.storageHost.openRoomHead(`${scratchDatabaseName}--room-head`, { kind: "reopen" });
		const acquireTargetFloorReservation = targetFloor.acquireNativeReadReservation;
		const targetFloorOwner =
			preparedTargetFloor && acquireTargetFloorReservation !== undefined
				? Object.freeze({
						...targetFloor,
						acquireNativeReadReservation: async (
							request: Parameters<NonNullable<typeof targetFloor.acquireNativeReadReservation>>[0]
						) => {
							if (
								request.scope.objectId === targetObjectId &&
								request.scope.pinnedGenesisAnchorDigest === targetMaterial.pinnedGenesisAnchorDigest
							) {
								const borrowed = await preparingMigrationTargetFloorBorrow?.();
								if (borrowed !== undefined) return borrowed;
							}
							return Reflect.apply(acquireTargetFloorReservation, targetFloor, [request]) as ReturnType<
								typeof acquireTargetFloorReservation
							>;
						},
					})
				: targetFloor;
		try {
			const targetScope = {
				objectId: targetObjectId,
				pinnedGenesisAnchorDigest: targetMaterial.pinnedGenesisAnchorDigest,
			};
			await readRoomHeadAuthority(targetFloor, targetScope);
			const acceptedVertices: AdmittedReceivedVertexView[] = [];
			let callbacksReady = false;
			let migrationTargetCallbacksReady = false;
			let pendingProjection: Projection | undefined;
			let pendingViewProjection: Readonly<{ view: Projection; pending: readonly V3RoomOwnPendingMove[] }> | undefined;
			let selectedTargetObjectId = targetObjectId;
			let selectedSession: V3RoomSession<Projection> | undefined;
			const attempt = createV3RoomSessionOwned(
				Object.freeze({
					...inputWithoutRebase,
					application: migrationTarget(input.application, activation.decision.targetBlueprintDigest as string),
					creatorInvite: activation.targetCreatorInvite,
					databaseName: scratchDatabaseName,
					issuanceDatabaseName: `${scratchDatabaseName}--issuance`,
					objectId: targetObjectId,
					roomHeadAuthority: targetFloorOwner,
					onAcceptedVertex: (vertex: AdmittedReceivedVertexView): void | Promise<void> => {
						if (callbacksReady) return input.onAcceptedVertex(vertex);
						acceptedVertices.push(vertex);
					},
					onMigrationTarget: (
						_target: V3RoomSession<Projection>,
						nestedTargetObjectId: string,
						nestedSource: V3RoomMigrationSource
					): void => {
						selectedTargetObjectId = nestedTargetObjectId;
						if (migrationTargetCallbacksReady && selectedSession !== undefined) {
							input.onMigrationTarget?.(selectedSession, nestedTargetObjectId, nestedSource);
						}
					},
					onProjection: (targetProjection: Projection): void => {
						if (callbacksReady) {
							input.onProjection(targetProjection);
							return;
						}
						pendingProjection = targetProjection;
					},
					...(input.onViewProjection === undefined
						? {}
						: {
								onViewProjection: (targetView: Projection, pending: readonly V3RoomOwnPendingMove[]): void => {
									if (callbacksReady) {
										input.onViewProjection?.(targetView, pending);
										return;
									}
									pendingViewProjection = Object.freeze({ view: targetView, pending });
								},
							}),
					rebaseSourceInvite: material,
				}),
				false,
				Object.freeze({
					sourceCatalog: input.application.catalog,
					sourcePolicy: ownedSettlementPolicy,
					activation,
					...(currentSource === undefined ? {} : { currentSource, prepareCurrentSource }),
					cancelled: redirectCancellation,
					issuanceStore,
					journalStore,
					roomHeadAuthority: input.roomHeadAuthority,
					acceptedRows: movedRows(activation),
					onRetainedBootstrapHold: reportRedirectBootstrapHold,
				}),
				false,
				targetFloor.close,
				localOwner
			);
			return await attempt.then((session) => {
				selectedSession = session;
				return Object.freeze({
					activateMigrationTargetCallbacks(): void {
						migrationTargetCallbacksReady = true;
					},
					migrationTargetObjectId(): string {
						return selectedTargetObjectId;
					},
					async releaseCallbacks(): Promise<void> {
						while (acceptedVertices.length > 0) {
							const selected = acceptedVertices.splice(0);
							for (const vertex of selected) await input.onAcceptedVertex(vertex);
						}
						callbacksReady = true;
						const selectedProjection = pendingProjection;
						pendingProjection = undefined;
						if (selectedProjection !== undefined) input.onProjection(selectedProjection);
						const selectedView = pendingViewProjection;
						pendingViewProjection = undefined;
						if (selectedView !== undefined) input.onViewProjection?.(selectedView.view, selectedView.pending);
					},
					session,
				});
			});
		} catch (error) {
			try {
				await targetFloor.close();
			} catch (cleanup) {
				throw combineFailures(error, cleanup);
			}
			throw error;
		}
	};
	const ownCurrencyStatement = (): V3RoomCurrencyStatement => {
		if (input.creatorFinalitySigner === undefined) throw new TypeError("v3 room currency statement is the creator's");
		const epoch = currentEpoch();
		const frontiers = new Map<string, number>();
		for (const vertex of acceptedVertices.values())
			if (vertex.epoch === epoch && vertex.authorSequence > (frontiers.get(vertex.author) ?? -1))
				frontiers.set(vertex.author, vertex.authorSequence);
		return Object.freeze({
			objectId: input.objectId,
			epoch,
			anchorDigest: successorProjectionAuthority?.anchorDigest ?? material.pinnedGenesisAnchorDigest,
			frontiers: Object.freeze(
				[...frontiers].sort(([left], [right]) => compareText(left, right)).map((entry) => Object.freeze(entry))
			),
		});
	};
	const ownConnectedPeers = (): readonly string[] =>
		Object.freeze(
			closed || terminalFailure !== undefined || activeHandle === undefined || transport === undefined
				? []
				: [...transport.networkNode.getGroupPeers(activeHandle.topic)]
		);
	// The creator's rollover window (close, serve, adoption, export) is the host's foreground,
	// registered only while its transition runs (never while it waits in the FIFO behind a lull):
	// co-located background walks defer their host turns behind it, as they do behind an issue drain.
	const asHostForeground = async <Result>(work: () => Promise<Result>): Promise<Result> => {
		const releaseForeground = beginForegroundWork();
		try {
			return await work();
		} finally {
			releaseForeground();
		}
	};
	// Replaced once the lifecycle FIFO exists: a move can arrive while the session still opens.
	let exportOwnSuccessor = (): Promise<CreatorSuccessorOffer> =>
		Promise.reject(new TypeError("v3 room session is still opening"));
	const migrationSource: V3RoomMigrationSource = Object.freeze({
		objectId: input.objectId,
		authority: () => successorProjectionAuthority,
		connectedPeers: ownConnectedPeers,
		currencyStatement: ownCurrencyStatement,
		exportCreatorSuccessor: () => exportOwnSuccessor(),
	});
	const ensureRedirect = (activation: AuthenticatedMigrationActivation): Promise<V3RoomSession<Projection>> => {
		if (redirectedSession !== undefined) return Promise.resolve(redirectedSession);
		if (redirectPromise !== undefined) return redirectPromise;
		const attempt = createRedirectSession(activation);
		redirectPromise = attempt.then(
			async ({ activateMigrationTargetCallbacks, migrationTargetObjectId, releaseCallbacks, session }) => {
				if (closed) {
					await session.close().catch(() => undefined);
					throw new TypeError("v3 room session closed during redirect");
				}
				redirectPromise = undefined;
				redirectedSession = session;
				try {
					followHistoryStorage();
					input.onMigrationTarget?.(session, migrationTargetObjectId(), migrationSource);
					activateMigrationTargetCallbacks();
					await releaseCallbacks();
				} catch (error) {
					redirectedSession = undefined;
					followHistoryStorage();
					await session.close().catch(() => undefined);
					throw error;
				}
				return session;
			},
			(error: unknown) => {
				redirectPromise = undefined;
				throw error;
			}
		);
		return redirectPromise;
	};
	const retainedPrefixReady = (vertex: V3RoomAcceptedVertex): boolean => {
		if (!retainedBootstrapHeld || retainedBootstrapReady || redirectSource === undefined) return false;
		const operation = detachedRoomOperation(vertex.operation);
		if (operation === undefined || Reflect.get(operation, "action") !== "migrationRecord") return false;
		const record = migrationRecord(Reflect.get(operation, "record"));
		if (record === undefined) return false;
		const activation = redirectSource.activation;
		const decision = activation.decision;
		const recordBytes = encodeCanonical(record);
		const imports = acceptedOperationSnapshot().filter((row) => {
			const action = Reflect.get(row.operation, "action");
			return typeof action === "string" && input.application.batchableOperationActions.includes(action);
		});
		const migration = input.application.migration;
		if (
			migration === undefined ||
			hex(vertex.digest) !== decision.migrationRecordVertexDigest ||
			digest("ts-drp/v3-room-migration-record/v1", recordBytes) !== decision.migrationRecordDigest ||
			imports.length !== decision.targetImportOperationCount ||
			digest("ts-drp/v3-room-migration-import/v1", encodeCanonical(imports.map(({ operation: value }) => value))) !==
				decision.targetImportOperationsDigest ||
			!MIGRATION_RECORD_KEYS.every((key) => {
				if (
					key === "archivePolicy" ||
					key === "authorityKind" ||
					key === "exactCanonicalApplicationStateBytes" ||
					key === "kind" ||
					key === "version"
				)
					return true;
				return canonicalValuesEqual(record[key], decision[key]);
			})
		) {
			throw new TypeError("v3 room retained migration prefix differs");
		}
		const sourceCodec =
			record.sourceBlueprintDigest === record.targetBlueprintDigest ? migration : migration.upgradeSource;
		if (!sourceCodec) throw new TypeError("v3 room migration source unavailable");
		const exactState = normalizeApplicationStateBytes(sourceCodec.canonicalStateBytes(projection), "migration");
		const recordState = migrationRecordStateBytes(record);
		if (
			!sameBytes(exactState, recordState) ||
			digest("ts-drp/v3-room-migration-state/v1", exactState) !== decision.applicationStateDigest
		) {
			throw new TypeError("v3 room retained migration state differs");
		}
		retainedBootstrapReady = true;
		resolveRetainedBootstrap?.();
		return true;
	};
	let startupReplay: V3RoomAcceptedVertex[] | undefined;
	const replaySuccessorProjection = async (): Promise<void> => {
		if (startupReplay === undefined) throw new TypeError("v3 room successor replay is unavailable");
		// Keep activation deliveries buffered while replayable application callbacks
		// await. The authenticated base already contains every predecessor effect.
		while (startupReplay.length !== 0) {
			const replay = startupReplay.splice(0);
			await commit(replay);
			const authority = currentMigrationActivationAuthority();
			for (const vertex of replay) {
				const operation = detachedRoomOperation(vertex.operation);
				if (operation === undefined || Reflect.get(operation, "action") !== "migrationActivation") continue;
				const activation =
					authority === undefined ? undefined : migrationActivationOperation(operation, vertex.author, authority);
				if (activation === undefined || vertex.anchor !== authority?.anchorDigest || recoveredActivation !== undefined)
					throw new TypeError("v3 room migration activation history is invalid");
				recoveredActivation = authenticatedMigrationActivation(activation, hex(vertex.digest));
			}
		}
		startupReplay = undefined;
		const restaged = stage(Object.freeze([]));
		projection = restaged.projection;
		carryCommitted(restaged, projection);
		input.onProjection(projection);
		viewSuspended = false;
		publishView(true);
		presentationHook((overlay) => overlay.durableChanged());
	};
	// Reopen, recovery and live adoption install the authenticated base before consuming
	// any buffered delivery. Keep the base check synchronous and outside the replay timer.
	const commitSuccessorProjection = (
		plane: RoomPlaneHandle,
		authority: V3RoomSuccessorAuthority,
		path: "adopt" | "reopen"
	): Promise<void> => {
		installSuccessorProjectionBase(plane, authority);
		return path === "adopt" ? timedStage("adopt.projection", replaySuccessorProjection) : replaySuccessorProjection();
	};
	const bindPlaneWriteBehind = (plane: RoomPlaneHandle): void => {
		const actions = input.application.writeBehindOperationActions;
		if (actions !== undefined && actions.length > 0)
			bindV3PlaneWriteBehindPolicy(plane, actions, { onStorage: reportWriteBehindStorage });
	};
	const admittedSink = async ({
		vertex,
	}: Parameters<V3AdmittedVertexSink>[0]): Promise<
		Readonly<{
			readonly kind: "continue" | "retained-bootstrap-ready" | "terminal-accepted" | "terminal-rejected";
		}>
	> => {
		localOwner?.assertCurrent();
		if (startupReplay !== undefined) {
			startupReplay.push(vertex);
			return Object.freeze({ kind: "continue" as const });
		}
		try {
			await commit([vertex]);
			if (retainedPrefixReady(vertex)) return Object.freeze({ kind: "retained-bootstrap-ready" as const });
			const operation = detachedRoomOperation(vertex.operation);
			if (operation !== undefined && Reflect.get(operation, "action") === "migrationActivation") {
				const authority = currentMigrationActivationAuthority();
				const activation =
					authority === undefined ? undefined : migrationActivationOperation(operation, vertex.author, authority);
				if (activation !== undefined) {
					await ensureRedirect(authenticatedMigrationActivation(activation, hex(vertex.digest)));
				}
				return Object.freeze({
					kind: activation === undefined ? ("terminal-rejected" as const) : ("terminal-accepted" as const),
				});
			}
			return Object.freeze({ kind: "continue" as const });
		} catch (error) {
			terminalFailure = error;
			rejectRetainedBootstrap?.(error);
			// This sink is entered by the runtime's own admitted gate. Shutdown
			// joins that gate, so awaiting it here would wait on this callback.
			// Refuse immediately, retain the owned cleanup promise, and let the
			// caller's close join it after this admitted turn has settled.
			void shutdown().catch((cleanup: unknown) => {
				terminalFailure = combineFailures(error, cleanup);
			});
			throw error;
		}
	};
	// Activation can deliver rows before returning the handle. Both entry points must
	// buffer them under the same admission policy, queue, classifier and sink.
	const successorBindings = {
		createOperationAdmissionPolicy: successorAdmissionFactory,
		...(classifyTerminalVertex === undefined ? {} : { classifyTerminalVertex }),
		messageQueueManager,
		onAdmittedVertex: admittedSink as unknown as V3AdmittedVertexSink,
	};
	const beginSuccessorActivation = (): typeof successorBindings => {
		startupReplay = [];
		return successorBindings;
	};
	const onIngressCapacityRefusal = input.onIngressCapacityRefusal;
	if (onIngressCapacityRefusal !== undefined)
		bindV3IngressCapacityRefusalListener(admittedSink, (reason) => {
			if (!closed) onIngressCapacityRefusal(reason);
		});
	// R0: whether any plane of this session dropped a received copy at a bound or a hold since the
	// recipient lull last asked for retained history (every drop site of v3-live reports it).
	let ingressRefusedSinceLullRepair = false;
	bindV3IngressCopyRefusalObserver(admittedSink, () => {
		ingressRefusedSinceLullRepair = true;
	});
	bindV3TerminalPreparation(admittedSink, async (vertex) => {
		const operation = detachedRoomOperation(vertex.operation);
		const activation =
			operation === undefined || migrationActivationAuthority === undefined
				? undefined
				: migrationActivationOperation(operation, vertex.author, {
						...migrationActivationAuthority,
						anchorDigest: vertex.anchor,
					});
		if (activation === undefined) throw new TypeError("v3 room migration activation is invalid");
		const { floor } = await createMigrationTargetFloor(activation.decision.rehearsalNonce as Uint8Array, {
			objectId: activation.decision.targetObjectId as string,
			currentAnchorDigest: activation.targetCreatorInvite.pinnedGenesisAnchorDigest,
			epoch: 0,
		});
		await floor.close();
	});
	const readDurableIssuedLineage = async (
		scope: Readonly<{ author: string; objectId: string }>,
		knownLineage?: Readonly<{ exhausted: boolean; next: number }>
	): Promise<Readonly<{ exhausted: boolean; next: number }>> => {
		const lineage = knownLineage ?? (await issuanceStore.readLineage(scope));
		const sb = durableIssuanceSequenceBlocksForStore(issuanceStore);
		if (sb === undefined) return lineage;
		const sbState = await sb.inspectSequenceBlockState(scope);
		return Object.freeze({
			exhausted: lineage.exhausted,
			next: sbState.issuedThrough,
		});
	};
	// Base restore currency on durable evidence about the outstanding reservation rather than current
	// host write-behind config: when the stored reservation is durably marked `strictOnly` (never
	// permitted to publish before commit), compare against `issuedThrough`; otherwise compare against
	// `lineage.next` so SB6/SB7 write-behind crashes can always re-adopt moves in [issuedThrough, next)
	// even if write-behind is disabled on reopen.
	const readRestoreCurrencyLineage = async (
		scope: Readonly<{ author: string; objectId: string }>
	): Promise<Readonly<{ exhausted: boolean; next: number }>> => {
		const lineage = await issuanceStore.readLineage(scope);
		const sb = durableIssuanceSequenceBlocksForStore(issuanceStore);
		if (sb === undefined) return lineage;
		const sbState = await sb.inspectSequenceBlockState(scope);
		return sbState.strictOnly === true
			? Object.freeze({ exhausted: lineage.exhausted, next: sbState.issuedThrough })
			: lineage;
	};
	type PendingIssueResolution = Readonly<{
		row: string;
		epoch: number;
	}>;
	type PendingIssue = Readonly<{
		writerEpoch?: number | undefined;
		// Minted only by private public-issue or authenticated-rebase owners, never operation data.
		source: "public-new" | "authenticated-historical";
		group?: string;
		handBack?: V3RoomHandBack;
		logicalTime: number;
		operation: Readonly<Record<string, unknown>>;
		releasePublicInput?(): void;
		reject(reason: unknown): void;
		/** @param resolution - The own row identity and plane epoch that carried the move. */
		resolve(resolution?: PendingIssueResolution): void;
	}>;
	type DisplacedSource = Readonly<{
		author: string;
		authorSequence: number;
		epoch: number;
		frontierDisplaced: boolean;
		/** The room of an external source row (a migration's source room); absent for an own row. */
		sourceObjectId?: string;
		sourceStanding?: V3MovedRowStanding;
		sourceProof?: "committed" | "never-admitted";
		intents: readonly Readonly<{
			logicalTime: number;
			operation: Readonly<Record<string, unknown>>;
			operationCount: number;
			operationIndex: number;
		}>[];
		publishState?: "pending" | "published";
		vertexDigest: string;
		requiresCreatorSelection: boolean;
		authorizeReplacement: Extract<
			Awaited<ReturnType<RoomPlaneHandle["readRebaseOutbox"]>>,
			{ ok: true; kind: "displaced" }
		>["source"]["authorizeReplacement"];
		withDependencies: Extract<
			Awaited<ReturnType<RoomPlaneHandle["readRebaseOutbox"]>>,
			{ ok: true; kind: "displaced" }
		>["source"]["withDependencies"];
		issueReplacement: Extract<
			Awaited<ReturnType<RoomPlaneHandle["readRebaseOutbox"]>>,
			{ ok: true; kind: "displaced" }
		>["source"]["issueReplacement"];
		prepareReplacement: Extract<
			Awaited<ReturnType<RoomPlaneHandle["readRebaseOutbox"]>>,
			{ ok: true; kind: "displaced" }
		>["source"]["prepareReplacement"];
		prepareReplacements: Extract<
			Awaited<ReturnType<RoomPlaneHandle["readRebaseOutbox"]>>,
			{ ok: true; kind: "displaced" }
		>["source"]["prepareReplacements"];
		issueReplacements: Extract<
			Awaited<ReturnType<RoomPlaneHandle["readRebaseOutbox"]>>,
			{ ok: true; kind: "displaced" }
		>["source"]["issueReplacements"];
	}>;
	type RoomSettlementPlan = NonNullable<Awaited<ReturnType<typeof issuanceStore.readSettlementPlan>>>;
	type RoomSettlementPlanEntry = RoomSettlementPlan["entries"][number];
	type RoomHandBack = NonNullable<RoomSettlementPlan["handBacks"]>[number];
	// Initialized before startup callbacks (ingress supersession, archive segment reads, creator
	// close prospective preview) are wired across startup awaits so early invocations cannot hit TDZ.
	const settlementScope = Object.freeze({ author: input.author, objectId: input.objectId });
	const currentEpoch = (): number => successorProjectionAuthority?.epoch ?? 0;
	let localIssueCurrent = false;
	let localIssueRefusal: V3RoomNotYetCurrent | undefined;
	let observedBehindFrontier: ObservedBehindFrontierRecord | undefined;
	let restoredDeviceHealingInProgress = false;
	let restoredDeviceHealingProbe = false;
	const recordObservedBehindFrontier = (record: ObservedBehindFrontierRecord): void => {
		if (
			observedBehindFrontier === undefined ||
			record.epoch > observedBehindFrontier.epoch ||
			(record.epoch === observedBehindFrontier.epoch &&
				record.admittedAuthorSequence > observedBehindFrontier.admittedAuthorSequence)
		) {
			observedBehindFrontier = Object.freeze(record);
		}
	};
	const heldUntilCurrent = new Map<PendingIssue, ReturnType<typeof setTimeout>>();
	const refuseHeldUntilCurrent = (reason: unknown): void => {
		for (const [request, timer] of [...heldUntilCurrent]) {
			clearTimeout(timer);
			heldUntilCurrent.delete(request);
			request.reject(reason);
			request.releasePublicInput?.();
		}
	};
	// Creator move equivocation recovery (creator-move-equivocation-recovery.qnt, coordinator decision
	// 2026-11-11). Another incarnation of this creator's key exists: a member's newer creator-signed
	// view, or a vertex under this key that this creator did not sign (v3-live keeps it, and anything
	// built on it, out of the plane). Members cannot tell the incarnations apart; the closing creator's
	// cut decides for every member alike. This creator signs nothing until the operator, once the other
	// device is retired, resumes it: it then re-issues the other incarnation's moves it holds on its own
	// chain (the same operations; the chat window keys them by author and client operation id), and its
	// next close cuts its own chain. An epoch-level supersession cannot resume (none of the other
	// incarnation's close artifacts exist here).
	let supersession:
		| {
				level: "epoch" | "move";
				state: "awaiting-resume" | "resuming" | "resumed";
				highestSequence: number;
				epoch: number;
				refusal: V3RoomNotYetCurrent;
				readonly vertices: Map<number, V3CreatorSupersededVertex>;
				readonly reissued: Set<string>;
		  }
		| undefined;
	let supersessionReissue: Promise<void> | undefined;
	let reissueOperation: ((operation: Readonly<Record<string, unknown>>) => Promise<void>) | undefined;
	function supersessionRefusal(): V3RoomNotYetCurrent | undefined {
		return supersession === undefined || supersession.state === "resumed" ? undefined : supersession.refusal;
	}
	const supersessionView = (): V3RoomCreatorSupersession | undefined =>
		supersession === undefined
			? undefined
			: Object.freeze({
					state: supersession.level === "epoch" ? "epoch-superseded" : supersession.state,
					highestSequence: Math.max(supersession.highestSequence, ...supersession.vertices.keys()),
					epoch: supersession.epoch,
					staged: supersession.vertices.size,
				});
	function enterSupersession(
		level: "epoch" | "move",
		highestSequence: number,
		epoch: number,
		refusal: V3RoomNotYetCurrent
	): void {
		if (supersession === undefined)
			supersession = {
				level,
				state: "awaiting-resume",
				highestSequence,
				epoch,
				refusal,
				vertices: new Map(),
				reissued: new Set(),
			};
		else {
			if (level === "epoch") supersession.level = "epoch";
			supersession.highestSequence = Math.max(supersession.highestSequence, highestSequence);
			supersession.epoch = Math.max(supersession.epoch, epoch);
		}
		// After the operator's confirmation, a late move of the other incarnation is only re-issued.
		if (supersession.state !== "awaiting-resume" && supersession.level === "move") return;
		supersession.state = "awaiting-resume";
		localIssueCurrent = false;
		localIssueRefusal ??= supersession.refusal;
		refuseHeldUntilCurrent(localIssueRefusal);
		creatorRestoreGate?.supersede(supersession.refusal.message);
	}
	/**
	 * The canonical operation bytes of this creator's own rows from `from` on (re-issue is idempotent).
	 * @param from - The first author sequence to read.
	 * @returns The hex canonical bytes of each own row's operation.
	 */
	const ownOperationsFrom = async (from: number): Promise<Set<string>> => {
		const lineage = await readDurableIssuedLineage(settlementScope);
		const own = new Set<string>();
		for (let sequence = Math.max(0, from); sequence < lineage.next; sequence++) {
			const commit = await issuanceStore.readIssued(settlementScope, sequence);
			const record = commit === null ? undefined : evidenceRecord(commit.envelope.canonicalPreimageBytes);
			if (record?.operation !== undefined) own.add(hex(encodeCanonical(record.operation)));
		}
		return own;
	};
	/**
	 * Re-issues, in sequence order, every staged move of the other incarnation not already on this chain.
	 * @returns Settles once every staged move is re-issued (one run at a time).
	 */
	const reissueSuperseded = (): Promise<void> => {
		const run = async (): Promise<void> => {
			const current = supersession;
			const issueOne = reissueOperation;
			if (current === undefined || issueOne === undefined) return;
			const staged = [...current.vertices.values()].sort((left, right) => left.authorSequence - right.authorSequence);
			const own = await ownOperationsFrom(staged[0]?.authorSequence ?? 0);
			for (const vertex of staged) {
				const operation = vertex.operation as Readonly<Record<string, unknown>>;
				const key = hex(encodeCanonical(operation));
				// Protocol operations ($drp.*) are this creator's own to make, not moves to carry over.
				if (own.has(key) || current.reissued.has(key) || String(operation?.action).startsWith("$drp.")) continue;
				await issueOne(operation);
				current.reissued.add(key);
			}
		};
		const next = (supersessionReissue ?? Promise.resolve()).then(run);
		supersessionReissue = next.catch(() => undefined);
		return next;
	};
	/**
	 * v3-live's sink (R1): another incarnation's vertex of this epoch.
	 * @param vertex - The vertex v3-live kept out of the plane.
	 */
	const onSupersededVertex = (vertex: V3CreatorSupersededVertex): void => {
		if (closed || vertex.epoch !== currentEpoch()) return;
		enterSupersession(
			"move",
			vertex.authorSequence,
			vertex.epoch,
			new V3RoomNotYetCurrent(
				"creator-superseded",
				`another device signed this creator's vertex at sequence ${vertex.authorSequence} (epoch ${vertex.epoch}); resumeAfterSupersession() only once it is retired`
			)
		);
		supersession?.vertices.set(vertex.authorSequence, vertex);
		if (supersession?.state === "resumed") void reissueSuperseded().catch(() => undefined);
	};
	// The settlement scan keeps a displaced ACL as one signed intent. Only the room can
	// hold it for review. It cannot be inherited or replayed as an application operation.
	const isDisplacedAcl = (source: Pick<DisplacedSource, "intents">): boolean =>
		source.intents.length === 1 && source.intents[0]?.operation.action === "acl";
	const sameReplacementProgress = (left: RoomSettlementPlanEntry, right: RoomSettlementPlanEntry): boolean => {
		if (left.replacementProgress === undefined || right.replacementProgress === undefined) {
			return left.replacementProgress === right.replacementProgress;
		}
		return canonicalValuesEqual(left.replacementProgress, right.replacementProgress);
	};
	const sameSettlementEntry = (left: RoomSettlementPlanEntry, right: RoomSettlementPlanEntry): boolean =>
		left.sourceObjectId === right.sourceObjectId &&
		left.sourceSequence === right.sourceSequence &&
		left.disposition === right.disposition &&
		left.replacementSequence === right.replacementSequence &&
		canonicalValuesEqual(left.sourceContextDigest ?? null, right.sourceContextDigest ?? null) &&
		canonicalValuesEqual(left.sourceResolutionDigest ?? null, right.sourceResolutionDigest ?? null) &&
		left.sourceResolutionKind === right.sourceResolutionKind &&
		left.sourceResolutionScope === right.sourceResolutionScope &&
		canonicalValuesEqual(left.handedBack ?? null, right.handedBack ?? null) &&
		canonicalValuesEqual(left.transformRefusal ?? null, right.transformRefusal ?? null) &&
		canonicalValuesEqual(left.inheritance ?? null, right.inheritance ?? null) &&
		sameReplacementProgress(left, right) &&
		sameBytes(left.sourceDigest, right.sourceDigest);
	const settlementDisposition = (
		source: Pick<DisplacedSource, "intents">
	): RoomSettlementPlanEntry["disposition"] | undefined => {
		if (source.intents.length === 0) return undefined;
		if (isDisplacedAcl(source)) return "manual-review";
		return ownedSettlementPolicy.derive(source.intents.map((intent) => intent.operation)).disposition;
	};
	/**
	 * Original plan field constructor shared by native write and prospective sizing.
	 * @param sources - Original displaced sources, or a proven empty future source list.
	 * @param current - Original prior native settlement plan.
	 * @param inheritances - Authenticated inheritances by source sequence.
	 * @param prunedSources - Completed entries whose own source pruning removed.
	 * @param windowExpired - Sources the settlement window resolves as expired in this write.
	 * @param records - This write's hand-back records and reissue origins, exactly (undefined in a
	 * field: none, so a write that drops the last entry writes no entry). Omitted: the current plan's
	 * unconsumed records and entries (prospective sizing).
	 * @returns Completer for original fence fields, after the original source validation/read ordering.
	 * @param movedSources - Source-room rows the target must not send (settledInSourceRoom): expired, never replaced.
	 */
	const mergedSettlementPlan = (
		sources: readonly Pick<DisplacedSource, "authorSequence" | "intents" | "sourceObjectId" | "vertexDigest">[],
		current: RoomSettlementPlan | null,
		inheritances: ReadonlyMap<number, NonNullable<RoomSettlementPlanEntry["inheritance"]>> = new Map(),
		prunedSources: ReadonlySet<number> = new Set(),
		windowExpired: ReadonlySet<number> = new Set(),
		records: Readonly<{
			handBacks: readonly RoomHandBack[] | undefined;
			reissueOrigins: RoomSettlementPlan["reissueOrigins"];
		}> = {
			handBacks: current?.handBacks?.filter((record) => record.reissueSequence === null),
			reissueOrigins: current?.reissueOrigins,
		},
		movedSources: ReadonlySet<number> = new Set()
	): ((priorFenceEpoch: unknown, activeEpoch: number | undefined) => RoomSettlementPlan) => {
		const { handBacks, reissueOrigins } = records;
		const selectedHandBacks = handBacks === undefined || handBacks.length === 0 ? undefined : handBacks;
		const selectedOrigins = reissueOrigins === undefined || reissueOrigins.length === 0 ? undefined : reissueOrigins;
		// Decision row 119: the plan keys an entry by its row's room and sequence (the store's
		// settlementEntrySourceRoom), never by the sequence alone. A redirected session's own target lineage
		// starts at 0, so its own rows and its source room's rows (an inherited or external entry) share
		// ordinals. Local to this closure, which the settlement tests run on data.
		const roomOf = (entry: RoomSettlementPlanEntry): string | undefined =>
			entry.sourceObjectId ?? entry.inheritance?.sourceObjectId;
		const keyOf = (room: string | undefined, sequence: number): string => `${room ?? ""}\u0000${sequence}`;
		const priorEntries = new Map(
			current?.entries.map((entry) => [keyOf(roomOf(entry), entry.sourceSequence), entry] as const)
		);
		const entries: RoomSettlementPlanEntry[] = [];
		for (const source of [...sources].sort((left, right) => left.authorSequence - right.authorSequence)) {
			const prior = priorEntries.get(keyOf(source.sourceObjectId, source.authorSequence));
			// An inheritance names a source-room row; an own row never inherits.
			const inheritance =
				(source.sourceObjectId === undefined ? undefined : inheritances.get(source.authorSequence)) ??
				prior?.inheritance;
			// The settlement window resolves an unreplaced displaced move as expired (settlementWindowExpired).
			const expired =
				source.sourceObjectId === undefined
					? windowExpired.has(source.authorSequence)
					: movedSources.has(source.authorSequence);
			// A refused replay's hand-back is terminal: the source keeps its `expire` (it is never replaced).
			// So is any `expire` the plan holds. The window's expiry gave the move back in its own write and
			// `expire` is never replayed, while the evidence the window read (the chain's older links) is
			// retired and pruned (row 60 R5) once the chain ends: re-deriving it from the row's own younger
			// epoch would turn the expiry back into a replacement decision (cand/int7-c3 "source differs").
			const disposition =
				prior?.sourceContextDigest !== undefined || prior?.handedBack !== undefined || prior?.disposition === "expire"
					? prior.disposition
					: inheritance === undefined
						? expired
							? "expire"
							: settlementDisposition(source)
						: "inherited";
			if (disposition === undefined) continue;
			const sourceDigest = bytes(source.vertexDigest);
			// The entry names the room of its own row, as the scan reports it: the migration's source room for
			// a row of the displaced source's store, none for a row of this room. Never the session's: a
			// redirected session keeps its source invite for life, but only its first target plane scans the
			// source room; later planes scan its own rows (a custody fence that missed its Cut, an own move).
			if (
				source.sourceObjectId !== undefined &&
				(sourceMaterial === undefined || migrationInviteAuthority(sourceMaterial).objectId !== source.sourceObjectId)
			)
				throw new TypeError("v3 room displaced source room is not this room's migration source");
			const sourceObjectId = inheritance === undefined ? source.sourceObjectId : undefined;
			if (sourceDigest.byteLength !== 32) throw new TypeError("v3 room displaced source digest is invalid");
			if (
				prior !== undefined &&
				(prior.sourceObjectId !== sourceObjectId ||
					!sameBytes(prior.sourceDigest, sourceDigest) ||
					// Only an unreplaced replacement decision may become the window's expiry.
					(prior.disposition !== disposition &&
						!(
							expired &&
							disposition === "expire" &&
							prior.replacementSequence === null &&
							prior.replacementProgress === undefined &&
							prior.transformRefusal === undefined
						)) ||
					!canonicalValuesEqual(prior.inheritance ?? null, inheritance ?? null))
			) {
				throw new TypeError("v3 room settlement plan source differs");
			}
			entries.push(
				Object.freeze({
					disposition,
					...(prior?.handedBack === undefined ? {} : { handedBack: prior.handedBack }),
					...(sourceObjectId === undefined ? {} : { sourceObjectId }),
					...(inheritance === undefined ? {} : { inheritance }),
					...(prior?.replacementProgress === undefined ? {} : { replacementProgress: prior.replacementProgress }),
					...(prior?.transformRefusal === undefined ? {} : { transformRefusal: prior.transformRefusal }),
					...(prior?.sourceContextDigest === undefined ? {} : { sourceContextDigest: prior.sourceContextDigest }),
					...(prior?.sourceResolutionDigest === undefined
						? {}
						: { sourceResolutionDigest: prior.sourceResolutionDigest }),
					...(prior?.sourceResolutionKind === undefined ? {} : { sourceResolutionKind: prior.sourceResolutionKind }),
					...(prior?.sourceResolutionScope === undefined ? {} : { sourceResolutionScope: prior.sourceResolutionScope }),
					replacementSequence: prior?.replacementSequence ?? null,
					sourceDigest,
					sourceSequence: source.authorSequence,
				})
			);
		}
		// A new operational anchor can terminalize a source that was already
		// replaced. Absence from the current rebase scan does not erase its durable
		// intent/source/replacement link; authenticated pruning owns that removal.
		// Decision row 60 (R5): once that pruning has removed a completed entry's own source
		// (completedSettlementSourcesPruned), the link has no consumer left: no rebase scan or
		// recovery census can meet the source again. Carrying it would name retired work, which
		// the store refuses on every later plan write.
		for (const prior of current?.entries ?? []) {
			// Pruning removes completed own entries only (completedSettlementSourcesPruned).
			if (roomOf(prior) === undefined && prunedSources.has(prior.sourceSequence)) continue;
			const key = keyOf(roomOf(prior), prior.sourceSequence);
			if (!entries.some((entry) => keyOf(roomOf(entry), entry.sourceSequence) === key)) entries.push(prior);
		}
		// The store's order (compareSettlementEntries): by sequence, the own row first, then external rooms.
		entries.sort((left, right) => {
			const leftRoom = roomOf(left) ?? "",
				rightRoom = roomOf(right) ?? "";
			return left.sourceSequence - right.sourceSequence || (leftRoom < rightRoom ? -1 : leftRoom > rightRoom ? 1 : 0);
		});
		// The plan's fence is an own row: only an own displaced row clears it.
		const displacedSequences = new Set(
			sources.filter((source) => source.sourceObjectId === undefined).map((source) => source.authorSequence)
		);
		return (priorFenceEpoch, activeEpoch): RoomSettlementPlan => {
			const fenceSequence =
				current?.fenceSequence !== null &&
				current?.fenceSequence !== undefined &&
				(displacedSequences.has(current.fenceSequence) || priorFenceEpoch !== activeEpoch)
					? null
					: (current?.fenceSequence ?? null);
			const unchanged =
				current !== null &&
				current.fenceSequence === fenceSequence &&
				canonicalValuesEqual(current.handBacks ?? null, selectedHandBacks ?? null) &&
				canonicalValuesEqual(current.reissueOrigins ?? null, selectedOrigins ?? null) &&
				current.entries.length === entries.length &&
				current.entries.every((entry, index) => {
					const candidate = entries[index];
					return candidate !== undefined && sameSettlementEntry(entry, candidate);
				});
			if (unchanged) return current;
			const expectedRevision = current?.revision ?? null;
			const sourceContexts = current === null ? undefined : settlementSourceContextsForEntries(current, entries);
			const plan = normalizeSettlementSourceAuthorities({
				entries: Object.freeze(entries),
				...(sourceContexts === undefined ? {} : { sourceContexts }),
				fenceSequence,
				...(selectedHandBacks === undefined ? {} : { handBacks: Object.freeze([...selectedHandBacks]) }),
				// The last-member frontier is written once and never changed or cleared.
				...(current?.memberFrontier === undefined ? {} : { memberFrontier: current.memberFrontier }),
				// So is the completed-source custody marker.
				...(current?.completedSourceCustody === true ? { completedSourceCustody: true as const } : {}),
				// Reissue origins: kept until the move settles (writeMergedSettlementPlan drops them).
				...(selectedOrigins === undefined ? {} : { reissueOrigins: Object.freeze([...selectedOrigins]) }),
				// Source-authority records stay while their rows are owed (pruned with the last one).
				...(current?.sourceAuthorities === undefined ? {} : { sourceAuthorities: current.sourceAuthorities }),
				revision: expectedRevision === null ? 0 : expectedRevision + 1,
				scope: settlementScope,
			} as RoomSettlementPlan);
			return plan;
		};
	};
	try {
		// Creator restore currency: armed once the local head and lineage are known and before anything
		// of this open can sign (the startup plane, its drains and the creator close binding follow).
		// A room this open created (fresh lineage) has nothing signed elsewhere: it starts current.
		if (creatorRestoreEligible && !freshLocalLineage && input.creatorMemberView !== undefined) {
			const head = openedRoomHeadState?.pending?.next ?? openedRoomHeadState?.stable ?? genesisRoomHead;
			const lineage = await readRestoreCurrencyLineage(
				Object.freeze({ author: input.author, objectId: input.objectId })
			);
			creatorRestoreGate = startCreatorRestoreCurrencyGate({
				view: input.creatorMemberView,
				boundMs: input.creatorRestoreCurrencyBoundMs ?? V3_ROOM_CREATOR_RESTORE_CURRENCY_BOUND_MS,
				answerBoundMs: input.creatorRestoreCurrencyAnswerBoundMs ?? V3_ROOM_CREATOR_RESTORE_ANSWER_BOUND_MS,
				holdMs: input.creatorRestoreCurrencyHoldMs ?? V3_ROOM_CREATOR_RESTORE_HOLD_MS,
				rosterSolo: head.epoch === 0 && creatorRestoreRosterSolo(material, input.author),
				local: Object.freeze({
					...creatorRestoreLocalView(input, material, head, lineage),
					ownVertexDigest: async (sequence: number): Promise<string | undefined> => {
						const commit = await issuanceStore
							.readIssued(Object.freeze({ author: input.author, objectId: input.objectId }), sequence)
							.catch(() => null);
						return commit === null ? undefined : hex(commit.envelope.digest);
					},
				}),
				...(input.creatorFinalitySigner === undefined ? {} : { finalitySigner: input.creatorFinalitySigner }),
			});
		}
		const openedTransport = input.openTransport(input.objectId);
		transport = openedTransport;
		if (authorizeSettlementSource === undefined && openedTransport.requestSettlementSourceAuthorization !== undefined) {
			const requestAuthorization = openedTransport.requestSettlementSourceAuthorization;
			authorizeSettlementSource = (request): Promise<Uint8Array> =>
				Reflect.apply(requestAuthorization, openedTransport, [request]);
		}
		const activateStartupPlane = (recovering: boolean): Promise<void> =>
			withCreatorReceivedPromotionDependencies(
				{
					releasePromotionDependencies: releaseRetainedPromotionDependencies,
				},
				async () => {
					if (recovering) {
						await refreshRoomHeadState();
						await selectRetainedRoomCustody(
							Object.freeze({ ahe: aheStores[0], issuance: issuanceStore, journal: journalStore })
						);
					}
					if (selectRoomStartup() !== "successor") {
						if (recovering) {
							const durable = await prepareDurableRoomState(
								Object.freeze({ ...input, issuanceDatabaseName }),
								material,
								sourceMaterial,
								objectIdResult.value,
								false,
								classifyTerminalVertex,
								redirectSource,
								redirectHistoryComplete,
								{ aheStores, issuanceStore, journalStore, sourceJournalStores },
								ownedSettlementPolicy
							);
							prepared = durable.prepared;
							recovered = durable.recovered;
							await commit(recovered.descriptor.recoveredVertices, recovered.descriptor.applicationProjectionOrder);
						}
						if (recovered === undefined) throw new TypeError("v3 room recovered genesis custody is unavailable");
						const activated = activateV3LivePlane({
							capability: recovered.capability,
							messageQueueManager,
							networkNode: openedTransport.networkNode,
							onAdmittedVertex: admittedSink as unknown as V3AdmittedVertexSink,
						});
						if (!activated.ok) throw new TypeError(`v3 room activation failed: ${activated.kind}`);
						activeHandle = activated.handle as RoomPlaneHandle;
						bindPlaneWriteBehind(activeHandle);
					} else {
						if (roomHeadAuthority === undefined || openedRoomHeadState === undefined) {
							return roomHeadFailure("D110C_FLOOR_MIGRATION_REQUIRED");
						}
						const snapshotStore = await ownRecipientSnapshots();
						const selectedPending = openedRoomHeadState.pending;
						if (selectedPending !== null) {
							const pending = Object.freeze({ pending: selectedPending, stable: openedRoomHeadState.stable });
							// Pending recovery may sign with the finality key: a creator restore currency check
							// decides first (its local head is this pending transition), and a refusal fails the open.
							if (input.creatorFinalitySigner !== undefined) await creatorRestoreGate?.admitFinality();
							const nativeSigning =
								input.creatorFinalitySigner === undefined ? undefined : await ownCreatorSigningStores();
							const recoveredPending = await consumeCreatorAdoptionPendingRecovery({
								...(input.openCreatorArchive === undefined
									? {}
									: {
											proofAccounting: createCreatorClosedRollbackProofAccounting([], true),
										}),
								...(nativeSigning === undefined || input.creatorFinalitySigner === undefined
									? {}
									: {
											classificationOwners: Object.freeze({
												author: input.author,
												roomHeadAuthority: input.roomHeadAuthority,
												exactCanonicalPinnedGenesisBootstrapOperationBytes,
												exactCanonicalPinnedGenesisTrustStateRecordBytes: encodeCanonical({
													kind: "drp-anchor-trust-state",
													version: 1,
													objectId: input.objectId,
													genesisAnchorDigest: material.pinnedGenesisAnchorDigest,
													currentAnchorDigest: material.pinnedGenesisAnchorDigest,
													currentEpoch: 0,
													profileId: Reflect.get(
														decodeCanonical(material.exactCanonicalProfileBytes) as object,
														"profileId"
													),
													quorum: 1,
													exactCanonicalCurrentAnchorPreimageBytes: material.exactCanonicalGenesisAnchorPreimageBytes,
													detachedCurrentAnchorSignature: material.detachedGenesisSignature,
													exactCanonicalProfileBytes: material.exactCanonicalProfileBytes,
													exactCanonicalSignerSetBytes: material.exactCanonicalSignerSetBytes,
												}),
												voteStore: nativeSigning.vote.store,
												evidenceStore: nativeSigning.evidence.store,
												storageIncarnation: nativeSigning.vote.observation.incarnation,
												signer: input.creatorFinalitySigner,
											}),
										}),
								authenticationProfile: "creator-only",
								catalog: input.application.catalog,
								detachedSignature: material.detachedGenesisSignature,
								exactCanonicalAnchorPreimageBytes: material.exactCanonicalGenesisAnchorPreimageBytes,
								exactCanonicalParametersCarrierBytes: material.exactCanonicalParametersCarrierBytes,
								exactCanonicalGenesisLatchedAclBytes: material.exactCanonicalLatchedAclBytes,
								expectedNextRoomHead: selectedPending.next,
								expectedPreviousRoomHead: selectedPending.previous,
								issuanceStore,
								liveJournalStore: journalStore,
								pinnedGenesisAnchorDigest: material.pinnedGenesisAnchorDigest,
								snapshotStore,
								store: aheStores[0],
							});
							const recoveredHead = recoveredPending.ok ? captureRoomHead(recoveredPending.head) : undefined;
							if (
								recoveredPending.ok !== true ||
								recoveredHead === undefined ||
								!sameRoomHead(recoveredHead, selectedPending.next)
							) {
								const kind = Reflect.get(recoveredPending, "kind");
								return roomHeadFailure(
									kind === "true-fork" ||
										kind === "chain-invalid" ||
										kind === "stale-head" ||
										kind === "malformed-input"
										? "D110C_FLOOR_PENDING_INVALID"
										: "D110C_FLOOR_RECOVERY_UNAVAILABLE"
								);
							}
							openedRoomHeadState = await commitRoomHeadAdvance(roomHeadAuthority, roomHeadScope, pending);
						}
						const expectedRoomHead = openedRoomHeadState.stable;
						// Keep the cold-open fields explicit so declaration-free recovery remains auditable.
						const bindings = beginSuccessorActivation();
						const reopened = await reopenCreatorSuccessorAdoption({
							...(input.receiveOnly ? { receiveOnly: true as const } : {}),
							createOperationAdmissionPolicy: bindings.createOperationAdmissionPolicy,
							...(bindings.classifyTerminalVertex === undefined
								? {}
								: { classifyTerminalVertex: bindings.classifyTerminalVertex }),
							messageQueueManager: bindings.messageQueueManager,
							onAdmittedVertex: bindings.onAdmittedVertex,
							authenticationProfile: "creator-only",
							author: input.author,
							catalog: input.application.catalog,
							settlementPolicy: ownedSettlementPolicy,
							settlementFloor: roomHeadAuthority,
							detachedSignature: material.detachedGenesisSignature,
							exactCanonicalAnchorPreimageBytes: material.exactCanonicalGenesisAnchorPreimageBytes,
							exactCanonicalParametersCarrierBytes: material.exactCanonicalParametersCarrierBytes,
							exactCanonicalGenesisLatchedAclBytes: material.exactCanonicalLatchedAclBytes,
							exactCanonicalPinnedGenesisBootstrapOperationBytes,
							expectedRoomHead,
							issuanceStore,
							liveJournalStore: journalStore,
							networkNode: openedTransport.networkNode,
							pinnedGenesisAnchorDigest: material.pinnedGenesisAnchorDigest,
							signRegisteredVertexDigest: input.signRegisteredVertexDigest,
							snapshotStore,
							store: aheStores[0],
						});
						if (reopened.ok !== true) {
							throw new TypeError(
								`v3 room successor reopen failed: ${String(reopened.kind)}: ${String(reopened.detail)}`,
								Object.prototype.hasOwnProperty.call(reopened, "cause")
									? { cause: Reflect.get(reopened, "cause") }
									: undefined
							);
						}
						activeHandle = reopened.handle as RoomPlaneHandle;
						bindPlaneWriteBehind(activeHandle);
						successorProjectionAuthority = successorAuthority(reopened.trust, activeHandle);
						await commitSuccessorProjection(activeHandle, successorProjectionAuthority, "reopen");
					}
					if (input.creatorFinalitySigner !== undefined && selectRoomStartup() !== "successor") {
						if (input.application.migration === undefined) {
							throw new TypeError("v3 room creator close initial state is unavailable");
						}
						const genesisFactory = input.application.createGenesisApplicationStateBytes;
						const exactCanonicalInitialStateBytes = normalizeApplicationStateBytes(
							genesisFactory === undefined
								? (Reflect.apply(input.application.migration.canonicalStateBytes, input.application.migration, [
										input.application.projectAcceptedOperations(
											Object.freeze({ authenticatedBase: undefined, currentEpochOperations: Object.freeze([]) })
										),
									]) as Uint8Array)
								: (Reflect.apply(genesisFactory, input.application, [
										Object.freeze({
											objectId: inviteAuthority.objectId,
											exactCanonicalLatchedAclBytes: new Uint8Array(material.exactCanonicalLatchedAclBytes),
										}),
									]) as Uint8Array),
							"genesis"
						);
						const blueprint = bindV3BlueprintLivePlane({ exactCanonicalInitialStateBytes, plane: activeHandle });
						if (!blueprint.ok) throw new TypeError(`v3 room creator-close blueprint binding failed: ${blueprint.kind}`);
					}
				}
			);
		recoverStartupPlane = (): Promise<void> => activateStartupPlane(true);
		await activateStartupPlane(false);
		if (activeHandle === undefined) throw new TypeError("v3 room live plane is unavailable");
		openedTransport.setIngressHandler(
			activeHandle.topic,
			(message) => {
				if (!closed) {
					localOwner?.assertCurrent();
					routeV3Ingress(openedTransport.networkNode, message);
					observeCreatorVertex(message);
				}
			},
			(message) => {
				if (!closed && activeHandle !== undefined) {
					localOwner?.assertCurrent();
					routeV3RetainedIngress(activeHandle, message);
					observeCreatorVertex(message);
				}
			}
		);
		// Ensure every room session (including custom transports) has a per-peer durable ingress DoS guard bound.
		if (getPeerDurableIngressGuard(openedTransport.networkNode, activeHandle.topic) === undefined) {
			unbindPeerIngressGuard = bindPeerDurableIngressGuard(
				openedTransport.networkNode,
				activeHandle.topic,
				createNetworkPeerDurableIngressGuard(openedTransport.networkNode)
			);
		}
		// Track G (row 9): every route that queues a gossiped envelope presents it, including the node's own
		// gossip dispatch (`routeV3Ingress`), which never reaches this transport's live handler.
		if (input.presentation !== undefined)
			unbindIngressPresentation = bindV3IngressPresentation(
				openedTransport.networkNode,
				activeHandle.topic,
				presentRemoteIngress
			);
		// The live topic is stable across successors, so one binding serves every epoch.
		if (
			typeof openedTransport.requestMissingRetainedHistory === "function" ||
			typeof openedTransport.requestDeliveryRepair === "function"
		)
			unbindMissingDependencyRequest = bindV3MissingDependencyRequest(
				openedTransport.networkNode,
				activeHandle.topic,
				requestMissingRetainedHistory
			);
		if (input.creatorFinalitySigner !== undefined)
			unbindCreatorSupersession = bindV3CreatorSupersession(openedTransport.networkNode, activeHandle.topic, (vertex) =>
				onSupersededVertex(vertex)
			);
		// A migration target whose first epoch the creator already closed never receives that epoch's
		// prefix (the imported state): nobody serves it. The session opens without it, and the creator's
		// successor, certified from the same genesis, brings the state.
		if (retainedBootstrapHeld && !retainedBootstrapReady && settlementProfile === "v1")
			unbindRetainedPrefixClosed = bindV3RetainedPrefixClosed(
				openedTransport.networkNode,
				activeHandle.topic,
				(): void => {
					retainedPrefixClosed = true;
					retainedBootstrapReady = true;
					resolveRetainedBootstrap?.();
				}
			);
		const republishRetainedHistory = async (
			targetPeerId: string | undefined,
			summary?: V3RetainedSummary
		): Promise<void> => {
			assertSessionOpen();
			if (terminalFailure !== undefined) throw terminalFailure;
			if (activeHandle === undefined) throw new TypeError("v3 room live plane is unavailable");
			const plane = activeHandle;
			const result =
				targetPeerId === undefined
					? await plane.republishRetained()
					: await republishV3RetainedTo(plane, targetPeerId, summary);
			if (result.ok) return;
			// An orderly close cancels a retained publication still in flight: it revokes
			// this transport synchronously, then retires the plane. A send that revocation
			// refused, or a plane retired before or around the send, is that cancellation,
			// not a publication fault. This session's own successor (an adoption or an
			// install) cancels it the same way: it retires the plane this publication read,
			// and the successor serves the next request. Storage and record faults, and every
			// other failure or any after a terminal failure, still reject.
			if (
				retainedPublicationCancelled(result.kind, {
					terminal: terminalFailure !== undefined,
					closing: sessionCloseTask !== undefined,
					superseded: activeHandle !== plane || creatorSuccessorAdoptionTask !== undefined,
				})
			)
				return;
			throw new TypeError(`v3 room retained publication failed: ${result.kind}`, { cause: result.cause });
		};
		openedTransport.setRetainedPublisher((targetPeerId, summary) => {
			const held = startupGossipRepublicationBarrier;
			if (targetPeerId !== undefined || held === undefined) return republishRetainedHistory(targetPeerId, summary);
			// One gossip republication after the settlement creator's startup barrier answers every
			// one asked for before it: at most one is held (G21).
			heldStartupGossipRepublication ??= held.then(() => {
				heldStartupGossipRepublication = undefined;
				return republishRetainedHistory(undefined);
			});
			return heldStartupGossipRepublication;
		});
		// Track 51 (f): the live plane's anchor and frontier go with this room's retained requests, so an
		// answer re-offers only rows this room can still admit; a requester holding rows this room lacks is
		// asked back with this room's summary. Read at each request: the active plane changes per epoch.
		openedTransport.setRetainedSummary?.({
			read: () => (closed || activeHandle === undefined ? undefined : readV3RetainedSummary(activeHandle)),
			held: (summary) => closed || activeHandle === undefined || v3RetainedSummaryHeld(activeHandle, summary),
			// Decision row 264: an ingress job settles only after its durable admission, so a settled plane's summary
			// includes every row this room received.
			settled: () => closed || activeHandle === undefined || v3PlaneIngressSettled(activeHandle),
		});
		// Wave 2 Rank 8: bind negotiated binary AuthorSequenceVector v2 sync to the active live plane;
		// falls back seamlessly to v1 summary / exact sync for v1 peers, permissionless rooms, or anchor mismatch.
		openedTransport.setAuthorSequenceVectorSync?.({
			read: (kind) =>
				closed || activeHandle === undefined ? undefined : readV3AuthorSequenceVector(activeHandle, kind),
			diff: (remoteSv) =>
				closed || activeHandle === undefined
					? Promise.resolve(
							Object.freeze({
								mode: "fallback-exact" as const,
								reason: "anchor-mismatch" as const,
								missingVertices: Object.freeze([] as const),
								batches: Object.freeze([] as const),
								remoteAhead: false,
							})
						)
					: diffV3AuthorSequenceVector(activeHandle, remoteSv),
			admitEnvelope: async (message) => {
				if (closed || activeHandle === undefined) return;
				localOwner?.assertCurrent();
				const accepted = routeV3RetainedIngressSettled(activeHandle, message);
				observeCreatorVertex(message);
				await accepted;
			},
		});
		if (input.creatorFinalitySigner !== undefined) {
			const creatorFinalitySigner = input.creatorFinalitySigner;
			const { vote: voteStore, evidence: evidenceStore } = await ownCreatorSigningStores();
			// Successor reopen already bound the authenticated snapshot-readiness
			// owner. Creator close must share that exact custody, not open a second
			// capability against the same physical database.
			const snapshotStore = await ownRecipientSnapshots();
			const archive = await ownCreatorArchive();
			if (archive !== undefined) {
				localArchiveProvider = createArchiveStorageSegmentProvider({
					store: archive.store,
					objectId: input.objectId,
					readEpoch: () => currentEpoch(),
					limits: archive.limits,
				});
				openedTransport.setArchiveSegmentHandler?.(localArchiveProvider);
			}
			if (voteStore.observation.incarnation !== evidenceStore.observation.incarnation) {
				throw new TypeError("v3 room creator-close storage incarnation differs");
			}
			bindCurrentCreatorClose = (plane): ReturnType<typeof bindCreatorLiveClose> => {
				let ordinaryFinishingWindow: CreatorOrdinaryFinishingWindowLimits | undefined;
				try {
					ordinaryFinishingWindow = roomOrdinaryFinishingWindowForEpoch(
						input.application,
						{ objectId: input.objectId, epoch: plane.epoch },
						roomStateLimitBytes
					);
				} catch {
					return Promise.resolve(
						Object.freeze({ ok: false as const, reason: "CREATOR_ORDINARY_FINISHING_WINDOW_INVALID" })
					);
				}
				return bindCreatorLiveClose({
					...(archive === undefined ? {} : { archive }),
					...(input.authorSequenceBlocksRollout === true
						? {
								shouldActivateAuthorSequenceBlocks: (members: readonly string[]): boolean => {
									const supported = new Set<string>();
									for (const a of openedTransport.peerSequenceBlocksSupport?.() ?? []) supported.add(a);
									for (const a of input.memberSequenceBlocksSupport?.() ?? []) supported.add(a);
									supported.add(input.author);
									return members.every((member) => supported.has(member));
								},
							}
						: {}),
					...(input.application.readOrdinaryApplicationResourceBound === undefined
						? {}
						: { readOrdinaryApplicationResourceBound: input.application.readOrdinaryApplicationResourceBound }),
					...(ordinaryFinishingWindow === undefined ? {} : { ordinaryFinishingWindow }),
					prospectiveSettlementPreview: (preview) => {
						if (
							closed ||
							activeHandle?.epoch !== preview.successorEpoch - 1 ||
							preview.scope.objectId !== input.objectId ||
							preview.scope.author !== input.author
						)
							throw new TypeError("v3 room prospective settlement source is not current");
						return Object.freeze({
							plan: mergedSettlementPlan([], preview.priorPlan)(preview.priorFenceEpoch, preview.successorEpoch),
							fenceLogicalTime: Math.max(logicalTime, preview.minimumLogicalTime),
							continuationLogicalTime: Math.max(logicalTime, preview.minimumLogicalTime),
						});
					},
					promotionContext: {
						signal: sessionLifetime.signal,
						catalog: input.application.catalog,
						roomHeadAuthority: input.roomHeadAuthority,
						pinnedGenesisAnchorDigest: material.pinnedGenesisAnchorDigest,
						exactCanonicalPinnedGenesisTrustStateRecordBytes: encodeCanonical({
							kind: "drp-anchor-trust-state",
							version: 1,
							objectId: input.objectId,
							genesisAnchorDigest: material.pinnedGenesisAnchorDigest,
							currentAnchorDigest: material.pinnedGenesisAnchorDigest,
							currentEpoch: 0,
							profileId: Reflect.get(decodeCanonical(material.exactCanonicalProfileBytes) as object, "profileId"),
							quorum: 1,
							exactCanonicalCurrentAnchorPreimageBytes: material.exactCanonicalGenesisAnchorPreimageBytes,
							detachedCurrentAnchorSignature: material.detachedGenesisSignature,
							exactCanonicalProfileBytes: material.exactCanonicalProfileBytes,
							exactCanonicalSignerSetBytes: material.exactCanonicalSignerSetBytes,
						}),
					},
					evidenceStore: evidenceStore.store,
					exactCanonicalAvailabilityPolicyBytes: rollbackPolicyBytes(input.rollbackMaintenance?.minMirrorReceipts ?? 0),
					onObservation: () => undefined,
					plane,
					signer: creatorFinalitySigner,
					snapshotStore,
					storageIncarnation: voteStore.observation.incarnation,
					voteStore: voteStore.store,
				});
			};
			const bound = await bindCurrentCreatorClose(activeHandle);
			if (bound.ok) creatorCloseHandle = bound.handle;
			else {
				creatorCloseUnavailableContinuity = [
					"AMBIGUOUS_OUTCOME",
					"CREATOR_CONTINUITY_TERMINAL",
					"DURABLE_EVIDENCE_INVALID",
					"DURABLE_QC_INVALID",
					"STORAGE_LOSS",
				].includes(bound.reason)
					? "stalled"
					: "continuous";
			}
		}
		openedTransport.advertiseAuthorSequenceBlocks?.(input.author);
		openedTransport.requestRetainedHistory();
	} catch (error) {
		await shutdown().catch(() => undefined);
		throw error;
	}
	// The signed pending allowance bounds private public-input custody, not
	// cumulative proof charges, encoding temporaries, or physical heap memory.
	const pendingParameters = decodeCanonical(material.exactCanonicalParametersCarrierBytes) as Record<string, unknown>;
	const pendingInputEntryLimit = pendingParameters.maxPendingEntries;
	const pendingInputByteLimit = pendingParameters.maxPendingBytes;
	if (
		typeof pendingInputEntryLimit !== "number" ||
		!Number.isSafeInteger(pendingInputEntryLimit) ||
		pendingInputEntryLimit < 1 ||
		typeof pendingInputByteLimit !== "number" ||
		!Number.isSafeInteger(pendingInputByteLimit) ||
		pendingInputByteLimit < 1
	)
		throw new TypeError("v3 room pending input limits are invalid");
	let pendingInputEntries = 0;
	let pendingInputBytes = 0;
	let pendingIssues: PendingIssue[] = [];
	// The recipient lull's unheld preparation while it runs (`beforeAdmit` below). An install or a local move
	// aborts it: either one changes what it read, so the rest of it is work the held step would discard. A move
	// made before it `began` reading leaves it: it waits its turn behind that move and reads the result.
	let recipientSpeculativePrepare:
		| Readonly<{ controller: AbortController; done: Promise<void>; progress: { began: boolean } }>
		| undefined;
	// Sync before sending (owner decision B, 2026-10-28). A writer that reopened its own lineage from
	// storage may hold a stale copy of it (a restored backup): a signature at a slot the room already
	// admitted would be a second vertex for it. Such a session signs no new move until it is current:
	// it installed a creator successor in this session (the successor plane carries this author's
	// authenticated frontier, which every local signature then respects), or it confirmed the
	// creator's statement of the current epoch with this author's admitted frontier in it below its
	// lineage. Moves made before that wait, in order, and are refused with V3RoomNotYetCurrent after
	// the hold; none is signed. The creator (it defines the current epoch), a receive-only session
	// and a lineage this open created (nothing it signed can exist elsewhere) start current. So does
	// a migration rehearsal's scratch target (opened internally, with no room head and a transport
	// that publishes nothing) when this author is that target's creator: it is the creator of a room
	// no one else has joined yet, re-entered only to resume its own exact authenticated prefix.
	// A creator whose restore currency check is still running holds its moves exactly as a
	// not-yet-current writer does (below), and is refused with the check's refusal.
	localIssueRefusal ??= creatorRestoreGate?.refusal();
	localIssueCurrent =
		localIssueRefusal === undefined &&
		supersession === undefined &&
		((input.creatorFinalitySigner !== undefined &&
			["current", "provisional"].includes(creatorRestoreGate?.state() ?? "current")) ||
			input.receiveOnly === true ||
			freshLocalLineage ||
			(skipRoomHeadAuthority && input.author === roomCreatorAuthor));
	if (
		!input.receiveOnly &&
		localIssueCurrent &&
		activeHandle !== undefined &&
		v3PlaneAuthorSequenceBlocksEnabled(activeHandle)
	) {
		const gapLogicalTime = logicalTime;
		logicalTime += 1;
		await recoverV3PlaneSequenceBlockGap(activeHandle, {
			logicalTime: gapLogicalTime,
			signRegisteredVertexDigest: input.signRegisteredVertexDigest,
		});
	}
	localIssueRefusal ??= creatorRestoreGate?.refusal();
	// A pending unsigned intent the settlement drain left for currency (C03 layer 2), and the drain
	// that resumes it once the session is current, before any held move is released.
	let pendingIntentAwaitsCurrency = false;
	let pendingIntentResumeDrain: Promise<void> | undefined;
	const notYetCurrentHoldMs = input.localIssueCurrencyHoldMs ?? V3_ROOM_NOT_YET_CURRENT_HOLD_MS;
	// Measurement (internal/move-trace.ts): per-move marks by logical time, kept only while a sink is installed.
	const traceMarks = new Map<number, Record<string, number>>();
	const traceMark = (logical: number, key: string, last = false): void => {
		if (activeMoveTrace === undefined) return;
		const marks = traceMarks.get(logical);
		if (marks !== undefined && (last || marks[key] === undefined)) marks[key] = performance.now();
	};
	// Turns one public issue's marks into spans: each wait names what the move waited behind.
	const emitIssueTrace = (logical: number, marks: Record<string, number>, poolWaits: number, outcome: string): void => {
		const sink = activeMoveTrace;
		if (sink === undefined) return;
		const peer = input.author.slice(0, 8);
		const moves = [localMoveKey(input.author, logical)];
		const span = (
			name: string,
			kind: "cpu" | "wait",
			on: string | undefined,
			from: number | undefined,
			to: number | undefined,
			args?: Record<string, unknown>
		): void => {
			if (from === undefined || to === undefined) return;
			try {
				sink.span({
					peer,
					moves,
					name,
					kind,
					...(on === undefined ? {} : { on }),
					start: from,
					end: to,
					...(args === undefined ? {} : { args }),
				});
			} catch {
				// Measurement never affects the traced work.
			}
		};
		const end = marks.resolved ?? performance.now();
		span("room.issue", "wait", "whole-issue", marks.enter, end, { outcome, logical });
		span("room.wait.rebase", "wait", "rebase", marks.enter, marks.rebase);
		span("room.wait.migration", "wait", "migration-barrier", marks.rebase, marks.migration);
		span("room.wait.pool", "wait", "pool-maintenance", marks.migration, marks.pool, { waits: poolWaits });
		span("room.authorize", "cpu", undefined, marks.pool, marks.queued, {
			pendingAhead: marks.pendingAhead,
			drainBusy: marks.drainBusy,
		});
		span("room.wait.until-current", "wait", "until-current", marks.heldUntilCurrent, marks.releasedCurrent);
		span("room.wait.install-hold", "wait", "install-hold", marks.held, marks.released, {
			carried: marks.carried !== undefined,
		});
		const queuedFrom = Math.max(marks.queued ?? 0, marks.releasedCurrent ?? 0, marks.released ?? 0);
		span("room.wait.drain-queue", "wait", "issue-drain-queue", queuedFrom > 0 ? queuedFrom : undefined, marks.drain);
		span("room.wait.batch-ahead", "wait", "issue-batch-ahead", marks.drain, marks.local);
		span("room.issueLocal", "wait", "live-plane", marks.local, marks.localEnd);
		span("room.send", "wait", "publish-pending", marks.localEnd, marks.published);
		span("room.resolve", "wait", "continuation", marks.published ?? marks.localEnd, marks.resolved);
	};
	const holdUntilCurrent = (request: PendingIssue): void => {
		traceMark(request.logicalTime, "heldUntilCurrent");
		heldUntilCurrent.set(
			request,
			setTimeout(() => {
				if (!heldUntilCurrent.delete(request)) return;
				request.reject(
					new V3RoomNotYetCurrent(
						"hold-expired",
						`not current within ${notYetCurrentHoldMs} ms at epoch ${currentEpoch()}`
					)
				);
				request.releasePublicInput?.();
			}, notYetCurrentHoldMs)
		);
	};
	/**
	 * Live install rule: refuses a not-yet-current session's install unless the creator's statement
	 * names the offered epoch and anchor and this author's live frontier there is below its lineage.
	 * @param offer - The authenticated-later successor offer (its trust record names the epoch).
	 * @param statement - The creator's statement handed in with the offer, if any.
	 */
	const checkInstallCurrency = async (
		offer: CreatorSuccessorOffer,
		statement: V3RoomCurrencyStatement | undefined
	): Promise<void> => {
		if (localIssueRefusal !== undefined) throw localIssueRefusal;
		let offered: unknown;
		try {
			offered = decodeCanonical(offer.exactCanonicalTrustStateRecordBytes);
		} catch {
			offered = undefined;
		}
		const offeredEpoch =
			typeof offered === "object" && offered !== null ? Reflect.get(offered, "currentEpoch") : undefined;
		const offeredAnchor =
			typeof offered === "object" && offered !== null ? Reflect.get(offered, "currentAnchorDigest") : undefined;
		if (
			statement === undefined ||
			statement.objectId !== input.objectId ||
			statement.epoch !== offeredEpoch ||
			statement.anchorDigest !== offeredAnchor
		)
			throw new V3RoomNotYetCurrent(
				"statement-required",
				`a reopened writer installs epoch ${String(offeredEpoch)} only with the creator's statement for it`
			);
		const admitted = statement.frontiers.find(([author]) => author === input.author)?.[1];
		if (admitted === undefined) return;
		const lineage = await readRestoreCurrencyLineage(settlementScope);
		if (lineage.exhausted || !Number.isSafeInteger(lineage.next) || lineage.next <= admitted) {
			recordObservedBehindFrontier({
				admittedAuthorSequence: admitted,
				anchorDigest: statement.anchorDigest,
				epoch: statement.epoch,
				source: "currency-statement",
			});
			localIssueRefusal = new V3RoomNotYetCurrent(
				"behind-frontier",
				`the room admitted sequence ${admitted} of this author in epoch ${statement.epoch}; local lineage is at ${lineage.next}`
			);
			refuseHeldUntilCurrent(localIssueRefusal);
			throw localIssueRefusal;
		}
	};
	const becomeLocalIssueCurrent = (): void => {
		if (localIssueCurrent || localIssueRefusal !== undefined || pendingIntentResumeDrain !== undefined) return;
		if (pendingIntentAwaitsCurrency) {
			pendingIntentAwaitsCurrency = false;
			pendingIntentResumeDrain = enqueueLifetimeTransition(() => drainRebaseOutbox()).then(
				() => {
					pendingIntentResumeDrain = undefined;
					becomeLocalIssueCurrent();
				},
				(error: unknown) => {
					terminalFailure ??= error;
					refuseHeldUntilCurrent(error);
				}
			);
			return;
		}
		localIssueCurrent = true;
		if (!input.receiveOnly && activeHandle !== undefined && v3PlaneAuthorSequenceBlocksEnabled(activeHandle)) {
			const gapLogicalTime = logicalTime;
			logicalTime += 1;
			// A connected member can make a reopened creator current while its startup readiness still
			// reads the issuance store: a gap row written then refuses the readiness and ends the session.
			// The repair starts inside its transition, so it is in the plane's own queue before the next
			// transition starts: a gap row written into a running close makes its adoption fail. It is not
			// awaited there: a plane being closed may hold it until a later transition.
			void enqueueLifetimeTransition(() => {
				if (activeHandle !== undefined)
					void recoverV3PlaneSequenceBlockGap(activeHandle, {
						logicalTime: gapLogicalTime,
						signRegisteredVertexDigest: input.signRegisteredVertexDigest,
					}).catch(() => undefined);
				return Promise.resolve();
			}).catch(() => undefined);
		}
		const released = [...heldUntilCurrent.keys()].sort((left, right) => left.logicalTime - right.logicalTime);
		for (const request of released) {
			clearTimeout(heldUntilCurrent.get(request));
			traceMark(request.logicalTime, "releasedCurrent");
		}
		heldUntilCurrent.clear();
		pendingIssues = [...released, ...pendingIssues];
		scheduleDrain();
	};
	sessionLifetime.signal.addEventListener("abort", () => refuseHeldUntilCurrent(sessionLifetime.signal.reason), {
		once: true,
	});
	// Creator restore currency: the check's decision releases the held moves (and a startup drain
	// left for currency) or refuses them, as a writer's currency does.
	// A late member's verified newer view refuses a creator that had admitted moves: no move after it.
	creatorRestoreGate?.onAdmitted(() => becomeLocalIssueCurrent());
	creatorRestoreGate?.onRefused((refusal) => {
		localIssueCurrent = false;
		localIssueRefusal ??= refusal;
		refuseHeldUntilCurrent(localIssueRefusal);
		const by = creatorRestoreGate?.supersededBy();
		if (by !== undefined) enterSupersession(by.level, by.sequence ?? -1, by.epoch, refusal);
	});
	const resumeSupersession = async (
		issue: (operation: Readonly<Record<string, unknown>>) => Promise<void>
	): Promise<V3RoomCreatorSupersession> => {
		const current = supersession;
		if (current === undefined) throw new TypeError("v3 room creator is not superseded");
		if (current.level === "epoch")
			throw new V3RoomNotYetCurrent(
				"creator-superseded",
				`another device sealed this room past this storage (epoch ${current.epoch}); it cannot resume: retire this storage, then recover the original device or restore a backup at least as new as the room's current epoch`
			);
		if (current.state !== "awaiting-resume") {
			await supersessionReissue;
			return supersessionView() as V3RoomCreatorSupersession;
		}
		// The other incarnation's moves held here must reach back to this chain, up to the highest one known.
		const staged = [...current.vertices.values()].sort((left, right) => left.authorSequence - right.authorSequence);
		const highest = Math.max(current.highestSequence, ...current.vertices.keys());
		const missing: number[] = [];
		for (let sequence = staged[0]?.authorSequence ?? highest; sequence <= highest && missing.length < 8; sequence++)
			if (!current.vertices.has(sequence)) missing.push(sequence);
		if (staged.length === 0 || missing.length > 0 || staged[0]?.dependenciesKnown !== true)
			throw new V3RoomNotYetCurrent(
				"creator-superseded",
				`catch-up incomplete: the other device's moves held here do not reach back to this chain${
					missing.length > 0 ? ` (missing sequence ${missing.join(", ")})` : ""
				}; deliver them and retry`
			);
		current.state = "resuming";
		reissueOperation = issue;
		creatorRestoreGate?.resume("moves");
		if (localIssueRefusal === current.refusal || localIssueRefusal === creatorRestoreGate?.refusal())
			localIssueRefusal = undefined;
		localIssueCurrent = true;
		try {
			await reissueSuperseded();
		} catch (error) {
			current.state = "awaiting-resume";
			localIssueCurrent = false;
			localIssueRefusal ??= current.refusal;
			throw error;
		}
		creatorRestoreGate?.resume("finality");
		current.state = "resumed";
		return supersessionView() as V3RoomCreatorSupersession;
	};
	// A move made while a member's install owns the plane under the settlement profile: held, not
	// refused, and issued once that install has settled, in logical-time order, on the plane it left
	// (the successor when it succeeded). An install first drains the moves held by the install before
	// it (installPreDrain), so back-to-back installs never starve them. Held at most
	// V3_ROOM_ADOPTION_ISSUE_HOLD_MS. A creator's own adoption still refuses (its moves are its own
	// policy's, issued between its short adoptions).
	//
	// Carry: an install that succeeded while its caller already queued a newer offer reached an epoch
	// the creator has closed, so its held moves would be displaced there and replaced by the next
	// install. They wait for that next install instead (carryHolds), at most once per move
	// (carriedIssues); moves made in between wait behind them (author order). They go out when the
	// next install settles, or as before if none starts within V3_ROOM_ADOPTION_CARRY_START_MS; the
	// hold bound is not reset.
	let heldIssues: PendingIssue[] = [];
	const heldIssueTimers = new Map<PendingIssue, ReturnType<typeof setTimeout>>();
	const carriedIssues = new Set<PendingIssue>();
	let carryHolds = false;
	let carryTimer: ReturnType<typeof setTimeout> | undefined;
	let installPreDrain = false;
	let recipientInstallTask: Promise<void> | undefined;
	const adoptionHoldsIssues = (): boolean =>
		settlementProfile === "v1" &&
		creatorSuccessorAdoptionTask !== undefined &&
		creatorSuccessorAdoptionTask === recipientInstallTask;
	const issuesHeld = (): boolean => adoptionHoldsIssues() || carryHolds;
	const endCarry = (): void => {
		carryHolds = false;
		if (carryTimer !== undefined) clearTimeout(carryTimer);
		carryTimer = undefined;
	};
	const holdIssue = (request: PendingIssue): void => {
		traceMark(request.logicalTime, "held");
		heldIssues.push(request);
		heldIssueTimers.set(
			request,
			setTimeout(() => {
				heldIssueTimers.delete(request);
				carriedIssues.delete(request);
				const index = heldIssues.indexOf(request);
				if (index < 0) return;
				heldIssues.splice(index, 1);
				request.reject(new V3RoomAdoptionHoldExpired(V3_ROOM_ADOPTION_ISSUE_HOLD_MS));
				request.releasePublicInput?.();
			}, V3_ROOM_ADOPTION_ISSUE_HOLD_MS)
		);
	};
	const releaseHeldIssues = (): void => {
		endCarry();
		if (heldIssues.length === 0) return;
		const released = heldIssues.sort((left, right) => left.logicalTime - right.logicalTime);
		heldIssues = [];
		for (const request of released) {
			traceMark(request.logicalTime, "released", true);
			clearTimeout(heldIssueTimers.get(request));
			heldIssueTimers.delete(request);
			carriedIssues.delete(request);
		}
		pendingIssues = [...released, ...pendingIssues];
		scheduleDrain();
	};
	// The moves already carried once go out now (they are the oldest: held an install earlier); the
	// others wait for the next install.
	const carryHeldIssues = (): void => {
		const carried = heldIssues.filter((request) => !carriedIssues.has(request));
		heldIssues = heldIssues.filter((request) => carriedIssues.has(request));
		releaseHeldIssues();
		if (carried.length === 0) return;
		heldIssues = carried;
		for (const request of carried) {
			carriedIssues.add(request);
			traceMark(request.logicalTime, "carried");
		}
		carryHolds = true;
		v3RoomCarryCounts.carried += carried.length;
		carryTimer = setTimeout(() => {
			carryTimer = undefined;
			// A closed session issues nothing more (its close released a carry for its drain).
			if (closed) return;
			if (carryHolds && recipientInstallTask === undefined) {
				v3RoomCarryCounts.expired += 1;
				releaseHeldIssues();
			}
		}, V3_ROOM_ADOPTION_CARRY_START_MS);
	};
	let drainScheduled = false;
	let draining = false;
	let drainPromise: Promise<void> = Promise.resolve();
	let migrationBarrier: Promise<void> | undefined;
	let migrationCompletionBarrier: Promise<void> | undefined;
	let migrationAcceptingFollowers = false;
	let migrationRehearsalReserved = false;
	let lifetimeTransitionTail: Promise<void> = Promise.resolve();
	// Admitted lifetime transitions not yet settled; idle detection treats them as busy.
	let lifetimeTransitionsPending = 0;
	// Opt-in idle scheduler for early recovery-pool turnover; stopped at close.
	let autoPoolMaintenance: Readonly<{ stop(): void }> | undefined;
	// The session's own retry of an interrupted creator close (creator only).
	let interruptedCloseRetry: InterruptedCloseRetry | undefined;
	// The retry in flight: a manual sealEpoch joins its close, and the matching
	// manual adoptCreatorSuccessor joins its adoption, instead of closing again.
	let interruptedCloseRetryJoin:
		| Readonly<{ sealed: Promise<CreatorLiveCloseResult>; adopted: Promise<void> }>
		| undefined;
	let joinedRetryAdoption: Promise<void> | undefined;
	// Listeners for the adoptions this session performs by itself (its interrupted-close retry).
	const adoptionListeners = new Set<(adoption: V3RoomCreatorAdoption) => void>();
	// Opt-in lull once per epoch, requested right after adoption or install (Track Z). The
	// request is held until the next lifecycle admission, so the export of the successor an
	// adoption produced is admitted ahead of the lull and the offer is not published behind a
	// pool turnover; every other admission flushes the held lull first.
	const createHeldLull = (): ReturnType<typeof createScheduledRecoveryPoolLull> =>
		createScheduledRecoveryPoolLull({
			epoch: () => (activeHandle === undefined ? undefined : session.authority()?.epoch),
			request: () => session.maintainRecoveryPool(),
			now: () => performance.now(),
			defer: (callback) => {
				const handle = setTimeout(callback, 0);
				// Never keep a host process alive for optional maintenance.
				(handle as { unref?(): void }).unref?.();
				return () => clearTimeout(handle);
			},
		});
	const scheduledLulls = input.recoveryPoolScheduledLull !== false ? createHeldLull() : undefined;
	// Track 50: a creator lull that a waiting close preempted owes the rest right after that
	// rollover. It is requested after the next adoption and held exactly like the scheduled lull
	// (the export goes ahead of it; every other admission requests it first). With the scheduled
	// lull on, that epoch's scheduled lull is the owed one.
	const heldLulls = scheduledLulls ?? createHeldLull();
	let creatorLullOwed = false;
	// Creator closes requested and not yet started (sealEpochNow): a creator lull ahead of them in
	// the FIFO yields at its next safe boundary.
	let sealsWaiting = 0;
	const scheduleHeldLull = (): void => {
		const owed = creatorLullOwed;
		creatorLullOwed = false;
		if (scheduledLulls !== undefined || owed) heldLulls.schedule();
	};
	// Holds new local issues while an explicit recovery-pool boundary or the creator's ordinary
	// readiness owns the plane.
	let poolMaintenanceBarrier: Promise<void> | undefined;
	// Receipt continuations handed from issueWithReceipt to the synchronous start of issue().
	let nextIssueReceiptHooks: LocalPresentationHooks | undefined;
	type LifetimeDispatchResult<Result> = Readonly<{ readonly result: Result | Promise<Result> }>;
	// `aheadOfScheduledLull`: only the export of the successor this epoch's adoption produced. It
	// is admitted before a held scheduled lull, which is then requested right behind it; every
	// other admission requests a held lull first, so the lull still runs before it.
	const enqueueLifetimeTransition = <Result>(
		transition: () => Promise<Result>,
		aheadOfScheduledLull = false
	): Promise<Result> => {
		if (!aheadOfScheduledLull) heldLulls.flush();
		const dispatch = (): Promise<Result> => {
			localOwner?.assertCurrent();
			const selected = lifetimeTransitionTail.then(() => {
				localOwner?.assertCurrent();
				return transition();
			});
			lifetimeTransitionsPending += 1;
			lifetimeTransitionTail = selected.then(
				() => {
					lifetimeTransitionsPending -= 1;
				},
				() => {
					lifetimeTransitionsPending -= 1;
				}
			);
			return selected;
		};
		// Preserve every admitted FIFO call; refuse excess before retaining a
		// new transition. Native custody/job tokens are not payload/proof bytes.
		try {
			return localOwner === undefined ? dispatch() : localOwner.lease.admit(dispatch);
		} finally {
			if (aheadOfScheduledLull) heldLulls.flush();
		}
	};
	exportOwnSuccessor = (): Promise<CreatorSuccessorOffer> =>
		enqueueLifetimeTransition(async () => {
			if (closed) throw new TypeError("v3 room session is closed");
			return asHostForeground(serveSuccessor);
		}, true);
	const boundedMigrationCreatorInvite = (value: unknown): string => {
		if (typeof value === "string") {
			if (value.length > 131_072) throw new TypeError("v3 room migration target invite is unbounded");
			return value;
		}
		const fields = exactRecord(value, CREATOR_INVITE_MATERIAL_KEYS);
		if (fields === undefined) throw new TypeError("v3 room creator invite fields are invalid");
		const pinnedGenesisAnchorDigest = fields.pinnedGenesisAnchorDigest;
		if (typeof pinnedGenesisAnchorDigest !== "string" || !/^[0-9a-f]{64}$/u.test(pinnedGenesisAnchorDigest)) {
			throw new TypeError("v3 room creator invite anchor is invalid");
		}
		const byteLengths: number[] = [];
		for (const field of CREATOR_INVITE_BYTE_FIELDS) {
			const fieldValue = fields[field];
			let backing: unknown;
			let backingByteLength: unknown;
			let byteLength: unknown;
			let byteOffset: unknown;
			let resizable = false;
			try {
				backing = Reflect.apply(INTRINSIC_TYPED_ARRAY_BUFFER_GETTER, fieldValue, []);
				backingByteLength = Reflect.apply(INTRINSIC_ARRAY_BUFFER_BYTE_LENGTH_GETTER, backing, []);
				byteLength = Reflect.apply(INTRINSIC_TYPED_ARRAY_BYTE_LENGTH_GETTER, fieldValue, []);
				byteOffset = Reflect.apply(INTRINSIC_TYPED_ARRAY_BYTE_OFFSET_GETTER, fieldValue, []);
				if (INTRINSIC_ARRAY_BUFFER_RESIZABLE_GETTER !== undefined) {
					resizable = Reflect.apply(INTRINSIC_ARRAY_BUFFER_RESIZABLE_GETTER, backing, []) === true;
				}
			} catch {
				throw new TypeError(`v3 room creator invite ${field} is invalid`);
			}
			if (
				INTRINSIC_GET_PROTOTYPE_OF(fieldValue) !== INTRINSIC_UINT8_ARRAY_PROTOTYPE ||
				!(backing instanceof INTRINSIC_ARRAY_BUFFER) ||
				INTRINSIC_GET_PROTOTYPE_OF(backing) !== INTRINSIC_ARRAY_BUFFER_PROTOTYPE ||
				resizable ||
				typeof backingByteLength !== "number" ||
				typeof byteLength !== "number" ||
				typeof byteOffset !== "number" ||
				byteLength === 0 ||
				byteOffset < 0 ||
				byteOffset + byteLength > backingByteLength
			) {
				throw new TypeError(`v3 room creator invite ${field} is invalid`);
			}
			if (field === "detachedGenesisSignature" && byteLength !== 64) {
				throw new TypeError("v3 room creator invite signature is invalid");
			}
			byteLengths.push(byteLength);
		}
		const exactCanonicalByteLength = byteLengths.reduce(
			(total, byteLength) => total + 1 + canonicalVarUintByteLength(byteLength) + byteLength,
			CREATOR_INVITE_FIXED_CANONICAL_BYTE_LENGTH
		);
		if (exactCanonicalByteLength > 65_536) {
			throw new TypeError("v3 room migration target invite is unbounded");
		}
		return encodeCreatorInvite(fields as unknown as V3RoomCreatorInviteMaterial);
	};
	const snapshotMigrationInvite = (value: unknown): unknown => {
		if (typeof value !== "string" && (value === null || typeof value !== "object")) return value;
		return boundedMigrationCreatorInvite(value);
	};
	const snapshotMigrationRehearsalInput = (
		rehearsalInput: V3RoomMigrationRehearsalInput
	): V3RoomMigrationRehearsalInput => {
		const fields = exactRecord(rehearsalInput, ["rehearsalNonce", "targetCreatorInvite"]);
		if (fields === undefined) return rehearsalInput;
		const nonce = fields.rehearsalNonce;
		let capturedNonce = nonce;
		try {
			const backing = Reflect.apply(INTRINSIC_TYPED_ARRAY_BUFFER_GETTER, nonce, []);
			const backingLength = Reflect.apply(INTRINSIC_ARRAY_BUFFER_BYTE_LENGTH_GETTER, backing, []);
			const byteLength = Reflect.apply(INTRINSIC_TYPED_ARRAY_BYTE_LENGTH_GETTER, nonce, []);
			const byteOffset = Reflect.apply(INTRINSIC_TYPED_ARRAY_BYTE_OFFSET_GETTER, nonce, []);
			const resizable =
				INTRINSIC_ARRAY_BUFFER_RESIZABLE_GETTER !== undefined &&
				Reflect.apply(INTRINSIC_ARRAY_BUFFER_RESIZABLE_GETTER, backing, []) === true;
			if (
				INTRINSIC_GET_PROTOTYPE_OF(nonce) === INTRINSIC_UINT8_ARRAY_PROTOTYPE &&
				backing instanceof INTRINSIC_ARRAY_BUFFER &&
				INTRINSIC_GET_PROTOTYPE_OF(backing) === INTRINSIC_ARRAY_BUFFER_PROTOTYPE &&
				!resizable &&
				byteLength === 32 &&
				byteOffset === 0 &&
				backingLength === 32
			) {
				capturedNonce = new INTRINSIC_UINT8_ARRAY(nonce as Uint8Array);
			}
		} catch {
			// The queued owner preserves the existing invalid-input classification.
		}
		return Object.freeze({
			rehearsalNonce: capturedNonce,
			targetCreatorInvite: snapshotMigrationInvite(fields.targetCreatorInvite),
		}) as V3RoomMigrationRehearsalInput;
	};
	const snapshotMigrationActivationInput = (
		activationInput: V3RoomMigrationActivationInput
	): V3RoomMigrationActivationInput => {
		const fields = exactRecord(activationInput, [
			"exactCanonicalRecordBytes",
			"recordVertexDigest",
			"targetCreatorInvite",
		]);
		if (fields === undefined) return activationInput;
		const suppliedRecordBytes = fields.exactCanonicalRecordBytes;
		let capturedRecordBytes = suppliedRecordBytes;
		let backing: unknown;
		let backingByteLength: unknown;
		let byteLength: unknown;
		let byteOffset: unknown;
		let resizable = false;
		try {
			backing = Reflect.apply(INTRINSIC_TYPED_ARRAY_BUFFER_GETTER, suppliedRecordBytes, []);
			backingByteLength = Reflect.apply(INTRINSIC_ARRAY_BUFFER_BYTE_LENGTH_GETTER, backing, []);
			byteLength = Reflect.apply(INTRINSIC_TYPED_ARRAY_BYTE_LENGTH_GETTER, suppliedRecordBytes, []);
			byteOffset = Reflect.apply(INTRINSIC_TYPED_ARRAY_BYTE_OFFSET_GETTER, suppliedRecordBytes, []);
			if (INTRINSIC_ARRAY_BUFFER_RESIZABLE_GETTER !== undefined) {
				resizable = Reflect.apply(INTRINSIC_ARRAY_BUFFER_RESIZABLE_GETTER, backing, []) === true;
			}
		} catch {
			// The queued owner preserves the existing invalid-input classification.
		}
		if (
			INTRINSIC_GET_PROTOTYPE_OF(suppliedRecordBytes) === INTRINSIC_UINT8_ARRAY_PROTOTYPE &&
			backing instanceof INTRINSIC_ARRAY_BUFFER &&
			INTRINSIC_GET_PROTOTYPE_OF(backing) === INTRINSIC_ARRAY_BUFFER_PROTOTYPE &&
			!resizable &&
			typeof backingByteLength === "number" &&
			typeof byteLength === "number" &&
			typeof byteOffset === "number" &&
			byteOffset >= 0 &&
			byteOffset + byteLength <= backingByteLength
		) {
			if (byteLength > 49_152) throw new TypeError("v3 room migration activation record is unbounded");
			const copiedRecordBytes = new INTRINSIC_UINT8_ARRAY(byteLength);
			Reflect.apply(INTRINSIC_UINT8_ARRAY_SET, copiedRecordBytes, [
				new INTRINSIC_UINT8_ARRAY(backing, byteOffset, byteLength),
			]);
			capturedRecordBytes = copiedRecordBytes;
		}
		return Object.freeze({
			exactCanonicalRecordBytes: capturedRecordBytes,
			recordVertexDigest: fields.recordVertexDigest,
			targetCreatorInvite: snapshotMigrationInvite(fields.targetCreatorInvite),
		}) as V3RoomMigrationActivationInput;
	};
	type MigrationFollowerResult =
		| Readonly<{ readonly ok: true }>
		| Readonly<{ readonly ok: false; readonly reason: unknown }>;
	const migrationFollowers = new Set<Promise<MigrationFollowerResult>>();
	const assertIssueCurrent = (plane: RoomPlaneHandle): void => {
		if (terminalFailure !== undefined) throw terminalFailure;
		if (activeHandle !== plane) throw new TypeError("v3 room issue plane changed");
		// closeSession revokes new work immediately, then joins the public issue drain
		// before shutdown retires its plane. A revoked local lease still stops the drain.
		if (sessionCloseTask !== undefined && closePromise === undefined) localOwner?.assertCurrent();
		else assertSessionOpen();
	};
	const publishAccepted = async (issuePlane?: RoomPlaneHandle): Promise<void> => {
		const checkpoint = createWorkCheckpoint();
		if (activeHandle === undefined) throw new TypeError("v3 room live plane is unavailable");
		for (;;) {
			await checkpoint();
			if (issuePlane === undefined) assertSessionOpen();
			else assertIssueCurrent(issuePlane);
			// One row per task, served from the outbox page cached on the plane where it offers it.
			const published = await (activeHandle.publishPendingCached ?? activeHandle.publishPending)();
			if (!published.ok)
				throw new TypeError(`v3 room publication failed: ${published.kind}`, { cause: published.cause });
			if (published.kind === "empty") return;
		}
	};
	const publishCurrentGenesisBootstrap = async (): Promise<void> => {
		if (activeHandle === undefined) throw new TypeError("v3 room live plane is unavailable");
		if (activeHandle.epoch !== 0) return;
		const row = (await issuanceStore.readOutboxPage({ scope: settlementScope, limit: 1 }))[0];
		if (row === undefined || row.commit.authorSequence !== 0 || row.publishState === "published") return;
		const preimage = decodeCanonical(row.commit.envelope.canonicalPreimageBytes);
		if (
			typeof preimage !== "object" ||
			preimage === null ||
			Array.isArray(preimage) ||
			Reflect.get(preimage, "author") !== input.author ||
			Reflect.get(preimage, "authorSequence") !== 0 ||
			Reflect.get(preimage, "objectId") !== input.objectId ||
			Reflect.get(preimage, "epoch") !== 0 ||
			Reflect.get(preimage, "anchor") !== material.pinnedGenesisAnchorDigest ||
			!sameBytes(
				encodeCanonical(Reflect.get(preimage, "operation"), CREATOR_BOOTSTRAP_LIMITS),
				exactCanonicalPinnedGenesisBootstrapOperationBytes
			)
		)
			return;
		// Selection is observational only. The original native publication owner
		// independently authenticates this exact current row and records its ACK.
		// One call drains bootstrap only, not supported pending application debt.
		const published = await activeHandle.publishPending();
		if (!published.ok) throw new TypeError(`v3 room publication failed: ${published.kind}`, { cause: published.cause });
		const observed = (await issuanceStore.readOutboxPage({ scope: settlementScope, limit: 1 }))[0];
		if (
			observed === undefined ||
			observed.commit.authorSequence !== 0 ||
			observed.publishState !== "published" ||
			!sameBytes(observed.commit.envelope.digest, row.commit.envelope.digest)
		)
			throw new TypeError("v3 room bootstrap publication remains pending");
	};
	const rejectOwned = (owned: readonly PendingIssue[], reason: unknown): void => {
		for (const request of owned) request.reject(reason);
	};
	const issueOwned = async (owned: readonly PendingIssue[]): Promise<void> => {
		if (owned.length === 0) return;
		if (terminalFailure !== undefined) return rejectOwned(owned, terminalFailure);
		const publicIssue = owned.every(({ source }) => source === "public-new");
		if (activeHandle !== undefined && issuesHeld() && !installPreDrain && publicIssue) {
			for (const request of owned) holdIssue(request);
			return;
		}
		// Moves accepted before the drain found this epoch's author fence awaited (held across the install)
		// are refused before signing, exactly as a new one would be: nothing is signed, so nothing is lost.
		if (activeHandle !== undefined && !installPreDrain && authorFenceAwaited() && publicIssue) {
			rejectOwned(owned, new V3RoomAwaitingAuthorFence(activeHandle.epoch));
			return;
		}
		if (activeHandle === undefined || (adoptionHoldsIssues() && !installPreDrain)) {
			rejectOwned(owned, new TypeError("v3 room live plane is unavailable"));
			return;
		}
		const plane = activeHandle;
		for (const request of owned) {
			if (request.source !== "public-new") continue;
			if (request.writerEpoch !== undefined && request.writerEpoch !== plane.epoch) {
				rejectOwned(owned, new Error("writer change crossed epoch"));
				return;
			}
			const authorized = authorizeV3NewLocalOperation({ plane, operation: request.operation });
			if (!authorized.ok) {
				rejectOwned(
					owned,
					new TypeError(`v3 room new operation is not authorized: ${authorized.kind}: ${authorized.detail}`)
				);
				return;
			}
		}
		for (const request of owned) traceMark(request.logicalTime, "local");
		const issued = await plane
			.issueLocal({
				operations: Object.freeze(
					owned.map(({ logicalTime: selectedLogicalTime, operation }) =>
						Object.freeze({ logicalTime: selectedLogicalTime, operation })
					)
				),
				signRegisteredVertexDigest: input.signRegisteredVertexDigest,
				...(owned.length === 1 && owned[0]?.handBack !== undefined
					? {
							planEffect: Object.freeze({
								intent: owned[0].handBack.intent,
								kind: "hand-back" as const,
								sourceSequence: owned[0].handBack.sourceSequence,
							}),
						}
					: {}),
			})
			.catch((error: unknown) => {
				rejectOwned(owned, error);
				return undefined;
			});
		for (const request of owned) traceMark(request.logicalTime, "localEnd", true);
		if (activeMoveTrace !== undefined && issued?.ok === true)
			for (const request of owned)
				activeMoveTrace.bind(input.author.slice(0, 8), localMoveKey(input.author, request.logicalTime), issued.digest);
		if (issued === undefined) return;
		if (!issued.ok && issued.kind === "split-required") {
			const prefixLength = issued.prefixLength;
			if (
				typeof prefixLength !== "number" ||
				!Number.isSafeInteger(prefixLength) ||
				prefixLength < 1 ||
				prefixLength >= owned.length
			) {
				rejectOwned(owned, new TypeError("v3 room issue split was invalid"));
				return;
			}
			await issueOwned(owned.slice(0, prefixLength));
			await issueOwned(owned.slice(prefixLength));
			return;
		}
		// A batch whose FIRST move already passes the room's application state limit (the plane splits
		// off any admitted prefix as split-required): that move is refused typed, and the rest are judged
		// on their own (a later move that does not grow the state may still fit).
		if (!issued.ok && issued.kind === "application-state-limit" && owned.length > 1) {
			owned[0]?.reject(new V3RoomStateLimitRefused(issued.detail, roomStateLimitBytes));
			await issueOwned(owned.slice(1));
			return;
		}
		// A batch can fail malformed-input because of a later operation, not owned[0]. When v3-live
		// reports the exact failing operation index, issue any valid prefix in FIFO order, reject only
		// that malformed operation directly (no redundant plane.issueLocal call), and continue with the
		// untouched suffix. When no per-operation index is provided (legacy head-only mock/whole-batch
		// contract), reject the head operation directly and continue with the untouched suffix.
		if (!issued.ok && issued.kind === "malformed-input" && owned.length > 1) {
			const failedIndex: unknown = Reflect.get(issued, V3_LOCAL_ISSUE_MALFORMED_INDEX_SYMBOL);
			if (
				typeof failedIndex === "number" &&
				Number.isSafeInteger(failedIndex) &&
				failedIndex >= 0 &&
				failedIndex < owned.length
			) {
				if (failedIndex > 0) await issueOwned(owned.slice(0, failedIndex));
				owned[failedIndex]?.reject(new TypeError(`v3 room issue failed: ${issued.kind}: ${issued.detail}`));
				if (failedIndex + 1 < owned.length) await issueOwned(owned.slice(failedIndex + 1));
				return;
			}
			owned[0]?.reject(new TypeError(`v3 room issue failed: ${issued.kind}: ${issued.detail}`));
			await issueOwned(owned.slice(1));
			return;
		}
		if (!issued.ok) {
			const handBack = owned.length === 1 ? owned[0]?.handBack : undefined;
			rejectOwned(
				owned,
				handBack !== undefined
					? new V3RoomHandBackRefused(handBack, issued.kind, issued.detail)
					: issued.kind === "application-state-limit"
						? new V3RoomStateLimitRefused(issued.detail, roomStateLimitBytes)
						: new TypeError(`v3 room issue failed: ${issued.kind}: ${issued.detail}`)
			);
			return;
		}
		if (terminalFailure !== undefined) {
			rejectOwned(owned, terminalFailure);
			return;
		}
		if (acceptedOperationRows.get(issued.digest) === null) {
			rejectOwned(owned, new TypeError(PROJECTION_REFUSED_ISSUE));
			return;
		}
		if (owned.some((request) => request.handBack !== undefined)) await refreshHandBackListing().catch(() => undefined);
		// A new own move may supersede a listed given-back move of its identity (author order): refresh the
		// listing's supersession in the background, only while such a record is listed.
		else if (handBackSupersession !== undefined && handBackSupersession.head !== -1)
			void refreshHandBackListing().catch(() => undefined);
		try {
			if (!consumeV3WriteBehindPublished(plane, issued.digest)) {
				await publishAccepted(publicIssue ? plane : undefined);
			}
			// The final outbox read can itself race a terminal failure or a replacement.
			if (publicIssue) assertIssueCurrent(plane);
			for (const request of owned) traceMark(request.logicalTime, "published", true);
			const resolved: PendingIssueResolution = Object.freeze({ row: issued.digest, epoch: plane.epoch });
			for (const request of owned) request.resolve(resolved);
		} catch (error) {
			rejectOwned(owned, error);
		}
	};
	/**
	 * Issues moves (issueOwned); a given-back move's reissue is named to the own-move ledger.
	 * @param owned - The moves of one row.
	 * @returns Settles with the issue.
	 */
	const issueCarried = (owned: readonly PendingIssue[]): Promise<void> => {
		const [reissued] = owned;
		if (!ownMovesAccepted || owned.length !== 1 || reissued?.handBack === undefined) return issueOwned(owned);
		const carrier = { handBack: reissued.handBack, operations: encodeCanonical([reissued.operation]) };
		return issueCarrying(Object.freeze([Object.freeze(carrier)]), () => issueOwned(owned));
	};
	const drainSnapshot = async (snapshot: readonly PendingIssue[]): Promise<void> => {
		let offset = 0;
		while (offset < snapshot.length) {
			const head = snapshot[offset];
			if (head === undefined) return;
			const action = Reflect.get(head.operation, "action");
			if (typeof action !== "string" || !input.application.batchableOperationActions.includes(action)) {
				await issueCarried(Object.freeze([head]));
				offset += 1;
				continue;
			}
			let end = offset + 1;
			while (end < snapshot.length && end - offset < 16) {
				const candidate = snapshot[end];
				const candidateAction = Reflect.get(candidate?.operation ?? {}, "action");
				if (
					typeof candidateAction !== "string" ||
					!input.application.batchableOperationActions.includes(candidateAction) ||
					candidate?.source !== head.source ||
					candidate?.group !== head.group
				) {
					break;
				}
				end += 1;
			}
			await issueCarried(Object.freeze(snapshot.slice(offset, end)));
			offset = end;
		}
	};
	const scheduleDrain = (): void => {
		if (drainScheduled || draining || pendingIssues.length === 0) return;
		drainScheduled = true;
		drainPromise = Promise.resolve().then(async (): Promise<void> => {
			drainScheduled = false;
			draining = true;
			const snapshot = Object.freeze(pendingIssues);
			pendingIssues = [];
			if (activeMoveTrace !== undefined) for (const request of snapshot) traceMark(request.logicalTime, "drain");
			// Issuing through publication is the host's foreground: co-located
			// background walks defer their host turns until this drain joins.
			const releaseForeground = beginForegroundWork();
			// The preparation shares this thread and, once this drain is registered, no longer slices: aborted, it
			// stops at its next boundary instead of running to its end before the move's next host turn.
			if (recipientSpeculativePrepare?.progress.began === true)
				recipientSpeculativePrepare.controller.abort(
					new TypeError("recipient speculative recovery prepare superseded by a local move")
				);
			try {
				await drainSnapshot(snapshot);
			} finally {
				releaseForeground();
				// A resolved caller's operation remains in this frozen snapshot until
				// the complete drain joins. Do not refund that still-retained custody.
				// A request held for an adoption keeps it until its own drain (or its hold expiry).
				for (const request of snapshot) if (!heldIssues.includes(request)) request.releasePublicInput?.();
				draining = false;
				if (pendingIssues.length > 0) scheduleDrain();
			}
		});
	};
	const drainPendingIssues = async (): Promise<void> => {
		for (;;) {
			if (pendingIssues.length > 0) scheduleDrain();
			await drainPromise;
			if (!drainScheduled && !draining && pendingIssues.length === 0) return;
		}
	};
	const waitForMigrationFollowers = async (): Promise<void> => {
		for (;;) {
			const selected = [...migrationFollowers];
			if (selected.length === 0) return;
			const results = await Promise.all(selected);
			for (const follower of selected) migrationFollowers.delete(follower);
			const failed = results.find((result) => !result.ok);
			if (failed !== undefined && !failed.ok) throw failed.reason;
		}
	};
	const acceptedIdentityRows = (): Map<string, Uint8Array> => {
		const rows = new Map<string, Uint8Array>();
		for (const vertex of acceptedVertices.values()) {
			if (redirectSource !== undefined && vertex.objectId !== input.objectId) continue;
			for (const accepted of expand(vertex) ?? []) {
				const action = Reflect.get(accepted.operation, "action");
				if (typeof action !== "string" || !input.application.batchableOperationActions.includes(action)) continue;
				const identity = input.application.displacedOperationIdentity(accepted.operation);
				if (typeof identity !== "string" || identity.length === 0) {
					throw new TypeError("v3 room displaced operation identity is invalid");
				}
				const key = `${accepted.author}\u0000${action}\u0000${identity}`;
				const encoded = encodeCanonical(accepted.operation);
				const prior = rows.get(key);
				if (prior !== undefined && !sameBytes(prior, encoded)) {
					throw new TypeError("v3 room accepted operation identity conflicts");
				}
				rows.set(key, encoded);
			}
		}
		return rows;
	};
	const migrationImportIdentityRows = (): Map<string, Uint8Array> => {
		const rows = new Map<string, Uint8Array>();
		if (redirectSource === undefined) return rows;
		const decision = redirectSource.activation.decision;
		const importCount = decision.targetImportOperationCount;
		const importDigest = decision.targetImportOperationsDigest;
		const importAuthor = decision.targetCreatorAuthor;
		if (
			!Number.isSafeInteger(importCount) ||
			(importCount as number) < 0 ||
			typeof importDigest !== "string" ||
			typeof importAuthor !== "string"
		) {
			throw new TypeError("v3 room migration import authority is invalid");
		}
		const imports = acceptedOperationSnapshot()
			.filter(({ operation }) => {
				const action = Reflect.get(operation, "action");
				return typeof action === "string" && input.application.batchableOperationActions.includes(action);
			})
			.slice(0, importCount as number);
		if (
			imports.length !== importCount ||
			digest("ts-drp/v3-room-migration-import/v1", encodeCanonical(imports.map(({ operation }) => operation))) !==
				importDigest
		) {
			throw new TypeError("v3 room migration import prefix differs");
		}
		for (const accepted of imports) {
			const action = Reflect.get(accepted.operation, "action");
			if (accepted.author !== importAuthor || typeof action !== "string") {
				throw new TypeError("v3 room migration import author is invalid");
			}
			const identity = input.application.displacedOperationIdentity(accepted.operation);
			if (typeof identity !== "string" || identity.length === 0) {
				throw new TypeError("v3 room migration import identity is invalid");
			}
			const key = `${accepted.author}\u0000${action}\u0000${identity}`;
			const encoded = encodeCanonical(accepted.operation);
			const prior = rows.get(key);
			if (prior !== undefined && !sameBytes(prior, encoded)) {
				throw new TypeError("v3 room migration import identity conflicts");
			}
			rows.set(key, encoded);
		}
		return rows;
	};
	/**
	 * Decision row 119: a plan entry's key, its row's room and sequence (the store's
	 * settlementEntrySourceRoom; undefined room: this room's own row). A redirected session's own lineage
	 * starts at 0 in the target, so its own rows and its source room's rows share ordinals.
	 */
	const settlementRowKey = (room: string | undefined, sequence: number): string => `${room ?? ""}\u0000${sequence}`;
	const settlementEntryKey = (entry: RoomSettlementPlanEntry): string =>
		settlementRowKey(settlementEntrySourceRoom(entry), entry.sourceSequence);
	type RoomReplacementEffect = Readonly<{
		readonly fromIntent: number;
		readonly intentDigest: Uint8Array;
		readonly kind: "replacement";
		readonly sourceSequence: number;
		readonly throughIntent: number;
	}>;
	/** A replay the Writer's admission refused was given back (or, with no free record, left live). */
	const SETTLEMENT_REPLAY_SETTLED = Object.freeze({ ok: false as const, kind: "replay-settled" as const });
	type RoomSettlementIssueResult =
		| Awaited<ReturnType<RoomPlaneHandle["issueLocal"]>>
		| typeof SETTLEMENT_REPLAY_SETTLED
		| null;
	let settlementStatusSnapshot: V3RoomSettlementStatus | undefined;
	// The Writer's undelivered own moves (V3RoomLocalBacklogFull) as of its last plan write, and the
	// displaced rows of the last rebase scan that counted them.
	let settlementBacklog = 0;
	// The plan's undelivered moves whose newest row exists (a replacement, or a consumed hand-back
	// record's reissue), as of that write: they leave the backlog once a creator row reaches every such
	// row (settlementBacklogNow).
	let settlementPendingRows: readonly Readonly<{ rows: readonly number[]; moves: number }>[] = [];
	// Of those, the given-back moves still listed (unconsumed hand-back records), for V3RoomLocalBacklogFull.
	let settlementHandBackSlots = 0;
	const unconsumedHandBacks = (plan: RoomSettlementPlan | null): number =>
		(plan?.handBacks ?? []).filter((record) => record.reissueSequence === null).length;
	// The epoch whose author fence the last drain awaits (settlementAuthorFenceDecision "await-fence"):
	// new moves in it are refused (V3RoomAwaitingAuthorFence) until an install fences. Each drain
	// decides again; a later epoch clears it.
	let authorFenceAwaitedEpoch: number | undefined;
	const authorFenceAwaited = (): boolean =>
		authorFenceAwaitedEpoch !== undefined && authorFenceAwaitedEpoch === activeHandle?.epoch;
	const setAuthorFenceAwaited = (epoch: number | undefined): void => {
		authorFenceAwaitedEpoch = epoch;
		if (settlementStatusSnapshot !== undefined && settlementStatusSnapshot.awaitingFence !== authorFenceAwaited())
			settlementStatusSnapshot = Object.freeze({ ...settlementStatusSnapshot, awaitingFence: authorFenceAwaited() });
	};
	// The last drain's frontier classification of unproven retained rows, by source sequence.
	let retainedUnproven: ReadonlyMap<number, "awaiting-frontier" | "never" | "provable" | undefined> = new Map();
	// The displaced own rows of the last rebase scan, each with its number of moves (intents).
	let settlementDisplaced: ReadonlyMap<number, number> = new Map();
	// The displaced sources of the last rebase scan (recordSettlementStatus), for a status recomputed
	// after the same drain resolves retained rows.
	let settlementSources: readonly DisplacedSource[] = [];
	// The backlog V3RoomLocalBacklogFull bounds, in moves: settlementBacklogMoves (issuance-store).
	const settlementBacklogOf = settlementBacklogMoves;
	const recordSettlementBacklog = (plan: RoomSettlementPlan | null): void => {
		const backlog = settlementBacklogOf(plan, settlementDisplaced);
		settlementBacklog = backlog.fixed;
		settlementPendingRows = backlog.pending;
	};
	/**
	 * The own-move view after a settlement drain (and, at open, its hydration): every own move is where
	 * the drain's scan and plan put it (this epoch's rows, a displaced or retained row, a hand-back
	 * record), or it settled, or the plan's expire policy ended it (reported).
	 * @param sources - The drain's scan: this author's displaced and retained rows.
	 * @param plan - The durable plan after the drain.
	 */
	const handBackRoom = (plan: RoomSettlementPlan, record: RoomHandBack): string | undefined => {
		// A record names its source row by sequence and digest: the digest tells the rooms' rows apart.
		const entry = plan.entries.find(
			(candidate) =>
				candidate.sourceSequence === record.sourceSequence && sameBytes(candidate.sourceDigest, record.sourceDigest)
		);
		return entry === undefined ? undefined : settlementEntrySourceRoom(entry);
	};
	const reconcileOwnMoves = (sources: readonly DisplacedSource[], plan: RoomSettlementPlan | null): void => {
		if (!ownMovesAccepted || ownMoves === undefined) return;
		const ownCurrentRows: (OwnMoveRow & Readonly<{ reached: boolean }>)[] = [];
		for (const vertex of acceptedVertices.values()) {
			const row = ownRowOf(vertex);
			if (row !== undefined)
				ownCurrentRows.push(Object.freeze({ ...row, reached: creatorReachedOwnSequences.has(row.sequence) }));
		}
		const exits = ownMoves.reconcile({
			epoch: successorProjectionAuthority?.epoch ?? 0,
			ownCurrentRows,
			sources: sources.map((source) =>
				Object.freeze({
					authorSequence: ownMoveSequence(source.sourceObjectId, source.authorSequence),
					epoch: source.epoch,
					intents: source.intents,
				})
			),
			plan:
				plan === null
					? null
					: Object.freeze({
							entries: plan.entries.map((entry) =>
								settlementEntrySourceRoom(entry) === undefined
									? entry
									: Object.freeze({
											...entry,
											sourceSequence: ownMoveSequence(settlementEntrySourceRoom(entry), entry.sourceSequence),
										})
							),
							handBacks: (plan.handBacks ?? []).map((record) =>
								Object.freeze({
									sourceSequence: record.sourceSequence,
									rowSequence: ownMoveSequence(handBackRoom(plan, record), record.sourceSequence),
									intent: record.intent,
									...(record.originSequence === undefined ? {} : { originSequence: record.originSequence }),
									operation: decodeCanonical(record.exactCanonicalOperationBytes) as Readonly<Record<string, unknown>>,
									reissueSequence: record.reissueSequence,
								})
							),
							...(plan.reissueOrigins === undefined ? {} : { reissueOrigins: plan.reissueOrigins }),
						}),
			superseded: new Set(handBackSupersession?.superseded.keys()),
		});
		refreshView();
		reportOwnMoveExits(exits);
	};
	// The plan's backlog now: a pending move whose newest rows a creator row reached is delivered.
	const settlementBacklogNow = (): number => {
		let undelivered = settlementBacklog;
		for (const move of settlementPendingRows)
			if (!move.rows.every((sequence) => creatorReachedOwnSequences.has(sequence))) undelivered += move.moves;
		return undelivered;
	};
	// Durable author order per identity (track 46): for each unconsumed hand-back record of a move with a
	// displacement identity, the newest own issued row of that identity with a later ORIGIN (a reissue of
	// another given-back move has a high sequence but an older origin, so a row's origin is read through
	// reissueOrigins, the replacement links and, for a reissued move given back again, its record:
	// settlementOwnRowOrigin; else that move would supersede itself). Computed before a plan write's listing is published and
	// after own issues, memoized by plan revision and lineage head; the issued rows' identity keys are kept
	// (rowIdentities) so a refresh reads only rows it has not seen. settlementStatus() is polled every
	// second and never reads issued rows.
	type HandBackSupersededBy = NonNullable<V3RoomSettlementStatus["undelivered"][number]["supersededBy"]>;
	let handBackSupersession:
		| Readonly<{ revision: number; head: number; superseded: ReadonlyMap<string, HandBackSupersededBy> }>
		| undefined;
	const rowIdentities = new Map<
		number,
		readonly Readonly<{ key: string; operation: Readonly<Record<string, unknown>>; bytes: Uint8Array }>[]
	>();
	// The lowest row each caller of newerOwnMovesOf still reads (the hand-back listing, the drain; none:
	// infinity): rowIdentities keeps every row from the lower of the two.
	const supersessionFloors = { "hand-back": Number.POSITIVE_INFINITY, "drain": Number.POSITIVE_INFINITY };
	const setSupersessionFloor = (owner: keyof typeof supersessionFloors, floor: number): void => {
		supersessionFloors[owner] = floor;
		const lowest = Math.min(supersessionFloors["hand-back"], supersessionFloors.drain);
		for (const sequence of [...rowIdentities.keys()]) if (sequence < lowest) rowIdentities.delete(sequence);
	};
	const handBackKeyOf = (record: Pick<RoomHandBack, "intent" | "sourceSequence">): string =>
		`${record.sourceSequence}:${record.intent}`;
	const displacementKeyOf = (operation: Readonly<Record<string, unknown>>): string | undefined => {
		const action = Reflect.get(operation, "action");
		if (typeof action !== "string" || input.application.displacementPolicies[action] !== "rebase") return undefined;
		try {
			const identity = input.application.displacedOperationIdentity(operation);
			return typeof identity === "string" && identity.length !== 0 ? `${action}\u0000${identity}` : undefined;
		} catch {
			return undefined;
		}
	};
	const ownRowIdentities = (
		preimage: Uint8Array
	): readonly Readonly<{ key: string; operation: Readonly<Record<string, unknown>>; bytes: Uint8Array }>[] => {
		let operation: unknown;
		try {
			operation = Reflect.get(decodeCanonical(preimage) as object, "operation");
		} catch {
			return [];
		}
		if (operation === null || typeof operation !== "object" || Array.isArray(operation)) return [];
		const batch = Reflect.get(operation, "action") === "applicationBatch" ? Reflect.get(operation, "batch") : undefined;
		const entries = batch !== null && typeof batch === "object" ? Reflect.get(batch, "entries") : undefined;
		const operations = Array.isArray(entries)
			? entries.map((entry: unknown) =>
					entry !== null && typeof entry === "object" ? Reflect.get(entry, "operation") : undefined
				)
			: [operation];
		return operations.flatMap((child: unknown) => {
			if (child === null || typeof child !== "object" || Array.isArray(child)) return [];
			const value = child as Readonly<Record<string, unknown>>;
			const key = displacementKeyOf(value);
			return key === undefined
				? []
				: [Object.freeze({ key, operation: Object.freeze(value), bytes: encodeCanonical(value) })];
		});
	};
	/**
	 * Decision row 120: the one supersession rule of the hand-back listing and the settlement drain. For
	 * each candidate move (its displacement key, its origin and its operation), the author's newest own
	 * issued row (by origin, then sequence) of the same key whose origin is later than the candidate's and
	 * whose operation differs from it, or undefined when there is none. A row carrying the candidate's own
	 * operation is never a supersession: it is that move, or an older carrier of it whose origin the plan no
	 * longer links (track 46 known issue: a pruned carrier reads as a move of its own), and a newer move
	 * equal to it settles the same value. The issued rows' identity keys are memoized (rowIdentities), so a
	 * call reads only the rows it has not seen; rows below both callers' floors are dropped.
	 * @param owner - The caller (its floor).
	 * @param plan - The durable plan (origins: settlementOwnRowOrigin).
	 * @param candidates - The moves to judge.
	 * @returns The lineage head read, and each candidate's superseding move, in order.
	 */
	const readDurableIssuedHead = async (
		knownLineage?: Readonly<{ exhausted: boolean; next: number }>
	): Promise<number> => (await readDurableIssuedLineage(settlementScope, knownLineage)).next;
	const newerOwnMovesOf = async (
		owner: keyof typeof supersessionFloors,
		plan: RoomSettlementPlan | null,
		candidates: readonly Readonly<{ key: string; origin: number; operation: Readonly<Record<string, unknown>> }>[]
	): Promise<Readonly<{ head: number; newer: readonly (HandBackSupersededBy | undefined)[] }>> => {
		const from =
			candidates.length === 0 ? Number.POSITIVE_INFINITY : Math.min(...candidates.map(({ origin }) => origin)) + 1;
		setSupersessionFloor(owner, from);
		const head = await readDurableIssuedHead();
		if (candidates.length === 0) return Object.freeze({ head, newer: Object.freeze([]) });
		for (let sequence = from; sequence < head; sequence++) {
			if (rowIdentities.has(sequence)) continue;
			const row = await issuanceStore.readIssued(settlementScope, sequence);
			rowIdentities.set(sequence, row === null ? [] : ownRowIdentities(row.envelope.canonicalPreimageBytes));
		}
		const keys = new Set(candidates.map(({ key }) => key));
		const rows: Readonly<{
			key: string;
			origin: number;
			sequence: number;
			operation: Readonly<Record<string, unknown>>;
			bytes: Uint8Array;
		}>[] = [];
		for (const [sequence, identities] of rowIdentities) {
			if (sequence < from || sequence >= head) continue;
			let origin: number | undefined;
			for (const { key, operation, bytes } of identities) {
				if (!keys.has(key)) continue;
				origin ??= settlementOwnRowOrigin(plan, sequence);
				rows.push({ key, origin, sequence, operation, bytes });
			}
		}
		const newer = candidates.map(({ key, origin, operation }) => {
			const own = encodeCanonical(operation);
			let found: (typeof rows)[number] | undefined;
			for (const row of rows) {
				if (row.key !== key || row.origin <= origin || sameBytes(row.bytes, own)) continue;
				if (
					found === undefined ||
					row.origin > found.origin ||
					(row.origin === found.origin && row.sequence >= found.sequence)
				)
					found = row;
			}
			return found === undefined
				? undefined
				: Object.freeze({ authorSequence: found.sequence, operation: found.operation });
		});
		return Object.freeze({ head, newer: Object.freeze(newer) });
	};
	/**
	 * Recomputes which listed hand-back records a later own move of the same identity supersedes
	 * (newerOwnMovesOf, the rule the settlement drain also declines by).
	 * @param plan - The durable plan whose listing is about to be published.
	 */
	const refreshHandBackSupersession = async (plan: RoomSettlementPlan | null): Promise<void> => {
		const revision = plan?.revision ?? -1;
		const keyed = (plan?.handBacks ?? []).flatMap((record) => {
			if (record.reissueSequence !== null) return [];
			let operation: unknown;
			try {
				operation = decodeCanonical(record.exactCanonicalOperationBytes);
			} catch {
				return [];
			}
			if (operation === null || typeof operation !== "object" || Array.isArray(operation)) return [];
			const move = operation as Readonly<Record<string, unknown>>;
			const key = displacementKeyOf(move);
			return key === undefined
				? []
				: [{ record, key, origin: record.originSequence ?? record.sourceSequence, operation: move }];
		});
		if (keyed.length === 0) {
			setSupersessionFloor("hand-back", Number.POSITIVE_INFINITY);
			handBackSupersession = Object.freeze({ revision, head: -1, superseded: new Map() });
			return;
		}
		const head = await readDurableIssuedHead();
		// Plan revisions and the durable issued head only grow: a refresh never replaces a newer one.
		if (
			handBackSupersession !== undefined &&
			(handBackSupersession.revision > revision ||
				(handBackSupersession.revision === revision && handBackSupersession.head >= head))
		)
			return;
		const judged = await newerOwnMovesOf("hand-back", plan, keyed);
		const superseded = new Map<string, HandBackSupersededBy>();
		keyed.forEach(({ record }, index) => {
			const later = judged.newer[index];
			if (later !== undefined) superseded.set(handBackKeyOf(record), later);
		});
		if (
			handBackSupersession !== undefined &&
			(handBackSupersession.revision > revision ||
				(handBackSupersession.revision === revision && handBackSupersession.head >= judged.head))
		)
			return;
		handBackSupersession = Object.freeze({ revision, head: judged.head, superseded });
	};
	/**
	 * The given-back moves: the plan's unconsumed hand-back records (written with the window's expiry or
	 * the frontier resolution, consumed by the reissued row's own issuance transaction), in the author's
	 * order (the plan keeps records sorted by origin), each with its origin and, from the last
	 * supersession refresh of this plan revision, the newer move of its identity that supersedes it.
	 * @param plan - The durable plan.
	 * @returns The listing, oldest first.
	 */
	const handBackListing = (plan: RoomSettlementPlan | null): V3RoomSettlementStatus["undelivered"] => {
		const superseded =
			handBackSupersession?.revision === (plan?.revision ?? -1) ? handBackSupersession.superseded : undefined;
		return Object.freeze(
			(plan?.handBacks ?? [])
				.filter((record) => record.reissueSequence === null)
				.map((record) => {
					const supersededBy = superseded?.get(handBackKeyOf(record));
					return Object.freeze({
						...(record.reason === undefined ? {} : { reason: record.reason }),
						vertexDigest: hex(record.sourceDigest),
						epoch: record.sourceEpoch,
						operations: Object.freeze([
							Object.freeze(decodeCanonical(record.exactCanonicalOperationBytes) as Record<string, unknown>),
						]),
						handBack: Object.freeze({ sourceSequence: record.sourceSequence, intent: record.intent }),
						originSequence: record.originSequence ?? record.sourceSequence,
						...(supersededBy === undefined ? {} : { supersededBy }),
					});
				})
		);
	};
	// The window's moves of the last plan merge that no free hand-back record fitted (expected 0).
	let windowDeferredMoves = 0;
	// The own rows holding them: past the window, unreplaced and not given back.
	let windowDeferredRows: ReadonlySet<number> = new Set();
	/**
	 * Settlement status `deferred` (a safety net, expected 0): the window's unrecorded moves, plus, while
	 * no hand-back record is free for them, the moves of retained rows still unresolved (the frontier
	 * resolution keeps such a row retained when its records do not fit).
	 * @param plan - The durable plan.
	 * @returns The deferred moves.
	 */
	const deferredMovesOf = (plan: RoomSettlementPlan | null): number => {
		const unconsumed = (plan?.handBacks ?? []).filter((record) => record.reissueSequence === null).length;
		const free = SETTLEMENT_HAND_BACK_LIMITS.maxRecords - unconsumed;
		let retained = 0;
		for (const entry of plan?.entries ?? []) {
			if (entry.sourceContextDigest === undefined || entry.disposition !== "manual-review") continue;
			const moves = Math.max(1, settlementDisplaced.get(entry.sourceSequence) ?? 1);
			if (moves > free) retained += moves;
		}
		return windowDeferredMoves + retained;
	};
	// The plan revision of the published listing: a slower refresh never publishes an older plan.
	let listedRevision = -1;
	const refreshHandBackListing = async (): Promise<void> => {
		const plan = await issuanceStore.readSettlementPlan(settlementScope);
		await refreshHandBackSupersession(plan);
		if ((plan?.revision ?? -1) < listedRevision) return;
		listedRevision = plan?.revision ?? -1;
		recordSettlementBacklog(plan);
		settlementHandBackSlots = unconsumedHandBacks(plan);
		if (settlementStatusSnapshot !== undefined)
			settlementStatusSnapshot = Object.freeze({
				...settlementStatusSnapshot,
				undelivered: handBackListing(plan),
				deferred: deferredMovesOf(plan),
				awaitingFence: authorFenceAwaited(),
			});
	};
	/**
	 * Declines one given-back move: ONE plan write (compare-and-swap on the plan revision) drops exactly
	 * that unconsumed record and nothing else; the store refuses any other change in a decline write.
	 * The source's entry stays as it is (an expired, handed-back source is never replayed). A reissued
	 * row consuming the record races only through the store: whichever transaction commits first wins,
	 * and the other sees the record consumed (this call reports "consumed") or absent (the reissue is
	 * refused, its record unavailable). Runs as a lifetime transition, so never inside an install's drain.
	 * @param handBack - The record's key.
	 * @returns The outcome.
	 */
	const declineSettlementHandBack = async (handBack: V3RoomHandBack): Promise<V3RoomHandBackDecline> => {
		for (let attempt = 1; ; attempt++) {
			assertSessionOpen();
			const current = await issuanceStore.readSettlementPlan(settlementScope);
			const record = current?.handBacks?.find(
				(value) => value.sourceSequence === handBack.sourceSequence && value.intent === handBack.intent
			);
			if (current === null || record === undefined || record.reissueSequence !== null) {
				await refreshHandBackListing();
				return Object.freeze({ kind: record === undefined ? ("absent" as const) : ("consumed" as const), handBack });
			}
			const remaining = (current.handBacks ?? []).filter((value) => value !== record);
			const { handBacks: _declined, ...rest } = current;
			try {
				await issuanceStore.transactWriteSettlementPlan({
					expectedRevision: current.revision,
					scope: settlementScope,
					declineHandBack: handBack,
					plan: Object.freeze({
						...rest,
						revision: current.revision + 1,
						...(remaining.length === 0 ? {} : { handBacks: Object.freeze(remaining) }),
					}),
				});
			} catch (error) {
				// A concurrent plan write (a reissue consuming another record) moved the revision: read again.
				if (attempt < 8 && Reflect.get(Object(error), "code") === "ISSUANCE_RETRY_REQUIRED") continue;
				throw error;
			}
			await refreshHandBackListing();
			return Object.freeze({ kind: "declined" as const, handBack });
		}
	};
	// This author's moves of the source room that nothing proves either accepted or never accepted there.
	let unprovenMoves: NonNullable<V3RoomSettlementStatus["unproven"]> = Object.freeze([]);
	/**
	 * This author's source-room rows the target must not send, whatever became of their value since:
	 * - the source room had accepted the row, so the moved state already has what it did (the source's last
	 *   epoch: the rows the signed move took over; an earlier one: its creator-signed frontier, unless the
	 *   author's own plan there still owes the row);
	 * - its move went on in a later row of the source room (replaced there, or given back there and offered
	 *   again): that row carries it;
	 * - neither is proven. Sending it could put an old move over a newer one, so it is not sent and the
	 *   application is told (settlementStatus().unproven).
	 * Every other row the source room never accepted; it is sent.
	 * @param sources - The current rebase scan.
	 * @param current - This room's durable plan: a row it already replaced stays as it is.
	 * @returns The source sequences.
	 */
	const settledInSourceRoom = async (
		sources: readonly DisplacedSource[],
		current: RoomSettlementPlan | null
	): Promise<ReadonlySet<number>> => {
		const begun = new Set(
			(current?.entries ?? [])
				.filter(
					(entry) =>
						settlementEntrySourceRoom(entry) !== undefined &&
						(entry.replacementSequence !== null || entry.replacementProgress !== undefined)
				)
				.map((entry) => entry.sourceSequence)
		);
		const external = sources.filter(
			(source) =>
				source.sourceObjectId !== undefined && source.intents.length !== 0 && !begun.has(source.authorSequence)
		);
		if (redirectSource === undefined || external.length === 0) return new Set();
		const { acceptedRows, activation } = redirectSource;
		const plan = await redirectSource.issuanceStore.readSettlementPlan(
			Object.freeze({ author: input.author, objectId: activation.decision.sourceObjectId as string })
		);
		const givenBack = new Set(
			(plan?.handBacks ?? []).filter((record) => record.reissueSequence === null).map((record) => record.sourceSequence)
		);
		const entries = new Map(
			(plan?.entries ?? [])
				.filter((entry) => settlementEntrySourceRoom(entry) === undefined)
				.map((entry) => [entry.sourceSequence, entry] as const)
		);
		const outcome = (source: DisplacedSource): "settled" | "owed" | "unproven" => {
			if (source.sourceStanding === "last-epoch")
				return acceptedRows.vertexDigests.has(source.vertexDigest)
					? "settled"
					: acceptedRows.complete
						? "owed"
						: "unproven";
			const entry = entries.get(source.authorSequence);
			if (entry !== undefined) {
				if (entry.replacementSequence !== null) return "settled";
				if (entry.disposition === "expire") return givenBack.has(source.authorSequence) ? "owed" : "settled";
				if (entry.disposition === "committed" || entry.disposition === "inherited") return "settled";
				// Sent again only in part.
				if ((entry.replacementProgress?.chunks.length ?? 0) !== 0) return "unproven";
				// Retained by an install that skipped epochs. The source room resolves it from its signed frontier in a
				// later step, which the move may precede: the same proof decides here.
				if (entry.sourceContextDigest !== undefined)
					return source.sourceProof === undefined
						? "unproven"
						: source.sourceProof === "committed"
							? "settled"
							: "owed";
				// Any other entry is a row whose epoch the creator closed without it.
				return "owed";
			}
			if (source.sourceStanding === "within") return "settled";
			return source.sourceStanding === "beyond" ? "owed" : "unproven";
		};
		const unproven = external.filter((source) => outcome(source) === "unproven");
		unprovenMoves = Object.freeze(
			unproven.map((source) =>
				Object.freeze({
					vertexDigest: source.vertexDigest,
					epoch: source.epoch,
					operations: Object.freeze(source.intents.map((intent) => intent.operation)),
				})
			)
		);
		return new Set(external.filter((source) => outcome(source) !== "owed").map((source) => source.authorSequence));
	};
	const authenticatedSettlementInheritance = (
		sources: readonly DisplacedSource[]
	): Promise<ReadonlyMap<number, NonNullable<RoomSettlementPlanEntry["inheritance"]>>> => {
		const result = new Map<number, NonNullable<RoomSettlementPlanEntry["inheritance"]>>();
		if (
			redirectSource === undefined ||
			retainedPrefixClosed ||
			input.application.migration?.inheritAuthenticatedState !== true ||
			// An own row never inherits; the record is gone once the target's first epoch closed.
			!sources.some((source) => source.sourceObjectId !== undefined && source.intents.length !== 0)
		)
			return Promise.resolve(result);
		const decision = redirectSource.activation.decision;
		const acceptedRecord = acceptedOperationSnapshot().find(
			(row) => row.vertexDigest === decision.migrationRecordVertexDigest
		);
		const record = acceptedRecord === undefined ? undefined : migrationRecord(acceptedRecord.operation.record);
		if (
			acceptedRecord === undefined ||
			record === undefined ||
			record.version !== 2 ||
			acceptedRecord.author !== decision.targetCreatorAuthor ||
			digest("ts-drp/v3-room-migration-record/v1", encodeCanonical(record)) !== decision.migrationRecordDigest
		)
			throw new TypeError("v3 room inheritance record authority is unavailable");
		const stateBytes = migrationRecordStateBytes(record);
		const codec =
			record.sourceBlueprintDigest === record.targetBlueprintDigest
				? input.application.migration
				: input.application.migration.upgradeSource;
		const imports = migrationImportIdentityRows();
		const inheritance = Object.freeze({
			sourceObjectId: record.sourceObjectId as string,
			targetObjectId: input.objectId,
			targetAuthor: acceptedRecord.author,
			targetAuthorSequence: acceptedRecord.authorSequence,
			targetVertexDigest: bytes(acceptedRecord.vertexDigest),
		});
		for (const source of sources) {
			if (
				source.intents.length === 0 ||
				isDisplacedAcl(source) ||
				!source.intents.every(({ operation }) => {
					if (
						codec?.containsInheritedOperation?.(operation, stateBytes, {
							sourceAuthor: source.author,
						}) === true
					)
						return true;
					const action = operation.action;
					if (typeof action !== "string" || !input.application.batchableOperationActions.includes(action)) return false;
					const identity = input.application.displacedOperationIdentity(operation);
					const imported = imports.get(`${acceptedRecord.author}\u0000${action}\u0000${identity}`);
					return imported !== undefined && sameBytes(imported, encodeCanonical(operation));
				})
			)
				continue;
			// This is reversible plan metadata, not completion authority. The original
			// held native census reopens every source/target byte before the mandatory
			// fence, successful delivery and authenticated retirement.
			result.set(source.authorSequence, inheritance);
		}
		return Promise.resolve(result);
	};
	/**
	 * Decision row 60 (R5): the completed local entries whose own source row authenticated
	 * pruning has removed (the store reads it as pruned). Only an entry that is not in the
	 * current rebase scan, names a local source and has its replacement issued (or expired);
	 * an incomplete, manual-review, inherited or migrated entry is always kept.
	 * @param current - The durable plan before this merge.
	 * @param sources - The current rebase scan.
	 * @returns The source sequences whose entries the merge drops.
	 */
	const completedSettlementSourcesPruned = async (
		current: RoomSettlementPlan | null,
		sources: readonly DisplacedSource[]
	): Promise<ReadonlySet<number>> => {
		const pruned = new Set<number>();
		for (const entry of current?.entries ?? []) {
			if (
				entry.sourceObjectId !== undefined ||
				entry.inheritance !== undefined ||
				// An own entry; only an own scanned row is its source (decision row 119).
				sources.some(
					(source) => source.sourceObjectId === undefined && source.authorSequence === entry.sourceSequence
				) ||
				(entry.disposition !== "expire" &&
					entry.disposition !== "committed" &&
					(entry.disposition === "manual-review" ||
						entry.disposition === "inherited" ||
						entry.replacementSequence === null))
			)
				continue;
			if ((await issuanceStore.readIssued(settlementScope, entry.sourceSequence)) === null)
				pruned.add(entry.sourceSequence);
		}
		return pruned;
	};
	/**
	 * The settlement window: the displaced own moves this install no longer replaces. A move waits from
	 * the epoch of its first row (found through the plan's replacement links back from the displaced
	 * row; a link whose source row is already retired is older than the window). Once it has waited
	 * V3_SETTLEMENT_OWN_WINDOW_EPOCHS epochs, the unreplaced displaced row is resolved as expired and the
	 * move is given back to the application (settlementStatus().undelivered). Only rows the creator's
	 * signed frontier classifies displaced qualify: their epochs closed without them, so neither they nor
	 * any earlier row of the same move can ever be admitted, and no replacement of them is signed after.
	 * @param current - The durable plan before this merge.
	 * @param sources - The current rebase scan.
	 * @returns The source sequences the merge resolves as expired.
	 */
	const settlementWindowExpired = async (
		current: RoomSettlementPlan | null,
		sources: readonly DisplacedSource[]
	): Promise<ReadonlySet<number>> => {
		const expired = new Set<number>();
		const active = activeHandle?.epoch;
		if (active === undefined) return expired;
		for (const source of sources) {
			if (!source.frontierDisplaced || source.intents.length === 0 || source.sourceObjectId !== undefined) continue;
			// An own row's entry: no external room (decision row 119).
			const prior = current?.entries.find(
				(entry) =>
					entry.sourceSequence === source.authorSequence &&
					entry.sourceObjectId === undefined &&
					entry.inheritance === undefined
			);
			if (
				prior !== undefined &&
				(prior.replacementSequence !== null ||
					prior.replacementProgress !== undefined ||
					prior.transformRefusal !== undefined ||
					prior.sourceContextDigest !== undefined ||
					prior.sourceObjectId !== undefined ||
					prior.inheritance !== undefined ||
					(prior.disposition !== "rebase" && prior.disposition !== "transform" && prior.disposition !== "expire"))
			)
				continue;
			// A move the application's policy itself expires is not given back.
			const policy = settlementDisposition(source);
			if (policy !== "rebase" && policy !== "transform") continue;
			let origin = source.epoch;
			let sequence = source.authorSequence;
			let retired = false;
			for (let depth = 0; depth <= 64 && !retired; depth++) {
				// A reissued row (a reissueOrigins entry) starts the move's chain again: a reissue gets a fresh
				// window; only order and identity use the move's origin (settlementMoveOrigin).
				if (current?.reissueOrigins?.some((entry) => entry.reissueSequence === sequence) === true) break;
				const link = current?.entries.find(
					(entry) =>
						entry.sourceObjectId === undefined &&
						(entry.replacementSequence === sequence ||
							entry.replacementProgress?.chunks.some((chunk) => chunk.replacementSequence === sequence) === true)
				);
				if (link === undefined) break;
				const row = await issuanceStore.readIssued(settlementScope, link.sourceSequence);
				const epoch =
					row === null
						? undefined
						: Reflect.get(decodeCanonical(row.envelope.canonicalPreimageBytes) as object, "epoch");
				if (typeof epoch !== "number" || !Number.isSafeInteger(epoch)) retired = true;
				else origin = Math.min(origin, epoch);
				sequence = link.sourceSequence;
			}
			if (retired || origin <= active - V3_SETTLEMENT_OWN_WINDOW_EPOCHS) expired.add(source.authorSequence);
		}
		return expired;
	};
	/**
	 * Rule R's source authority (SettlementSourceAuthority): the owed entries this merge adds for rows of
	 * the epoch the active plane just closed join that epoch's record, written in this same plan write
	 * (a new record holds the plane's displaced source authority, settlementSourceAuthority). A row rule R
	 * defers past the next install is then replaced from the record, by a live plane or one that reopens
	 * cold, which holds no authority kept from a live predecessor. The record leaves with its last owed
	 * row (normalizeSettlementSourceAuthorities in every replacing or give-back write). Only rows new in
	 * this merge: the issuance sizing of their epoch charged their record (minSourceEpoch).
	 * @param plan - The merged plan.
	 * @param current - The durable plan before this merge.
	 * @param sources - The current rebase scan.
	 * @returns The plan with its records.
	 */
	const withSettlementSourceAuthorities = (
		plan: RoomSettlementPlan,
		current: RoomSettlementPlan | null,
		sources: readonly DisplacedSource[]
	): RoomSettlementPlan => {
		const handle = activeHandle;
		const closed = handle === undefined ? undefined : handle.epoch - 1;
		if (handle?.settlementSourceAuthority === undefined || closed === undefined || closed < 0) return plan;
		const records = [...(plan.sourceAuthorities ?? [])];
		const named = new Set(records.flatMap((record) => record.sources));
		// Own rows only (decision row 119): a record holds an own source epoch's authority.
		const prior = new Set(
			current?.entries
				.filter((entry) => settlementEntrySourceRoom(entry) === undefined)
				.map((entry) => entry.sourceSequence)
		);
		const closedSources = new Set(
			sources
				.filter((source) => source.epoch === closed && source.sourceObjectId === undefined)
				.map((source) => source.authorSequence)
		);
		const fresh = plan.entries
			.filter(
				(entry) =>
					settlementEntryOwesReplacement(entry) &&
					entry.sourceObjectId === undefined &&
					entry.inheritance === undefined &&
					entry.sourceContextDigest === undefined &&
					!named.has(entry.sourceSequence) &&
					!prior.has(entry.sourceSequence) &&
					closedSources.has(entry.sourceSequence)
			)
			.map((entry) => entry.sourceSequence);
		if (fresh.length === 0) return plan;
		const index = records.findIndex((record) => record.sourceEpoch === closed);
		if (index >= 0) {
			const record = records[index];
			records[index] = Object.freeze({
				...record,
				sources: Object.freeze([...record.sources, ...fresh].sort((left, right) => left - right)),
			});
		} else {
			if (records.length >= SETTLEMENT_SOURCE_AUTHORITY_LIMITS.maxRecords) return plan;
			const authority = handle.settlementSourceAuthority(closed);
			if (authority === undefined) return plan;
			records.push(Object.freeze({ sourceEpoch: closed, sources: Object.freeze(fresh), ...authority }));
			records.sort((left, right) => left.sourceEpoch - right.sourceEpoch);
		}
		return Object.freeze({
			...plan,
			sourceAuthorities: Object.freeze(records),
			revision: current !== null && plan === current ? current.revision + 1 : plan.revision,
		});
	};
	const writeMergedSettlementPlan = async (sources: readonly DisplacedSource[]): Promise<RoomSettlementPlan> => {
		const current = await issuanceStore.readSettlementPlan(settlementScope);
		const windowExpired = await settlementWindowExpired(current, sources);
		// Each move the window resolves as expired now is given back to the application in this same plan
		// write: one durable hand-back record per operation, kept until its reissued row consumes it (it
		// outlives the row's retirement), carrying the move's origin (a reissued move's origin comes from
		// its reissueOrigins entry, which this write drops). Consumed records are dropped. An accepted move
		// is never expired unrecorded: one whose records do not fit the record bound
		// (SETTLEMENT_HAND_BACK_LIMITS, unconsumed records only) is not expired now and drops no entry; it
		// stays live (replaced again) and is given back by a later install once records are free. The
		// backlog bound (V3RoomLocalBacklogFull) keeps that from happening except after a burst of moves
		// within one epoch.
		const expired = new Set<number>();
		const expiring: Parameters<typeof settlementWindowHandBacks>[1][number][] = [];
		for (const source of [...sources].sort((left, right) => left.authorSequence - right.authorSequence)) {
			if (!windowExpired.has(source.authorSequence)) continue;
			if (
				current?.entries.find((entry) => settlementEntryNamesOwnRow(entry, source.authorSequence))?.disposition ===
				"expire"
			) {
				expired.add(source.authorSequence);
				continue;
			}
			expiring.push(
				Object.freeze({
					sourceSequence: source.authorSequence,
					sourceDigest: bytes(source.vertexDigest),
					sourceEpoch: source.epoch,
					operations: Object.freeze(source.intents.map((intent) => encodeCanonical(intent.operation))),
				})
			);
		}
		const windowRecords = settlementWindowHandBacks(current, expiring);
		windowDeferredMoves = windowRecords.deferredMoves;
		for (const sequence of windowRecords.expired) expired.add(sequence);
		windowDeferredRows = new Set([...windowExpired].filter((sequence) => !expired.has(sequence)));
		// A reissued move settled once the creator's signed frontier in the installed settlement capability
		// admits its chain's last carrier: its entry is dropped (never on local acceptance or relay evidence,
		// and never because the reissued row was replaced). A last carrier displaced in this write or still
		// settling in the plan is not admitted, even at or below the frontier.
		const admittedThrough = activeHandle === undefined ? undefined : v3InstalledSettlementAdmittedThrough(activeHandle);
		const reissueOrigins =
			current === null
				? undefined
				: settlementReissueOriginsUnsettled(
						current,
						windowRecords.reissueOrigins,
						admittedThrough ?? null,
						new Set(sources.map((source) => source.authorSequence))
					);
		const settled = await settledInSourceRoom(sources, current);
		// Exactly these records and entries: undefined is "none" (every entry dropped), never "as before".
		const completePlan = mergedSettlementPlan(
			sources,
			current,
			// Only a settled row can be inherited: an unsent one is sent, even if the moved state holds the same value.
			await authenticatedSettlementInheritance(
				sources.filter((source) => source.sourceObjectId === undefined || settled.has(source.authorSequence))
			),
			await completedSettlementSourcesPruned(current, sources),
			expired,
			{ handBacks: windowRecords.handBacks, reissueOrigins },
			settled
		);
		const priorFence =
			current?.fenceSequence == null
				? undefined
				: await issuanceStore.readIssued(settlementScope, current.fenceSequence);
		const priorFenceEpoch =
			priorFence == null
				? undefined
				: Reflect.get(decodeCanonical(priorFence.envelope.canonicalPreimageBytes) as object, "epoch");
		const plan = withSettlementSourceAuthorities(completePlan(priorFenceEpoch, activeHandle?.epoch), current, sources);
		const written =
			current !== null && plan === current
				? current
				: await issuanceStore.transactWriteSettlementPlan({
						expectedRevision: current?.revision ?? null,
						plan,
						scope: settlementScope,
					});
		await refreshHandBackSupersession(written);
		recordSettlementStatus(sources, written);
		return written;
	};
	/**
	 * Observation of this author's settlement after a durable plan write (settlementStatus()). The
	 * given-back moves are the window's durable expiries still in the plan, so a reopened session
	 * reports them again until their rows are retired; the application keys them by vertex digest.
	 */
	const recordSettlementStatus = (sources: readonly DisplacedSource[], plan: RoomSettlementPlan): void => {
		const epoch = activeHandle?.epoch;
		if (epoch === undefined) return;
		// A row still waits while its move is still in the room. A row whose move ended (given back or
		// expired, committed, inherited), directly or at the end of its replacement chain, only waits
		// for retirement: the application holds a given-back move, so it is not counted.
		// A chain starts at the scanned row's own entry (its room and sequence); every replacement is an own row.
		const entryByKey = new Map(plan.entries.map((entry) => [settlementEntryKey(entry), entry] as const));
		const moveEnded = (source: DisplacedSource): boolean => {
			const seen = new Set<string>();
			for (
				let entry = entryByKey.get(settlementRowKey(source.sourceObjectId, source.authorSequence));
				entry !== undefined && !seen.has(settlementEntryKey(entry));

			) {
				seen.add(settlementEntryKey(entry));
				if (entry.disposition === "expire" || entry.disposition === "committed" || entry.disposition === "inherited")
					return true;
				if (entry.replacementSequence === null) return false;
				entry = entryByKey.get(settlementRowKey(undefined, entry.replacementSequence));
			}
			return false;
		};
		const waiting = sources
			.filter((source) => source.frontierDisplaced && !moveEnded(source))
			.map((source) => source.epoch);
		settlementSources = sources;
		settlementDisplaced = new Map(sources.map((source) => [source.authorSequence, source.intents.length] as const));
		recordSettlementBacklog(plan);
		settlementHandBackSlots = unconsumedHandBacks(plan);
		listedRevision = Math.max(listedRevision, plan.revision);
		// This plan write at `epoch` settled every own row of the epochs before it.
		localMovesCountedFrom(epoch);
		settlementStatusSnapshot = Object.freeze({
			epoch,
			unsettledEpochs: waiting.length === 0 ? 0 : Math.max(0, epoch - Math.min(...waiting)),
			window: V3_SETTLEMENT_OWN_WINDOW_EPOCHS,
			undelivered: handBackListing(plan),
			deferred: deferredMovesOf(plan),
			awaitingFence: authorFenceAwaited(),
			...(unprovenMoves.length === 0 ? {} : { unproven: unprovenMoves }),
		});
	};
	/**
	 * Retained work (an install more than one epoch ahead keeps this author's rows of its last epoch as
	 * unknown accepted work, which withholds the author fence) is resolved from the creator's signed
	 * frontier in the installed checkpoint (v3-live frontierRetainedResolution): a row the frontier
	 * proves committed or never admitted gets a signed local-author expiry receipt (the existing
	 * resolution record), and the move of a never-admitted row is given back to the application like a
	 * window expiry. Rows the frontier proves nothing about stay manual-review. Refusals leave the
	 * fence withheld; the next drain tries again.
	 * @param plan - The durable plan after this drain's merge.
	 * @returns The plan after any resolution.
	 */
	const resolveRetainedFromFrontier = async (plan: RoomSettlementPlan): Promise<RoomSettlementPlan> => {
		const owner = activeHandle;
		retainedUnproven = new Map();
		if (owner === undefined || !plan.entries.some((entry) => entry.sourceContextDigest !== undefined)) return plan;
		// The drain signs this author's own settlement with its own key (as its fences); a local owner, when
		// the host has one, must still be current.
		if (input.receiveOnly === true) return plan;
		localOwner?.assertCurrent();
		const work = await inspectV3RetainedWorkFrontier(owner);
		retainedUnproven = new Map(work.map((item) => [item.sourceSequence, item.unproven] as const));
		// Every row the frontier proves is resolved in one native turn and one plan write
		// (resolveV3RetainedWorkFromFrontier), not one turn per row.
		const selectors = work
			.filter((item) => !item.resolved && item.frontier !== undefined)
			.map((item) =>
				Object.freeze({
					sourceSequence: item.sourceSequence,
					sourceDigest: item.sourceDigest,
					sourceContextDigest: item.sourceContextDigest,
				})
			);
		let changed = false;
		if (selectors.length !== 0) {
			assertSessionOpen();
			try {
				changed =
					(
						await resolveV3RetainedWorkFromFrontier(owner, {
							selectors: Object.freeze(selectors),
							signRegisteredVertexDigest: input.signRegisteredVertexDigest,
						})
					).length !== 0;
			} catch (error) {
				if (activeHandle !== owner) throw error;
				// A refused batch leaves every row retained; each row is then tried on its own, so one row
				// that cannot be resolved now never holds back the others.
				for (const selector of selectors) {
					assertSessionOpen();
					try {
						await abandonV3UnresolvedAcceptedWork(owner, {
							...selector,
							frontierProof: true,
							signRegisteredVertexDigest: input.signRegisteredVertexDigest,
						});
						changed = true;
					} catch (rowError) {
						if (activeHandle !== owner) throw rowError;
					}
				}
			}
		}
		const current = changed ? await issuanceStore.readSettlementPlan(settlementScope) : plan;
		if (current === null) throw new TypeError("v3 room settlement plan is unavailable after retained resolution");
		await refreshHandBackSupersession(current);
		recordSettlementBacklog(current);
		settlementHandBackSlots = unconsumedHandBacks(current);
		// The status reflects this drain's resolutions (given-back moves no longer wait).
		recordSettlementStatus(settlementSources, current);
		return current;
	};
	/**
	 * Replaced-source resolution (v3-live resolveV3ReplacedSources) for a drain whose author fence is
	 * withheld or awaited: each completed replacement entry whose replacement is proven committed (the
	 * creator-signed completion, no signature), or whose source the installed frontier proves settled (the
	 * author's signed replaced-source receipt), is resolved, so retirement stops protecting the source
	 * without the plan's fence. A stored resolution that no longer authenticates
	 * refuses the drain (fails closed); any other refusal leaves the sources retained for the next drain.
	 * @param plan - The durable plan after this drain's merge and retained resolution.
	 * @returns The plan after any resolution.
	 */
	const resolveReplacedSources = async (plan: RoomSettlementPlan): Promise<RoomSettlementPlan> => {
		const owner = activeHandle;
		if (owner === undefined || input.receiveOnly === true) return plan;
		if (
			!plan.entries.some(
				(entry) =>
					entry.sourceResolutionScope !== undefined ||
					(entry.replacementSequence !== null &&
						entry.sourceResolutionDigest === undefined &&
						(entry.disposition === "rebase" || entry.disposition === "transform"))
			)
		)
			return plan;
		localOwner?.assertCurrent();
		assertSessionOpen();
		let resolved: readonly number[];
		try {
			resolved = await resolveV3ReplacedSources(owner, {
				signRegisteredVertexDigest: input.signRegisteredVertexDigest,
			});
		} catch (error) {
			if (
				activeHandle !== owner ||
				(error instanceof Error && error.message === "creator replaced source proof is invalid")
			)
				throw error;
			return plan;
		}
		if (resolved.length === 0) return plan;
		const current = await issuanceStore.readSettlementPlan(settlementScope);
		if (current === null)
			throw new TypeError("v3 room settlement plan is unavailable after replaced-source resolution");
		return current;
	};
	const readSettlementEffect = (
		prior: RoomSettlementPlan,
		plan: RoomSettlementPlan | null,
		authorSequence: number,
		effect: Readonly<
			| { readonly kind: "fence" }
			| { readonly kind: "replacement"; readonly sourceSequence: number }
			| RoomReplacementEffect
		>,
		/** The replaced row's room (its source's sourceObjectId; decision row 119). */
		room?: string
	): boolean => {
		if (plan === null || plan.revision !== prior.revision + 1 || plan.entries.length !== prior.entries.length)
			return false;
		// The plane reads a fence's own sequence in the fence's issue slot (issueAuthorFence): own moves queued ahead
		// of it may commit first, so the lineage position read before the issue (authorSequence) is a lower bound.
		if (effect.kind === "fence")
			return (
				plan.fenceSequence !== null &&
				plan.fenceSequence >= authorSequence &&
				prior.fenceSequence === null &&
				plan.entries.every((entry, index) =>
					sameSettlementEntry(entry, prior.entries[index] as RoomSettlementPlanEntry)
				)
			);
		if (plan.fenceSequence !== prior.fenceSequence) return false;
		const entry = plan.entries.find((candidate) => settlementEntryNamesRow(candidate, effect.sourceSequence, room));
		const before = prior.entries.find((candidate) => settlementEntryNamesRow(candidate, effect.sourceSequence, room));
		if (
			entry === undefined ||
			before === undefined ||
			before.replacementSequence !== null ||
			entry.disposition !== before.disposition ||
			!canonicalValuesEqual(entry.transformRefusal ?? null, before.transformRefusal ?? null) ||
			!sameBytes(entry.sourceDigest, before.sourceDigest) ||
			plan.entries.some(
				(row, index) =>
					!settlementEntryNamesRow(row, effect.sourceSequence, room) &&
					!sameSettlementEntry(row, prior.entries[index] as RoomSettlementPlanEntry)
			)
		)
			return false;
		if (!("fromIntent" in effect))
			return (
				before.replacementProgress === undefined &&
				entry.replacementProgress === undefined &&
				entry.replacementSequence === authorSequence
			);
		const progress = entry?.replacementProgress;
		const previous = before.replacementProgress;
		const chunk = progress?.chunks.at(-1);
		return (
			progress !== undefined &&
			previous !== undefined &&
			progress.intentCount === previous.intentCount &&
			progress.chunks.length === previous.chunks.length + 1 &&
			(previous.chunks.at(-1)?.throughIntent ?? 0) === effect.fromIntent &&
			progress.chunks.slice(0, -1).every((row, index) => canonicalValuesEqual(row, previous.chunks[index])) &&
			sameBytes(previous.intentDigest, effect.intentDigest) &&
			sameBytes(progress.intentDigest, effect.intentDigest) &&
			chunk?.replacementSequence === authorSequence &&
			chunk.throughIntent === effect.throughIntent &&
			entry.replacementSequence === (effect.throughIntent === progress.intentCount ? authorSequence : null)
		);
	};
	// The authority of the plane that is being replaced by one over the same stores: ephemeral channels stay under it
	// meanwhile, and a page that opens its channel just then is not refused.
	let replacedEphemeralAuthority: ReturnType<RoomPlaneHandle["currentEphemeralAuthority"]>;
	const currentEphemeralAuthority = (): typeof replacedEphemeralAuthority =>
		activeHandle?.currentEphemeralAuthority() ?? replacedEphemeralAuthority;
	const recoverSettlementOwner = async (receivedRetry = false): Promise<void> => {
		const predecessor = activeHandle;
		const predecessorClose = creatorCloseHandle;
		if ((!receivedRetry && predecessor === undefined) || recoverStartupPlane === undefined)
			throw new TypeError("v3 room recovery custody is unavailable");
		// An install can fail before taking the native hold. Until retry, this writer may
		// still accept moves. Save them before capturing ingress or retiring the plane,
		// outside terminal cleanup so a failed save leaves the same owner available.
		if (predecessor !== undefined) {
			try {
				await flushV3PlaneWriteBehind(predecessor);
			} catch (error) {
				const detail = "v3 room recovery could not save pending changes";
				if (storageFullReason(error) === "device-storage") throw new DOMException(detail, "QuotaExceededError");
				throw new TypeError(detail);
			}
			assertSessionOpen();
		}
		// Deactivation clears the predecessor's pending ingress, and its in-flight ingress jobs end on a
		// revoked plane; the carry takes both and the recovered successor of the same epoch re-offers
		// them through its ordinary ingress (model plane-recovery-pending-carry.qnt).
		const carried = predecessor === undefined ? undefined : carryV3PendingIngress(predecessor);
		replacedEphemeralAuthority = predecessor?.currentEphemeralAuthority();
		try {
			await Promise.resolve(predecessor?.deactivate());
			activeHandle = undefined;
			// Recovery uses independently authenticated native current truth, not
			// the displaced close's sealed facts. Join that owner's readers before
			// any recovered successor can perform native cleanup or turnover.
			await predecessorClose?.stop();
			await recoverStartupPlane();
			if (activeHandle === undefined) throw new TypeError("v3 room recovery activation is unavailable");
			if (predecessorClose !== undefined) {
				const rebound = await bindCurrentCreatorClose?.(activeHandle);
				if (rebound?.ok !== true) {
					creatorCloseRebindFailure = new TypeError("D110C_B_CLOSE_REBIND_FAILED");
					throw creatorCloseRebindFailure;
				}
				creatorCloseHandle = rebound.handle;
				creatorCloseUnavailableContinuity = "continuous";
			}
			if (carried !== undefined) reofferV3CarriedPendingIngress(activeHandle, carried);
			// Decision row 125: a seal-time row of the same epoch and anchor is re-offered to the recovered plane.
			if (predecessor !== undefined) handV3SealIngress(predecessor, activeHandle);
			if (receivedRetry) terminalFailure = undefined;
		} catch (error) {
			terminalFailure = error;
			if (carried !== undefined) releaseV3CarriedPendingIngress(carried);
			return await throwAfterJoinedCleanup(error, [
				shutdown,
				(): Promise<void> => predecessorClose?.stop() ?? Promise.resolve(),
			]);
		} finally {
			replacedEphemeralAuthority = undefined;
		}
	};
	let recoveredSettlementSources:
		| Readonly<{ owner: RoomPlaneHandle; sources: ReadonlyMap<string, DisplacedSource> }>
		| undefined;
	const readRecoveredSettlementSources = async (): Promise<ReadonlyMap<string, DisplacedSource>> => {
		if (activeHandle === undefined) throw new TypeError("v3 room replacement recovery owner is unavailable");
		if (recoveredSettlementSources?.owner === activeHandle) return recoveredSettlementSources.sources;
		// Keyed as the plan keys entries: room and sequence (decision row 119).
		const sources = new Map<string, DisplacedSource>();
		let previousSequence = -1;
		for (let count = 0; count <= 8192; count += 1) {
			const page = await activeHandle.readRebaseOutbox();
			if (!page.ok) throw new TypeError("v3 room replacement recovery source is unavailable");
			if (page.kind === "empty") {
				recoveredSettlementSources = Object.freeze({ owner: activeHandle, sources });
				return sources;
			}
			if (count === 8192 || page.source.author !== input.author || page.source.authorSequence <= previousSequence)
				throw new TypeError("v3 room replacement recovery source did not advance");
			previousSequence = page.source.authorSequence;
			sources.set(settlementRowKey(page.source.sourceObjectId, page.source.authorSequence), page.source);
		}
		throw new TypeError("v3 room replacement recovery source is unbounded");
	};
	// Track X (decision row 51): the settlement creator's startup drain issues its
	// fence and replacements locally and the startup barrier publishes them after readiness
	// (rebasePromise). Every other drain (successor adoption) publishes each issue at once.
	let settlementDrainPublication: "immediate" | "after-readiness" = "immediate";
	/**
	 * Settles a displaced source whose replay the Writer's own admission refused before signing: in ONE
	 * plan write, its entry becomes `expire` with `handedBack {fromIntent, reason}` (written once, a
	 * terminal chain end) and its intents from `fromIntent` on are given back to the application as
	 * durable hand-back records carrying the reason. Never re-offered automatically: `expire` is never
	 * replayed (eligible), and only the application's own issue(op, {handBack}) consumes a record. With no
	 * free record the source is NOT expired: it stays live (not replayed now) and the next install
	 * retries it, so no move is ever expired unrecorded.
	 * @param source - The displaced source.
	 * @param fromIntent - Its first intent not yet replaced.
	 * @param reason - The refusal.
	 */
	const handBackRefusedReplay = async (
		source: DisplacedSource,
		fromIntent: number,
		reason: SettlementHandBackReason
	): Promise<void> => {
		const current = await issuanceStore.readSettlementPlan(settlementScope);
		// The source's own entry: its room and sequence (decision row 119).
		const entry = current?.entries.find(
			(candidate) =>
				candidate.sourceSequence === source.authorSequence &&
				(candidate.sourceObjectId ?? candidate.inheritance?.sourceObjectId) === source.sourceObjectId
		);
		if (
			current === null ||
			entry === undefined ||
			!sameBytes(entry.sourceDigest, bytes(source.vertexDigest)) ||
			(entry.disposition !== "rebase" && entry.disposition !== "transform") ||
			entry.replacementSequence !== null ||
			entry.sourceContextDigest !== undefined ||
			(entry.replacementProgress?.chunks.at(-1)?.throughIntent ?? 0) !== fromIntent ||
			fromIntent >= (entry.replacementProgress?.intentCount ?? source.intents.length)
		)
			throw new TypeError("v3 room refused replay source changed");
		// The records carry the source's own intents from `fromIntent` on. With signed chunks already
		// (fromIntent > 0) that is exact only when the replay replays the source's intents one for one (a
		// rebase of the same intent count); a transform's replacement intents need not map back to the
		// source's, so such a source is not handed back here: it stays live, like a full record set.
		const oneForOne =
			fromIntent === 0 ||
			(entry.disposition === "rebase" && entry.replacementProgress?.intentCount === source.intents.length);
		// Each record carries its move's origin (track 46): a refused replay of a reissued row, or of a
		// replacement in a reissued move's chain, gives the move back at its origin, and the reissue's
		// reissueOrigins entry passes to the new records in this same write (settlementHandBacksAtOrigin, as
		// the window's and the frontier's hand-backs do).
		const recorded = !oneForOne
			? undefined
			: settlementHandBacksAtOrigin(
					current,
					current.handBacks?.filter((record) => record.reissueSequence === null),
					current.reissueOrigins,
					source.intents.slice(fromIntent).map((intent, index) =>
						Object.freeze({
							reason,
							sourceSequence: source.authorSequence,
							sourceDigest: bytes(source.vertexDigest),
							sourceEpoch: source.epoch,
							intent: fromIntent + index,
							exactCanonicalOperationBytes: encodeCanonical(intent.operation),
							reissueSequence: null,
						})
					)
				);
		if (recorded === undefined) {
			// No free record (or no one-for-one hand-back): the move stays live (deferred), like the
			// window's rule; the next install retries it. No entry is dropped.
			windowDeferredMoves += source.intents.length - fromIntent;
			await refreshHandBackListing();
			return;
		}
		// Every field but the entries, the records and the reissue origins as they were; an entry the new
		// records took over is dropped, the last one too (no entry left: the field is absent).
		// The entry leaves rule R's owed set here (`expire`): its source-authority record (written by the
		// merge that added the row) loses it in this same write and leaves with its last owed row, as in
		// every replacing or give-back write; a record naming a row no longer owed is refused by the store.
		const { reissueOrigins: _priorOrigins, ...kept } = current;
		await issuanceStore.transactWriteSettlementPlan({
			expectedRevision: current.revision,
			scope: settlementScope,
			plan: Object.freeze(
				normalizeSettlementSourceAuthorities({
					...kept,
					revision: current.revision + 1,
					entries: Object.freeze(
						current.entries.map((candidate) =>
							candidate === entry
								? Object.freeze({
										...candidate,
										disposition: "expire" as const,
										handedBack: Object.freeze({ fromIntent, reason }),
									})
								: candidate
						)
					),
					handBacks: Object.freeze([...recorded.handBacks]),
					...(recorded.reissueOrigins === undefined
						? {}
						: { reissueOrigins: Object.freeze([...recorded.reissueOrigins]) }),
				} as RoomSettlementPlan)
			),
		});
		await refreshHandBackListing();
	};
	// Rule R: set only while an install adopts (installCreatorSuccessor's `queued`). True once the caller
	// holds a newer offer, so the epoch being installed is sealed and the drain's remaining replacements
	// wait for the next install's drain (never signed into an epoch whose ingress no longer admits them).
	let installNewerQueued: (() => unknown) | undefined;
	const newerOfferQueued = (): boolean => {
		const ask = installNewerQueued;
		if (ask === undefined) return false;
		try {
			return ask() === true;
		} catch {
			return false;
		}
	};
	const issueSettlement = async (
		operations: readonly Readonly<{
			readonly logicalTime: number;
			readonly operation: Readonly<Record<string, unknown>>;
		}>[],
		effect: Readonly<
			| { readonly kind: "fence" }
			| { readonly kind: "replacement"; readonly sourceSequence: number }
			| RoomReplacementEffect
		>,
		source?: DisplacedSource,
		mayRecover = true,
		// The batched chunk's transient refusal of this very replay (nothing signed): it is this replay's
		// first attempt, so the singles path goes straight to the retries instead of attempting again.
		firstTransientRefusal?: Extract<Awaited<ReturnType<RoomPlaneHandle["issueLocal"]>>, { readonly ok: false }>
	): Promise<RoomSettlementIssueResult> => {
		if (activeHandle === undefined) throw new TypeError("v3 room live plane is unavailable");
		const prior = await issuanceStore.readSettlementPlan(settlementScope);
		const lineage = await issuanceStore.readLineage(settlementScope);
		const issuedHead = await readDurableIssuedHead(lineage);
		if (
			prior === null ||
			lineage.exhausted ||
			!Number.isSafeInteger(lineage.next) ||
			!Number.isSafeInteger(issuedHead) ||
			issuedHead < 0
		)
			throw new TypeError("v3 room settlement issue custody is unavailable");
		let signed = false;
		const localInput = {
			operations: Object.freeze(operations),
			...(effect.kind === "replacement" ? { planEffect: effect } : {}),
			signRegisteredVertexDigest: async (value: Uint8Array, request: Parameters<SignRegisteredVertexDigest>[1]) => {
				const signature = await input.signRegisteredVertexDigest(value, request);
				signed = true;
				return signature;
			},
		} as Parameters<RoomPlaneHandle["issueLocal"]>[0] & { planEffect: RoomReplacementEffect };
		if (effect.kind === "replacement" && source === undefined)
			throw new TypeError("v3 room replacement owning source is unavailable");
		const handle = activeHandle;
		const carrier =
			effect.kind === "replacement" && source !== undefined && ownMovesAccepted
				? Object.freeze({
						sourceSequence: ownMoveSequence(source.sourceObjectId, effect.sourceSequence),
						replacedIndexes: ownMoveReplacementIndexes(source.intents, ownMoveSignedAgain),
						fromIntent: "fromIntent" in effect ? effect.fromIntent : 0,
						operations: encodeCanonical(operations.map(({ operation }) => operation)),
					})
				: undefined;
		const carriers: readonly OwnRowCarrier[] = Object.freeze(carrier === undefined ? [] : [carrier]);
		const issueOnce = (): ReturnType<RoomPlaneHandle["issueLocal"]> =>
			effect.kind === "replacement"
				? (source as DisplacedSource).issueReplacement(localInput)
				: // The settlement lane: received rows and caller moves can never refuse this mandatory fence.
					(handle.issueSettlementLocal ?? handle.issueLocal)(localInput);
		// Each attempt (a transient retry too) names the carrier for its own duration.
		const attemptIssue = (): ReturnType<RoomPlaneHandle["issueLocal"]> => issueCarrying(carriers, issueOnce);
		let issued =
			firstTransientRefusal !== undefined &&
			effect.kind === "replacement" &&
			transientLocalRefusal(firstTransientRefusal.kind, firstTransientRefusal.detail)
				? firstTransientRefusal
				: await attemptIssue();
		// A replay refused before signing for a transient reason (input capacity, snapshot readiness,
		// admission halted or awaiting recovery) is retried in this install, with backoff
		// (SETTLEMENT_TRANSIENT_RETRY_MS, doubling, SETTLEMENT_TRANSIENT_RETRIES times, about 1.3 s in
		// all): this install is the last that can replay the source (a displaced row not replayed at its
		// own epoch's install leaves the next scan), and a failed install is the room's terminal failure.
		// Nothing was signed or written, so the retry is the same replay.
		for (
			let retry = 0;
			retry < SETTLEMENT_TRANSIENT_RETRIES &&
			!issued.ok &&
			effect.kind === "replacement" &&
			!signed &&
			transientLocalRefusal(issued.kind, "detail" in issued ? issued.detail : "");
			retry++
		) {
			// Observation only (the "__warmProofEvent" proof hook): how often installs wait on a transient refusal.
			try {
				const observer = Reflect.get(globalThis, "__warmProofEvent");
				if (typeof observer === "function")
					observer({
						kind: "settlement-replay-transient-refusal",
						retry,
						detail: "detail" in issued ? issued.detail : "",
					});
			} catch {
				/* Diagnostics never alter the install. */
			}
			await new Promise((resolve) => setTimeout(resolve, SETTLEMENT_TRANSIENT_RETRY_MS * 2 ** retry));
			assertSessionOpen();
			const unchangedPlan = await issuanceStore.readSettlementPlan(settlementScope);
			const unchangedLineage = await issuanceStore.readLineage(settlementScope);
			const unchangedIssuedHead = await readDurableIssuedHead(unchangedLineage);
			if (
				unchangedPlan === null ||
				!canonicalValuesEqual(unchangedPlan, prior) ||
				unchangedLineage.next !== lineage.next ||
				unchangedIssuedHead !== issuedHead
			)
				break;
			issued = await attemptIssue();
		}
		if (!issued.ok) {
			if (issued.kind === "split-required") return issued;
			// Refused replay: the Writer's own admission (the room's state limit, or its admission policy)
			// refused the replay BEFORE signing, so no row exists for these intents. The decision to hand
			// back is the Writer's alone; the creator stays the only owner of graph admission.
			// Still refused transiently after the retries: handed back as "transient-exhausted" (this is
			// the last install that can replay it), so the move goes to the application, never stuck or lost.
			const handBackReason =
				lastingLocalRefusal(issued.kind, issued.detail) ??
				(transientLocalRefusal(issued.kind, issued.detail) ? ("transient-exhausted" as const) : undefined);
			if (
				effect.kind === "replacement" &&
				source !== undefined &&
				!signed &&
				handBackReason === "transient-exhausted"
			) {
				try {
					const observer = Reflect.get(globalThis, "__warmProofEvent");
					if (typeof observer === "function")
						observer({ kind: "settlement-replay-transient-exhausted", detail: issued.detail });
				} catch {
					/* Diagnostics never alter the install. */
				}
			}
			if (effect.kind === "replacement" && source !== undefined && !signed && handBackReason !== undefined) {
				await handBackRefusedReplay(source, "fromIntent" in effect ? effect.fromIntent : 0, handBackReason);
				return SETTLEMENT_REPLAY_SETTLED;
			}
			const observed = await issuanceStore.readSettlementPlan(settlementScope);
			const linked = readSettlementEffect(prior, observed, issuedHead, effect, source?.sourceObjectId);
			const unchanged = observed !== null && canonicalValuesEqual(observed, prior);
			if (!mayRecover || (!linked && !(signed && unchanged))) {
				throw new TypeError(
					`v3 room settlement issue failed: ${issued.kind}${"detail" in issued ? `: ${issued.detail}` : ""}`,
					{ cause: issued }
				);
			}
			await recoverSettlementOwner();
			if (linked) {
				if (settlementDrainPublication === "immediate") {
					await publishAccepted();
				}
				return null;
			}
			let recoveredSource = source;
			if (effect.kind === "replacement") {
				if (source === undefined) throw new TypeError("v3 room replacement recovery source is unavailable");
				recoveredSource = (await readRecoveredSettlementSources()).get(
					settlementRowKey(source.sourceObjectId, source.authorSequence)
				);
				if (
					recoveredSource === undefined ||
					recoveredSource.vertexDigest !== source.vertexDigest ||
					!canonicalValuesEqual(recoveredSource.intents, source.intents)
				)
					throw new TypeError("v3 room replacement recovery source differs");
				if (
					authorizeSettlementSource !== undefined &&
					(explicitSettlementSourceAuthorization || recoveredSource.requiresCreatorSelection)
				)
					await recoveredSource.authorizeReplacement(authorizeSettlementSource);
				else if (recoveredSource.requiresCreatorSelection)
					throw new TypeError(
						"v3 room exact source-to-target creator authorization is required; protected work remains recoverable"
					);
			}
			return issueSettlement(operations, effect, recoveredSource, false);
		}
		if (effect.kind === "fence") {
			const committed = await issuanceStore.readIssued(settlementScope, issued.authorSequence);
			if (committed === null) throw new TypeError("v3 committed settlement fence is unavailable");
			const preimage = decodeCanonical(committed.issuedRecord.envelope.canonicalPreimageBytes);
			if (
				typeof preimage !== "object" ||
				preimage === null ||
				!Number.isSafeInteger(Reflect.get(preimage, "logicalTime"))
			)
				throw new TypeError("v3 committed settlement fence clock is invalid");
			logicalTime = Math.max(logicalTime, (Reflect.get(preimage, "logicalTime") as number) + 2);
		}
		if (settlementDrainPublication === "immediate") {
			await publishAccepted();
		}
		return issued;
	};
	/**
	 * Decision row 120: declines the eligible displaced own rows whose every move a newer own move of the
	 * same identity supersedes (newerOwnMovesOf). A row with a move that has no displacement identity, or
	 * with a move no newer move supersedes, is replaced as before (with its superseded moves too: a
	 * replacement carries exactly its source's intents; open item), as is a split replacement already
	 * partly issued and a source room's row. One plan CAS for all of them, retried on a moved revision.
	 * @param start - The plan as the drain prepared it.
	 * @param eligible - The drain's eligibility test.
	 * @param sourceByKey - The drain's displaced sources by plan key.
	 * @returns The plan after the declines (the same plan when none).
	 */
	const declineSupersededSources = async (
		start: RoomSettlementPlan,
		eligible: (entry: RoomSettlementPlanEntry) => boolean,
		sourceByKey: ReadonlyMap<string, DisplacedSource>
	): Promise<RoomSettlementPlan> => {
		let plan = start;
		for (let attempt = 0; ; attempt++) {
			const candidates: Readonly<{
				entry: RoomSettlementPlanEntry;
				moves: readonly Readonly<{ key: string; origin: number; operation: Readonly<Record<string, unknown>> }>[];
			}>[] = [];
			for (const entry of plan.entries) {
				if (
					!eligible(entry) ||
					entry.replacementProgress !== undefined ||
					settlementEntrySourceRoom(entry) !== undefined
				)
					continue;
				const source = sourceByKey.get(settlementEntryKey(entry));
				if (source === undefined || source.sourceObjectId !== undefined || source.intents.length === 0) continue;
				const origin = settlementOwnRowOrigin(plan, entry.sourceSequence);
				const moves = source.intents.map((intent) => {
					const key = displacementKeyOf(intent.operation);
					return key === undefined ? undefined : Object.freeze({ key, origin, operation: intent.operation });
				});
				if (moves.some((move) => move === undefined)) continue;
				candidates.push(Object.freeze({ entry, moves: moves as NonNullable<(typeof moves)[number]>[] }));
			}
			if (candidates.length === 0) {
				setSupersessionFloor("drain", Number.POSITIVE_INFINITY);
				return plan;
			}
			const judged = await newerOwnMovesOf(
				"drain",
				plan,
				candidates.flatMap(({ moves }) => moves)
			);
			let index = 0;
			const declined = new Map<string, Readonly<{ entry: RoomSettlementPlanEntry; by: HandBackSupersededBy }>>();
			for (const { entry, moves } of candidates) {
				const newer = moves.map(() => judged.newer[index++]);
				if (newer.every((by) => by !== undefined))
					declined.set(settlementEntryKey(entry), Object.freeze({ entry, by: newer[newer.length - 1] }));
			}
			if (declined.size === 0) return plan;
			// The declined chains' reissue origins leave with them (the move is settled; no record takes them).
			const settledReissues = new Set(
				[...declined.values()].flatMap(({ entry }) => {
					const reissue = settlementMoveOrigin(plan, entry.sourceSequence).reissue;
					return reissue === undefined ? [] : [reissue.reissueSequence];
				})
			);
			const reissueOrigins = (plan.reissueOrigins ?? []).filter((entry) => !settledReissues.has(entry.reissueSequence));
			const { reissueOrigins: _priorOrigins, ...kept } = plan;
			try {
				plan = await issuanceStore.transactWriteSettlementPlan({
					expectedRevision: plan.revision,
					scope: settlementScope,
					plan: Object.freeze(
						normalizeSettlementSourceAuthorities({
							...kept,
							revision: plan.revision + 1,
							entries: Object.freeze(
								plan.entries.map((entry) =>
									declined.has(settlementEntryKey(entry))
										? Object.freeze({
												...entry,
												disposition: "expire" as const,
												handedBack: Object.freeze({ fromIntent: 0, reason: "superseded" as const }),
											})
										: entry
								)
							),
							...(reissueOrigins.length === 0 ? {} : { reissueOrigins: Object.freeze(reissueOrigins) }),
						} as RoomSettlementPlan)
					),
				});
			} catch (error) {
				const code = error instanceof Error ? (error as { code?: unknown }).code : undefined;
				if (code !== "ISSUANCE_RETRY_REQUIRED" || attempt >= V3_SETTLEMENT_REFUSAL_CAS_ATTEMPTS - 1) throw error;
				const current = await issuanceStore.readSettlementPlan(settlementScope);
				if (current === null) throw new TypeError("v3 room settlement plan is unavailable");
				plan = current;
				continue;
			}
			// Observation only (the "__warmProofEvent" proof hook): each declined row and the move superseding it.
			try {
				const observer = Reflect.get(globalThis, "__warmProofEvent");
				if (typeof observer === "function")
					for (const { entry, by } of declined.values())
						observer({
							kind: "settlement-replacement-declined-superseded",
							sourceSequence: entry.sourceSequence,
							supersededBy: by.authorSequence,
						});
			} catch {
				/* Diagnostics never alter the drain. */
			}
			await refreshHandBackListing();
			return plan;
		}
	};
	const drainSettlementOutbox = async (sources: readonly DisplacedSource[]): Promise<void> => {
		const checkpoint = createWorkCheckpoint();
		if (sources.length === 0) {
			const existing = await issuanceStore.readSettlementPlan(settlementScope);
			const lineage = await issuanceStore.readLineage(settlementScope);
			// A genuinely virgin author has no historical issuance to fence. Do not
			// spend its first sequence merely by reopening; nonzero custody keeps
			// the complete existing settlement/fence path below.
			if (
				!lineage.exhausted &&
				lineage.next === 0 &&
				(existing === null || (existing.entries.length === 0 && existing.fenceSequence === null)) &&
				(await issuanceStore.readIssued(settlementScope, 0)) === null &&
				(await issuanceStore.readOutboxPage({ scope: settlementScope, afterKey: null, limit: 1 })).length === 0
			)
				return;
		}
		let plan = await timedStage("drain.mergePlan", () => writeMergedSettlementPlan(sources));
		settlementHeld = plan.entries.some(
			(entry) => entry.disposition === "manual-review" && entry.sourceContextDigest === undefined
		);
		// A held settlement already refuses new moves (assertSettlementUnheld) until the user decides.
		if (settlementHeld) {
			setAuthorFenceAwaited(undefined);
			return;
		}
		plan = await timedStage("drain.resolveRetained", () => resolveRetainedFromFrontier(plan));
		// A retained source context preserves unknown work, including pre-existing
		// policy/progress metadata. Its presence grants no replacement decision, and
		// unknown retained work still withholds the author fence. Retained terminal
		// completion alone does not: a current member keeps fencing each successor
		// (the fence owner reopens every retained source contract itself), because
		// retirement releases a terminal retained entry only under a fenced plan.
		const eligible = (entry: RoomSettlementPlan["entries"][number]): boolean =>
			entry.sourceContextDigest === undefined &&
			entry.disposition !== "expire" &&
			entry.disposition !== "committed" &&
			entry.disposition !== "inherited" &&
			entry.disposition !== "manual-review" &&
			entry.replacementSequence === null;
		// Unknown retained work withholds the fence only while a later frontier may still prove it: a row
		// no frontier can ever prove (an earlier incarnation's, or a displaced row no own fence of its epoch
		// precedes) stays manual-review either way, and withholding the fence for it would leave this and
		// every later epoch with no own fence, so no later move could be proven never admitted either
		// (held for good, demanding an anchor the recovery certificate stops covering).
		// A completed replacement entry in custody (its source's context kept after the replacement was
		// issued: a removing close, or a replacement lost too) is not unresolved work: the replacement
		// carries its intents and the entry is never replaced again, so it withholds no fence (a fence
		// admitted past the source only covers it terminally).
		const decision = settlementAuthorFenceDecision({
			retained: plan.entries
				.filter((entry) => entry.sourceContextDigest !== undefined && entry.replacementSequence === null)
				.map((entry) => ({ disposition: entry.disposition, unproven: retainedUnproven.get(entry.sourceSequence) })),
			eligible: plan.entries.some(eligible),
			currentMember: activeHandle?.currentEphemeralAuthority()?.isCurrentMember(settlementScope.author) === true,
		});
		if (decision !== "fence") {
			setAuthorFenceAwaited(decision === "await-fence" ? activeHandle?.epoch : undefined);
			// Without the plan's fence, a completed replacement entry keeps its source protected until its
			// replacement is proven committed, or the installed frontier proves that source settled (design (b)).
			plan = await resolveReplacedSources(plan);
			// Observation only (onDiagnostic): never alters the decision.
			if (decision === "await-fence" && input.onDiagnostic !== undefined) {
				try {
					const epochOf = new Map(sources.map((source) => [source.authorSequence, source.epoch] as const));
					const event = awaitingFencePinnedSourceDiagnostic({
						decision,
						epoch: activeHandle?.epoch ?? 0,
						awaitingSequences: [...retainedUnproven]
							.filter(([, unproven]) => unproven === "awaiting-frontier")
							.map(([sequence]) => sequence),
						pinnedSources: plan.entries.flatMap((entry) => {
							const sourceEpoch = epochOf.get(entry.sourceSequence);
							return entry.sourceContextDigest === undefined &&
								entry.replacementSequence !== null &&
								entry.disposition !== "manual-review" &&
								entry.disposition !== "inherited" &&
								sourceEpoch !== undefined
								? [{ sourceSequence: entry.sourceSequence, sourceEpoch }]
								: [];
						}),
						generationBound: AHE_BOUNDED_READ_LIMITS.maxObjectGenerations,
					});
					if (event !== undefined) input.onDiagnostic(event);
				} catch {
					/* Diagnostics never alter the drain. */
				}
			}
			return;
		}
		setAuthorFenceAwaited(undefined);
		const sourceByKey = new Map(
			sources.map((source) => [settlementRowKey(source.sourceObjectId, source.authorSequence), source] as const)
		);
		let sourceOwner = activeHandle;
		const refreshSourceOwner = async (): Promise<void> => {
			if (sourceOwner === activeHandle) return;
			if (activeHandle === undefined) throw new TypeError("v3 room replacement recovery owner is unavailable");
			const recoveredSources = await readRecoveredSettlementSources();
			// Capabilities belong to the active registration, not to durable progress.
			// Rebind only still-unsettled exact sources after the old owner has joined.
			const current = await issuanceStore.readSettlementPlan(settlementScope);
			if (current === null) throw new TypeError("v3 room replacement recovery plan is unavailable");
			for (const entry of current.entries) {
				await checkpoint();
				assertSessionOpen();
				if (!eligible(entry)) continue;
				const selected = recoveredSources.get(settlementEntryKey(entry));
				const original = sourceByKey.get(settlementEntryKey(entry));
				if (
					selected === undefined ||
					original === undefined ||
					original.vertexDigest !== selected.vertexDigest ||
					!canonicalValuesEqual(original.intents, selected.intents)
				)
					throw new TypeError("v3 room replacement recovery source differs");
				if (
					authorizeSettlementSource !== undefined &&
					(explicitSettlementSourceAuthorization || selected.requiresCreatorSelection)
				)
					await selected.authorizeReplacement(authorizeSettlementSource);
				else if (selected.requiresCreatorSelection)
					throw new TypeError(
						"v3 room exact source-to-target creator authorization is required; protected work remains recoverable"
					);
				sourceByKey.set(settlementEntryKey(entry), selected);
			}
			sourceOwner = activeHandle;
		};
		// Per-drain batching: every eligible row is prepared in one dependency turn per chunk of
		// V3_SETTLEMENT_DRAIN_TURN_ROWS (prepareReplacements: one consistent native view, writers
		// excluded), not one turn per row. Every new transform refusal is then written in ONE plan CAS
		// against the revision the preparation read; a plan another writer changed meanwhile fails the
		// CAS with nothing written, and the drain prepares again from the plan as it now is. A crash
		// before or at the CAS leaves no refusal; after it, every refusal is durable before the fence
		// and before any replacement, as each was one at a time before.
		let orderedByKey = new Map<string, readonly Readonly<Record<string, unknown>>[]>();
		for (let attempt = 0; ; attempt++) {
			await checkpoint();
			assertSessionOpen();
			orderedByKey = new Map();
			const selected: Readonly<{ entry: RoomSettlementPlanEntry; source: DisplacedSource }>[] = [];
			for (const entry of plan.entries) {
				if (!eligible(entry)) continue;
				const source = sourceByKey.get(settlementEntryKey(entry));
				if (source === undefined) throw new TypeError("v3 room settlement source is unavailable");
				if (source.requiresCreatorSelection && authorizeSettlementSource === undefined) {
					settlementAuthorizationHeld = true;
					return;
				}
				selected.push(Object.freeze({ entry, source }));
			}
			const preparedRows: ((typeof selected)[number] &
				Readonly<{ prepared: Awaited<ReturnType<DisplacedSource["prepareReplacement"]>> }>)[] = [];
			for (let from = 0; from < selected.length; from += V3_SETTLEMENT_DRAIN_TURN_ROWS) {
				await checkpoint();
				assertSessionOpen();
				const chunk = selected.slice(from, from + V3_SETTLEMENT_DRAIN_TURN_ROWS);
				const decisions = await chunk[0].source.prepareReplacements(chunk.map((row) => row.source));
				if (decisions.length !== chunk.length) throw new TypeError("replacement preparation batch changed");
				chunk.forEach((row, index) => preparedRows.push(Object.freeze({ ...row, prepared: decisions[index] })));
			}
			const refusals = new Map<string, NonNullable<(typeof preparedRows)[number]["prepared"]["transformRefusal"]>>();
			for (const { entry, prepared } of preparedRows) {
				if (prepared.disposition !== entry.disposition)
					throw new TypeError("replacement preparation disposition changed");
				if (entry.transformRefusal !== undefined) {
					if (
						prepared.transformRefusal === undefined ||
						!sameBytes(entry.transformRefusal.proposedIntentDigest, prepared.transformRefusal.proposedIntentDigest)
					)
						throw new TypeError("replacement durable refusal changed");
				} else if (prepared.transformRefusal !== undefined) {
					if (plan.fenceSequence !== null || entry.replacementProgress !== undefined)
						throw new TypeError("replacement refusal must precede fence and effects");
					refusals.set(settlementEntryKey(entry), prepared.transformRefusal);
				}
			}
			if (refusals.size !== 0) {
				try {
					plan = await issuanceStore.transactWriteSettlementPlan({
						expectedRevision: plan.revision,
						scope: settlementScope,
						plan: Object.freeze({
							...plan,
							revision: plan.revision + 1,
							entries: Object.freeze(
								plan.entries.map((row) => {
									const transformRefusal = refusals.get(settlementEntryKey(row));
									return transformRefusal === undefined ? row : Object.freeze({ ...row, transformRefusal });
								})
							),
						}),
					});
				} catch (error) {
					const code = error instanceof Error ? (error as { code?: unknown }).code : undefined;
					if (code !== "ISSUANCE_RETRY_REQUIRED" || attempt >= V3_SETTLEMENT_REFUSAL_CAS_ATTEMPTS - 1) throw error;
					const current = await issuanceStore.readSettlementPlan(settlementScope);
					if (current === null) throw new TypeError("v3 room settlement plan is unavailable");
					plan = current;
					continue;
				}
			}
			for (const { entry, source, prepared } of preparedRows) {
				const ordered = prepared.operations;
				if (
					authorizeSettlementSource !== undefined &&
					(explicitSettlementSourceAuthorization || source.requiresCreatorSelection)
				)
					await source.authorizeReplacement(authorizeSettlementSource);
				const progress = entry.replacementProgress;
				if (
					progress !== undefined &&
					(progress.intentCount !== ordered.length ||
						!sameBytes(
							progress.intentDigest,
							hashDomain(
								"ts-drp/settlement-replacement-intents/v1",
								encodeCanonical(ordered, SETTLEMENT_REPLACEMENT_DIGEST_LIMITS)
							)
						))
				) {
					throw new TypeError("v3 room settlement replacement intent digest changed");
				}
				orderedByKey.set(settlementEntryKey(entry), ordered);
			}
			break;
		}
		// Decision row 120: a displaced own row whose every move a newer own move of the same identity
		// supersedes (newerOwnMovesOf, the hand-back listing's rule) is declined, never replaced. Replaced,
		// it could commit after that newer move (rule R can leave the newer row for a later install, whose
		// drain replaces in sequence order) and the older move would be the identity's settled value in every
		// replica. ONE plan CAS turns each such entry `expire` + handedBack {fromIntent 0, "superseded"}, with
		// no hand-back record (the decline settles the move, as declineHandBack does for a given-back move)
		// and without its chain's reissue origin; a plan another writer moved meanwhile is read again.
		plan = await timedStage("drain.declineSuperseded", () => declineSupersededSources(plan, eligible, sourceByKey));
		if (plan.fenceSequence === null) {
			const lineage = await issuanceStore.readLineage(settlementScope);
			const sb =
				activeHandle !== undefined && v3PlaneAuthorSequenceBlocksEnabled(activeHandle)
					? durableIssuanceSequenceBlocksForStore(issuanceStore)
					: undefined;
			const sbState = sb === undefined ? undefined : await sb.inspectSequenceBlockState(settlementScope);
			const fenceNext =
				sbState?.activeReservation !== null &&
				sbState?.activeReservation !== undefined &&
				sbState.activeReservation.cursor < sbState.activeReservation.to
					? sbState.activeReservation.cursor
					: lineage.next;
			if (!Number.isSafeInteger(fenceNext) || fenceNext < 0 || lineage.exhausted) {
				throw new TypeError("v3 room settlement fence lineage is unavailable");
			}
			// Test seam, like __creatorFenceQuoteHold: a hook may run between this lineage read and the fence's
			// issue (own moves of the session may commit meanwhile). Unset in production.
			const fenceLineageRead = Reflect.get(globalThis, "__settlementFenceLineageRead");
			if (typeof fenceLineageRead === "function")
				await fenceLineageRead(
					Object.freeze({ epoch: activeHandle?.epoch, creator: input.author === roomCreatorAuthor })
				);
			const fenceLogicalTime = logicalTime;
			logicalTime += 2;
			await issueSettlement(
				Object.freeze([
					Object.freeze({
						logicalTime: fenceLogicalTime,
						// The position read here; the plane re-reads the fence's own sequence in its issue slot, after
						// any own move queued ahead of it (issueAuthorFence).
						operation: Object.freeze({
							action: "$drp.author-fence.v1",
							fenceSequence: fenceNext,
							version: 1,
						}),
					}),
				]),
				Object.freeze({ kind: "fence" })
			);
			plan = (await issuanceStore.readSettlementPlan(settlementScope)) ?? plan;
		}
		// Batched replacements: each chunk of at most V3_SETTLEMENT_DRAIN_TURN_ROWS legacy rows (no
		// replacement progress) is re-checked against the plan as it now is and issued in ONE batched
		// issuance transaction against that re-check's revision (issueReplacements): one entered marker
		// and one commit for the chunk, not one of each per row, and one publication per chunk. A plan
		// another writer moved meanwhile refuses the chunk with nothing written and the chunk is
		// re-checked; a chunk the batch cannot carry (see V3ReplacementBatchResult) and every row the
		// batches leave are issued singly by the loop below, which skips each row already replaced.
		// A chunk refused transiently before signing: that refusal was its head row's first attempt.
		let batchTransientRefusal:
			| Readonly<{
					key: string;
					issued: Extract<Awaited<ReturnType<RoomPlaneHandle["issueLocal"]>>, { readonly ok: false }>;
			  }>
			| undefined;
		// A row rule R may not leave to the next install: one already past the settlement window (its hand-back
		// records did not fit), or one whose source epoch found no free source-authority record. Left unreplaced,
		// it pins an epoch the member's recovery stops covering, or later has no authority to be replaced from.
		// While one is left, the drain goes on in sequence order. Model: cold-reopen-source-authority.qnt.
		const authorities = plan.sourceAuthorities ?? [];
		const recordedSources = new Set(authorities.flatMap((record) => record.sources));
		const mustReplaceNow = (entry: RoomSettlementPlanEntry): boolean =>
			eligible(entry) &&
			entry.sourceObjectId === undefined &&
			entry.inheritance === undefined &&
			(windowDeferredRows.has(entry.sourceSequence) ||
				(authorities.length !== 0 && !recordedSources.has(entry.sourceSequence)));
		// Rule R: before each chunk (and each row issued singly below), an install whose caller already holds a
		// newer offer stops here. That epoch is sealed and admits no replacement; the rows stay eligible
		// (replacementSequence null, the window counted from their origin as before) and the next install's
		// drain replaces them, in sequence order, into the epoch it reaches. The plan, expiries, retained
		// resolution and the author fence above are done either way. A row with replacement progress (a split
		// replacement already partly issued) is always finished.
		for (let retries = 0, recoveries = 0; ; ) {
			await checkpoint();
			assertSessionOpen();
			const current = await issuanceStore.readSettlementPlan(settlementScope);
			if (current === null) throw new TypeError("v3 room settlement plan is unavailable");
			const mayDefer = !current.entries.some(mustReplaceNow);
			if (mayDefer && newerOfferQueued()) {
				v3RoomSettlementBatchCounts.deferredDrains += 1;
				return;
			}
			const chunk: Readonly<{
				entry: RoomSettlementPlanEntry;
				source: DisplacedSource;
				ordered: readonly Readonly<Record<string, unknown>>[];
			}>[] = [];
			for (const now of current.entries) {
				if (!eligible(now) || now.replacementProgress !== undefined) continue;
				const prepared = plan.entries.find((row) => settlementEntryKey(row) === settlementEntryKey(now));
				const ordered = orderedByKey.get(settlementEntryKey(now));
				if (
					prepared === undefined ||
					!eligible(prepared) ||
					!sameBytes(prepared.sourceDigest, now.sourceDigest) ||
					ordered === undefined
				)
					continue;
				await refreshSourceOwner();
				const source = sourceByKey.get(settlementEntryKey(now));
				if (source === undefined) throw new TypeError("v3 room replacement source is unavailable");
				chunk.push(Object.freeze({ entry: now, source, ordered }));
				if (chunk.length === V3_SETTLEMENT_DRAIN_TURN_ROWS) break;
			}
			const head = chunk[0]?.source;
			if (head === undefined || typeof head.issueReplacements !== "function") break;
			const firstLogicalTime = logicalTime;
			let signed = false;
			const signRegisteredVertexDigest = async (
				value: Uint8Array,
				request: Parameters<SignRegisteredVertexDigest>[1]
			): Promise<Uint8Array<ArrayBufferLike>> => {
				const signature = await input.signRegisteredVertexDigest(value, request);
				signed = true;
				return signature;
			};
			const inputs = chunk.map(({ entry, ordered }) =>
				Object.freeze({
					operations: Object.freeze(
						ordered.map((operation) => {
							const selected = Object.freeze({ logicalTime, operation });
							logicalTime += 2;
							return selected;
						})
					),
					planEffect: Object.freeze({ kind: "replacement" as const, sourceSequence: entry.sourceSequence }),
					signRegisteredVertexDigest,
				})
			);
			// Rule R inside the chunk: a newer offer that arrives while the chunk signs stops it before the next
			// row's signature; the rows signed commit alone and the rest stay eligible (the check above defers them).
			// Each row of the chunk carries its displaced source's moves.
			const carriers: readonly OwnRowCarrier[] = Object.freeze(
				!ownMovesAccepted
					? []
					: chunk.map(({ entry, source, ordered }) =>
							Object.freeze({
								sourceSequence: ownMoveSequence(source.sourceObjectId, entry.sourceSequence),
								replacedIndexes: ownMoveReplacementIndexes(source.intents, ownMoveSignedAgain),
								fromIntent: 0,
								operations: encodeCanonical(ordered),
							})
						)
			);
			const issued = await issueCarrying(carriers, () =>
				head.issueReplacements(
					chunk.map((row) => row.source),
					inputs,
					current.revision,
					() => mayDefer && newerOfferQueued()
				)
			);
			if (issued.ok) {
				v3RoomSettlementBatchCounts.batches += 1;
				v3RoomSettlementBatchCounts.rowsBatched += issued.rows.length;
				if (issued.rows.length < chunk.length) v3RoomSettlementBatchCounts.stoppedChunks += 1;
				if (issued.journal === "batch") v3RoomSettlementBatchCounts.journalBatches += 1;
				if (settlementDrainPublication === "immediate") await publishAccepted();
				continue;
			}
			if (issued.kind === "batch-unavailable") {
				logicalTime = firstLogicalTime;
				noteV3RoomSettlementFallback(issued.detail);
				break;
			}
			if (issued.kind === "batch-retry") {
				logicalTime = firstLogicalTime;
				v3RoomSettlementBatchCounts.retries += 1;
				if (++retries >= V3_SETTLEMENT_REFUSAL_CAS_ATTEMPTS) {
					noteV3RoomSettlementFallback("retry-exhausted");
					break;
				}
				continue;
			}
			if (
				!signed &&
				(lastingLocalRefusal(issued.kind, issued.detail) !== undefined ||
					transientLocalRefusal(issued.kind, issued.detail))
			) {
				// Refused before anything was signed, by this Writer's own admission (its policy, or a transient
				// refusal): the chunk's rows are issued singly, where a lasting refusal hands exactly the refused
				// row's replay back and a transient one is retried in this install (issueSettlement), instead of
				// failing the install. A transient refusal is the plane's, not one row's: it counts as the head
				// row's first attempt, so that row's single goes straight to its retries (one attempt and
				// SETTLEMENT_TRANSIENT_RETRIES retries in all, never one more).
				logicalTime = firstLogicalTime;
				noteV3RoomSettlementFallback(`refused: ${issued.detail}`);
				const headEntry = chunk[0]?.entry;
				if (
					headEntry !== undefined &&
					issued.kind === "admission-rejected" &&
					transientLocalRefusal(issued.kind, issued.detail)
				)
					batchTransientRefusal = Object.freeze({
						key: settlementEntryKey(headEntry),
						issued: Object.freeze({ ok: false as const, kind: issued.kind, detail: issued.detail }),
					});
				break;
			}
			if (!signed)
				throw new TypeError(`v3 room settlement batch issue failed: ${issued.kind}: ${issued.detail}`, {
					cause: issued,
				});
			// The chunk's marker was entered: it is resumed whole (never re-issued a row at a time) once
			// the plane is recovered, and the next chunk re-checks the plan as that leaves it.
			if (++recoveries > V3_SETTLEMENT_REFUSAL_CAS_ATTEMPTS)
				throw new TypeError(`v3 room settlement batch did not recover: ${issued.kind}: ${issued.detail}`, {
					cause: issued,
				});
			v3RoomSettlementBatchCounts.recoveries += 1;
			await recoverSettlementOwner();
			if (!(await resumePendingIssuanceIntent())) return;
			if (settlementDrainPublication === "immediate") await publishAccepted();
		}
		for (const entry of plan.entries) {
			await checkpoint();
			assertSessionOpen();
			if (!eligible(entry)) continue;
			// Re-check the row as the plan now is: the preparation's snapshot is never trusted for a
			// row another plan write settled since (an expiry, a replacement): it is skipped, never
			// replaced twice (settlement-drain-batch.qnt: without this re-check, exactlyOnce fails).
			const entries = (await issuanceStore.readSettlementPlan(settlementScope))?.entries;
			const now = entries?.find((row) => settlementEntryKey(row) === settlementEntryKey(entry));
			if (now === undefined || !eligible(now) || !sameBytes(now.sourceDigest, entry.sourceDigest)) continue;
			if (now.replacementProgress === undefined && newerOfferQueued() && entries?.some(mustReplaceNow) !== true) {
				v3RoomSettlementBatchCounts.deferredDrains += 1;
				return;
			}
			v3RoomSettlementBatchCounts.rowsSingly += 1;
			await refreshSourceOwner();
			const ordered = orderedByKey.get(settlementEntryKey(entry));
			let source = sourceByKey.get(settlementEntryKey(entry));
			if (source === undefined) throw new TypeError("v3 room replacement source is unavailable");
			if (ordered === undefined) throw new TypeError("v3 room settlement replacement is unavailable");
			const intentDigest = hashDomain(
				"ts-drp/settlement-replacement-intents/v1",
				encodeCanonical(ordered, SETTLEMENT_REPLACEMENT_DIGEST_LIMITS)
			);
			const durableProgress = entry.replacementProgress;
			if (
				durableProgress !== undefined &&
				(durableProgress.intentCount !== ordered.length || !sameBytes(durableProgress.intentDigest, intentDigest))
			) {
				throw new TypeError("v3 room settlement replacement intent digest changed");
			}
			const consumed = durableProgress?.chunks.at(-1)?.throughIntent ?? 0;
			const lastLogicalTime = durableProgress?.chunks.at(-1)?.lastLogicalTime;
			if (lastLogicalTime !== undefined) logicalTime = Math.max(logicalTime, lastLogicalTime + 2);
			const allocateOperations = (
				fromIntent: number
			): readonly Readonly<{ readonly logicalTime: number; readonly operation: Readonly<Record<string, unknown>> }>[] =>
				Object.freeze(
					ordered.slice(fromIntent).map((operation) => {
						const selected = Object.freeze({ logicalTime, operation });
						logicalTime += 2;
						return selected;
					})
				);
			const operationBaseIntent = consumed;
			const operations = allocateOperations(consumed);
			let initialPrefixLength: number | undefined;
			if (durableProgress === undefined) {
				// Only the chunk's head row, and only as the first single this drain issues.
				const firstTransientRefusal =
					batchTransientRefusal?.key === settlementEntryKey(entry) ? batchTransientRefusal.issued : undefined;
				batchTransientRefusal = undefined;
				const legacy = await issueSettlement(
					operations,
					Object.freeze({ kind: "replacement", sourceSequence: entry.sourceSequence }),
					source,
					true,
					firstTransientRefusal
				);
				if (legacy === null || legacy.ok || legacy === SETTLEMENT_REPLAY_SETTLED) continue;
				if (legacy.kind !== "split-required") throw new TypeError("v3 room settlement split result is invalid");
				initialPrefixLength = legacy.prefixLength;
				const current = await issuanceStore.readSettlementPlan(settlementScope);
				const selected = current?.entries.find(
					(candidate) => settlementEntryKey(candidate) === settlementEntryKey(entry)
				);
				if (current === null || selected === undefined || selected.replacementSequence !== null) {
					throw new TypeError("v3 room settlement split plan changed");
				}
				plan = await issuanceStore.transactWriteSettlementPlan({
					expectedRevision: current.revision,
					plan: Object.freeze({
						...current,
						entries: Object.freeze(
							current.entries.map((candidate) =>
								settlementEntryKey(candidate) === settlementEntryKey(entry)
									? Object.freeze({
											...candidate,
											replacementProgress: Object.freeze({
												chunks: Object.freeze([]),
												intentCount: ordered.length,
												intentDigest,
												version: 1 as const,
											}),
										})
									: candidate
							)
						),
						revision: current.revision + 1,
					}),
					scope: settlementScope,
				});
			}
			let fromIntent = consumed;
			const refreshProgressPrefix = async (expectedThrough: number): Promise<void> => {
				const current = await issuanceStore.readSettlementPlan(settlementScope);
				const selected = current?.entries.find(
					(candidate) => settlementEntryKey(candidate) === settlementEntryKey(entry)
				);
				const progress = selected?.replacementProgress;
				if (
					current === null ||
					progress === undefined ||
					!sameBytes(progress.intentDigest, intentDigest) ||
					(progress.chunks.at(-1)?.throughIntent ?? 0) !== expectedThrough
				) {
					throw new TypeError("v3 room settlement replacement progress did not advance");
				}
				plan = current;
			};
			while (fromIntent < ordered.length) {
				await checkpoint();
				assertSessionOpen();
				await refreshSourceOwner();
				source = sourceByKey.get(settlementEntryKey(entry));
				if (source === undefined) throw new TypeError("v3 room replacement source is unavailable");
				if (fromIntent > 0) {
					const source = sourceByKey.get(settlementEntryKey(entry));
					if (source === undefined || roomHeadAuthority?.acquireNativeReadReservation === undefined)
						throw new TypeError("active settlement native source/floor custody is unavailable");
					const floorView = await roomHeadAuthority.acquireNativeReadReservation({ scope: roomHeadScope });
					let failed = false,
						primary: unknown;
					try {
						const before = await readRoomHeadAuthority(roomHeadAuthority, roomHeadScope);
						if (before.pending !== null || before.stable.epoch !== activeHandle?.epoch)
							throw new TypeError("active settlement floor is stale");
						await source.withDependencies(async (view, proofByteCharge) => {
							const bytes = view.readExactCanonicalCensus();
							if (proofByteCharge < bytes.byteLength || proofByteCharge > CREATOR_MAINTENANCE_PROOF_MAX_BYTES)
								throw new TypeError("active settlement proof accounting is invalid");
							const census = decodeCanonical(bytes, {
								maxBytes: CREATOR_MAINTENANCE_PROOF_MAX_BYTES,
								maxDepth: 32,
								maxItems: 65536,
							}) as {
								activeUnsettled: { sourceSequence: number; sourceDigest: Uint8Array };
								currentJournal: { scope: { objectId: string; epoch: number; anchorDigest: string } };
								debt: { scope: { author: string; objectId: string }; planIndex: number }[];
								nativeIssuance: { rows: { plans: RoomSettlementPlan[] } };
							};
							// The original census carries complete native plans once;
							// debt references that same image by index, not an inline copy.
							const debt = census.debt.find(
								(row) => row.scope.author === input.author && row.scope.objectId === input.objectId
							);
							const actualPlan =
								debt !== undefined && Number.isSafeInteger(debt.planIndex) && debt.planIndex >= 0
									? census.nativeIssuance.rows.plans[debt.planIndex]
									: undefined;
							if (
								census.currentJournal.scope.objectId !== before.stable.objectId ||
								census.currentJournal.scope.epoch !== before.stable.epoch ||
								census.currentJournal.scope.anchorDigest !== before.stable.currentAnchorDigest
							)
								throw new TypeError("active settlement native floor differs from owning runtime");
							if (
								census.activeUnsettled.sourceSequence !== entry.sourceSequence ||
								!sameBytes(census.activeUnsettled.sourceDigest, entry.sourceDigest) ||
								actualPlan === undefined ||
								!canonicalValuesEqual(actualPlan, plan)
							)
								throw new TypeError("active settlement source/progress currency is stale");
							await floorView.check();
							if (roomHeadAuthority === undefined) throw new TypeError("active settlement room-head authority absent");
							const after = await readRoomHeadAuthority(roomHeadAuthority, roomHeadScope);
							if (!canonicalValuesEqual(before, after)) throw new TypeError("active settlement floor changed");
						});
					} catch (error) {
						failed = true;
						primary = error;
					}
					try {
						await floorView.release();
					} catch (error) {
						throw new AggregateError(
							failed ? [primary, error] : [error],
							"active settlement floor release",
							failed ? { cause: primary } : undefined
						);
					}
					if (failed) throw primary;
					// All original native RO turns are joined before the original issue below.
				}
				const remaining = operations.slice(fromIntent - operationBaseIntent);
				const effect = (throughIntent: number): RoomReplacementEffect =>
					Object.freeze({
						fromIntent,
						intentDigest,
						kind: "replacement",
						sourceSequence: entry.sourceSequence,
						throughIntent,
					});
				if (initialPrefixLength !== undefined) {
					if (
						!Number.isSafeInteger(initialPrefixLength) ||
						initialPrefixLength < 1 ||
						initialPrefixLength >= remaining.length
					) {
						throw new TypeError("v3 room settlement split prefix is invalid");
					}
					const throughIntent = fromIntent + initialPrefixLength;
					if (
						(await issueSettlement(remaining.slice(0, initialPrefixLength), effect(throughIntent), source)) ===
						SETTLEMENT_REPLAY_SETTLED
					)
						break;
					await refreshProgressPrefix(throughIntent);
					fromIntent = throughIntent;
					initialPrefixLength = undefined;
					continue;
				}
				const attempted = await issueSettlement(remaining, effect(ordered.length), source);
				if (attempted === SETTLEMENT_REPLAY_SETTLED) break;
				if (attempted === null || attempted.ok) {
					await refreshProgressPrefix(ordered.length);
					fromIntent = ordered.length;
					continue;
				}
				if (
					attempted.kind !== "split-required" ||
					!Number.isSafeInteger(attempted.prefixLength) ||
					attempted.prefixLength < 1 ||
					attempted.prefixLength >= remaining.length
				) {
					throw new TypeError("v3 room settlement split prefix is invalid");
				}
				const throughIntent = fromIntent + attempted.prefixLength;
				if (
					(await issueSettlement(remaining.slice(0, attempted.prefixLength), effect(throughIntent), source)) ===
					SETTLEMENT_REPLAY_SETTLED
				)
					break;
				await refreshProgressPrefix(throughIntent);
				fromIntent = throughIntent;
			}
		}
	};
	// C03 layer 2: a pending unsigned intent (a crash between signing and committing it) resumes
	// before the drain writes a plan. Resuming signs, so only a current session resumes it (sync
	// before sending); until then the drain is left undone and nothing is signed, and a session
	// behind this author's frontier never resumes it.
	const resumePendingIssuanceIntent = async (): Promise<boolean> => {
		for (;;) {
			if (localIssueRefusal !== undefined) return false;
			if (activeHandle === undefined) throw new TypeError("v3 room live plane is unavailable");
			const resumed = await resumeV3PendingIssuanceIntent(activeHandle, {
				current: localIssueCurrent || pendingIntentResumeDrain !== undefined,
				signRegisteredVertexDigest: input.signRegisteredVertexDigest,
			});
			if (resumed.ok) {
				// An intent of this epoch joins the plane as after a crash just after its commit.
				if (resumed.kind === "resumed" && resumed.currentEpoch) await recoverSettlementOwner();
				return true;
			}
			if (resumed.kind === "behind-frontier") {
				localIssueRefusal ??= new V3RoomNotYetCurrent("behind-frontier", resumed.detail);
				refuseHeldUntilCurrent(localIssueRefusal);
				return false;
			}
			if (localIssueCurrent) continue;
			pendingIntentAwaitsCurrency = true;
			return false;
		}
	};
	const drainRebaseOutbox = async (publication: "immediate" | "after-readiness" = "immediate"): Promise<void> => {
		const checkpoint = createWorkCheckpoint();
		if (activeHandle === undefined) throw new TypeError("v3 room live plane is unavailable");
		if (settlementProfile === "v1" && !(await resumePendingIssuanceIntent())) return;
		const sources: DisplacedSource[] = [];
		const scanStarted = performance.now();
		for (;;) {
			await checkpoint();
			assertSessionOpen();
			const page = await activeHandle.readRebaseOutbox();
			if (!page.ok) throw new TypeError(`v3 room rebase outbox failed: ${page.kind}: ${page.detail}`, { cause: page });
			if (page.kind === "empty") break;
			if (page.source.author !== input.author) {
				throw new TypeError("v3 room displaced source author is invalid");
			}
			sources.push(page.source);
			if (sources.length > 8192) throw new TypeError("v3 room rebase outbox is unbounded");
			if (
				sources.some((source, index) => index + 1 < sources.length && source.vertexDigest === page.source.vertexDigest)
			) {
				throw new TypeError("v3 room rebase outbox did not advance");
			}
			if (
				settlementProfile === "none" &&
				page.source.intents.length === 0 &&
				page.source.publishState !== "published"
			) {
				const completed = await activeHandle.completeRebaseSource({
					authorSequence: page.source.authorSequence,
					digest: page.source.vertexDigest,
				});
				if (!completed.ok)
					throw new TypeError(`v3 room rebase completion failed: ${completed.kind}`, { cause: completed.cause });
			}
		}
		noteV3RoomStage(`${stageRole}.drain.outboxScan`, scanStarted);
		if (settlementProfile === "v1") {
			settlementDrainPublication = publication;
			try {
				await timedStage("drain.settlement", () => drainSettlementOutbox(sources)).catch((error: unknown) => {
					// The room moved while this drain ran, and its plane refuses the rest. Every step up to here is
					// durable, and the target reads the same rows and plan: what is still owed goes on there.
					if (movedInAnchor !== (successorProjectionAuthority?.anchorDigest ?? material.pinnedGenesisAnchorDigest))
						throw error;
				});
				// The drain's replacements are in the plan now: their moves are pending (settlementBacklogOf).
				const drained = await issuanceStore.readSettlementPlan(settlementScope);
				recordSettlementBacklog(drained);
				reconcileOwnMoves(sources, drained);
			} finally {
				settlementDrainPublication = "immediate";
				// These nominal sources authorize only this joined drain. Do not
				// retain old registrations as a long-lived capability cache.
				recoveredSettlementSources = undefined;
			}
			return;
		}
		const acceptedRows = acceptedIdentityRows();
		const migrationImportRows = migrationImportIdentityRows();
		const inheritedSources = await authenticatedSettlementInheritance(sources);
		const settledSources = await settledInSourceRoom(sources, null);
		if (redirectSource === undefined && sourceMaterial !== undefined) {
			for (const source of sources.filter(({ publishState }) => publishState === "published")) {
				for (const intent of source.intents) {
					const operation = detachedRoomOperation(intent.operation);
					const action = operation === undefined ? undefined : Reflect.get(operation, "action");
					if (operation === undefined || typeof action !== "string") {
						throw new TypeError("v3 room published displaced operation is invalid");
					}
					const policy = input.application.displacementPolicies[action];
					if (policy !== "rebase" && policy !== "transform") {
						throw new TypeError("v3 room published displaced operation policy is invalid");
					}
					const identity = input.application.displacedOperationIdentity(operation);
					if (typeof identity !== "string" || identity.length === 0) {
						throw new TypeError("v3 room published displaced operation identity is invalid");
					}
					let selected = operation;
					if (policy === "transform") {
						const transform = input.application.transformDisplacedOperation;
						const transformed = transform === undefined ? undefined : detachedRoomOperation(transform(operation));
						if (
							transformed === undefined ||
							Reflect.get(transformed, "action") !== action ||
							input.application.displacedOperationIdentity(transformed) !== identity
						) {
							throw new TypeError("v3 room published displaced transform is invalid");
						}
						selected = transformed;
					}
					const acceptedBytes = acceptedRows.get(`${source.author}\u0000${action}\u0000${identity}`);
					if (acceptedBytes === undefined) {
						throw new TypeError("v3 room published displaced operation is absent from target");
					}
					if (!sameBytes(acceptedBytes, encodeCanonical(selected))) {
						throw new TypeError("v3 room published displaced operation identity conflicts");
					}
				}
			}
		}
		const sourceRows = new Map<string, Uint8Array>();
		const capturedMaximum = sources.reduce(
			(maximum, source) =>
				source.intents.reduce((sourceMaximum, intent) => Math.max(sourceMaximum, intent.logicalTime), maximum),
			-1
		);
		logicalTime = Math.max(logicalTime, capturedMaximum + 2);
		const states = sources
			.filter(
				({ intents, publishState }) =>
					intents.length > 0 && (redirectSource !== undefined || publishState !== "published")
			)
			.map((source) => ({ held: false, issued: [] as Promise<void>[], source }));
		const orderedIntents = states
			.flatMap((state) => state.source.intents.map((intent) => ({ intent, state })))
			.sort(
				(left, right) =>
					left.intent.logicalTime - right.intent.logicalTime ||
					compareText(left.state.source.author, right.state.source.author) ||
					left.state.source.authorSequence - right.state.source.authorSequence ||
					compareText(left.state.source.vertexDigest, right.state.source.vertexDigest) ||
					left.intent.operationIndex - right.intent.operationIndex
			);
		for (const { intent, state } of orderedIntents) {
			const source = state.source;
			if (inheritedSources.has(source.authorSequence) || settledSources.has(source.authorSequence)) continue;
			const operation = detachedRoomOperation(intent.operation);
			const action = operation === undefined ? undefined : Reflect.get(operation, "action");
			if (operation === undefined || typeof action !== "string") {
				throw new TypeError("v3 room displaced operation is invalid");
			}
			const policy = displacementPolicyOf(input.application, action);
			if (policy === undefined) throw new TypeError("v3 room displacement policy is unavailable");
			const identity = input.application.displacedOperationIdentity(operation);
			if (
				typeof identity !== "string" ||
				identity.length === 0 ||
				input.application.displacedOperationIdentity(operation) !== identity
			) {
				throw new TypeError("v3 room displaced operation identity is invalid");
			}
			const key = `${source.author}\u0000${action}\u0000${identity}`;
			const sourceBytes = encodeCanonical(operation);
			const priorSourceBytes = sourceRows.get(key);
			if (priorSourceBytes !== undefined && !sameBytes(priorSourceBytes, sourceBytes)) {
				throw new TypeError("v3 room displaced operation identity conflicts");
			}
			sourceRows.set(key, sourceBytes);
			if (policy === "expire") continue;
			if (policy === "manual-review") {
				state.held = true;
				continue;
			}
			let selected = operation;
			if (policy === "transform") {
				const transform = input.application.transformDisplacedOperation;
				if (transform === undefined) throw new TypeError("v3 room displaced transform is unavailable");
				const first = detachedRoomOperation(transform(operation));
				const second = detachedRoomOperation(transform(operation));
				if (
					first === undefined ||
					second === undefined ||
					!canonicalValuesEqual(first, second) ||
					Reflect.get(first, "action") !== action ||
					input.application.displacedOperationIdentity(first) !== identity
				) {
					throw new TypeError("v3 room displaced transform is unstable");
				}
				selected = first;
			}
			const selectedBytes = encodeCanonical(selected);
			const acceptedBytes = acceptedRows.get(key);
			const importKey = `${redirectSource?.activation.decision.targetCreatorAuthor ?? ""}\u0000${action}\u0000${identity}`;
			const importedBytes = migrationImportRows.get(importKey);
			if (acceptedBytes !== undefined) {
				if (!sameBytes(acceptedBytes, selectedBytes)) {
					throw new TypeError("v3 room displaced operation identity conflicts");
				}
				continue;
			}
			if (importedBytes !== undefined) {
				if (!sameBytes(importedBytes, selectedBytes)) {
					throw new TypeError("v3 room displaced import identity conflicts");
				}
				continue;
			}
			acceptedRows.set(key, selectedBytes);
			const selectedLogicalTime = logicalTime;
			logicalTime += 2;
			state.issued.push(
				new Promise<void>((resolve, reject) => {
					pendingIssues.push(
						Object.freeze({
							source: "authenticated-historical",
							group: `${action}\u0000${policy}`,
							logicalTime: selectedLogicalTime,
							operation: selected,
							reject,
							resolve: (): void => resolve(),
						})
					);
				})
			);
		}
		const issued = states.flatMap((state) => state.issued);
		if (issued.length > 0) {
			scheduleDrain();
			await Promise.all(issued);
		}
		for (const { held, source } of states) {
			if (!held && source.publishState !== "published") {
				const completed = await activeHandle.completeRebaseSource({
					authorSequence: source.authorSequence,
					digest: source.vertexDigest,
				});
				if (!completed.ok)
					throw new TypeError(`v3 room rebase completion failed: ${completed.kind}`, { cause: completed.cause });
			}
		}
	};
	/** Explicit boundary preparation, never a lazy ordinary-call fallback. The
	 * session may be returned while retained bootstrap is still arriving; its
	 * existing startup/rebase barrier must not report ready before this joins. */
	const prepareCurrentCreatorOrdinaryReadiness = async (): Promise<void> => {
		if (input.receiveOnly || creatorCloseHandle === undefined) return;
		if (terminalFailure !== undefined) throw terminalFailure;
		if (closed || activeHandle === undefined) throw new TypeError("v3 room ordinary readiness owner is unavailable");
		const plane = activeHandle;
		// The readiness job holds the creator's issuance maintenance consumer, which refuses every
		// other job ("creator issuance maintenance authority is unavailable"). Received appends wait
		// behind it (decision row 51); local issues wait at the same barrier as a pool boundary, and
		// those already admitted join first. A rollover policy holds its moves only across its own
		// rollover, not across the session's retry of an interrupted close, whose adoption runs here.
		let open!: () => void;
		const barrier = new Promise<void>((resolve) => {
			open = resolve;
		});
		poolMaintenanceBarrier = barrier;
		try {
			await drainPendingIssues();
			if (closed || activeHandle !== plane) throw new TypeError("v3 room ordinary readiness owner changed");
			if (typeof flushV3PlaneWriteBehind === "function") await flushV3PlaneWriteBehind(plane);
			if (closed || activeHandle !== plane) throw new TypeError("v3 room ordinary readiness owner changed");
			await prepareCreatorOrdinaryReadiness(plane);
		} finally {
			if (poolMaintenanceBarrier === barrier) poolMaintenanceBarrier = undefined;
			open();
		}
		if (terminalFailure !== undefined) throw terminalFailure;
		if (closed || activeHandle !== plane) throw new TypeError("v3 room ordinary readiness owner changed");
	};
	const recipientRetirementResumeRequested = (): boolean =>
		input.creatorFinalitySigner === undefined &&
		activeHandle !== undefined &&
		creatorRecipientRetirementResumeRequested(activeHandle);
	// A member's plane that opened with a retirement to resume refuses every new row until that is done, the
	// drain's own (an author fence, a replacement) too: the resume below comes first then, and drains after it.
	const drainAfterResume = input.receiveOnly !== true && recipientRetirementResumeRequested();
	const drainAtStartup = async (): Promise<void> => {
		if (!(settlementProfile === "none" && sourceMaterial === undefined && selectRoomStartup() !== "successor")) {
			await waitForRetainedBootstrap();
			if (terminalFailure !== undefined) throw terminalFailure;
			if (settlementProfile !== "v1") {
				await publishAccepted();
			}
			await drainRebaseOutbox(settlementProfile === "v1" ? "after-readiness" : "immediate");
		}
		await prepareCurrentCreatorOrdinaryReadiness();
		// Settlement (decision row 51): every publication waits for a subscriber
		// on the topic inside the plane's FIFO (network node.ts waitForSubscriber), so
		// readiness is prepared on the local drain's postimage first. Then every accepted
		// row is published in author-sequence order before the barrier resolves.
		if (settlementProfile === "v1") {
			await publishAccepted();
		}
	};
	const rebasePromise = input.receiveOnly
		? Promise.resolve()
		: enqueueLifetimeTransition(async () => {
				try {
					if (!drainAfterResume) await drainAtStartup();
				} catch (error) {
					terminalFailure = error;
					try {
						await shutdown();
					} catch (cleanup) {
						throw combineFailures(error, cleanup);
					}
					throw error;
				}
			});
	void rebasePromise.catch((error: unknown) => {
		terminalFailure = error;
	});
	// The startup readiness above ends the startup hold on successor serving (decision row 61).
	const openStartupSuccessorServing = (): void => {
		startupServingReady = true;
		releaseSuccessorServingHolds();
	};
	void rebasePromise.then(openStartupSuccessorServing, openStartupSuccessorServing);
	if (settlementProfile === "v1" && creatorCloseHandle !== undefined) {
		const startupSettled = rebasePromise.then(
			() => undefined,
			() => undefined
		);
		startupGossipRepublicationBarrier = startupSettled;
		void startupSettled.then(() => {
			if (startupGossipRepublicationBarrier === startupSettled) startupGossipRepublicationBarrier = undefined;
		});
	}
	if (recoveredActivation !== undefined) {
		try {
			await publishAccepted();
			if (activeHandle === undefined) throw new TypeError("v3 room retained source plane is unavailable");
			const replayed = await activeHandle.republishRetained();
			if (!replayed.ok)
				throw new TypeError(`v3 room terminal replay failed: ${replayed.kind}: ${replayed.detail}`, {
					cause: replayed.cause,
				});
			const redirect = ensureRedirect(recoveredActivation);
			const startup = await Promise.race([
				redirect.then(() => "ready" as const),
				redirectBootstrapHold.then(() => "held" as const),
			]);
			if (startup === "held") {
				void redirect.catch((error: unknown) => {
					if (!closed) terminalFailure = error;
				});
			}
		} catch (error) {
			await shutdown().catch(() => undefined);
			throw error;
		}
	}
	const performMigrationRehearsal = async (
		rehearsalInput: V3RoomMigrationRehearsalInput
	): Promise<V3RoomMigrationRehearsalReceipt> => {
		if (terminalFailure !== undefined) throw terminalFailure;
		if (closed) throw new TypeError("v3 room session is closed");
		assertSettlementUnheld();
		const fields = exactRecord(rehearsalInput, ["rehearsalNonce", "targetCreatorInvite"]);
		const nonce = fields?.rehearsalNonce;
		let nonceBacking: unknown;
		let nonceBackingByteLength: unknown;
		let nonceByteLength: unknown;
		let nonceByteOffset: unknown;
		let nonceResizable = false;
		try {
			nonceBacking = Reflect.apply(INTRINSIC_TYPED_ARRAY_BUFFER_GETTER, nonce, []);
			nonceBackingByteLength = Reflect.apply(INTRINSIC_ARRAY_BUFFER_BYTE_LENGTH_GETTER, nonceBacking, []);
			nonceByteLength = Reflect.apply(INTRINSIC_TYPED_ARRAY_BYTE_LENGTH_GETTER, nonce, []);
			nonceByteOffset = Reflect.apply(INTRINSIC_TYPED_ARRAY_BYTE_OFFSET_GETTER, nonce, []);
			if (INTRINSIC_ARRAY_BUFFER_RESIZABLE_GETTER !== undefined) {
				nonceResizable = Reflect.apply(INTRINSIC_ARRAY_BUFFER_RESIZABLE_GETTER, nonceBacking, []) === true;
			}
		} catch {
			throw new TypeError("v3 room migration rehearsal input is invalid");
		}
		if (
			fields === undefined ||
			INTRINSIC_GET_PROTOTYPE_OF(nonce) !== INTRINSIC_UINT8_ARRAY_PROTOTYPE ||
			!(nonceBacking instanceof INTRINSIC_ARRAY_BUFFER) ||
			INTRINSIC_GET_PROTOTYPE_OF(nonceBacking) !== INTRINSIC_ARRAY_BUFFER_PROTOTYPE ||
			nonceResizable ||
			nonceByteLength !== 32 ||
			nonceByteOffset !== 0 ||
			nonceBackingByteLength !== 32
		) {
			throw new TypeError("v3 room migration rehearsal input is invalid");
		}
		const migration = input.application.migration;
		const canonicalStateBytes = migration?.canonicalStateBytes;
		const prepareMigration = migration?.prepare;
		if (
			migration === undefined ||
			typeof canonicalStateBytes !== "function" ||
			typeof prepareMigration !== "function"
		) {
			throw new TypeError("v3 room migration capability is unavailable");
		}
		const copiedNonce = new INTRINSIC_UINT8_ARRAY(32);
		Reflect.apply(INTRINSIC_UINT8_ARRAY_SET, copiedNonce, [
			new INTRINSIC_UINT8_ARRAY(nonceBacking, nonceByteOffset as number, nonceByteLength as number),
		]);
		const targetObjectId = migrationTargetObjectId(input.objectId, copiedNonce);
		const targetInviteValue = fields.targetCreatorInvite;
		if (
			typeof targetInviteValue !== "string" &&
			(targetInviteValue === null || typeof targetInviteValue !== "object")
		) {
			throw new TypeError("v3 room migration target invite is invalid");
		}
		const targetMaterial = decodeCreatorInvite(boundedMigrationCreatorInvite(targetInviteValue));
		const sourceAuthority = migrationInviteAuthority(material);
		const targetAuthority = migrationInviteAuthority(targetMaterial);
		if (
			sourceAuthority.creatorAuthor !== input.author ||
			sourceAuthority.objectId !== input.objectId ||
			sourceAuthority.signerSetDigest !== roomDescriptor.signerSetDigest ||
			targetAuthority.creatorAuthor !== input.author ||
			targetAuthority.objectId !== targetObjectId ||
			(targetAuthority.blueprintDigest !== roomDescriptor.blueprintDigest &&
				targetAuthority.blueprintDigest !== upgradeAuthority.upgradeTargetDigest) ||
			targetAuthority.signerSetDigest !== roomDescriptor.signerSetDigest
		) {
			throw new TypeError("v3 room migration target authority is invalid");
		}
		if (migrationBarrier !== undefined) throw new TypeError("v3 room migration rehearsal is already active");
		let releaseMigrationBarrier: (() => void) | undefined;
		let releaseMigrationCompletion: (() => void) | undefined;
		const ownedMigrationBarrier = new Promise<void>((resolve) => {
			releaseMigrationBarrier = resolve;
		});
		const ownedMigrationCompletion = new Promise<void>((resolve) => {
			releaseMigrationCompletion = resolve;
		});
		migrationBarrier = ownedMigrationBarrier;
		migrationCompletionBarrier = ownedMigrationCompletion;
		migrationAcceptingFollowers = true;
		try {
			await rebasePromise;
			await drainPendingIssues();
			if (terminalFailure !== undefined) throw terminalFailure;
			if (closed) throw new TypeError("v3 room session is closed");

			const firstSnapshot = acceptedOperationSnapshot();
			const exactCanonicalSourceRows = acceptedRowsEvidence(firstSnapshot);
			if (firstSnapshot.length > 8192 || exactCanonicalSourceRows.byteLength > 8_388_608) {
				throw new TypeError("v3 room migration source snapshot is unbounded");
			}
			const normalizeProjection = (value: V3RoomMigrationProjection): V3RoomMigrationProjection => {
				const record = exactRecord(value, ["exactCanonicalApplicationStateBytes", "importOperations"]);
				const imports = exactDenseArray(record?.importOperations);
				if (record === undefined || imports === undefined || imports.length > 8192) {
					throw new TypeError("v3 room migration projection is invalid");
				}
				const exactState = normalizeApplicationStateBytes(record.exactCanonicalApplicationStateBytes, "migration");
				let detachedImportBytes = 0;
				const detachedImports = imports.map((operation) => {
					const detached = detachedRoomOperation(operation);
					const encoded = detached === undefined ? undefined : encodeCanonical(detached);
					if (detached === undefined || encoded === undefined || encoded.byteLength > 65_536) {
						throw new TypeError("v3 room migration import is invalid");
					}
					detachedImportBytes += encoded.byteLength;
					if (detachedImportBytes > 4_194_304) {
						throw new TypeError("v3 room migration imports are unbounded");
					}
					return detached;
				});
				if (canonicalWidth(detachedImports) > 4_194_304) {
					throw new TypeError("v3 room migration imports are unbounded");
				}
				return Object.freeze({
					exactCanonicalApplicationStateBytes: exactState,
					importOperations: Object.freeze(detachedImports),
				});
			};
			// Current rows are not the whole source after a snapshot-backed rollover.
			// Capture through the existing projection owner, and give each preparation
			// its own bytes so application code cannot mutate the comparison evidence.
			const exactSourceState = normalizeApplicationStateBytes(
				Reflect.apply(canonicalStateBytes, migration, [projection]) as Uint8Array,
				"migration"
			);
			const firstProjection = normalizeProjection(
				Reflect.apply(prepareMigration, migration, [
					firstSnapshot,
					new INTRINSIC_UINT8_ARRAY(exactSourceState),
				]) as V3RoomMigrationProjection
			);
			const secondProjection = normalizeProjection(
				Reflect.apply(prepareMigration, migration, [
					acceptedOperationSnapshot(),
					new INTRINSIC_UINT8_ARRAY(exactSourceState),
				]) as V3RoomMigrationProjection
			);
			if (!canonicalValuesEqual(firstProjection, secondProjection)) {
				throw new TypeError("v3 room migration projection is unstable");
			}
			const currentSourceState = normalizeApplicationStateBytes(
				Reflect.apply(canonicalStateBytes, migration, [projection]) as Uint8Array,
				"migration"
			);
			if (
				!sameBytes(exactSourceState, currentSourceState) ||
				!sameBytes(exactSourceState, firstProjection.exactCanonicalApplicationStateBytes)
			) {
				throw new TypeError("v3 room migration source state differs");
			}
			releaseMigrationBarrier?.();

			const scratchDigest = digest(
				"ts-drp/v3-room-migration-scratch/v1",
				encodeCanonical({ rehearsalNonce: copiedNonce, sourceObjectId: input.objectId, targetObjectId })
			);
			const scratchDatabaseName = migrationScratchDatabaseName(scratchDigest);
			const targetAccepted: V3RoomAcceptedOperation[] = [];
			let recordVertexDigest: string | undefined;
			const targetApplication = migrationTarget(input.application, targetAuthority.blueprintDigest);
			const targetRecordAuthority = Object.freeze({
				upgradeSourceDigest: targetApplication.migration?.upgradeSource?.blueprintDigest,
				aclDigest: digest("ts-drp/latched-acl/v3", targetMaterial.exactCanonicalLatchedAclBytes),
				epoch: 0,
				anchorDigest: targetMaterial.pinnedGenesisAnchorDigest,
				blueprintDigest: targetAuthority.blueprintDigest,
				creatorAuthor: targetAuthority.creatorAuthor,
				objectId: targetObjectId,
			});
			const acceptTarget = (vertex: V3RoomAcceptedVertex): void => {
				for (const row of acceptedOperationsForVertex(targetApplication, vertex, targetRecordAuthority) ?? []) {
					targetAccepted.push(row);
					if (Reflect.get(row.operation, "action") === "migrationRecord") recordVertexDigest = row.vertexDigest;
				}
			};
			const targetInput = Object.freeze({
				...(input.createOperationAdmissionPolicy === undefined
					? {}
					: { createOperationAdmissionPolicy: input.createOperationAdmissionPolicy }),
				storageHost: input.storageHost,
				application: targetApplication,
				author: input.author,
				creatorInvite: targetMaterial,
				databaseName: scratchDatabaseName,
				initialLogicalTime: 3,
				issuanceDatabaseName: `${scratchDatabaseName}--issuance`,
				objectId: targetObjectId,
				onAcceptedVertex: acceptTarget,
				onProjection: (): void => undefined,
				openTransport: migrationTransport,
				publicKeyBytes: new Uint8Array(input.publicKeyBytes),
				roomHeadAuthority: input.roomHeadAuthority,
				signRegisteredVertexDigest: input.signRegisteredVertexDigest,
			});
			let target: V3RoomSession<Projection> | undefined;
			let reopenedTarget: V3RoomSession<Projection> | undefined;
			try {
				const openedTarget = await createV3RoomSessionOwned(targetInput, false, undefined, true, undefined, localOwner);
				target = openedTarget;
				// Recovery can finish signing a pending batch or migration record and replay
				// it into targetAccepted. Join it before deciding which rows are missing.
				await waitForRoomStartup(openedTarget);
				// A retry resumes only the exact authenticated same-intent prefix, never
				// copying a fixture store or issuing already durable imports again.
				const existingImports = targetAccepted.filter(({ operation }) =>
					input.application.batchableOperationActions.includes(operation.action as string)
				);
				if (
					existingImports.length > firstProjection.importOperations.length ||
					existingImports.some(
						(row, index) => !canonicalValuesEqual(row.operation, firstProjection.importOperations[index])
					)
				)
					throw new TypeError("v3 room migration retained import prefix differs");
				const importPromises = firstProjection.importOperations
					.slice(existingImports.length)
					.map((operation) => openedTarget.issue(operation));
				await Promise.all(importPromises);
				const targetProjection = openedTarget.projection();
				const acceptedImportOperations = targetAccepted
					.filter(({ operation }) => input.application.batchableOperationActions.includes(operation.action as string))
					.map(({ operation }) => operation);
				if (!canonicalValuesEqual(acceptedImportOperations, firstProjection.importOperations)) {
					throw new TypeError("v3 room migration target projection differs");
				}
				const exactTargetState = normalizeApplicationStateBytes(
					Reflect.apply(canonicalStateBytes, migration, [targetProjection]) as Uint8Array,
					"migration"
				);
				if (
					migration.inheritAuthenticatedState !== true &&
					!sameBytes(exactTargetState, firstProjection.exactCanonicalApplicationStateBytes)
				) {
					throw new TypeError("v3 room migration target state differs");
				}
				const exactCanonicalImportOperations = encodeCanonical(firstProjection.importOperations);
				const exactCanonicalRecordBytes = encodeCanonical({
					applicationStateDigest: digest(
						"ts-drp/v3-room-migration-state/v1",
						firstProjection.exactCanonicalApplicationStateBytes
					),
					archivePolicy: "retain-source",
					authorityKind: "creator-ed25519-registered-vertex-v1",
					...(migration.inheritAuthenticatedState === true
						? {
								applicationState: decodeCanonical(firstProjection.exactCanonicalApplicationStateBytes),
								targetAclDigest: targetRecordAuthority.aclDigest,
								targetEpoch: 0,
							}
						: { exactCanonicalApplicationStateBytes: firstProjection.exactCanonicalApplicationStateBytes }),
					kind: "ts-drp-v3-room-migration-record",
					rehearsalNonce: copiedNonce,
					sourceAcceptedOperationCount: firstSnapshot.length,
					sourceAcceptedOperationsDigest: digest("ts-drp/v3-room-migration-source/v1", exactCanonicalSourceRows),
					sourceAnchorDigest: successorProjectionAuthority?.anchorDigest ?? roomDescriptor.anchorDigest,
					sourceBlueprintDigest: roomDescriptor.blueprintDigest,
					sourceCreatorAuthor: input.author,
					sourceObjectId: input.objectId,
					targetAnchorDigest: openedTarget.roomId,
					targetBlueprintDigest: targetAuthority.blueprintDigest,
					targetCreatorAuthor: targetAuthority.creatorAuthor,
					targetImportOperationCount: firstProjection.importOperations.length,
					targetImportOperationsDigest: digest("ts-drp/v3-room-migration-import/v1", exactCanonicalImportOperations),
					targetObjectId,
					version: migration.inheritAuthenticatedState === true ? 2 : 1,
				});
				if (exactCanonicalRecordBytes.byteLength > 49_152) {
					throw new TypeError("v3 room migration record is unbounded");
				}
				const record = decodeCanonical(exactCanonicalRecordBytes) as Readonly<Record<string, unknown>>;
				const recordOperation = Object.freeze({ action: "migrationRecord", record });
				if (!validMigrationRecordOperation(recordOperation, input.author, targetRecordAuthority)) {
					throw new TypeError("v3 room migration record is invalid");
				}
				const priorRecords = targetAccepted.filter(({ operation }) => operation.action === "migrationRecord");
				if (
					priorRecords.length > 1 ||
					(priorRecords.length === 1 && !canonicalValuesEqual(priorRecords[0]?.operation, recordOperation))
				)
					throw new TypeError("v3 room migration retained record differs");
				if (priorRecords.length === 0) await openedTarget.issue(recordOperation);
				if (recordVertexDigest === undefined) throw new TypeError("v3 room migration record was not accepted");
				const inheritedTargetState = normalizeApplicationStateBytes(
					Reflect.apply(canonicalStateBytes, migration, [openedTarget.projection()]) as Uint8Array,
					"migration"
				);
				if (!sameBytes(inheritedTargetState, firstProjection.exactCanonicalApplicationStateBytes))
					throw new TypeError("v3 room migration inherited target state differs");
				const completedTargetEvidence = acceptedRowsEvidence(targetAccepted);
				const targetAnchorDigest = openedTarget.roomId;
				migrationAcceptingFollowers = false;
				await waitForMigrationFollowers();
				await openedTarget.close();
				target = undefined;

				const reopenedAccepted: V3RoomAcceptedOperation[] = [];
				const reopened = await createV3RoomSessionOwned(
					Object.freeze({
						...targetInput,
						onAcceptedVertex: (vertex: V3RoomAcceptedVertex): void => {
							for (const row of acceptedOperationsForVertex(targetApplication, vertex, targetRecordAuthority) ?? []) {
								reopenedAccepted.push(row);
							}
						},
					}),
					false,
					undefined,
					true,
					undefined,
					localOwner
				);
				reopenedTarget = reopened;
				const reopenedProjection = reopened.projection();
				if (!sameBytes(acceptedRowsEvidence(reopenedAccepted), completedTargetEvidence)) {
					throw new TypeError("v3 room migration reopened target differs");
				}
				const exactReopenedState = normalizeApplicationStateBytes(
					Reflect.apply(canonicalStateBytes, migration, [reopenedProjection]) as Uint8Array,
					"migration"
				);
				if (!sameBytes(exactReopenedState, firstProjection.exactCanonicalApplicationStateBytes)) {
					throw new TypeError("v3 room migration reopened state differs");
				}
				const recoveredRecords = reopenedAccepted.filter(
					({ operation }) => Reflect.get(operation, "action") === "migrationRecord"
				);
				const recoveredRecord = recoveredRecords[0];
				if (
					recoveredRecords.length !== 1 ||
					recoveredRecord === undefined ||
					recoveredRecord.vertexDigest !== recordVertexDigest ||
					!sameBytes(encodeCanonical(Reflect.get(recoveredRecord.operation, "record")), exactCanonicalRecordBytes)
				) {
					throw new TypeError("v3 room migration record recovery differs");
				}
				await reopened.close();
				reopenedTarget = undefined;
				return Object.freeze({
					activated: false as const,
					applicationStateDigest: digest(
						"ts-drp/v3-room-migration-state/v1",
						firstProjection.exactCanonicalApplicationStateBytes
					),
					exactCanonicalRecordBytes,
					importedOperationCount: firstProjection.importOperations.length,
					recordDigest: digest("ts-drp/v3-room-migration-record/v1", exactCanonicalRecordBytes),
					recordVertexDigest,
					targetAnchorDigest,
				});
			} catch (error) {
				migrationAcceptingFollowers = false;
				await waitForMigrationFollowers().catch(() => undefined);
				if (reopenedTarget !== undefined) await reopenedTarget.close().catch(() => undefined);
				if (target !== undefined) await target.close().catch(() => undefined);
				throw error;
			}
		} finally {
			migrationAcceptingFollowers = false;
			if (migrationBarrier === ownedMigrationBarrier) migrationBarrier = undefined;
			if (migrationCompletionBarrier === ownedMigrationCompletion) migrationCompletionBarrier = undefined;
			releaseMigrationBarrier?.();
			releaseMigrationCompletion?.();
			await waitForMigrationFollowers().catch(() => undefined);
			if (pendingIssues.length > 0) scheduleDrain();
		}
	};
	const rehearseMigration = async (
		rehearsalInput: V3RoomMigrationRehearsalInput
	): Promise<V3RoomMigrationRehearsalReceipt> => {
		if (input.receiveOnly) throw new TypeError("v3 room is receive-only");
		const capturedInput = snapshotMigrationRehearsalInput(rehearsalInput);
		if (migrationRehearsalReserved) throw new TypeError("v3 room migration rehearsal is already active");
		migrationRehearsalReserved = true;
		const selected = await (async (): Promise<LifetimeDispatchResult<V3RoomMigrationRehearsalReceipt>> => {
			try {
				return await enqueueLifetimeTransition(async () => {
					if (redirectPromise !== undefined) await redirectPromise;
					if (redirectedSession !== undefined) {
						return Object.freeze({
							result: redirectedSession.rehearseMigration(capturedInput),
						});
					}
					return Object.freeze({
						result: await performMigrationRehearsal(capturedInput),
					});
				});
			} finally {
				migrationRehearsalReserved = false;
			}
		})();
		return selected.result;
	};
	const performMigrationActivation = async (
		activationInput: V3RoomMigrationActivationInput
	): Promise<V3RoomMigrationActivationReceipt> => {
		const migrationActivationAuthority = currentMigrationActivationAuthority();
		if (terminalFailure !== undefined) throw terminalFailure;
		if (closed) throw new TypeError("v3 room session is closed");
		assertSettlementUnheld();
		if (migrationActivationAuthority === undefined || input.application.migration === undefined) {
			throw new TypeError("v3 room migration activation is unavailable");
		}
		if (input.author !== migrationActivationAuthority.creatorAuthor) {
			throw new TypeError("v3 room migration activation author is invalid");
		}
		const fields = exactRecord(activationInput, [
			"exactCanonicalRecordBytes",
			"recordVertexDigest",
			"targetCreatorInvite",
		]);
		if (fields === undefined) throw new TypeError("v3 room migration activation input is invalid");
		const suppliedRecordBytes = fields.exactCanonicalRecordBytes;
		let recordBacking: unknown;
		let recordBackingByteLength: unknown;
		let recordByteLength: unknown;
		let recordByteOffset: unknown;
		let recordResizable = false;
		try {
			recordBacking = Reflect.apply(INTRINSIC_TYPED_ARRAY_BUFFER_GETTER, suppliedRecordBytes, []);
			recordBackingByteLength = Reflect.apply(INTRINSIC_ARRAY_BUFFER_BYTE_LENGTH_GETTER, recordBacking, []);
			recordByteLength = Reflect.apply(INTRINSIC_TYPED_ARRAY_BYTE_LENGTH_GETTER, suppliedRecordBytes, []);
			recordByteOffset = Reflect.apply(INTRINSIC_TYPED_ARRAY_BYTE_OFFSET_GETTER, suppliedRecordBytes, []);
			if (INTRINSIC_ARRAY_BUFFER_RESIZABLE_GETTER !== undefined) {
				recordResizable = Reflect.apply(INTRINSIC_ARRAY_BUFFER_RESIZABLE_GETTER, recordBacking, []) === true;
			}
		} catch {
			throw new TypeError("v3 room migration activation input is invalid");
		}
		if (
			INTRINSIC_GET_PROTOTYPE_OF(suppliedRecordBytes) !== INTRINSIC_UINT8_ARRAY_PROTOTYPE ||
			!(recordBacking instanceof INTRINSIC_ARRAY_BUFFER) ||
			INTRINSIC_GET_PROTOTYPE_OF(recordBacking) !== INTRINSIC_ARRAY_BUFFER_PROTOTYPE ||
			recordResizable ||
			typeof recordBackingByteLength !== "number" ||
			typeof recordByteLength !== "number" ||
			typeof recordByteOffset !== "number" ||
			recordByteLength === 0 ||
			recordByteOffset < 0 ||
			recordByteOffset + recordByteLength > recordBackingByteLength
		) {
			throw new TypeError("v3 room migration activation input is invalid");
		}
		if (recordByteLength > 49_152) {
			throw new TypeError("v3 room migration activation record is unbounded");
		}
		const exactCanonicalRecordBytes = new INTRINSIC_UINT8_ARRAY(recordByteLength);
		Reflect.apply(INTRINSIC_UINT8_ARRAY_SET, exactCanonicalRecordBytes, [
			new INTRINSIC_UINT8_ARRAY(recordBacking, recordByteOffset, recordByteLength),
		]);
		let decodedRecord: unknown;
		let decodedRecordExact = false;
		try {
			const decoded = decodeCanonicalExactness(exactCanonicalRecordBytes, {
				maxBytes: 49_152,
				maxDepth: 16,
				maxItems: 16_384,
			});
			decodedRecord = decoded.value;
			decodedRecordExact = decoded.exact;
		} catch {
			throw new TypeError("v3 room migration activation record is invalid");
		}
		const record = migrationRecord(decodedRecord);
		if (
			record === undefined ||
			(decodedRecordExact
				? !canonicalValuesEqual(record, decodedRecord)
				: !sameBytes(encodeCanonical(record), exactCanonicalRecordBytes))
		) {
			throw new TypeError("v3 room migration activation record is invalid");
		}
		const recordVertexDigest = fields.recordVertexDigest;
		if (typeof recordVertexDigest !== "string" || !/^[0-9a-f]{64}$/u.test(recordVertexDigest)) {
			throw new TypeError("v3 room migration activation record vertex is invalid");
		}
		const targetInviteValue = fields.targetCreatorInvite;
		if (
			typeof targetInviteValue !== "string" &&
			(targetInviteValue === null || typeof targetInviteValue !== "object")
		) {
			throw new TypeError("v3 room migration activation target invite is invalid");
		}
		const targetCreatorInvite = decodeCreatorInvite(boundedMigrationCreatorInvite(targetInviteValue));
		const targetAuthority = migrationInviteAuthority(targetCreatorInvite);
		const targetApplication = migrationTarget(input.application, targetAuthority.blueprintDigest);
		const targetRecordAuthority = Object.freeze({
			upgradeSourceDigest: targetApplication.migration?.upgradeSource?.blueprintDigest,
			aclDigest: digest("ts-drp/latched-acl/v3", targetCreatorInvite.exactCanonicalLatchedAclBytes),
			epoch: 0,
			anchorDigest: targetCreatorInvite.pinnedGenesisAnchorDigest,
			blueprintDigest: targetAuthority.blueprintDigest,
			creatorAuthor: targetAuthority.creatorAuthor,
			objectId: targetAuthority.objectId,
		});
		if (
			!validMigrationRecordOperation(
				Object.freeze({ action: "migrationRecord", record }),
				input.author,
				targetRecordAuthority
			) ||
			record.sourceObjectId !== input.objectId ||
			record.sourceAnchorDigest !== migrationActivationAuthority.anchorDigest ||
			record.sourceBlueprintDigest !== migrationActivationAuthority.blueprintDigest ||
			record.sourceCreatorAuthor !== migrationActivationAuthority.creatorAuthor ||
			targetAuthority.signerSetDigest !== migrationActivationAuthority.signerSetDigest
		) {
			throw new TypeError("v3 room migration activation authority is invalid");
		}
		const decision = Object.freeze({
			activationAuthority: "creator-ed25519-registered-vertex-v1",
			applicationStateDigest: record.applicationStateDigest,
			exactCanonicalTargetCreatorInviteBytes: bytes(encodeCreatorInvite(targetCreatorInvite)),
			kind: "ts-drp-v3-room-migration-activation",
			migrationRecordDigest: digest("ts-drp/v3-room-migration-record/v1", exactCanonicalRecordBytes),
			migrationRecordVertexDigest: recordVertexDigest,
			rehearsalNonce: new Uint8Array(record.rehearsalNonce as Uint8Array),
			sourceAcceptedOperationCount: record.sourceAcceptedOperationCount,
			sourceAcceptedOperationsDigest: record.sourceAcceptedOperationsDigest,
			sourceAnchorDigest: record.sourceAnchorDigest,
			sourceBlueprintDigest: record.sourceBlueprintDigest,
			sourceCreatorAuthor: record.sourceCreatorAuthor,
			sourceObjectId: record.sourceObjectId,
			targetAnchorDigest: record.targetAnchorDigest,
			targetBlueprintDigest: record.targetBlueprintDigest,
			targetCreatorAuthor: record.targetCreatorAuthor,
			targetImportOperationCount: record.targetImportOperationCount,
			targetImportOperationsDigest: record.targetImportOperationsDigest,
			targetObjectId: record.targetObjectId,
			version: 1,
		});
		const operation = Object.freeze({ action: "migrationActivation", decision });
		const capturedActivation = migrationActivationOperation(operation, input.author, migrationActivationAuthority);
		if (capturedActivation === undefined) {
			throw new TypeError("v3 room migration activation decision is invalid");
		}
		const targetObjectId = record.targetObjectId as string;
		const rehearsalNonce = record.rehearsalNonce as Uint8Array;
		const scratchDigest = digest(
			"ts-drp/v3-room-migration-scratch/v1",
			encodeCanonical({ rehearsalNonce, sourceObjectId: input.objectId, targetObjectId })
		);
		const scratchDatabaseName = migrationScratchDatabaseName(scratchDigest);
		const verifyRehearsedTarget = async (): Promise<void> => {
			const recoveredRecords: V3RoomAcceptedOperation[] = [];
			// The rehearsal's scratch target renders nothing: no view of it reaches the application.
			const { onViewProjection: _scratchView, ...scratchInput } = inputWithoutRebase;
			const target = await createV3RoomSessionOwned(
				Object.freeze({
					...scratchInput,
					application: targetApplication,
					creatorInvite: targetCreatorInvite,
					databaseName: scratchDatabaseName,
					issuanceDatabaseName: `${scratchDatabaseName}--issuance`,
					objectId: targetObjectId,
					onAcceptedVertex: (vertex: V3RoomAcceptedVertex): void => {
						for (const row of acceptedOperationsForVertex(targetApplication, vertex, targetRecordAuthority) ?? []) {
							if (Reflect.get(row.operation, "action") === "migrationRecord") recoveredRecords.push(row);
						}
					},
					onMigrationTarget: () => undefined,
					onProjection: (): void => undefined,
				}),
				false,
				undefined,
				true,
				undefined,
				localOwner
			);
			try {
				const recoveredRecord = recoveredRecords[0];
				if (
					recoveredRecords.length !== 1 ||
					recoveredRecord === undefined ||
					recoveredRecord.vertexDigest !== recordVertexDigest ||
					!sameBytes(encodeCanonical(Reflect.get(recoveredRecord.operation, "record")), exactCanonicalRecordBytes)
				) {
					throw new TypeError("v3 room migration activation record differs from rehearsed target");
				}
			} finally {
				await target.close();
			}
		};
		await verifyRehearsedTarget();
		await rebasePromise;
		await drainPendingIssues();
		if (terminalFailure !== undefined) throw terminalFailure;
		if (activeHandle === undefined) throw new TypeError("v3 room live plane is unavailable");
		const transition = await activeHandle.beginTerminalTransition();
		if (!transition.ok) throw new TypeError(`v3 room migration activation failed: ${transition.kind}`);
		let exactCurrentState: Uint8Array;
		let currentRows: readonly V3RoomAcceptedOperation[];
		try {
			currentRows = acceptedOperationSnapshot();
			exactCurrentState = normalizeApplicationStateBytes(
				Reflect.apply(input.application.migration.canonicalStateBytes, input.application.migration, [
					projection,
				]) as Uint8Array,
				"migration"
			);
		} catch (error) {
			transition.capability.resume();
			throw error;
		}
		const exactCurrentRows = acceptedRowsEvidence(currentRows);
		const recordedState = migrationRecordStateBytes(record);
		if (
			currentRows.length !== record.sourceAcceptedOperationCount ||
			digest("ts-drp/v3-room-migration-source/v1", exactCurrentRows) !== record.sourceAcceptedOperationsDigest ||
			!sameBytes(exactCurrentState, recordedState) ||
			digest("ts-drp/v3-room-migration-state/v1", exactCurrentState) !== record.applicationStateDigest
		) {
			transition.capability.resume();
			throw new TypeError("v3 room migration source changed after rehearsal");
		}
		const selectedLogicalTime = logicalTime;
		logicalTime += 2;
		let published;
		const targetScope = {
			objectId: targetObjectId,
			pinnedGenesisAnchorDigest: targetCreatorInvite.pinnedGenesisAnchorDigest,
		};
		let targetFloor: Awaited<ReturnType<V3RoomStorageHost["openRoomHead"]>> | undefined;
		let publicationEntered = false;
		try {
			// Prepare this exact target before the irreversible source activation.
			// A crash after publication must reopen it, not recreate missing floors.
			const targetHead = {
				objectId: targetObjectId,
				currentAnchorDigest: targetCreatorInvite.pinnedGenesisAnchorDigest,
				epoch: 0,
			};
			const { floor, state: preparedFloor } = await createMigrationTargetFloor(rehearsalNonce, targetHead);
			targetFloor = floor;
			if (preparedFloor.pending !== null || !sameRoomHead(preparedFloor.stable, targetHead))
				return roomHeadFailure("D110C_FLOOR_MISMATCH");
			if (targetFloor.acquireNativeReadReservation === undefined || targetFloor.readRetirementImage === undefined)
				throw new TypeError("migration target floor exclusion is unsupported");
			published = await withV3TerminalMigrationTargetFloor(
				activeHandle,
				targetFloor as V3LocalSettlementFloor,
				targetScope,
				async (borrow) => {
					preparingMigrationTargetFloorScope = targetScope;
					preparingMigrationTargetFloorBorrow = borrow;
					publicationEntered = true;
					return transition.capability.publishTerminal({
						operations: Object.freeze([Object.freeze({ logicalTime: selectedLogicalTime, operation })]),
						signRegisteredVertexDigest: input.signRegisteredVertexDigest,
					});
				}
			);
		} catch (error) {
			if (publicationEntered) terminalFailure = error;
			else transition.capability.resume();
			throw error;
		} finally {
			preparingMigrationTargetFloorScope = undefined;
			preparingMigrationTargetFloorBorrow = undefined;
			await targetFloor?.close();
		}
		if (!published.ok) {
			// The admission callback can record a target hold while publication awaits it.
			const admissionFailure = terminalFailure as unknown;
			if (admissionFailure instanceof TypeError && settlementManualReviewErrors.has(admissionFailure)) {
				throw admissionFailure;
			}
			const failure = new TypeError(
				`v3 room migration activation failed: ${published.kind}`,
				admissionFailure === undefined ? undefined : { cause: admissionFailure }
			);
			if (published.terminalIntent === "absent") {
				transition.capability.resume();
			} else {
				terminalFailure = failure;
			}
			throw failure;
		}
		await publishAccepted();
		await ensureRedirect(authenticatedMigrationActivation(capturedActivation, published.digest));
		return Object.freeze({
			activated: true as const,
			activationDecisionDigest: capturedActivation.decisionDigest,
			activationVertexDigest: published.digest,
			targetAnchorDigest: targetCreatorInvite.pinnedGenesisAnchorDigest,
		});
	};
	const activateMigration = async (
		activationInput: V3RoomMigrationActivationInput
	): Promise<V3RoomMigrationActivationReceipt> => {
		if (input.receiveOnly) throw new TypeError("v3 room is receive-only");
		const capturedInput = snapshotMigrationActivationInput(activationInput);
		const selected = await enqueueLifetimeTransition(async () => {
			if (redirectPromise !== undefined) await redirectPromise;
			if (redirectedSession !== undefined) {
				return Object.freeze({
					result: redirectedSession.activateMigration(capturedInput),
				});
			}
			return Object.freeze({
				result: await performMigrationActivation(capturedInput),
			});
		});
		return selected.result;
	};
	if (redirectSource !== undefined) {
		try {
			await waitForRetainedBootstrap();
			await rebasePromise;
			if (terminalFailure !== undefined) throw terminalFailure;
			// Exact creator authorization may legitimately arrive after activation.
			// Expose installed custody so close/reopen can join and resume its
			// reversible protected plan; all public effects still check the hold.
			if (!settlementAuthorizationHeld || settlementHeld) assertSettlementUnheld();
		} catch (error) {
			await shutdown().catch(() => undefined);
			throw error;
		}
	}

	const performCreatorSuccessorAdoption = async (
		received?: Awaited<ReturnType<typeof receiveCreatorSuccessorAdoption>>,
		onServing?: (offer: CreatorSuccessorOffer) => void
	): Promise<void> => {
		if (terminalFailure !== undefined) throw terminalFailure;
		await refreshRoomHeadState();
		if (received === undefined && creatorCloseHandle === undefined)
			throw new TypeError("creator close authority is unavailable");
		if (activeHandle === undefined || transport === undefined) {
			throw new TypeError("v3 room live plane is unavailable");
		}
		if (openedRoomHeadState !== undefined) {
			const current = activeHandle.currentEphemeralAuthority();
			if (
				openedRoomHeadState.pending !== null ||
				(current !== undefined &&
					!sameRoomHead(openedRoomHeadState.stable, {
						currentAnchorDigest: current.anchorDigest,
						epoch: current.epoch,
						objectId: current.objectId,
					}))
			) {
				await recoverSettlementOwner();
				return;
			}
		}
		const closeStatus = creatorCloseHandle?.status();
		if (received === undefined && successorProjectionAuthority !== null && closeStatus?.lifecycle === "active") {
			const current = activeHandle.currentEphemeralAuthority();
			const stable = openedRoomHeadState?.stable;
			if (
				current !== undefined &&
				stable !== undefined &&
				current.aclDigest === successorProjectionAuthority.aclDigest &&
				current.anchorDigest === successorProjectionAuthority.anchorDigest &&
				current.epoch === successorProjectionAuthority.epoch &&
				current.objectId === successorProjectionAuthority.objectId &&
				stable.currentAnchorDigest === successorProjectionAuthority.anchorDigest &&
				stable.epoch === successorProjectionAuthority.epoch &&
				stable.objectId === successorProjectionAuthority.objectId
			) {
				return;
			}
			throw new TypeError("D110C_B_ACTIVATION_STALLED");
		}
		if (received === undefined && closeStatus?.lifecycle !== "successor-pending-adoption") {
			throw new TypeError("D110C_B_ACTIVATION_STALLED");
		}
		const retainedReadPause =
			received === undefined ? await pauseCreatorSuccessorRetainedReads(activeHandle) : undefined;
		let restoreRetainedReads = true;
		let successorReadPause: Awaited<ReturnType<typeof pauseCreatorSuccessorRetainedReads>> | undefined;
		let successorReady = false;
		try {
			const predecessorClose = creatorCloseHandle;
			const adoptionOwner = received?.handle ?? predecessorClose;
			const verified =
				received?.verified ??
				(await verifyCreatorSuccessorAdoption({
					catalog: input.application.catalog,
					handle: adoptionOwner,
				}));
			if (!verified.ok) throw new TypeError(`v3 room successor verification failed: ${verified.kind}`);
			// The predecessor floor is still installed; staging validates its own
			// native currency after this yield under the same lifetime transition.
			await yieldToHost();
			assertSessionOpen();
			if (roomHeadAuthority === undefined || openedRoomHeadState === undefined) {
				return roomHeadFailure("D110C_FLOOR_MIGRATION_REQUIRED");
			}
			assertSessionOpen();
			restoreRetainedReads = false;
			const stageStarted = performance.now();
			const staged = await stageCreatorSuccessorAdoption({
				handle: adoptionOwner,
				intent: verified.intent,
			});
			noteV3RoomStage(`${stageRole}.adopt.stage`, stageStarted);
			if (!staged.ok)
				throw new TypeError(`v3 room successor stage failed: ${String(staged.kind)}`, {
					cause: staged.cause === undefined ? staged : staged.cause,
				});
			const nextRoomHead = expectedRoomHeadFromDescriptor(staged.descriptor as Readonly<Record<string, unknown>>);
			await yieldToHost();
			assertSessionOpen();
			// Do not add a scheduling checkpoint between starting floor publication
			// and installing the replacement authority/projection below.
			const pendingRoomHead = await beginRoomHeadAdvance(
				roomHeadAuthority,
				roomHeadScope,
				openedRoomHeadState.stable,
				nextRoomHead,
				{ capability: staged.capability, owner: adoptionOwner }
			);
			openedRoomHeadState = pendingRoomHead;
			assertSessionOpen();
			const published = await publishStagedCreatorSuccessorAdoption({
				capability: staged.capability,
				handle: adoptionOwner,
			});
			if (!published.ok) throw new TypeError(`v3 room successor publication failed: ${String(published.kind)}`);
			openedRoomHeadState = await commitRoomHeadAdvance(roomHeadAuthority, roomHeadScope, pendingRoomHead);
			if (openedRoomHeadState.pending !== null || !sameRoomHead(openedRoomHeadState.stable, nextRoomHead)) {
				return roomHeadFailure("D110C_FLOOR_MISMATCH");
			}
			assertSessionOpen();
			const activateStarted = performance.now();
			// Decision row 117: the creator's own adoption holds the successor plane's ingress from its
			// activation through the tail, so serving can open at the projection commit.
			const holdIngress = received === undefined && input.receiveOnly !== true;
			const activated = await activateCreatorSuccessorAdoption({
				...(holdIngress ? { holdIngressThroughAdoption: true } : {}),
				...beginSuccessorActivation(),
				capability: published.capability,
				expectedRoomHead: openedRoomHeadState.stable,
				handle: adoptionOwner,
				networkNode: transport.networkNode,
			});
			noteV3RoomStage(`${stageRole}.adopt.activate`, activateStarted);
			if (activated.ok !== true) {
				startupReplay = undefined;
				const failure = new TypeError(
					`D110C_B_ACTIVATION_STALLED: ${activated.kind}: ${activated.detail}${
						activated.cause instanceof Error ? `: ${activated.cause.message}` : ""
					}`,
					{
						cause: activated.cause === undefined ? activated : activated.cause,
					}
				);
				terminalFailure = failure;
				creatorCloseHandle = undefined;
				creatorCloseUnavailableContinuity = "stalled";
				const stale = activeHandle;
				activeHandle = undefined;
				return await throwAfterJoinedCleanup(failure, [
					async (): Promise<void> => {
						await predecessorClose?.stop();
					},
					(): void | Promise<void> => stale.deactivate(),
				]);
			}
			const replacement = activated.handle as RoomPlaneHandle;
			// Until the handoff below, shutdown still owns the predecessor. Keep all
			// replacement work in one cleanup scope, including a throwing close bind
			// and a policy failure after binding the new close handle.
			const predecessor = activeHandle;
			let predecessorRetired = false;
			let authority: V3RoomSuccessorAuthority;
			let rebound: Awaited<ReturnType<typeof bindCreatorLiveClose>> | undefined;
			const missingBinder = input.creatorFinalitySigner !== undefined && bindCurrentCreatorClose === undefined;
			try {
				successorReadPause = await pauseCreatorSuccessorRetainedReads(replacement);
				if (closed) throw new TypeError("v3 room session is closed");
				authority = successorAuthority(activated.trust, replacement);
				await flushV3PlaneWriteBehind(predecessor);
				await Promise.resolve(predecessor.deactivate());
				predecessorRetired = true;
				// Decision row 125: hand off seal-time rows once. At the epoch change they are
				// released and their authors re-offer them in the successor epoch.
				handV3SealIngress(predecessor, replacement);
				sealedDisplayPlane = presentation === undefined ? undefined : predecessor;
				if (closed) throw new TypeError("v3 room session is closed");
				if (!missingBinder) {
					rebound = await bindCurrentCreatorClose?.(replacement);
					if (closed) throw new TypeError("v3 room session is closed");
					if (rebound === undefined || rebound.ok) bindPlaneWriteBehind(replacement);
				}
			} catch (error) {
				startupReplay = undefined;
				// Activation already terminalized the predecessor. Even a failure before its
				// explicit retirement leaves it available only for shutdown to join.
				if (predecessorRetired) activeHandle = undefined;
				// A received install has its own recovery gate and may rebuild on retry.
				if (!closed && received === undefined) {
					terminalFailure = error;
					creatorCloseHandle = undefined;
					creatorCloseUnavailableContinuity = "stalled";
				}
				const replacementClose = rebound?.ok ? rebound.handle : undefined;
				return await throwAfterJoinedCleanup(error, [
					(): Promise<void> => deactivateV3LivePlaneJoined(replacement),
					(): void | Promise<void> => predecessorClose?.stop(),
					(): void | Promise<void> => replacementClose?.stop(),
				]);
			}
			if (missingBinder || (rebound !== undefined && !rebound.ok)) {
				startupReplay = undefined;
				activeHandle = replacement;
				successorProjectionAuthority = authority;
				creatorCloseHandle = undefined;
				creatorCloseUnavailableContinuity = "stalled";
				creatorCloseRebindFailure = new TypeError("D110C_B_CLOSE_REBIND_FAILED");
				terminalFailure = creatorCloseRebindFailure;
				return await throwAfterJoinedCleanup(terminalFailure, [(): void | Promise<void> => predecessorClose?.stop()]);
			}
			activeHandle = replacement;
			successorProjectionAuthority = authority;
			creatorCloseHandle = rebound?.ok ? rebound.handle : undefined;
			creatorCloseUnavailableContinuity = "continuous";
			try {
				await commitSuccessorProjection(replacement, authority, "adopt");
				// The native floor and exposed authority now name the same successor.
				await yieldToHost();
				assertSessionOpen();
				// Decision row 117: the Adopted generation is durable (published, room head committed)
				// and its projection is committed. While the ingress hold taken at activation is held,
				// serving opens here and the offer is announced; the tail runs behind the hold.
				if (holdIngress && v3AdoptionIngressHeld(replacement)) {
					await timedStage("adopt.serve", () => openActivatedServing(authority.epoch, onServing));
					assertSessionOpen();
				}
				if (!input.receiveOnly && settlementProfile === "v1") {
					await timedStage("adopt.publishAccepted", () => publishAccepted());
					await timedStage("adopt.drain", () => drainRebaseOutbox());
				}
				await yieldToHost();
				assertSessionOpen();
				await timedStage("adopt.readiness", () => prepareCurrentCreatorOrdinaryReadiness());
				// The tail is complete: rows that waited enter the plane in arrival order. A failure
				// above leaves the hold to the plane's shutdown (it releases it after revoking the plane).
				releaseV3AdoptionIngressHold(replacement);
			} catch (error) {
				startupReplay = undefined;
				terminalFailure = error;
				return await throwAfterJoinedCleanup(error, [
					shutdown,
					async (): Promise<void> => {
						await predecessorClose?.stop();
					},
				]);
			}
			// The replacement authority and its readiness are installed; a failure of this last stop is
			// the room's terminal failure, so nothing waiting on the adoption (successor serving
			// included, decision row 61) treats the adoption as complete.
			try {
				await predecessorClose?.stop();
			} catch (error) {
				terminalFailure = error;
				throw error;
			}
			successorReady = true;
		} finally {
			successorReadPause?.finish(successorReady ? "restored" : "unavailable");
			retainedReadPause?.finish(restoreRetainedReads ? "restored" : "unavailable");
		}
	};
	// A creator restore currency check decides before a finality signature. Only while one is still
	// running (or refused) is the transition deferred; otherwise it is enqueued in this same turn, so the
	// lifetime FIFO order of a seal or adoption against work enqueued right after it is unchanged.
	// A superseded creator (another incarnation of its key) signs nothing with the finality key until
	// the operator resumed it and its re-issue finished.
	const afterCreatorRestoreDecision = <Result>(transition: () => Promise<Result>): Promise<Result> =>
		supersessionRefusal() !== undefined
			? Promise.reject(supersessionRefusal())
			: creatorRestoreGate === undefined || creatorRestoreGate.state() === "current"
				? transition()
				: creatorRestoreGate.admitFinality().then(transition);
	const adoptCreatorSuccessor = (options?: V3RoomAdoptionOptions): Promise<void> => {
		if (creatorSuccessorAdoptionTask !== undefined) return creatorSuccessorAdoptionTask;
		const onServing = options?.onServing;
		// Adoption signs the successor anchor: a creator restore currency check decides first.
		const attempt = afterCreatorRestoreDecision(() =>
			enqueueLifetimeTransition(async () => {
				if (redirectPromise !== undefined) await redirectPromise;
				assertSessionOpen();
				if (redirectedSession !== undefined) {
					return redirectedSession.adoptCreatorSuccessor(options);
				}
				await asHostForeground(() => performCreatorSuccessorAdoption(undefined, onServing));
				scheduleHeldLull();
			})
		);
		const shared = attempt.finally(() => {
			if (creatorSuccessorAdoptionTask === shared) creatorSuccessorAdoptionTask = undefined;
			releaseHeldIssues();
		});
		creatorSuccessorAdoptionTask = shared;
		// Held successor requests re-check once the adoption, its tail included, has settled as its
		// callers see it (decision row 61); an adoption that opened serving at activation (row 117)
		// released them then.
		void shared.then(releaseSuccessorServingHolds, releaseSuccessorServingHolds);
		return shared;
	};
	// Genuine room-native turnover ports for this recipient; no finality signer.
	const recipientRecoveryContext = async (): Promise<CreatorRecipientRecoveryContext> => {
		const nativeSigning = await ownCreatorSigningStores();
		return {
			signal: sessionLifetime.signal,
			roomHeadAuthority: input.roomHeadAuthority,
			pinnedGenesisAnchorDigest: material.pinnedGenesisAnchorDigest,
			exactCanonicalPinnedGenesisTrustStateRecordBytes: encodeCanonical({
				kind: "drp-anchor-trust-state",
				version: 1,
				objectId: input.objectId,
				genesisAnchorDigest: material.pinnedGenesisAnchorDigest,
				currentAnchorDigest: material.pinnedGenesisAnchorDigest,
				currentEpoch: 0,
				profileId: Reflect.get(decodeCanonical(material.exactCanonicalProfileBytes) as object, "profileId"),
				quorum: 1,
				exactCanonicalCurrentAnchorPreimageBytes: material.exactCanonicalGenesisAnchorPreimageBytes,
				detachedCurrentAnchorSignature: material.detachedGenesisSignature,
				exactCanonicalProfileBytes: material.exactCanonicalProfileBytes,
				exactCanonicalSignerSetBytes: material.exactCanonicalSignerSetBytes,
			}),
			voteStore: nativeSigning.vote.store,
			evidenceStore: nativeSigning.evidence.store,
			storageIncarnation: nativeSigning.vote.observation.incarnation,
		};
	};
	// Recipient half of the opt-in pool boundary; runs in the lifecycle FIFO.
	// The next install's turnover predicate is state-based, so early turnover
	// needs no resume token: once retired, the install finds nothing due.
	// Lull "A": the session's maintenance passes run one bounded step per lifecycle admission (each
	// holding the issue barrier only for that step), so an install or a local move waits for at most
	// one step, never a whole lull. internal/lull-passes.ts.
	// Preparation runs outside the lifecycle FIFO. An install must join its native signing
	// reads before opening the next turnover. A pending install prevents the next prepare.
	const lullPasses = createLullPassScheduler({
		stopped: () => closed,
		// Decision row 198: a step after the lull's first waits until the moves received during the
		// previous one are admitted (at most LULL_STEP_INGRESS_WAIT_BOUND_MS).
		ingressSettled: () => {
			const plane = activeHandle;
			return plane === undefined || v3PlaneIngressSettled(plane);
		},
		localIdle: () => pendingIssues.length === 0 && !draining,
		beforeAdmit: async (reason: string): Promise<void> => {
			if (
				reason !== "recipient-turnover" ||
				closed ||
				terminalFailure !== undefined ||
				creatorRecipientRecoveryRequired ||
				creatorSuccessorAdoptionTask !== undefined
			)
				return;
			const plane = activeHandle,
				roomHead = openedRoomHeadState?.stable;
			if (plane === undefined || roomHead === undefined || openedRoomHeadState?.pending !== null || roomHead.epoch < 2)
				return;
			const controller = new AbortController();
			const signal = AbortSignal.any([sessionLifetime.signal, controller.signal]);
			const progress = { began: false };
			const done = (async (): Promise<void> => {
				const snapshotStore = await ownRecipientSnapshots();
				const recoveryContext = await recipientRecoveryContext();
				if (signal.aborted || activeHandle !== plane) return;
				await prepareCreatorRecipientRecoveryPoolStep({
					plane,
					catalog: input.application.catalog,
					expectedRoomHead: roomHead,
					snapshotStore,
					recoveryContext: { ...recoveryContext, signal },
					onBegin: () => {
						progress.began = true;
					},
				});
			})();
			recipientSpeculativePrepare = { controller, done, progress };
			try {
				await done;
			} finally {
				recipientSpeculativePrepare = undefined;
			}
		},
		admit: (step) =>
			enqueueLifetimeTransition(async () => {
				// A close that began while this step was queued: the step does not run.
				if (closed) return "deferred" as const;
				assertSessionOpen();
				await rebasePromise;
				await migrationCompletionBarrier;
				let open!: () => void;
				const barrier = new Promise<void>((resolve) => {
					open = resolve;
				});
				poolMaintenanceBarrier = barrier;
				try {
					await drainPendingIssues();
					assertSessionOpen();
					return await step();
				} finally {
					if (poolMaintenanceBarrier === barrier) poolMaintenanceBarrier = undefined;
					open();
				}
			}),
	});
	// The recipient lull's own pass: the SAME original turnover passes, one per step.
	let recipientLullResult: CreatorRecoveryPoolResult = Object.freeze({ kind: "not-needed" });
	let recipientLullRun: Promise<CreatorRecoveryPoolResult> | undefined;
	// Observation only (the "__warmProofEvent" proof hook): each recipient lull step and its answer.
	const observeRecipientLullStep = (answer: "start" | "done" | "more" | "deferred"): void => {
		try {
			const observer = Reflect.get(globalThis, "__warmProofEvent");
			if (typeof observer === "function")
				observer({
					kind: "recipient-lull-step",
					epoch: session.authority()?.epoch ?? null,
					answer,
					at: performance.now(),
				});
		} catch {
			/* Diagnostics never alter the step. */
		}
	};
	const recipientLullStep = async (): Promise<"done" | "more" | "deferred"> => {
		observeRecipientLullStep("start");
		const busy = Object.freeze({ kind: "deferred" as const, reason: "busy" as const });
		// An install is queued or running: it runs the SAME turnover inline (the backstop) unless a
		// lull settled at its exact boundary, which a lull cut short by it never does. A pass now only
		// delays the install; the install schedules the next epoch's lull.
		if (
			terminalFailure !== undefined ||
			creatorRecipientRecoveryRequired ||
			creatorSuccessorAdoptionTask !== undefined
		) {
			recipientLullResult = busy;
			return "deferred";
		}
		await refreshRoomHeadState();
		const plane = activeHandle,
			roomTransport = transport,
			roomHead = openedRoomHeadState?.stable;
		if (
			plane === undefined ||
			roomTransport === undefined ||
			roomHead === undefined ||
			openedRoomHeadState?.pending !== null
		) {
			recipientLullResult = busy;
			return "deferred";
		}
		if (roomHead.epoch < 2) {
			recipientLullResult = Object.freeze({ kind: "not-needed" });
			return "done";
		}
		if (typeof flushV3PlaneWriteBehind === "function") {
			await flushV3PlaneWriteBehind(plane);
		}
		if (
			closed ||
			activeHandle !== plane ||
			terminalFailure !== undefined ||
			creatorRecipientRecoveryRequired ||
			creatorSuccessorAdoptionTask !== undefined
		) {
			recipientLullResult = busy;
			return "deferred";
		}
		let stepped: Awaited<ReturnType<typeof stepCreatorRecipientRecoveryPool>>;
		try {
			stepped = await stepCreatorRecipientRecoveryPool({
				plane,
				catalog: input.application.catalog,
				expectedRoomHead: roomHead,
				snapshotStore: await ownRecipientSnapshots(),
				recoveryContext: await recipientRecoveryContext(),
			});
		} catch (error) {
			// Same rule as a failed install: native custody may be uncertain, so the
			// next install reacquires it through authenticated recovery first.
			creatorRecipientRecoveryRequired = true;
			throw error;
		}
		recipientLullResult = stepped.result;
		// Arrivals queued behind the boundary run full admission after it. A copy a plane dropped at a
		// bound or a hold since the last lull repair (the bounded input pool behind the boundary among
		// them) is asked for once through the same authenticated retained path, as one request (R0):
		// never the cold-join schedule, and nothing when nothing was dropped. Track AA's refused and
		// capacity gaps repair the same copies; this one conditional request stays as insurance.
		// Not after close: close revoked the transport and the next open asks again.
		if (
			stepped.step === "done" &&
			stepped.result.kind === "maintained" &&
			!closed &&
			activeHandle === plane &&
			transport === roomTransport &&
			ingressRefusedSinceLullRepair
		) {
			ingressRefusedSinceLullRepair = false;
			const single = roomTransport.requestMissingRetainedHistory;
			// A transport without the single request keeps the scheduled one.
			if (typeof single === "function") Reflect.apply(single, roomTransport, []);
			else roomTransport.requestRetainedHistory();
		}
		observeRecipientLullStep(stepped.step);
		return stepped.step;
	};
	// A deferred lull (its boundary unavailable, nothing ran) is tried again in the same epoch, on whichever
	// comes first: the plane's wake (left by a boundary deferred only on pending ingress, fired once that
	// ingress has drained) or the LULL_RETRY_MS backstop. The retried step re-checks its whole boundary.
	// Model: packages/node/formal/recipient-lull-ingress-wake.qnt.
	interface LullRetry {
		timer: ReturnType<typeof setTimeout>;
		fire(): void;
	}
	let lullRetry: LullRetry | undefined;
	const retryLullLater = (epoch: number | undefined): void => {
		if (closed) return;
		const plane = activeHandle;
		const wake = plane === undefined ? undefined : takeCreatorRecipientBoundaryIngressWake(plane);
		if (lullRetry === undefined) {
			const retry: { timer?: ReturnType<typeof setTimeout>; fire(): void } = {
				fire(): void {
					if (lullRetry !== retry) return;
					clearTimeout(retry.timer);
					lullRetry = undefined;
					if (closed || epoch === undefined || session.authority()?.epoch !== epoch) return;
					void session.maintainRecoveryPool().catch(() => undefined);
				},
			};
			retry.timer = setTimeout(() => retry.fire(), LULL_RETRY_MS);
			(retry.timer as { unref?(): void }).unref?.();
			lullRetry = retry as LullRetry;
		}
		const armed = lullRetry;
		if (wake !== undefined) void wake.then(() => armed.fire());
	};
	// A durable reopen right after this recipient completed a retirement at its
	// current epoch (a lull's early turnover, or an install's received turnover)
	// halts its admission until the ORIGINAL received reconciliation runs again, as
	// a creator's readiness boundary does for a creator. Every durable reopen of a
	// recipient plane runs it, in the lifecycle FIFO, holding local issues: session
	// startup, and the recovery reopen a retried install performs after a failed
	// receive (the halted plane resolves for no install, so without it every later
	// install refused "creator recipient current authority is unavailable" and the
	// member never followed again). A failure after entry is terminal; a plane
	// without that request is left exactly as it was.
	const resumeRecipientRetirement = async (): Promise<void> => {
		await rebasePromise;
		await migrationCompletionBarrier;
		await refreshRoomHeadState();
		await drainPendingIssues();
		if (activeHandle !== undefined && typeof flushV3PlaneWriteBehind === "function") {
			await flushV3PlaneWriteBehind(activeHandle);
		}
		assertSessionOpen();
		const plane = activeHandle,
			roomTransport = transport,
			roomHead = openedRoomHeadState?.stable;
		if (
			plane === undefined ||
			roomTransport === undefined ||
			roomHead === undefined ||
			openedRoomHeadState?.pending !== null
		)
			throw new TypeError("v3 room recipient retirement resume owner is unavailable");
		const result = await maintainCreatorRecipientRecoveryPool({
			plane,
			catalog: input.application.catalog,
			expectedRoomHead: roomHead,
			snapshotStore: await ownRecipientSnapshots(),
			recoveryContext: await recipientRecoveryContext(),
			resume: true,
		});
		// Ingress refused while admission was halted is repaired through the
		// same authenticated retained path a reconnect uses.
		if (result.kind === "maintained" && !closed && activeHandle === plane && transport === roomTransport)
			roomTransport.requestRetainedHistory();
	};
	// The same discharge for a plane an install's recovery just reopened, inside that
	// install's lifecycle transition. It must leave the plane admitted for the install:
	// a halt it could not discharge is the session's explicit terminal failure, never
	// a refusal every later install repeats.
	const resumeRecoveredRecipientRetirement = async (): Promise<void> => {
		if (!recipientRetirementResumeRequested()) return;
		let open!: () => void;
		const barrier = new Promise<void>((resolve) => {
			open = resolve;
		});
		poolMaintenanceBarrier = barrier;
		try {
			await resumeRecipientRetirement();
			if (recipientRetirementResumeRequested())
				throw new TypeError("v3 room recipient retirement resume did not discharge the recovered plane's halt");
		} catch (error) {
			terminalFailure = error;
			try {
				await shutdown();
			} catch (cleanup) {
				throw combineFailures(error, cleanup);
			}
			throw error;
		} finally {
			if (poolMaintenanceBarrier === barrier) poolMaintenanceBarrier = undefined;
			open();
		}
	};
	let recipientRetirementResume: Promise<void> = Promise.resolve();
	if (drainAfterResume || recipientRetirementResumeRequested()) {
		let open!: () => void;
		const barrier = new Promise<void>((resolve) => {
			open = resolve;
		});
		poolMaintenanceBarrier = barrier;
		const release = (): void => {
			if (poolMaintenanceBarrier === barrier) poolMaintenanceBarrier = undefined;
			open();
		};
		try {
			recipientRetirementResume = enqueueLifetimeTransition(async () => {
				try {
					if (recipientRetirementResumeRequested()) await resumeRecipientRetirement();
					if (drainAfterResume) await drainAtStartup();
				} catch (error) {
					terminalFailure = error;
					try {
						await shutdown();
					} catch (cleanup) {
						throw combineFailures(error, cleanup);
					}
					throw error;
				} finally {
					release();
				}
			});
		} catch (error) {
			recipientRetirementResume = Promise.reject(error);
		}
		void recipientRetirementResume.then(release, (error: unknown) => {
			release();
			terminalFailure = error;
		});
	}
	/**
	 * Finishes what a rebuilt plane was left with, before it takes a new row: a rebuild may land in the next
	 * epoch, where this author's displaced work and its fence are still owed. A row without its epoch's fence is
	 * lost once the member is two epochs behind.
	 */
	const finishRebuiltPlane = async (): Promise<void> => {
		if (input.receiveOnly || settlementProfile !== "v1") return;
		try {
			await publishAccepted();
			await drainRebaseOutbox();
			await prepareCurrentCreatorOrdinaryReadiness();
			await publishAccepted();
		} catch (error) {
			terminalFailure = error;
			return throwAfterJoinedCleanup(error, [shutdown]);
		}
	};
	const installCreatorSuccessor = (request: V3RoomCreatorSuccessorInstallRequest): Promise<void> => {
		let offer: CreatorSuccessorOffer;
		let peers: readonly string[];
		let currency: V3RoomCurrencyStatement | undefined;
		let newest: (() => unknown) | undefined;
		let queued: (() => unknown) | undefined;
		try {
			const withCurrency = request !== null && typeof request === "object" && Object.hasOwn(request, "currency");
			const withNewest = request !== null && typeof request === "object" && Object.hasOwn(request, "newest");
			const withQueued = request !== null && typeof request === "object" && Object.hasOwn(request, "queued");
			const fields = exactRecord(request, [
				...(withCurrency ? ["currency"] : []),
				...(withNewest ? ["newest"] : []),
				"offer",
				"peers",
				...(withQueued ? ["queued"] : []),
			]);
			if (
				fields === undefined ||
				(withNewest && typeof fields.newest !== "function") ||
				(withQueued && typeof fields.queued !== "function")
			)
				throw new TypeError("creator recipient request is invalid");
			offer = captureCreatorSuccessorOffer(fields.offer);
			peers = captureCreatorSuccessorPeers(fields.peers);
			currency = withCurrency ? captureCurrencyStatement(fields.currency) : undefined;
			newest = withNewest ? (fields.newest as () => unknown) : undefined;
			queued = withQueued ? (fields.queued as () => unknown) : undefined;
		} catch (error) {
			return Promise.reject(error);
		}
		if (creatorSuccessorAdoptionTask !== undefined)
			return Promise.reject(new TypeError("creator recipient installation is already owned"));
		let installFromEpoch: number | undefined;
		// Moves carried from the install before wait for this one (it holds them from here on).
		const carriedIn = carryHolds;
		endCarry();
		const preparing = recipientSpeculativePrepare;
		preparing?.controller.abort(new TypeError("recipient speculative recovery prepare superseded"));
		const attempt = enqueueLifetimeTransition(async () => {
			if (preparing !== undefined) await preparing.done.catch(() => undefined);
			assertSessionOpen();
			// The moves held by the adoption before this one (and any issue in flight) go out first, on
			// the plane that adoption left, so back-to-back installs never starve them. Moves made from
			// here on are held for this install. Moves carried to this install (that plane is closed)
			// stay held for it.
			installPreDrain = true;
			try {
				if (!carriedIn) releaseHeldIssues();
				await drainPendingIssues();
			} finally {
				installPreDrain = false;
			}
			await rebasePromise;
			await migrationCompletionBarrier;
			await refreshRoomHeadState();
			installFromEpoch = currentEpoch();
			// Exact repeated installation is acknowledged only by the fully verified
			// native successor export. Epoch/anchor equality alone is never sufficient.
			const matchesInstalledOffer = async (): Promise<boolean> => {
				if (
					openedRoomHeadState === undefined ||
					openedRoomHeadState.pending !== null ||
					openedRoomHeadState.stable.epoch === 0
				)
					return false;
				// A repeat carries the installed current trust record, so an offer naming
				// another epoch/anchor cannot match; skip the whole-export authentication.
				let offeredTrust: unknown;
				try {
					offeredTrust = decodeCanonical(offer.exactCanonicalTrustStateRecordBytes);
				} catch {
					offeredTrust = undefined;
				}
				if (
					typeof offeredTrust === "object" &&
					offeredTrust !== null &&
					(Reflect.get(offeredTrust, "currentEpoch") !== openedRoomHeadState.stable.epoch ||
						Reflect.get(offeredTrust, "currentAnchorDigest") !== openedRoomHeadState.stable.currentAnchorDigest)
				)
					return false;
				let exported: Awaited<ReturnType<typeof readSuccessorExport>>;
				try {
					exported = await readSuccessorExport();
				} catch (error) {
					if (error instanceof CreatorSuccessorExportUnavailable) return false;
					throw error;
				}
				return (Object.keys(offer) as (keyof CreatorSuccessorOffer)[]).every((key) =>
					sameBytes(offer[key], exported.offer[key])
				);
			};
			if (creatorRecipientRecoveryRequired) {
				const previous = openedRoomHeadState?.stable;
				await recoverSettlementOwner(true);
				await refreshRoomHeadState();
				await resumeRecoveredRecipientRetirement();
				const installed = await matchesInstalledOffer();
				// The rebuild may land in the next epoch although a newer one is offered by now. A session not yet
				// current signs nothing here, and takes no change either.
				if (installed || localIssueCurrent) await finishRebuiltPlane();
				if (installed) {
					creatorRecipientRecoveryRequired = false;
					return;
				}
				if (
					previous !== undefined &&
					openedRoomHeadState !== undefined &&
					!sameRoomHead(previous, openedRoomHeadState.stable)
				) {
					throw new TypeError("creator recipient retry conflicts with retained successor");
				}
				creatorRecipientRecoveryRequired = false;
			}
			if (await matchesInstalledOffer()) return;
			if (
				activeHandle === undefined ||
				transport === undefined ||
				openedRoomHeadState === undefined ||
				openedRoomHeadState.pending !== null
			)
				throw new TypeError("creator recipient current floor is unavailable");
			// Sync before sending, live install rule: the install proves only the closed frontier. A
			// session that reopened its lineage from storage installs (adopts, then signs its settlement
			// fence) only with the creator's statement for the offered epoch, above this author's live
			// frontier in it; otherwise it is refused before anything is adopted or signed.
			if (!localIssueCurrent && !restoredDeviceHealingProbe) await checkInstallCurrency(offer, currency);
			let received: Awaited<ReturnType<typeof receiveCreatorSuccessorAdoption>>;
			// Row 72: the material fetch's retries end at the install deadline as well as at the close.
			const installDeadline = new AbortController();
			const installTimer = setTimeout(
				() => installDeadline.abort(new V3RoomSuccessorInstallExpired(V3_ROOM_SUCCESSOR_INSTALL_DEADLINE_MS)),
				V3_ROOM_SUCCESSOR_INSTALL_DEADLINE_MS
			);
			try {
				const recoveryContext = openedRoomHeadState.stable.epoch >= 2 ? await recipientRecoveryContext() : undefined;
				// The creator serves only its latest successor. Everything above may have waited (the
				// lifecycle queue, a recovery, slow storage) while the creator rolled over again, so the
				// install fetches the newest offer its caller knows of now, not the one it was queued
				// with. The offer is authenticated by the receive below exactly as the original would be.
				// A session that is not yet current takes the later offer only with the creator's statement
				// for its epoch, checked like the original's (live install rule).
				const selected = selectNewestCreatorSuccessorOffer(newest);
				if (selected !== undefined && (localIssueCurrent || selected.currency !== undefined)) {
					if (!localIssueCurrent) await checkInstallCurrency(selected.offer, selected.currency);
					({ offer, peers } = selected);
				}
				const receiveStarted = performance.now();
				received = await receiveCreatorSuccessorAdoption({
					plane: activeHandle,
					catalog: input.application.catalog,
					offer,
					expectedRoomHead: openedRoomHeadState.stable,
					snapshotStore: await ownRecipientSnapshots(),
					transport: createSnapshotChunkProtocolPort(transport.networkNode, CREATOR_SUCCESSOR_PROTOCOL),
					peers,
					author: input.author,
					signRegisteredVertexDigest: input.signRegisteredVertexDigest,
					exactCanonicalGenesisAnchorPreimageBytes: material.exactCanonicalGenesisAnchorPreimageBytes,
					detachedGenesisSignature: material.detachedGenesisSignature,
					...(recoveryContext === undefined ? {} : { recoveryContext }),
					retryUntil: AbortSignal.any([sessionLifetime.signal, installDeadline.signal]),
				});
				noteV3RoomStage(`${stageRole}.install.receive`, receiveStarted);
			} catch (error) {
				// A failed receive may own native retention despite a lost acknowledgement.
				// Retry must reacquire native custody before preparing any old/new writer.
				creatorRecipientRecoveryRequired = true;
				// G6: the authenticated successor's creator-signed frontier is at or above this store's
				// lineage (an older copy). Refused before anything was retained, adopted or planned; the
				// session stays not current (sync before sending, decision B) and signs nothing, and its
				// settlement drain stays undone, until the store is healed.
				const behind = [error, error instanceof AggregateError ? error.cause : undefined].find(
					(value): value is Error & { readonly next: number; readonly admitted: number } =>
						value instanceof Error && Reflect.get(value, "code") === "V3_LOCAL_LINEAGE_BEHIND_FRONTIER"
				);
				if (behind !== undefined) {
					let offeredEpoch = currentEpoch();
					let offeredAnchor = successorProjectionAuthority?.anchorDigest ?? material.pinnedGenesisAnchorDigest;
					try {
						const decodedOffer = decodeCanonical(offer.exactCanonicalTrustStateRecordBytes);
						if (typeof decodedOffer === "object" && decodedOffer !== null) {
							const candidateEpoch = Reflect.get(decodedOffer, "currentEpoch");
							const candidateAnchor = Reflect.get(decodedOffer, "currentAnchorDigest");
							if (typeof candidateEpoch === "number" && Number.isSafeInteger(candidateEpoch) && candidateEpoch >= 0) {
								offeredEpoch = candidateEpoch;
							}
							if (typeof candidateAnchor === "string" && candidateAnchor.length > 0) {
								offeredAnchor = candidateAnchor;
							}
						}
					} catch {
						// Retain active epoch metadata if trust record decoding fails.
					}
					recordObservedBehindFrontier({
						admittedAuthorSequence: behind.admitted,
						anchorDigest: offeredAnchor,
						epoch: offeredEpoch,
						source: "successor-frontier",
					});
					localIssueRefusal ??= new V3RoomNotYetCurrent(
						"behind-frontier",
						`the room admitted sequence ${behind.admitted} of this author; local lineage is at ${behind.next}`
					);
					refuseHeldUntilCurrent(localIssueRefusal);
				}
				// Only the material fetch's own failure at the deadline is the typed expiry; any other
				// failure, and a close, keep their own outcome.
				if (
					installDeadline.signal.aborted &&
					!sessionLifetime.signal.aborted &&
					error instanceof AggregateError &&
					error.message === "creator successor material transport failed"
				)
					throw new V3RoomSuccessorInstallExpired(V3_ROOM_SUCCESSOR_INSTALL_DEADLINE_MS, { cause: error });
				throw error;
			} finally {
				clearTimeout(installTimer);
			}
			try {
				await timedStage("install.adopt", () =>
					withCreatorReceivedPromotionDependencies(received, async () => {
						assertSessionOpen();
						installNewerQueued = queued;
						try {
							await performCreatorSuccessorAdoption(received);
						} finally {
							installNewerQueued = undefined;
						}
					})
				);
			} catch (error) {
				// Received native dependency already exists: never resume the old writer on ambiguous publication.
				terminalFailure = error;
				creatorRecipientRecoveryRequired = true;
				const stale = activeHandle;
				activeHandle = undefined;
				const cleanup = await Promise.allSettled([
					Promise.resolve().then(() => creatorCloseHandle?.stop()),
					Promise.resolve().then(() => stale?.deactivate()),
				]);
				const cleanupErrors = cleanup.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
				if (cleanupErrors.length > 0) {
					const failure = new AggregateError([error, ...cleanupErrors], "creator recipient adoption cleanup failed", {
						cause: error,
					});
					terminalFailure = failure;
					throw failure;
				}
				throw error;
			}
			// The creator published its settlement fence at adoption, before this install, and
			// this peer could not authenticate it then; live copies that arrived during the
			// install met the closing plane. Ask the creator for the successor's retained
			// history once, now that the successor plane admits it.
			requestMissingRetainedHistory();
			scheduleHeldLull();
		});
		const shared: Promise<void> = attempt.finally(() => {
			if (creatorSuccessorAdoptionTask === shared) creatorSuccessorAdoptionTask = undefined;
			if (recipientInstallTask === shared) recipientInstallTask = undefined;
			// The move to another room can arrive while this epoch installs. It is then part of the projection
			// the install committed, and no later row leads this session to the target.
			if (recoveredActivation !== undefined && terminalFailure === undefined && !closed)
				void ensureRedirect(recoveredActivation).catch((error: unknown) => {
					if (!closed) terminalFailure = error;
				});
			// Moves held for this install were made while current; moves held until current are older
			// still, so they are released last and go out first. An install that advanced while its
			// caller already queued a newer offer reached a closed epoch: its moves wait for that one.
			const advanced = installFromEpoch !== undefined && currentEpoch() > installFromEpoch;
			let newerQueued = false;
			if (advanced && queued !== undefined && !closed) {
				try {
					newerQueued = queued() === true;
				} catch {
					newerQueued = false;
				}
			}
			if (newerQueued) carryHeldIssues();
			else releaseHeldIssues();
			// Sync before sending: the adopted plane holds this author's closed frontier, and the
			// statement checked before adoption (checkInstallCurrency) its live frontier.
			if (installFromEpoch !== undefined && currentEpoch() > installFromEpoch && !restoredDeviceHealingInProgress)
				becomeLocalIssueCurrent();
		});
		creatorSuccessorAdoptionTask = shared;
		recipientInstallTask = shared;
		return shared;
	};
	const promoteCreatorCheckpoint = (request: Readonly<{ closedEpoch: number }>): Promise<void> => {
		if (input.receiveOnly) return Promise.reject(new TypeError("v3 room is receive-only"));
		let closedEpoch: number;
		try {
			const descriptor = Object.getOwnPropertyDescriptor(request, "closedEpoch");
			if (
				request === null ||
				![Object.prototype, null].includes(Object.getPrototypeOf(request)) ||
				Reflect.ownKeys(request).length !== 1 ||
				descriptor?.enumerable !== true ||
				!("value" in descriptor) ||
				!Number.isSafeInteger(descriptor.value) ||
				descriptor.value < 0
			)
				throw new TypeError("creator promotion target is invalid");
			closedEpoch = descriptor.value as number;
		} catch {
			return Promise.reject(new TypeError("creator promotion target is invalid"));
		}
		return enqueueLifetimeTransition(async () => {
			if (redirectPromise !== undefined) await redirectPromise;
			assertSessionOpen();
			if (redirectedSession !== undefined) return redirectedSession.promoteCreatorCheckpoint({ closedEpoch });
			if (terminalFailure !== undefined) throw terminalFailure;
			await rebasePromise;
			await migrationCompletionBarrier;
			await drainPendingIssues();
			if (activeHandle !== undefined) await flushV3PlaneWriteBehind(activeHandle);
			assertSessionOpen();
			const owner = creatorCloseHandle;
			if (owner === undefined) throw new TypeError("creator promotion authority is unavailable");
			let primary: unknown;
			try {
				await owner.acquirePromotionCheckpoint({ closedEpoch });
				assertSessionOpen();
				await owner.close();
				assertSessionOpen();
				await performCreatorSuccessorAdoption();
			} catch (error) {
				primary = error;
			}
			if (primary !== undefined)
				throw primary instanceof TypeError ? primary : new TypeError("creator promotion failed", { cause: primary });
			scheduleHeldLull();
		});
	};
	const closeSession = (): Promise<void> => {
		if (sessionCloseTask !== undefined) return sessionCloseTask;
		closed = true;
		endSessionWaits();
		// Moves carried to an install that will not come now go out with the close's drain.
		if (carryHolds) releaseHeldIssues();
		autoPoolMaintenance?.stop();
		heldLulls.cancel();
		if (lullRetry !== undefined) clearTimeout(lullRetry.timer);
		interruptedCloseRetry?.stop();
		closePresentation();
		revokeTransport();
		cancelRedirectCreation();
		const task = (async (): Promise<void> => {
			const failures: unknown[] = [];
			try {
				await creatorSuccessorAdoptionTask?.catch(() => undefined);
				await rebasePromise.catch(() => undefined);
				await lifetimeTransitionTail;
				await recipientLullRun?.catch(() => undefined);
				await migrationCompletionBarrier;
				await drainPendingIssues();
			} catch (error) {
				failures.push(error);
			}
			const redirect = redirectPromise === undefined ? redirectedSession : await redirectPromise.catch(() => undefined);
			// The target owns writes accepted after migration and must finish before
			// its source stores close. A failed target cannot skip source teardown.
			try {
				await redirect?.close();
			} catch (error) {
				failures.push(error);
			}
			try {
				await shutdown();
			} catch (error) {
				failures.push(error);
			}
			if (failures.length === 1) throw failures[0];
			if (failures.length > 1) {
				const primary = failures[0];
				throw new AggregateError(failures, primary instanceof Error ? primary.message : String(primary));
			}
		})();
		sessionCloseTask = task;
		return task;
	};
	const closeAcquiredSession = (): Promise<void> => {
		if (!ownsLocalSession || localOwner === undefined) return closeSession();
		localOwner.closed = true; // Reject callbacks/sign requests before any Promise join.
		if (localOwner.closeTask !== undefined) return localOwner.closeTask;
		const joined = closeSession(); // Original owner synchronously revokes transport.
		return (localOwner.closeTask = (async (): Promise<void> => {
			let failed = false,
				primary: unknown;
			try {
				await joined;
			} catch (cause) {
				failed = true;
				primary = cause;
			}
			try {
				await localOwner.lease.close();
			} catch (cleanup) {
				if (failed)
					throw new AggregateError([primary, cleanup], "v3 room join and native session close failed", {
						cause: primary,
					});
				throw cleanup;
			}
			if (failed) throw primary;
		})());
	};
	if (ownsLocalSession && localOwner !== undefined) {
		localOwner.closeRoot = closeAcquiredSession;
		localOwner.prepareTerminal = async (): Promise<CreatorLocalSessionWithdrawal> => {
			localOwner.assertCurrent();
			assertSessionOpen();
			await lifetimeTransitionTail;
			await creatorSuccessorAdoptionTask;
			await rebasePromise;
			localOwner.assertCurrent();
			assertSessionOpen();
			const plane = activeHandle,
				close = creatorCloseHandle;
			if (
				plane === undefined ||
				close === undefined ||
				redirectedSession !== undefined ||
				redirectPromise !== undefined
			)
				throw new TypeError("LOCAL_SESSION_DISPOSITION_SOURCE_UNAVAILABLE");
			const proof = await close.acquireLocalSessionWithdrawal(localOwner.lease.signing.author);
			try {
				localOwner.assertCurrent();
				assertSessionOpen();
				if (activeHandle !== plane || creatorCloseHandle !== close)
					throw new TypeError("LOCAL_SESSION_DISPOSITION_SOURCE_CHANGED");
				await proof.check();
				return proof;
			} catch (primary) {
				try {
					await proof.release();
				} catch (cleanup) {
					throw new AggregateError([primary, cleanup], "terminal room source and joined release failed", {
						cause: primary,
					});
				}
				throw primary;
			}
		};
	}
	// A step of a close that failed for want of storage in any of the room's stores is the keeper's to report.
	const watchStorage = <Result>(step: Promise<Result>, completes = false): Promise<Result> => {
		step.then(
			() => {
				if (completes) creatorArchiveKeeper?.closeSucceeded();
			},
			(error: unknown) => creatorArchiveKeeper?.closeFailed(error)
		);
		return step;
	};
	// One creator close of the current epoch, in the lifetime FIFO. A creator restore currency check
	// decides first (sealing signs with the finality key); a refused creator never seals. From its
	// request until its transition starts it is counted in `sealsWaiting`, so a creator lull ahead of
	// it in the FIFO yields at its next safe boundary (Track 50).
	const sealEpochNow = (): Promise<CreatorLiveCloseResult> => {
		let waiting = true;
		sealsWaiting += 1;
		const started = (): void => {
			if (!waiting) return;
			waiting = false;
			sealsWaiting -= 1;
		};
		let closing: Promise<CreatorLiveCloseResult>;
		try {
			closing = sealEpochInFifo(started);
		} catch (error) {
			started();
			throw error;
		}
		return watchStorage(closing.finally(started));
	};
	// A close is final once it returns: its epoch cannot be closed again. What follows it (serving the
	// successor here, the adoption after it) can still fail, and a retried seal then resumes from this
	// result until that successor is adopted.
	const sealedCloses = new WeakMap<
		CreatorLiveCloseHandle,
		{ readonly result: CreatorLiveCloseResult; served: boolean }
	>();
	const sealEpochInFifo = (started: () => void): Promise<CreatorLiveCloseResult> =>
		afterCreatorRestoreDecision(() =>
			enqueueLifetimeTransition(async () => {
				started();
				if (redirectPromise !== undefined) await redirectPromise;
				if (redirectedSession !== undefined) return redirectedSession.sealEpoch();
				assertSessionOpen();
				if (creatorCloseHandle === undefined) throw new TypeError("creator close authority is unavailable");
				let sealed =
					creatorCloseHandle.status().lifecycle === "successor-pending-adoption"
						? sealedCloses.get(creatorCloseHandle)
						: undefined;
				if (sealed === undefined) {
					await rebasePromise;
					await migrationCompletionBarrier;
					await drainPendingIssues();
					if (activeHandle !== undefined) await flushV3PlaneWriteBehind(activeHandle);
					assertSessionOpen();
					// Current bootstrap/publication debt must join while its original
					// plane can still publish it. Historical replay is not an ACK.
					await publishCurrentGenesisBootstrap();
					assertSessionOpen();
					// The close registers itself once it joins this creator's own maintenance.
					const handle = creatorCloseHandle;
					sealed = { result: await handle.close(), served: false };
					sealedCloses.set(handle, sealed);
				}
				const current = sealed;
				// The successor and its adoption facts are installed. Serving reads its
				// export afresh in a later host turn of this same lifetime transition.
				if (!current.served)
					await asHostForeground(async () => {
						await yieldToHost();
						await serveAvailableSuccessor();
						current.served = true;
					});
				return current.result;
			})
		);
	const session: V3RoomSession<Projection> = Object.freeze({
		stageWriterChange: writerChangeHandler(() => session, input.author, input.objectId),
		...(localOwner === undefined ? {} : { localSession: localOwner.control }),
		activateMigration,
		authorizeSettlementSourceSelection(request: V3SettlementSourceSelectionRequest): Promise<Uint8Array> {
			assertSessionOpen();
			if (redirectedSession !== undefined) return redirectedSession.authorizeSettlementSourceSelection(request);
			const owner = activeHandle,
				approve = input.approveSettlementSourceSelection;
			if (
				input.author !== roomCreatorAuthor ||
				owner?.authorizeSettlementSourceSelection === undefined ||
				approve === undefined
			)
				return Promise.reject(new TypeError("v3 room explicit creator approval is unavailable"));
			return owner.authorizeSettlementSourceSelection({
				...request,
				signRegisteredVertexDigest: input.signRegisteredVertexDigest,
				approve: async (captured) => {
					// Created only after the live owner admits and authenticates this proposal.
					const controller = new AbortController(),
						cancel = (): void => controller.abort();
					selectionApprovalControllers.add(controller);
					captured.cancellationSignal.addEventListener("abort", cancel, { once: true });
					if (closed || captured.cancellationSignal.aborted) cancel();
					try {
						const allowed = await approve({ ...captured, cancellationSignal: controller.signal });
						return !closed && !controller.signal.aborted && allowed === true;
					} finally {
						captured.cancellationSignal.removeEventListener("abort", cancel);
						selectionApprovalControllers.delete(controller);
					}
				},
			});
		},
		adoptCreatorSuccessor(options?: V3RoomAdoptionOptions): Promise<void> {
			const joined = joinedRetryAdoption;
			if (joined !== undefined) {
				joinedRetryAdoption = undefined;
				return joined;
			}
			return watchStorage(adoptCreatorSuccessor(options), true);
		},
		installCreatorSuccessor,
		exportCreatorSuccessor: () =>
			enqueueLifetimeTransition(async () => {
				if (redirectPromise !== undefined) await redirectPromise;
				assertSessionOpen();
				// A migrated source seals and adopts on its target, so the successor it serves is the target's.
				if (redirectedSession !== undefined) return redirectedSession.exportCreatorSuccessor();
				return watchStorage(asHostForeground(serveSuccessor));
			}, true),
		authority(): V3RoomSuccessorAuthority | null {
			// A target still in its first epoch has none: never the source's instead.
			return redirectedSession === undefined ? successorProjectionAuthority : redirectedSession.authority();
		},
		localIssueCurrency(): "current" | "not-yet-current" {
			return redirectedSession?.localIssueCurrency?.() ?? (localIssueCurrent ? "current" : "not-yet-current");
		},
		creatorCurrency(): "current" | "provisional" | "checking" | "refused" {
			return (
				redirectedSession?.creatorCurrency?.() ??
				creatorRestoreGate?.state() ??
				(supersessionRefusal() === undefined ? "current" : "refused")
			);
		},
		creatorSupersession(): V3RoomCreatorSupersession | undefined {
			return redirectedSession?.creatorSupersession?.() ?? supersessionView();
		},
		async resumeAfterSupersession(): Promise<V3RoomCreatorSupersession> {
			if (redirectedSession?.resumeAfterSupersession !== undefined) return redirectedSession.resumeAfterSupersession();
			assertSessionOpen();
			return resumeSupersession((operation) => session.issue(operation));
		},
		async healRestoredDevice(options?: V3RoomRestoredDeviceHealingOptions): Promise<V3RoomRestoredDeviceHealingResult> {
			if (redirectedSession?.healRestoredDevice !== undefined) return redirectedSession.healRestoredDevice(options);
			assertSessionOpen();
			if (input.receiveOnly) {
				throw new V3RoomRestoredDeviceHealingError(
					"receive-only",
					"receive-only sessions do not hold a local writer lineage to heal"
				);
			}
			if (input.creatorFinalitySigner !== undefined) {
				throw new V3RoomRestoredDeviceHealingError(
					"creator-unsupported",
					"creator sessions use resumeAfterSupersession() for same-epoch recovery or storage retirement for epoch supersession"
				);
			}
			const maintenance = durableIssuancePruningMaintenanceForStore(issuanceStore);
			const fastForward = resolveDurableIssuanceRestoredLineageFastForward(maintenance);
			if (maintenance === undefined || fastForward === undefined) {
				throw new V3RoomRestoredDeviceHealingError(
					"store-unsupported",
					"active issuance store does not support restored-device lineage fast-forward"
				);
			}
			const issueHealingFence = async (
				admittedAuthorSequence: number,
				previousNext: number
			): Promise<V3RoomRestoredDeviceHealingResult> => {
				const targetFenceSequence = admittedAuthorSequence + 1;
				const plane = activeHandle;
				const planeHealing = plane === undefined ? undefined : inspectV3PlaneHealingState(plane);
				let fenceAuthorSequence: number | null = null;
				let fenceDigest: string | null = null;
				if (plane !== undefined && planeHealing?.settlementProfile === "v1") {
					const beforeFenceLineage = await readRestoreCurrencyLineage(settlementScope);
					if (beforeFenceLineage.next === targetFenceSequence) {
						const fenceLogicalTime = logicalTime;
						logicalTime += 2;
						const issued = await issueV3RestoredDeviceAuthorFence(plane, {
							fenceSequence: targetFenceSequence,
							logicalTime: fenceLogicalTime,
							signRegisteredVertexDigest: input.signRegisteredVertexDigest,
						});
						if (!issued.ok) {
							throw new V3RoomRestoredDeviceHealingError(
								"fence-failed",
								`failed to issue restored-device author fence at ${targetFenceSequence}: ${issued.kind}: ${issued.detail}`
							);
						}
						fenceAuthorSequence = issued.authorSequence;
						fenceDigest = issued.digest;
						await plane.publishPending().catch(() => undefined);
					} else if (beforeFenceLineage.next > targetFenceSequence) {
						const existingFence = await issuanceStore
							.readIssued(settlementScope, targetFenceSequence)
							.catch(() => null);
						if (existingFence !== null) {
							try {
								const decodedFence = decodeCanonical(existingFence.envelope.canonicalPreimageBytes);
								const fenceOp =
									typeof decodedFence === "object" && decodedFence !== null
										? Reflect.get(decodedFence, "operation")
										: undefined;
								if (
									typeof fenceOp === "object" &&
									fenceOp !== null &&
									Reflect.get(fenceOp, "action") === "$drp.author-fence.v1" &&
									Reflect.get(fenceOp, "fenceSequence") === targetFenceSequence
								) {
									fenceAuthorSequence = targetFenceSequence;
									fenceDigest = hex(existingFence.envelope.digest);
								}
							} catch {
								// Non-fence row at targetFenceSequence leaves fenceAuthorSequence null.
							}
						}
					}
				}
				observedBehindFrontier = undefined;
				localIssueRefusal = undefined;
				becomeLocalIssueCurrent();
				await pendingIntentResumeDrain;
				const finalLineage = await readRestoreCurrencyLineage(settlementScope);
				return Object.freeze({
					status: "healed" as const,
					epoch: currentEpoch(),
					previousNext,
					admittedAuthorSequence,
					nextAuthorSequence: finalLineage.next,
					fenceAuthorSequence,
					fenceDigest,
				});
			};

			const successor = options?.successor;
			if (successor !== undefined) {
				let offeredEpoch: number | undefined;
				let offeredAnchor: string | undefined;
				try {
					const decodedOffer = decodeCanonical(successor.offer.exactCanonicalTrustStateRecordBytes);
					if (typeof decodedOffer === "object" && decodedOffer !== null) {
						const candidateEpoch = Reflect.get(decodedOffer, "currentEpoch");
						const candidateAnchor = Reflect.get(decodedOffer, "currentAnchorDigest");
						if (typeof candidateEpoch === "number" && Number.isSafeInteger(candidateEpoch) && candidateEpoch >= 0) {
							offeredEpoch = candidateEpoch;
						}
						if (typeof candidateAnchor === "string" && candidateAnchor.length > 0) {
							offeredAnchor = candidateAnchor;
						}
					}
				} catch {
					offeredEpoch = undefined;
				}
				if (offeredEpoch === undefined || offeredAnchor === undefined) {
					throw new V3RoomRestoredDeviceHealingError(
						"inconsistent-frontier",
						"successor offer trust state record is malformed"
					);
				}
				if (offeredEpoch < currentEpoch()) {
					throw new V3RoomRestoredDeviceHealingError(
						"inconsistent-frontier",
						`successor offer epoch ${offeredEpoch} is behind active epoch ${currentEpoch()}`
					);
				}
				if (offeredEpoch > currentEpoch()) {
					restoredDeviceHealingInProgress = true;
					try {
						const haveAuthenticatedOfferFrontier =
							observedBehindFrontier !== undefined &&
							observedBehindFrontier.source === "successor-frontier" &&
							observedBehindFrontier.epoch === offeredEpoch &&
							observedBehindFrontier.anchorDigest === offeredAnchor;
						if (!haveAuthenticatedOfferFrontier) {
							restoredDeviceHealingProbe = true;
							try {
								await installCreatorSuccessor({
									offer: successor.offer,
									peers: successor.peers,
									...(successor.currency === undefined ? {} : { currency: successor.currency }),
								});
							} catch (error) {
								const behind = [error, error instanceof AggregateError ? error.cause : undefined].find(
									(value): value is Error =>
										value instanceof Error && Reflect.get(value, "code") === "V3_LOCAL_LINEAGE_BEHIND_FRONTIER"
								);
								if (behind === undefined) throw error;
							} finally {
								restoredDeviceHealingProbe = false;
							}
						}
						if (currentEpoch() < offeredEpoch) {
							let targetAdmitted =
								observedBehindFrontier !== undefined &&
								observedBehindFrontier.epoch === offeredEpoch &&
								observedBehindFrontier.anchorDigest === offeredAnchor
									? observedBehindFrontier.admittedAuthorSequence
									: null;
							const currency = successor.currency ?? options?.currencyStatement;
							if (
								currency !== undefined &&
								currency.objectId === input.objectId &&
								currency.epoch === offeredEpoch &&
								currency.anchorDigest === offeredAnchor
							) {
								const liveAdmitted = currency.frontiers.find(([author]) => author === input.author)?.[1];
								if (
									liveAdmitted !== undefined &&
									Number.isSafeInteger(liveAdmitted) &&
									liveAdmitted >= 0 &&
									liveAdmitted < Number.MAX_SAFE_INTEGER
								) {
									targetAdmitted = targetAdmitted === null ? liveAdmitted : Math.max(targetAdmitted, liveAdmitted);
								}
							}
							if (targetAdmitted === null) {
								throw new V3RoomRestoredDeviceHealingError(
									"unauthenticated-frontier",
									`no authenticated frontier observed for successor epoch ${offeredEpoch}`
								);
							}
							const previousNext = await enqueueLifetimeTransition(async () => {
								assertSessionOpen();
								const pruningState = await maintenance.inspectPruningState(settlementScope);
								const lineage = await readRestoreCurrencyLineage(settlementScope);
								if (lineage.next <= targetAdmitted) {
									const receipt = await fastForward({
										admittedAuthorSequence: targetAdmitted,
										expectedLineage: pruningState.lineage,
										expectedPrunedThroughAuthorSequence: pruningState.prunedThroughAuthorSequence,
										scope: settlementScope,
									});
									localIssueRefusal = undefined;
									return receipt.previousNextAuthorSequence;
								}
								localIssueRefusal = undefined;
								return lineage.next;
							}, true);
							await installCreatorSuccessor({
								offer: successor.offer,
								peers: successor.peers,
								...(successor.currency === undefined ? {} : { currency: successor.currency }),
							});
							return await enqueueLifetimeTransition(async () => {
								assertSessionOpen();
								return issueHealingFence(targetAdmitted, previousNext);
							}, true);
						}
					} finally {
						restoredDeviceHealingInProgress = false;
					}
					// Probe adopted the successor without throwing behind-frontier: check if live currency still requires healing.
					const postAdoptState = await enqueueLifetimeTransition(async () => {
						assertSessionOpen();
						const lineage = await readRestoreCurrencyLineage(settlementScope);
						const planeHealing = activeHandle === undefined ? undefined : inspectV3PlaneHealingState(activeHandle);
						const currency = successor.currency ?? options?.currencyStatement;
						const liveAdmitted =
							currency !== undefined &&
							currency.objectId === input.objectId &&
							currency.epoch === currentEpoch() &&
							currency.anchorDigest ===
								(successorProjectionAuthority?.anchorDigest ?? material.pinnedGenesisAnchorDigest)
								? (currency.frontiers.find(([author]) => author === input.author)?.[1] ?? null)
								: null;
						const observed =
							planeHealing?.admittedFrontier !== null && planeHealing?.admittedFrontier !== undefined
								? liveAdmitted === null
									? planeHealing.admittedFrontier
									: Math.max(planeHealing.admittedFrontier, liveAdmitted)
								: liveAdmitted;
						if (observed === null || lineage.next > observed) {
							localIssueRefusal = undefined;
							becomeLocalIssueCurrent();
							await pendingIntentResumeDrain;
							return Object.freeze({
								status: "already-current" as const,
								epoch: currentEpoch(),
								localNext: lineage.next,
								observedAdmitted: observed,
							});
						}
						return undefined;
					}, true);
					if (postAdoptState !== undefined) return postAdoptState;
				}
			}

			return enqueueLifetimeTransition(async () => {
				assertSessionOpen();
				const epoch = currentEpoch();
				const anchorDigest = successorProjectionAuthority?.anchorDigest ?? material.pinnedGenesisAnchorDigest;
				const pruningState = await maintenance.inspectPruningState(settlementScope);
				const lineage = await readRestoreCurrencyLineage(settlementScope);
				const planeHealing = activeHandle === undefined ? undefined : inspectV3PlaneHealingState(activeHandle);
				const decision = resolveRestoredDeviceHealingDecision({
					author: input.author,
					currencyStatement: options?.currencyStatement ?? options?.successor?.currency,
					currentAnchorDigest: anchorDigest,
					currentEpoch: epoch,
					isCreator: input.creatorFinalitySigner !== undefined,
					localExhausted: lineage.exhausted,
					localNext: lineage.next,
					objectId: input.objectId,
					observedBehindFrontier,
					planeAdmittedFrontier: planeHealing?.admittedFrontier ?? null,
					receiveOnly: input.receiveOnly === true,
				});
				if (decision.kind === "already-current") {
					return Object.freeze({
						status: "already-current" as const,
						epoch: decision.epoch,
						localNext: decision.localNext,
						observedAdmitted: decision.observedAdmitted,
					});
				}
				restoredDeviceHealingInProgress = true;
				try {
					const receipt = await fastForward({
						admittedAuthorSequence: decision.admittedAuthorSequence,
						expectedLineage: pruningState.lineage,
						expectedPrunedThroughAuthorSequence: pruningState.prunedThroughAuthorSequence,
						scope: settlementScope,
					});
					return await issueHealingFence(decision.admittedAuthorSequence, receipt.previousNextAuthorSequence);
				} finally {
					restoredDeviceHealingInProgress = false;
				}
			}, true);
		},
		async flushWriteBehind(): Promise<void> {
			if (redirectedSession?.flushWriteBehind !== undefined) return redirectedSession.flushWriteBehind();
			if (closed) return;
			await drainPendingIssues();
			if (!closed && activeHandle !== undefined) {
				await flushV3PlaneWriteBehind(activeHandle);
			}
		},
		async creatorCurrencyEvidence(): Promise<V3RoomCreatorCurrencyEvidence> {
			if (redirectedSession?.creatorCurrencyEvidence !== undefined) return redirectedSession.creatorCurrencyEvidence();
			assertSessionOpen();
			// The current epoch's signed anchor, from this replica's durable head (read once per epoch).
			const authority = successorProjectionAuthority;
			if (authority !== null && heldCreatorAnchor?.authority !== authority) {
				let anchor: Readonly<{ preimage: Uint8Array; signature: Uint8Array }> | undefined;
				try {
					const head = await inspectHead(aheStores[0], objectIdResult.value);
					const record = decodeCanonical(
						head.candidates.find(({ ref }) => ref.digest === head.trustRef.digest)?.bytes ?? new Uint8Array()
					) as Record<string, unknown>;
					const preimage = record.exactCanonicalCurrentAnchorPreimageBytes;
					const signature = record.detachedCurrentAnchorSignature;
					if (
						record.currentEpoch === authority.epoch &&
						preimage instanceof Uint8Array &&
						signature instanceof Uint8Array
					)
						anchor = Object.freeze({ preimage: new Uint8Array(preimage), signature: new Uint8Array(signature) });
				} catch {
					anchor = undefined;
				}
				heldCreatorAnchor = Object.freeze({ authority, anchor });
			}
			const anchor = authority === null ? undefined : heldCreatorAnchor?.anchor;
			return Object.freeze({
				objectId: input.objectId,
				...(anchor === undefined ? {} : { anchor }),
				...(heldCreatorVertex === undefined
					? {}
					: {
							creatorVertex: Object.freeze({
								preimage: new Uint8Array(heldCreatorVertex.preimage),
								signature: new Uint8Array(heldCreatorVertex.signature),
							}),
						}),
			});
		},
		currencyStatement(): V3RoomCurrencyStatement {
			return redirectedSession?.currencyStatement?.() ?? ownCurrencyStatement();
		},
		async confirmCurrent(statement: V3RoomCurrencyStatement): Promise<V3RoomCurrencyResult> {
			if (redirectedSession?.confirmCurrent !== undefined) return redirectedSession.confirmCurrent(statement);
			if (localIssueCurrent) return "current";
			if (localIssueRefusal !== undefined) return "behind-frontier";
			const epoch = currentEpoch();
			const anchorDigest = successorProjectionAuthority?.anchorDigest ?? material.pinnedGenesisAnchorDigest;
			if (statement.objectId !== input.objectId || statement.epoch !== epoch || statement.anchorDigest !== anchorDigest)
				return "other-epoch";
			const admitted = statement.frontiers.find(([author]) => author === input.author)?.[1];
			if (admitted !== undefined) {
				const lineage = await readRestoreCurrencyLineage(settlementScope);
				if (localIssueCurrent) return "current";
				if (lineage.exhausted || !Number.isSafeInteger(lineage.next) || lineage.next <= admitted) {
					recordObservedBehindFrontier({
						admittedAuthorSequence: admitted,
						anchorDigest,
						epoch,
						source: "currency-statement",
					});
					localIssueRefusal = new V3RoomNotYetCurrent(
						"behind-frontier",
						`the room admitted sequence ${admitted} of this author in epoch ${epoch}; local lineage is at ${lineage.next}`
					);
					refuseHeldUntilCurrent(localIssueRefusal);
					return "behind-frontier";
				}
			}
			if (currentEpoch() !== epoch) return "other-epoch";
			becomeLocalIssueCurrent();
			await pendingIntentResumeDrain;
			return "current";
		},
		get invite(): string {
			return redirectedSession?.invite ?? invite;
		},
		get objectId(): string {
			return redirectedSession?.objectId ?? input.objectId;
		},
		get roomId(): string {
			return redirectedSession?.roomId ?? successorProjectionAuthority?.anchorDigest ?? roomDescriptor.anchorDigest;
		},
		trustStatus: "Creator-trusted; not Byzantine-fault-tolerant." as const,
		close(): Promise<void> {
			return closeAcquiredSession();
		},
		connectedPeers(): readonly string[] {
			if (closed || terminalFailure !== undefined) return Object.freeze([]);
			return redirectedSession?.connectedPeers() ?? ownConnectedPeers();
		},
		async releaseRollbackGeneration(request: Omit<RollbackReleaseRequest, "maintenance">): Promise<ReleaseResult> {
			assertSessionOpen();
			if (redirectedSession) return redirectedSession.releaseRollbackGeneration?.(request) ?? "ROLLBACK_PINNED";
			if (!input.rollbackMaintenance || !localArchiveProvider || !creatorArchiveTask) return "ROLLBACK_PINNED";
			const archive = await creatorArchiveTask;
			if (!archive) return "ROLLBACK_PINNED";
			const task = releaseRollbackGeneration(
				{
					local: localArchiveProvider,
					limits: archive.limits,
					current: () =>
						closed || redirectedSession || !activeHandle
							? undefined
							: { objectId: input.objectId, root: session.archiveRootDigest?.() ?? "", epoch: currentEpoch() },
				},
				{ ...request, maintenance: input.rollbackMaintenance }
			);
			creatorArchiveRecoveryTasks.add(task);
			try {
				return await task;
			} finally {
				creatorArchiveRecoveryTasks.delete(task);
			}
		},
		archiveRootDigest(): string {
			if (redirectedSession?.archiveRootDigest !== undefined) return redirectedSession.archiveRootDigest();
			if (activeHandle !== undefined) {
				const root = readV3PlaneArchiveIndexRoot(activeHandle);
				if (root !== undefined) return root;
			}
			return genesisArchiveRootDigest;
		},
		createArchiveSegmentTransport(
			options: Readonly<{
				peerIds?: readonly string[];
				mirror?: ArchiveSegmentTransport;
				limits?: ArchiveLimits;
				verifySegmentsBeforeAccept?: boolean;
			}> = {}
		): ArchiveSegmentTransport {
			if (redirectedSession?.createArchiveSegmentTransport !== undefined) {
				return redirectedSession.createArchiveSegmentTransport(options);
			}
			const resolveCandidatePeers = (): readonly string[] => {
				if (options.peerIds !== undefined) return options.peerIds;
				const peers: string[] = [];
				const seen = new Set<string>();
				const add = (peerId: string | undefined): void => {
					if (peerId === undefined || peerId.length === 0 || seen.has(peerId)) return;
					if (transport !== undefined && peerId === transport.networkNode.peerId) return;
					seen.add(peerId);
					peers.push(peerId);
				};
				const sep = input.objectId.lastIndexOf(":");
				if (sep > 0) add(input.objectId.slice(0, sep));
				// Only the room's own peers: a relay the node is connected to knows no room and never answers.
				for (const peer of session.connectedPeers()) add(peer);
				return peers;
			};
			const peerSource: ArchiveSegmentTransport | undefined =
				transport?.requestArchiveManifest !== undefined && transport.requestArchiveSegment !== undefined
					? Object.freeze<ArchiveSegmentTransport>({
							async getManifest(
								req: Readonly<{ objectId: string; signal?: AbortSignal | undefined }>
							): Promise<ArchiveManifest | null> {
								if (closed || req.objectId !== input.objectId || transport?.requestArchiveManifest === undefined) {
									return null;
								}
								for (const peerId of resolveCandidatePeers()) {
									const manifest = await transport.requestArchiveManifest(
										peerId,
										req.signal === undefined ? {} : { signal: req.signal }
									);
									if (manifest !== null && manifest.objectId === input.objectId) return manifest;
								}
								return null;
							},
							async getSegment(req: ArchiveSegmentFetchRequest): Promise<ArchiveSegmentFetchResult> {
								if (closed || req.objectId !== input.objectId || transport?.requestArchiveSegment === undefined) {
									return Object.freeze({ status: "unavailable" as const, reason: "room archive transport closed" });
								}
								if (req.leafIndex >= req.archiveIndexSize) {
									return Object.freeze({
										status: "uncommitted" as const,
										reason: "leaf beyond certified archiveIndexSize",
									});
								}
								const missing: Exclude<ArchiveSegmentFetchResult, { status: "ok" }>[] = [];
								for (const peerId of resolveCandidatePeers()) {
									const result = await transport.requestArchiveSegment(
										peerId,
										{
											archiveRootDigest: req.archiveRootDigest,
											archiveIndexSize: req.archiveIndexSize,
											leafIndex: req.leafIndex,
											...(req.expectedSegmentDigest === undefined
												? {}
												: { expectedSegmentDigest: req.expectedSegmentDigest }),
											...(req.readMode === undefined ? {} : { readMode: req.readMode }),
										},
										req.signal === undefined ? {} : { signal: req.signal }
									);
									if (result.status === "ok") return result;
									missing.push(result);
								}
								return combineMissingSegment(missing, "no connected peer served the requested archive segment");
							},
						})
					: undefined;
			const sources: ArchiveSegmentTransport[] = [];
			if (localArchiveProvider !== undefined) sources.push(localArchiveProvider);
			if (peerSource !== undefined) sources.push(peerSource);
			if (options.mirror !== undefined) sources.push(options.mirror);
			if (sources.length === 1 && options.limits === undefined) {
				return sources[0] as ArchiveSegmentTransport;
			}
			if (options.limits !== undefined) {
				return createCompositeArchiveSegmentTransport({
					sources,
					limits: options.limits,
					verifySegmentsBeforeAccept: options.verifySegmentsBeforeAccept,
				});
			}
			return Object.freeze<ArchiveSegmentTransport>({
				async getManifest(
					req: Readonly<{ objectId: string; signal?: AbortSignal | undefined }>
				): Promise<ArchiveManifest | null> {
					for (const source of sources) {
						const manifest = await source.getManifest(req);
						if (manifest !== null && manifest.objectId === req.objectId) return manifest;
					}
					return null;
				},
				async getSegment(req: ArchiveSegmentFetchRequest): Promise<ArchiveSegmentFetchResult> {
					if (req.leafIndex >= req.archiveIndexSize) {
						return Object.freeze({
							status: "uncommitted" as const,
							reason: "leaf beyond certified archiveIndexSize",
						});
					}
					const missing: Exclude<ArchiveSegmentFetchResult, { status: "ok" }>[] = [];
					for (const source of sources) {
						const result = await source.getSegment(req);
						if (result.status === "ok") return result;
						missing.push(result);
					}
					return combineMissingSegment(missing, "no archive source configured");
				},
			});
		},
		async readArchiveManifest(
			options: Readonly<{ peerIds?: readonly string[]; mirror?: ArchiveSegmentTransport; signal?: AbortSignal }> = {}
		): Promise<ArchiveManifest | null> {
			if (redirectedSession?.readArchiveManifest !== undefined) {
				return redirectedSession.readArchiveManifest(options);
			}
			if (closed) return null;
			const expectedRoot = session.archiveRootDigest?.();
			const archiveTransport = session.createArchiveSegmentTransport?.({
				...(options.peerIds === undefined ? {} : { peerIds: options.peerIds }),
				...(options.mirror === undefined ? {} : { mirror: options.mirror }),
			});
			if (archiveTransport === undefined) return null;
			const manifest = await archiveTransport.getManifest({
				objectId: input.objectId,
				...(options.signal === undefined ? {} : { signal: options.signal }),
			});
			if (manifest === null) return null;
			if (expectedRoot !== undefined && manifest.archiveRootDigest !== expectedRoot) {
				return null;
			}
			return manifest;
		},
		queryRetainedHashes(query: V3RetainedHashQuery): Promise<V3RetainedHashPage> {
			assertSessionOpen();
			if (terminalFailure !== undefined) return Promise.reject(terminalFailure);
			if (redirectedSession !== undefined) return redirectedSession.queryRetainedHashes(query);
			if (redirectPromise !== undefined || activeHandle === undefined)
				return Promise.reject(new TypeError("v3 room retained query is transitioning; retry after adoption"));
			const plane = activeHandle;
			return queryV3RetainedHashes(plane, query).then((page) => {
				assertSessionOpen();
				if (activeHandle !== plane) throw new TypeError("v3 room retained query is stale");
				return page;
			});
		},
		requestRetainedRepair(repair: Readonly<{ targetPeerId?: string }> = {}): Promise<Readonly<{ kind: "scheduled" }>> {
			assertSessionOpen();
			if (terminalFailure !== undefined) return Promise.reject(terminalFailure);
			if (redirectedSession !== undefined) return redirectedSession.requestRetainedRepair(repair);
			if (redirectPromise !== undefined || activeHandle === undefined || transport === undefined)
				return Promise.reject(new TypeError("v3 room retained repair is transitioning; retry after adoption"));
			const selected = exactRecord(repair, Reflect.ownKeys(repair).length === 0 ? [] : ["targetPeerId"]);
			if (selected === undefined || (selected.targetPeerId !== undefined && typeof selected.targetPeerId !== "string"))
				return Promise.reject(new TypeError("v3 room retained repair input is invalid"));
			const plane = activeHandle,
				roomTransport = transport;
			return requestV3RetainedRepair(
				plane,
				() => {
					assertSessionOpen();
					if (activeHandle !== plane || transport !== roomTransport)
						throw new TypeError("v3 room retained repair is stale");
					roomTransport.requestRetainedHistory();
				},
				selected.targetPeerId as string | undefined
			);
		},
		async inspectDurableHead(): ReturnType<CreatorLiveCloseHandle["inspectDurableHead"]> {
			if (redirectPromise !== undefined) await redirectPromise;
			if (redirectedSession !== undefined) return redirectedSession.inspectDurableHead();
			if (creatorCloseHandle === undefined) throw new TypeError("creator close authority is unavailable");
			return creatorCloseHandle.inspectDurableHead();
		},
		async issue(operation: Readonly<Record<string, unknown>>, options?: V3RoomIssueOptions): Promise<void> {
			// Captured synchronously: only issueWithReceipt sets it, immediately around this call.
			const receiptHooks = nextIssueReceiptHooks;
			nextIssueReceiptHooks = undefined;
			localOwner?.assertCurrent();
			const handBack = issueHandBack(options);
			if (input.receiveOnly) throw new TypeError("v3 room is receive-only");
			// Back-pressure: a new move is refused up front while the Writer's undelivered moves fill the
			// backlog; a given-back move's reissue keeps its own slot (its record) and is never refused.
			// The backlog includes the new moves the plan does not count yet (undeliveredLocalMoves).
			const countsAgainstBacklog =
				handBack === undefined && redirectPromise === undefined && redirectedSession === undefined;
			if (countsAgainstBacklog) {
				const backlog = settlementBacklogNow() + undeliveredLocalMoves();
				if (backlog >= V3_ROOM_LOCAL_BACKLOG_LIMIT)
					throw new V3RoomLocalBacklogFull(backlog, V3_ROOM_LOCAL_BACKLOG_LIMIT, settlementHandBackSlots);
			}
			// A move (a given-back one too) signed while this epoch's author fence is awaited would have no
			// own fence before it: refused up front, not accepted.
			if (redirectPromise === undefined && redirectedSession === undefined && authorFenceAwaited())
				throw new V3RoomAwaitingAuthorFence(activeHandle?.epoch ?? 0);
			let countedAccepted = false;
			const settleBacklogCount = (accepted: boolean, resolution?: PendingIssueResolution): void => {
				if (!countsAgainstBacklog || countedAccepted) return;
				countedAccepted = true;
				uncountedLocalMovesInFlight -= 1;
				if (!accepted) return;
				const row = resolution?.row;
				// Admitted already: the creator's own row, or a row a creator row has reached.
				if (input.author === roomCreatorAuthor || (row !== undefined && creatorReachedRows.has(row))) return;
				const prior = row === undefined ? undefined : uncountedLocalRows.get(row);
				const epoch = prior?.epoch ?? resolution?.epoch ?? Math.max(activeHandle?.epoch ?? 0, localMovesCountedBelow);
				// Already accounted for by a settlement plan write at a later epoch (rollover raced this continuation).
				if (epoch < localMovesCountedBelow) return;
				uncountedLocalMoves.set(epoch, (uncountedLocalMoves.get(epoch) ?? 0) + 1);
				if (row !== undefined) uncountedLocalRows.set(row, Object.freeze({ epoch, moves: (prior?.moves ?? 0) + 1 }));
			};
			if (redirectPromise === undefined && redirectedSession === undefined) {
				if (terminalFailure !== undefined) throw terminalFailure;
				if (closed) throw new TypeError("v3 room session is closed");
			}
			if (pendingInputEntries >= pendingInputEntryLimit)
				throw new TypeError("v3 room pending input entry capacity exhausted; retry after admitted work joins");
			// Reserve cardinality before caller-controlled canonical inspection,
			// which can reenter issue. Recheck bytes after that inspection as well.
			pendingInputEntries += 1;
			let byteCharge = 0;
			let transferred = false;
			let released = false;
			const releasePublicInput = (): void => {
				if (released) return;
				released = true;
				pendingInputEntries -= 1;
				pendingInputBytes -= byteCharge;
			};
			// Synchronous since the backlog check above: no other issue counted in between.
			if (countsAgainstBacklog) uncountedLocalMovesInFlight += 1;
			let issued = false;
			try {
				let capture: ReturnType<typeof captureRoomOperation>;
				try {
					capture = captureRoomOperation(operation, pendingInputByteLimit - pendingInputBytes);
				} catch (error) {
					if (
						error instanceof CanonicalEncodingError &&
						(error.message === "string exceeds byte limit" || error.message === "canonical value exceeds byte limit")
					)
						throw new TypeError("v3 room pending input byte capacity exhausted; retry after admitted work joins");
					throw new TypeError("v3 room operation is invalid", { cause: error });
				}
				if (capture === undefined) throw new TypeError("v3 room operation is invalid");
				if (capture.byteCharge > pendingInputByteLimit - pendingInputBytes)
					throw new TypeError("v3 room pending input byte capacity exhausted; retry after admitted work joins");
				byteCharge = capture.byteCharge;
				pendingInputBytes += byteCharge;
				const captured = capture.operation;
				const writerEpoch = writerChangeEpoch(operation);
				if (redirectPromise !== undefined) await redirectPromise;
				if (redirectedSession !== undefined) {
					if (writerEpoch !== undefined) throw new Error("writer change crossed migration");
					if (recoveredActivation !== undefined) return await redirectedSession.issue(captured, options);
					throw new TypeError("v3 room terminal source cannot issue operations");
				}
				if (terminalFailure !== undefined) throw terminalFailure;
				if (closed) throw new TypeError("v3 room session is closed");
				if (Reflect.get(captured, "action") === "migrationActivation") {
					throw new TypeError("v3 room migration activation requires its receiver-bound capability");
				}
				const migrationRecordAuthority = currentMigrationRecordAuthority();
				if (
					migrationRecordAuthority !== undefined &&
					Reflect.get(captured, "action") === "migrationRecord" &&
					!validMigrationRecordOperation(captured, input.author, migrationRecordAuthority)
				) {
					throw new TypeError("v3 room migration record is invalid");
				}
				// Shown before any barrier wait; the durable issue below is unchanged.
				let presented: string | undefined;
				presentationHook((overlay) => {
					presented = overlay.addLocal(captured, logicalTime, receiptHooks);
				});
				const traced: Record<string, number> | undefined =
					activeMoveTrace === undefined ? undefined : { enter: performance.now() };
				let tracedPoolWaits = 0;
				let tracedLogical: number | undefined;
				const priorMigrationBarrier = migrationBarrier;
				const priorMigrationCompletion = migrationCompletionBarrier;
				const joinsMigration = priorMigrationBarrier !== undefined && migrationAcceptingFollowers;
				let settleFollower: ((result: MigrationFollowerResult) => void) | undefined;
				const follower = joinsMigration
					? new Promise<MigrationFollowerResult>((resolve) => {
							settleFollower = resolve;
						})
					: undefined;
				if (follower !== undefined) migrationFollowers.add(follower);
				try {
					await rebasePromise;
					if (traced !== undefined) traced.rebase = performance.now();
					assertSettlementUnheld();
					await (joinsMigration ? priorMigrationBarrier : priorMigrationCompletion);
					if (traced !== undefined) traced.migration = performance.now();
					while (poolMaintenanceBarrier !== undefined) {
						tracedPoolWaits += 1;
						await poolMaintenanceBarrier;
					}
					if (traced !== undefined) traced.pool = performance.now();
					if (terminalFailure !== undefined) throw terminalFailure;
					if (closed) throw new TypeError("v3 room session is closed");
					if (activeHandle === undefined) throw new TypeError("v3 room live plane is unavailable");
					// An adoption owns the plane: the move waits for it and is authorized against the plane
					// it leaves when its drain issues it (issueOwned), never refused for the adoption.
					const held = issuesHeld();
					if (!held) {
						const authorized = authorizeV3NewLocalOperation({ plane: activeHandle, operation: captured });
						if (!authorized.ok) {
							throw new TypeError(`v3 room new operation is not authorized: ${authorized.kind}: ${authorized.detail}`);
						}
					}
					const current = logicalTime;
					logicalTime += 2;
					if (traced !== undefined) {
						tracedLogical = current;
						traceMarks.set(current, traced);
					}
					if (presented !== undefined) {
						const id = presented;
						presentationHook((overlay) => overlay.bindLocal(id, current));
					}
					if (localIssueRefusal !== undefined) throw localIssueRefusal;
					const promise = new Promise<PendingIssueResolution | undefined>((resolve, reject) => {
						const request: PendingIssue = Object.freeze({
							source: "public-new",
							writerEpoch,
							// A given-back move is its own row: its issuance transaction consumes the record.
							...(handBack === undefined
								? {}
								: { handBack, group: `hand-back:${handBack.sourceSequence}:${handBack.intent}` }),
							logicalTime: current,
							operation: captured,
							releasePublicInput,
							reject,
							resolve,
						});
						// Not yet current: held until current (sync before sending). Current, during a
						// member's install: held for that install.
						if (traced !== undefined) {
							traced.queued = performance.now();
							traced.pendingAhead = pendingIssues.length;
							traced.drainBusy = draining ? 1 : 0;
						}
						if (!localIssueCurrent) holdUntilCurrent(request);
						else if (held) holdIssue(request);
						else pendingIssues.push(request);
						transferred = true;
					});
					if (!held) scheduleDrain();
					const resolution = await promise;
					if (traced !== undefined) {
						traced.resolved = performance.now();
						traceMarks.delete(current);
						emitIssueTrace(current, traced, tracedPoolWaits, "ok");
					}
					issued = true;
					settleBacklogCount(true, resolution);
					settleFollower?.(Object.freeze({ ok: true }));
					if (presented !== undefined) {
						const id = presented;
						presentationHook((overlay) => overlay.settleLocal(id, Object.freeze({ ok: true })));
					}
				} catch (error) {
					if (traced !== undefined && tracedLogical !== undefined) {
						traced.resolved = performance.now();
						traceMarks.delete(tracedLogical);
						emitIssueTrace(tracedLogical, traced, tracedPoolWaits, "rejected");
					}
					settleFollower?.(Object.freeze({ ok: false, reason: error }));
					if (presented !== undefined) {
						const id = presented;
						const reason: "projection-refused" | "refused" =
							error instanceof TypeError && error.message === PROJECTION_REFUSED_ISSUE
								? "projection-refused"
								: "refused";
						presentationHook((overlay) => overlay.settleLocal(id, Object.freeze({ ok: false, reason, error })));
					}
					creatorArchiveKeeper?.messageFailed(error);
					throw error;
				}
			} finally {
				if (!transferred) releasePublicInput();
				settleBacklogCount(issued);
			}
		},
		issueWithReceipt(operation: Readonly<Record<string, unknown>>): V3RoomIssueReceipt {
			localOwner?.assertCurrent();
			if (redirectedSession !== undefined) return redirectedSession.issueWithReceipt(operation);
			if (presentation === undefined) throw new TypeError("v3 room presentation is not enabled");
			let resolveVisible!: (entry: V3RoomPendingOperation | undefined) => void;
			let rejectVisible!: (error: unknown) => void;
			let resolveDurable!: (value: Readonly<{ vertexDigest: string; authorSequence: number }> | undefined) => void;
			let rejectDurable!: (error: unknown) => void;
			const visible = new Promise<V3RoomPendingOperation | undefined>((resolve, reject) => {
				resolveVisible = resolve;
				rejectVisible = reject;
			});
			const durable = new Promise<Readonly<{ vertexDigest: string; authorSequence: number }> | undefined>(
				(resolve, reject) => {
					resolveDurable = resolve;
					rejectDurable = reject;
				}
			);
			// Stage promises a caller ignores must not surface as unhandled.
			void visible.catch(() => undefined);
			void durable.catch(() => undefined);
			const rolledBack = (reason: V3RoomPresentationRollbackReason, error: unknown): void => {
				const failure = new TypeError(`v3 room presented move rolled back: ${reason}`, { cause: error });
				rejectVisible(failure);
				rejectDurable(failure);
			};
			nextIssueReceiptHooks = Object.freeze({ visible: resolveVisible, durable: resolveDurable, rolledBack });
			let published: Promise<void>;
			try {
				published = session.issue(operation);
			} finally {
				nextIssueReceiptHooks = undefined;
			}
			// A move outside the overlay (not speculated, or overlay full) is shown
			// and durable when the unchanged issue completes.
			published.then(
				() => {
					resolveVisible(undefined);
					resolveDurable(undefined);
				},
				(error: unknown) => {
					rejectVisible(error);
					rejectDurable(error);
				}
			);
			return Object.freeze({ visible, durable, published });
		},
		bindPresentationIntents(channel: EphemeralChannel, options?: Readonly<{ key?: string }>): () => void {
			localOwner?.assertCurrent();
			if (redirectedSession !== undefined) return redirectedSession.bindPresentationIntents(channel, options);
			assertSessionOpen();
			if (presentation === undefined) throw new TypeError("v3 room presentation is not enabled");
			const key = options?.key ?? "drp/presentation-intent/v1";
			if (typeof key !== "string" || key.length === 0 || key.length > 64)
				throw new TypeError("v3 room presentation intent key is invalid");
			const detach = attachPresentationIntents({
				overlay: presentation,
				channel,
				key,
				localAuthor: input.author,
				// The same durable roster mapping the ephemeral authority provider uses.
				authorForPeer: (peerId) => {
					const matches = projection.transportPeerAuthors.filter((entry) => entry.peerId === peerId);
					return matches.length === 1 ? matches[0]?.author : undefined;
				},
			});
			const unbind = (): void => {
				if (!presentationIntentBindings.delete(unbind)) return;
				detach();
			};
			presentationIntentBindings.add(unbind);
			return unbind;
		},
		pendingOperations(): readonly V3RoomPendingOperation[] {
			if (redirectedSession !== undefined) return redirectedSession.pendingOperations();
			return presentation?.pending() ?? Object.freeze([]);
		},
		settlementStatus(): V3RoomSettlementStatus {
			if (redirectedSession?.settlementStatus !== undefined) return redirectedSession.settlementStatus();
			return (
				settlementStatusSnapshot ??
				Object.freeze({
					epoch: activeHandle?.epoch ?? 0,
					unsettledEpochs: 0,
					window: V3_SETTLEMENT_OWN_WINDOW_EPOCHS,
					undelivered: Object.freeze([]),
					deferred: 0,
					awaitingFence: false,
				})
			);
		},
		async declineHandBack(
			handBack: V3RoomHandBack,
			options?: Readonly<{ reason?: V3RoomHandBackDeclineReason }>
		): Promise<V3RoomHandBackDecline> {
			if (redirectedSession !== undefined) {
				if (redirectedSession.declineHandBack === undefined)
					throw new TypeError("v3 room hand-back decline is unavailable");
				return redirectedSession.declineHandBack(handBack, options);
			}
			localOwner?.assertCurrent();
			assertSessionOpen();
			const key = issueHandBack({ handBack });
			if (key === undefined) throw new TypeError("v3 room hand-back is invalid");
			const reason = options?.reason ?? "application";
			if (!HAND_BACK_DECLINE_REASONS.includes(reason))
				throw new TypeError("v3 room hand-back decline reason is invalid");
			if (input.receiveOnly) throw new TypeError("v3 room is receive-only");
			const outcome = await enqueueLifetimeTransition(() => declineSettlementHandBack(key));
			// The member's view drops the move in this same call (it never lands), typed with the reason.
			// "absent": the record is gone without a reissue, so the move is declined too.
			if (ownMoves !== undefined && outcome.kind !== "consumed") {
				const exits = ownMoves.declined(key, reason);
				refreshView();
				reportOwnMoveExits(exits);
			}
			return outcome;
		},
		async unresolvedAcceptedWork(): Promise<readonly V3UnresolvedAcceptedWork[]> {
			if (redirectedSession !== undefined) return redirectedSession.unresolvedAcceptedWork();
			assertSessionOpen();
			await rebasePromise;
			if (activeHandle === undefined) throw new TypeError("v3 room source custody owner is unavailable");
			return inspectV3UnresolvedAcceptedWork(activeHandle);
		},
		async abandonUnresolvedAcceptedWork(request: V3SourceAbandonmentRequest): Promise<V3SourceAbandonment> {
			if (redirectedSession !== undefined) return redirectedSession.abandonUnresolvedAcceptedWork(request);
			assertSessionOpen();
			// Q3: only the genuine owned local key may abandon its own accepted work.
			if (localOwner === undefined || input.receiveOnly === true)
				throw new TypeError("v3 room source abandonment requires an owned local session");
			localOwner.assertCurrent();
			await rebasePromise;
			if (activeHandle === undefined) throw new TypeError("v3 room source custody owner is unavailable");
			const abandoned = await abandonV3UnresolvedAcceptedWork(activeHandle, {
				...request,
				signRegisteredVertexDigest: input.signRegisteredVertexDigest,
			});
			if (ownMoves !== undefined && ownMovesAccepted) {
				const exits = ownMoves.abandoned(abandoned.sourceSequence);
				refreshView();
				reportOwnMoveExits(exits);
			}
			return abandoned;
		},
		speculativeProjection(): Projection {
			if (redirectedSession !== undefined) return redirectedSession.speculativeProjection();
			if (terminalFailure !== undefined) throw terminalFailure;
			return presentation?.projection() ?? (ownView?.authoritative === projection ? ownView.view : projection);
		},
		setPendingLocalMoves(moves: readonly V3RoomPendingLocalMove[]): void {
			if (redirectedSession !== undefined) {
				redirectedSession.setPendingLocalMoves?.(moves);
				return;
			}
			if (ownMoves === undefined || closed) return;
			const pending: V3RoomPendingLocalMove[] = [];
			for (const move of moves) {
				if (!Number.isFinite(move.order)) continue;
				const operation = detachedRoomOperation(move.operation);
				// Display only: a move the room could not carry is not shown.
				if (operation === undefined) continue;
				pending.push(Object.freeze({ order: move.order, operation, state: move.state }));
			}
			ownMoves.setPending(pending);
			refreshView();
		},
		openEphemeral(options: EphemeralChannelOptions): EphemeralChannel {
			localOwner?.assertCurrent();
			if (redirectedSession !== undefined) return redirectedSession.openEphemeral(options);
			if (terminalFailure !== undefined) throw terminalFailure;
			if (closed) throw new TypeError("v3 room session is closed");
			if (transport === undefined) throw new TypeError("v3 room transport is unavailable");
			return transport.openEphemeral(
				{
					authorForPeer(peerId: string): string | undefined {
						const matches = projection.transportPeerAuthors.filter((entry) => entry.peerId === peerId);
						return matches.length === 1 ? matches[0]?.author : undefined;
					},
					currentAuthority() {
						return currentEphemeralAuthority();
					},
					isCurrentWriter(author: string): boolean {
						return currentEphemeralAuthority()?.isCurrentWriter(author) === true;
					},
				},
				options
			);
		},
		previewLatchedAcl(): Readonly<Record<string, unknown>> {
			if (redirectedSession !== undefined) return redirectedSession.previewLatchedAcl();
			if (terminalFailure !== undefined) throw terminalFailure;
			if (activeHandle === undefined) throw new TypeError("v3 room live plane is unavailable");
			const preview = Reflect.get(activeHandle, "previewLatchedAcl");
			if (typeof preview !== "function") throw new TypeError("v3 room latched ACL preview is unavailable");
			const result = Reflect.apply(preview, activeHandle, []) as unknown;
			if (typeof result !== "object" || result === null) {
				throw new TypeError("v3 room latched ACL preview is invalid");
			}
			return result as Readonly<Record<string, unknown>>;
		},
		projection(): Projection {
			if (redirectedSession !== undefined) return redirectedSession.projection();
			if (terminalFailure !== undefined) throw terminalFailure;
			return projection;
		},
		rehearseMigration,
		promoteCreatorCheckpoint,
		maintainRecoveryPool(): Promise<CreatorRecoveryPoolResult> {
			// The session's own scheduled request claims synchronously, before it queues.
			const scheduled = scheduledLulls?.claim() === true;
			return (async (): Promise<CreatorRecoveryPoolResult> => {
				const routed = await enqueueLifetimeTransition(async (): Promise<CreatorRecoveryPoolResult | "recipient"> => {
					if (redirectPromise !== undefined) await redirectPromise;
					if (redirectedSession !== undefined) return redirectedSession.maintainRecoveryPool();
					assertSessionOpen();
					// A recipient's lull runs as bounded steps, each its own admission (below).
					if (input.receiveOnly || creatorCloseHandle === undefined) return "recipient";
					const lull = async (): Promise<CreatorRecoveryPoolResult> => {
						// Creator maintenance signs retirements: deferred while a restore currency check runs or after a refusal.
						if (
							(creatorRestoreGate !== undefined && creatorRestoreGate.state() !== "current") ||
							supersessionRefusal() !== undefined
						)
							return Object.freeze({ kind: "deferred" as const, reason: "busy" as const });
						await rebasePromise;
						await migrationCompletionBarrier;
						// Decision row 118, amended & Vertical Slice G (speculative lull prepare/commit):
						// the barrier holds local moves only during a held lull step's commit/fallback
						// boundary, never during unheld speculative preparation or between steps.
						let open: (() => void) | undefined;
						let barrier: Promise<void> | undefined;
						let held = false;
						// Measurement: the lull, and each interval it held the creator's new local moves.
						const traceBarrier = activeMoveTrace === undefined ? undefined : performance.now();
						let traceHeldFrom: number | undefined;
						let traceKind = "thrown";
						const traceHold = (): void => {
							if (traceHeldFrom !== undefined)
								activeMoveTrace?.span({
									peer: input.author.slice(0, 8),
									moves: ["~lifecycle"],
									name: "room.lull.local-hold",
									kind: "wait",
									on: "pool-maintenance",
									start: traceHeldFrom,
									end: performance.now(),
									args: { scheduled },
								});
							traceHeldFrom = undefined;
						};
						const admitLocalIssues = (): void => {
							if (!held) return;
							held = false;
							traceHold();
							if (poolMaintenanceBarrier === barrier) poolMaintenanceBarrier = undefined;
							open?.();
							open = undefined;
							barrier = undefined;
						};
						const holdLocalIssues = async (): Promise<void> => {
							if (!held) {
								held = true;
								if (traceBarrier !== undefined) traceHeldFrom = performance.now();
								barrier = new Promise<void>((resolve) => {
									open = resolve;
								});
								poolMaintenanceBarrier = barrier;
							}
							await drainPendingIssues();
							if (activeHandle !== undefined && typeof flushV3PlaneWriteBehind === "function") {
								await flushV3PlaneWriteBehind(activeHandle);
							}
						};
						try {
							assertSessionOpen();
							const plane = activeHandle;
							if (plane === undefined) return Object.freeze({ kind: "deferred", reason: "unsupported" });
							const result = await maintainCreatorRecoveryPool(plane, {
								yieldTo: () => sealsWaiting > 0,
								admitLocalIssues,
								holdLocalIssues,
							});
							traceKind = result.kind;
							// A waiting close preempted it: the rest runs right after that rollover.
							if (result.kind === "maintained" && result.preempted === true) creatorLullOwed = true;
							return result;
						} finally {
							admitLocalIssues();
							if (traceBarrier !== undefined)
								activeMoveTrace?.span({
									peer: input.author.slice(0, 8),
									moves: ["~lifecycle"],
									name: "room.lull",
									kind: "cpu",
									start: traceBarrier,
									end: performance.now(),
									args: { scheduled, result: traceKind },
								});
						}
					};
					// One lull per epoch when scheduled: a settled epoch answers with its result.
					return scheduledLulls === undefined ? lull() : scheduledLulls.run(scheduled, lull);
				});
				if (routed !== "recipient") {
					// Passes other owners requested of this creator's lull run after it, step by step.
					if (lullPasses.pending()) await lullPasses.runLull();
					return routed;
				}
				const epoch = session.authority()?.epoch;
				// One recipient lull at a time: a request while one runs joins it (its steps are admitted
				// one by one outside any single transition, so two runs would interleave their passes).
				const lull = (): Promise<CreatorRecoveryPoolResult> =>
					(recipientLullRun ??= (async (): Promise<CreatorRecoveryPoolResult> => {
						lullPasses.requestLullPass("recipient-turnover", recipientLullStep);
						const answer = await lullPasses.runLull();
						if (answer === "deferred") {
							retryLullLater(epoch);
							return Object.freeze({ kind: "deferred", reason: "busy" });
						}
						return recipientLullResult;
					})().finally(() => {
						recipientLullRun = undefined;
					}));
				// One lull per epoch when scheduled: a settled epoch answers with its result.
				return scheduledLulls === undefined ? lull() : scheduledLulls.run(scheduled, lull);
			})();
		},
		onAdopted(listener: (adoption: V3RoomCreatorAdoption) => void): () => void {
			adoptionListeners.add(listener);
			return () => {
				adoptionListeners.delete(listener);
			};
		},
		historyStorage,
		onHistoryStorage: (listener: (status: V3RoomHistoryStorageStatus) => void): (() => void) => {
			if (closed) return () => undefined;
			storageListeners.add(listener);
			if (storageListeners.size === 1) {
				reportedStorage = historyStorage();
				followHistoryStorage();
			}
			return () => {
				storageListeners.delete(listener);
				if (storageListeners.size === 0) followHistoryStorage();
			};
		},
		sealEpoch(): Promise<CreatorLiveCloseResult> {
			if (input.receiveOnly) return Promise.reject(new TypeError("v3 room is receive-only"));
			// The session's own retry of an interrupted close is in flight: this is
			// that close, not another one.
			const joined = interruptedCloseRetryJoin;
			if (joined !== undefined)
				return joined.sealed.then((result) => {
					joinedRetryAdoption = joined.adopted;
					return result;
				});
			interruptedCloseRetry?.cancelPending();
			return sealEpochNow().catch((error: unknown) => {
				// A failed close may have set the interrupted-close gate: retry it, backing off.
				interruptedCloseRetry?.kick(true);
				throw error;
			});
		},
		status(): CreatorLiveCloseStatus {
			if (redirectedSession !== undefined) return redirectedSession.status();
			return (
				creatorCloseHandle?.status() ??
				unavailableCreatorCloseStatus(roomDescriptor.trustProfile, creatorCloseUnavailableContinuity)
			);
		},
	});
	startupWaiters.set(session, async (): Promise<void> => {
		if (terminalFailure !== undefined) throw terminalFailure;
		if (closed) throw new TypeError("v3 room session is closed");
		await rebasePromise;
		await recipientRetirementResume;
		if (terminalFailure !== undefined) throw terminalFailure;
		if (closed) throw new TypeError("v3 room session is closed");
	});
	if (transport?.setControlPlaneObservationProvider !== undefined) {
		const observedTransport = transport;
		const setObservation = observedTransport.setControlPlaneObservationProvider as NonNullable<
			V3RoomTransport["setControlPlaneObservationProvider"]
		>;
		Reflect.apply(setObservation, observedTransport, [
			(): ReturnType<Parameters<NonNullable<V3RoomTransport["setControlPlaneObservationProvider"]>>[0]> => {
				if (closed || terminalFailure !== undefined || redirectedSession !== undefined) return undefined;
				const owner = activeHandle;
				const authority = owner?.currentEphemeralAuthority();
				if (owner === undefined || authority === undefined || authority.objectId !== input.objectId) return undefined;
				const authenticatedPeerIds = observedTransport.networkNode.getGroupPeers(owner.topic).filter((peerId) => {
					const matches = projection.transportPeerAuthors.filter((entry) => entry.peerId === peerId);
					return matches.length === 1 && matches[0] !== undefined && authority.isCurrentMember(matches[0].author);
				});
				return Object.freeze({
					objectId: authority.objectId,
					epoch: authority.epoch,
					anchorDigest: authority.anchorDigest,
					aclDigest: authority.aclDigest,
					authenticatedPeerIds: Object.freeze([...new Set(authenticatedPeerIds)]),
					localState:
						!retainedBootstrapReady ||
						creatorSuccessorAdoptionTask !== undefined ||
						migrationBarrier !== undefined ||
						redirectPromise !== undefined ||
						settlementHeld ||
						settlementAuthorizationHeld
							? ("transitioning" as const)
							: ("installed" as const),
				});
			},
		]);
	}
	if (
		input.author === roomCreatorAuthor &&
		input.approveSettlementSourceSelection !== undefined &&
		transport?.setSettlementSourceAuthorizer !== undefined
	) {
		const currentTransport = transport;
		const setAuthorizer = currentTransport.setSettlementSourceAuthorizer as NonNullable<
			V3RoomTransport["setSettlementSourceAuthorizer"]
		>;
		Reflect.apply(setAuthorizer, currentTransport, [
			(
				request: Readonly<{
					exactCanonicalSelectionBytes: Uint8Array;
					digest: Uint8Array;
					authenticatedRequesterPeerId: string;
					signal: AbortSignal;
				}>
			): ReturnType<V3RoomSession["authorizeSettlementSourceSelection"]> =>
				session.authorizeSettlementSourceSelection({
					exactCanonicalSelectionBytes: request.exactCanonicalSelectionBytes,
					digest: request.digest,
					signal: request.signal,
				}),
		]);
	}
	if (selectRoomStartup() === "successor") {
		try {
			await serveAvailableSuccessor();
		} catch (error) {
			if (!(error instanceof CreatorSuccessorExportUnavailable)) {
				await shutdown().catch(() => undefined);
				throw error;
			}
		}
	}
	if (input.recoveryPoolAutoMaintenance !== undefined && input.receiveOnly !== true)
		autoPoolMaintenance = startRecoveryPoolAutoScheduler({
			options: input.recoveryPoolAutoMaintenance,
			// Identity changes only: a new projection, issued logical time or plane.
			activity: () => [projection, logicalTime, activeHandle, redirectedSession],
			busy: () =>
				pendingIssues.length > 0 ||
				heldIssues.length > 0 ||
				drainScheduled ||
				draining ||
				lifetimeTransitionsPending > 0 ||
				redirectPromise !== undefined ||
				migrationBarrier !== undefined ||
				migrationCompletionBarrier !== undefined,
			epoch: () =>
				activeHandle === undefined && redirectedSession === undefined ? undefined : (session.authority()?.epoch ?? 0),
			open: () => !closed && terminalFailure === undefined,
			// An epoch the scheduled lull settled needs no idle lull.
			...(scheduledLulls === undefined ? {} : { settled: (epoch: number): boolean => scheduledLulls.settled(epoch) }),
			maintain: () => session.maintainRecoveryPool(),
			now: () => performance.now(),
			setTimer: (callback, milliseconds) => {
				const handle = setTimeout(callback, milliseconds);
				// Never keep a host process alive for optional maintenance.
				(handle as { unref?(): void }).unref?.();
				return handle;
			},
			clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
		});
	// A reopened creator session whose activation halted on a retirement its next close would resume
	// (the previous process's lull completed it at this epoch's boundary, or died inside it) requests
	// its epoch's held lull: the early-turnover token of that process is gone, so the close would
	// otherwise resume it inline. The lull runs that same original reconciliation first. Any other
	// open requests nothing (one lull per epoch, row 70). Not while the session's own
	// interrupted-close retry is pending: that close goes first.
	if (
		input.receiveOnly !== true &&
		creatorCloseHandle !== undefined &&
		redirectedSession === undefined &&
		creatorCloseHandle.reopenResumeOwed?.() === true &&
		creatorCloseHandle.interruptedClosePending?.() !== true
	)
		scheduleHeldLull();
	creatorArchiveKeeper?.subscribe((status) => {
		if (status.state === "ready" && !closed) creatorCloseHandle?.resumeHeldWork?.();
	});
	// A room whose archive was already full when the last session ended makes room before its first message.
	creatorArchiveKeeper?.trimSoon();
	if (input.receiveOnly !== true && input.creatorFinalitySigner !== undefined) {
		interruptedCloseRetry = startInterruptedCloseRetry({
			pending: () =>
				!closed &&
				terminalFailure === undefined &&
				redirectedSession === undefined &&
				activeHandle !== undefined &&
				creatorCloseHandle?.interruptedClosePending?.() === true,
			retry: async (): Promise<void> => {
				// The same close a manual retry runs (exact durable scope and
				// incarnation), unless it already sealed; then adopt its successor.
				const sealed =
					creatorCloseHandle?.status().lifecycle === "successor-pending-adoption" ? undefined : sealEpochNow();
				const adopted = (sealed ?? Promise.resolve()).then(() => watchStorage(adoptCreatorSuccessor(), true));
				const join = sealed === undefined ? undefined : Object.freeze({ sealed, adopted });
				interruptedCloseRetryJoin = join;
				try {
					await adopted;
				} finally {
					if (interruptedCloseRetryJoin === join) interruptedCloseRetryJoin = undefined;
				}
				// No host call returned this successor: tell the host so it can export and announce it.
				const epoch = session.authority()?.epoch;
				if (epoch === undefined || closed) return;
				const adoption: V3RoomCreatorAdoption = Object.freeze({ epoch, source: "retry" });
				for (const listener of [...adoptionListeners]) {
					try {
						listener(adoption);
					} catch {
						// A listener's failure is its own; the adoption stands.
					}
				}
			},
			setTimer: (callback, milliseconds) => {
				const handle = setTimeout(callback, milliseconds);
				(handle as { unref?(): void }).unref?.();
				return handle;
			},
			clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
		});
		// Reopen or genesis binding may have found this epoch's own interrupted close.
		interruptedCloseRetry.kick();
	}
	return session;
}

async function prepareDurableRoomState<Projection extends V3RoomProjectionAuthority>(
	input: CreateV3RoomSessionInput<Projection>,
	material: V3RoomCreatorInviteMaterial,
	sourceMaterial: V3RoomCreatorInviteMaterial | undefined,
	objectId: StorageObjectId,
	requireFreshTrust = false,
	classifyTerminalVertex?: RoomTerminalVertexClassifier,
	redirectSource?: RedirectSourceRecovery,
	redirectHistoryComplete?: (vertices: readonly V3RoomAcceptedVertex[]) => boolean,
	ownedStores?: Readonly<{
		readonly aheStores: readonly Awaited<ReturnType<V3RoomStorageHost["openAhe"]>>[];
		readonly issuanceStore: Awaited<ReturnType<V3RoomStorageHost["openIssuance"]>>;
		readonly journalStore: Awaited<ReturnType<V3RoomStorageHost["openJournal"]>>;
		readonly sourceJournalStores: readonly Awaited<ReturnType<V3RoomStorageHost["openJournal"]>>[];
	}>,
	settlementPolicy?: V3LocalSettlementPolicy
): Promise<
	Readonly<{
		readonly aheStores: readonly Awaited<ReturnType<V3RoomStorageHost["openAhe"]>>[];
		readonly issuanceStore: Awaited<ReturnType<V3RoomStorageHost["openIssuance"]>>;
		readonly journalStore: Awaited<ReturnType<V3RoomStorageHost["openJournal"]>>;
		readonly sourceJournalStores: readonly Awaited<ReturnType<V3RoomStorageHost["openJournal"]>>[];
		readonly prepared: Extract<Awaited<ReturnType<typeof prepareV3LiveGeneration>>, { readonly ok: true }>;
		readonly recovered: Extract<Awaited<ReturnType<typeof recoverV3LiveReplica>>, { readonly ok: true }>;
		readonly retainedBootstrapHeld: boolean;
		/** This open found no local lineage and signed its deterministic bootstrap (sync before sending). */
		readonly freshLineage: boolean;
	}>
> {
	const exactCanonicalPinnedGenesisBootstrapOperationBytes = encodeCanonical(
		input.application.bootstrapOperation,
		CREATOR_BOOTSTRAP_LIMITS
	);
	decodeCanonical(exactCanonicalPinnedGenesisBootstrapOperationBytes, CREATOR_BOOTSTRAP_LIMITS);
	const aheStore = ownedStores?.aheStores[0] ?? (await input.storageHost.openAhe(`${input.databaseName}--ahe`));
	const aheStores = [aheStore];
	let issuanceStore: Awaited<ReturnType<V3RoomStorageHost["openIssuance"]>> | undefined;
	let journalStore: Awaited<ReturnType<V3RoomStorageHost["openJournal"]>> | undefined;
	const sourceJournalStores: Awaited<ReturnType<V3RoomStorageHost["openJournal"]>>[] = [
		...(ownedStores?.sourceJournalStores ?? []),
	];
	try {
		if (redirectSource !== undefined && sourceMaterial === undefined) {
			throw new TypeError("v3 room redirect source material is unavailable");
		}
		const redirectSourceObjectId =
			redirectSource === undefined
				? undefined
				: parseStorageObjectId(redirectSource.activation.decision.sourceObjectId as string);
		if (redirectSourceObjectId !== undefined && !redirectSourceObjectId.ok) {
			throw new TypeError("v3 room redirect source object is invalid");
		}
		const prepareMaterial = async (
			selected: V3RoomCreatorInviteMaterial,
			store: Awaited<ReturnType<V3RoomStorageHost["openAhe"]>>,
			fresh = false,
			selectedObjectId: StorageObjectId = objectId
		): Promise<Extract<Awaited<ReturnType<typeof prepareV3LiveGeneration>>, { readonly ok: true }>> => {
			const selectedFloor =
				redirectSource !== undefined && selectedObjectId !== objectId
					? redirectSource.roomHeadAuthority
					: selected === sourceMaterial && input.rebaseSourceStorage !== undefined
						? input.rebaseSourceStorage.roomHeadAuthority
						: input.roomHeadAuthority;
			const trustStore = createCurrentAnchorTrustStore({
				objectId: selectedObjectId,
				pinnedGenesisAnchorDigest: selected.pinnedGenesisAnchorDigest,
				store,
			});
			const installed = await trustStore.install({
				detachedGenesisSignature: selected.detachedGenesisSignature,
				exactCanonicalGenesisAnchorPreimageBytes: selected.exactCanonicalGenesisAnchorPreimageBytes,
				exactCanonicalProfileBytes: selected.exactCanonicalProfileBytes,
				exactCanonicalSignerSetBytes: selected.exactCanonicalSignerSetBytes,
				pinnedGenesisAnchorDigest: selected.pinnedGenesisAnchorDigest,
			});
			if (fresh && !installed.ok) {
				throw new TypeError("v3 room migration target is already reserved");
			}
			if (!installed.ok && installed.reason !== "already-installed") {
				throw new TypeError(`v3 room trust installation failed: ${installed.reason}`);
			}
			const openedTrust = installed.ok ? installed : await trustStore.open();
			if (
				!openedTrust.ok ||
				(openedTrust.trust.profileId !== "creator-trusted-v1" &&
					settlementProfileFor(openedTrust.trust.profileId) === "none")
			) {
				throw new TypeError("v3 room verified trust profile is invalid");
			}
			const prepared = await prepareV3LiveGeneration({
				authenticationProfile: "creator-only",
				store,
				objectId: selectedObjectId,
				pinnedGenesisAnchorDigest: selected.pinnedGenesisAnchorDigest,
				exactCanonicalAnchorPreimageBytes: selected.exactCanonicalGenesisAnchorPreimageBytes,
				detachedSignature: selected.detachedGenesisSignature,
				exactCanonicalParametersCarrierBytes: selected.exactCanonicalParametersCarrierBytes,
				catalog:
					selected === sourceMaterial && redirectSource ? redirectSource.sourceCatalog : input.application.catalog,
				...(settlementPolicy === undefined
					? {}
					: {
							settlementPolicy:
								selected === sourceMaterial && redirectSource ? redirectSource.sourcePolicy : settlementPolicy,
						}),
				...(selectedFloor.acquireNativeReadReservation === undefined || selectedFloor.readRetirementImage === undefined
					? {}
					: {
							settlementFloor: selectedFloor as Required<
								Pick<V3RoomHeadAuthority, "acquireNativeReadReservation" | "readRetirementImage">
							>,
						}),
			});
			if (!prepared.ok) throw new TypeError(`v3 room preparation failed: ${prepared.kind}`);
			return prepared;
		};
		let prepared = await prepareMaterial(material, aheStore, requireFreshTrust);
		let sourceAheStore: Awaited<ReturnType<V3RoomStorageHost["openAhe"]>> | undefined;
		let sourcePrepared: Readonly<{ capability: V3TerminalMigrationSource["capability"] }> | undefined;
		let sourceAclBytes = sourceMaterial?.exactCanonicalLatchedAclBytes;
		const prepareCurrentSource = async (): Promise<void> => {
			const current = await redirectSource?.prepareCurrentSource?.();
			if (
				current === undefined ||
				redirectSource?.currentSource === undefined ||
				current.anchorDigest !== redirectSource.currentSource.anchorDigest ||
				current.objectId !== redirectSource.currentSource.objectId ||
				current.blueprintDigest !== redirectSource.currentSource.blueprintDigest ||
				current.signerSetDigest !== redirectSource.currentSource.signerSetDigest ||
				!sameBytes(current.exactCanonicalLatchedAclBytes, redirectSource.currentSource.exactCanonicalLatchedAclBytes)
			)
				throw new TypeError("migration current source authority changed");
			sourcePrepared = current;
			sourceAclBytes = current.exactCanonicalLatchedAclBytes;
		};
		if (redirectSource?.currentSource !== undefined) {
			// The first opening consumed that one-use capability: a recovery derives its own.
			if (ownedStores !== undefined) await prepareCurrentSource();
			else {
				sourcePrepared = redirectSource.currentSource;
				sourceAclBytes = redirectSource.currentSource.exactCanonicalLatchedAclBytes;
			}
		} else if (sourceMaterial !== undefined) {
			sourceAheStore =
				ownedStores?.aheStores[1] ??
				(await input.storageHost.openAhe(
					input.rebaseSourceStorage === undefined
						? `${input.databaseName}--rebase-${sourceMaterial.pinnedGenesisAnchorDigest}--ahe`
						: `${input.rebaseSourceStorage.databaseName}--ahe`
				));
			aheStores.push(sourceAheStore);
			if (input.rebaseSourceStorage !== undefined) {
				const head = await sourceAheStore.readHead(objectId);
				if (!head.ok || head.value.kind !== "present")
					throw new TypeError("v3 room original rebase source AHE is unavailable");
			}
			sourcePrepared = await prepareMaterial(
				sourceMaterial,
				sourceAheStore,
				false,
				redirectSourceObjectId?.ok === true ? redirectSourceObjectId.value : objectId
			);
		}
		const openedIssuanceStore =
			ownedStores?.issuanceStore ?? (await input.storageHost.openIssuance(input.issuanceDatabaseName));
		issuanceStore = openedIssuanceStore;
		const openedJournalStore = ownedStores?.journalStore ?? (await input.storageHost.openJournal(input.databaseName));
		journalStore = openedJournalStore;
		if (input.rebaseSourceStorage !== undefined && sourceJournalStores.length === 0)
			sourceJournalStores.push(await input.storageHost.openJournal(input.rebaseSourceStorage.databaseName));
		const scope = Object.freeze({ author: input.author, objectId: input.objectId });
		if (requireFreshTrust) {
			const lineage = await openedIssuanceStore.readLineage(scope);
			if (lineage.next !== 0 || lineage.exhausted) {
				throw new TypeError("v3 room migration target issuance is not fresh");
			}
		}
		if (typeof openedJournalStore.readiness === "function") {
			const expectedScope = Object.freeze({
				anchorDigest: material.pinnedGenesisAnchorDigest,
				epoch: 0 as const,
				objectId: input.objectId,
			});
			const sameExpectedScope = (value: unknown): boolean =>
				typeof value === "object" &&
				value !== null &&
				Reflect.get(value, "anchorDigest") === expectedScope.anchorDigest &&
				Reflect.get(value, "epoch") === expectedScope.epoch &&
				Reflect.get(value, "objectId") === expectedScope.objectId;
			let readiness;
			try {
				readiness = await openedJournalStore.readiness({ scope: expectedScope });
			} catch {
				throw new TypeError("v3 room journal readiness failed");
			}
			if (!readiness.ok) throw new TypeError("v3 room journal readiness failed");
			if (requireFreshTrust && readiness.ready) {
				throw new TypeError("v3 room migration target journal is not fresh");
			}
			if (!readiness.ready) {
				if (readiness.kind !== "not-installed") {
					throw new TypeError("v3 room journal readiness is invalid");
				}
			} else {
				if (
					!Number.isSafeInteger(readiness.rowCount) ||
					readiness.rowCount < 0 ||
					!sameExpectedScope(readiness.scope) ||
					typeof readiness.snapshot !== "object" ||
					readiness.snapshot === null ||
					!sameExpectedScope(Reflect.get(readiness.snapshot, "scope"))
				) {
					throw new TypeError("v3 room journal readiness is invalid");
				}
			}
		} else {
			if (sourceMaterial !== undefined) {
				throw new TypeError("v3 room journal readiness is unavailable");
			}
		}
		const recoverPrepared = (retainedBootstrapHold = false): ReturnType<typeof recoverV3LiveReplica> =>
			recoverV3LiveReplica({
				...(input.receiveOnly ? { receiveOnly: true as const } : {}),
				capability: prepared.capability,
				...(classifyTerminalVertex === undefined ? {} : { classifyTerminalVertex }),
				...(sourcePrepared === undefined || sourceMaterial === undefined
					? {}
					: {
							displacedSource: Object.freeze({
								...(redirectSource === undefined && input.rebaseSourceStorage !== undefined
									? {
											issuanceScope: scope,
											issuanceStore: openedIssuanceStore,
											liveJournalStore: sourceJournalStores[0],
										}
									: {}),
								...(redirectSource === undefined
									? {}
									: {
											activationVertexDigest: redirectSource.activation.activationVertexDigest,
											issuanceScope: Object.freeze({
												author: input.author,
												objectId: redirectSource.activation.decision.sourceObjectId as string,
											}),
											issuanceStore: redirectSource.issuanceStore,
											liveJournalStore: redirectSource.journalStore,
										}),
								capability: sourcePrepared.capability,
								exactCanonicalLatchedAclBytes: sourceAclBytes as Uint8Array,
							}),
						}),
				exactCanonicalLatchedAclBytes: material.exactCanonicalLatchedAclBytes,
				exactCanonicalPinnedGenesisBootstrapOperationBytes,
				issuanceScope: scope,
				issuanceStore: openedIssuanceStore,
				liveJournalStore: openedJournalStore,
				operationAdmissionPolicy: createRoomOperationAdmissionPolicy(
					input,
					material,
					Object.freeze({
						aclDigest: digest("ts-drp/latched-acl/v3", material.exactCanonicalLatchedAclBytes),
						exactCanonicalLatchedAclBytes: new Uint8Array(material.exactCanonicalLatchedAclBytes),
						anchorDigest: material.pinnedGenesisAnchorDigest,
						epoch: 0 as const,
						objectId: input.objectId,
					})
				),
				...(retainedBootstrapHold ? { retainedBootstrapHold: true as const } : {}),
			});
		let retainedBootstrapHeld = false;
		let freshLineage = false;
		let recovered = await recoverPrepared();
		if (
			redirectSource !== undefined &&
			recovered.ok &&
			redirectHistoryComplete?.(recovered.descriptor.recoveredVertices) !== true
		) {
			prepared = await prepareMaterial(material, aheStore);
			if (redirectSource?.currentSource !== undefined) await prepareCurrentSource();
			if (sourceMaterial !== undefined && sourceAheStore !== undefined) {
				sourcePrepared = await prepareMaterial(
					sourceMaterial,
					sourceAheStore,
					false,
					redirectSourceObjectId?.ok === true ? redirectSourceObjectId.value : objectId
				);
			}
			retainedBootstrapHeld = true;
			recovered = await recoverPrepared(true);
		}
		if (
			!recovered.ok &&
			recovered.kind === "issuance-rejected" &&
			recovered.detail === "v3 recovery issued record chain is empty"
		) {
			prepared = await prepareMaterial(material, aheStore);
			if (redirectSource?.currentSource !== undefined) await prepareCurrentSource();
			if (sourceMaterial !== undefined && sourceAheStore !== undefined) {
				sourcePrepared = await prepareMaterial(
					sourceMaterial,
					sourceAheStore,
					false,
					redirectSourceObjectId?.ok === true ? redirectSourceObjectId.value : objectId
				);
			}
			if (redirectSource !== undefined) {
				retainedBootstrapHeld = true;
				recovered = await recoverPrepared(true);
			} else {
				const admission = prepareBlueprintAdmission({
					canonicalBlueprintPackageBytes: input.application.canonicalBlueprintPackageBytes,
					expectedBlueprintDigest: prepared.descriptor.blueprintDigest,
				});
				const issuer = createAdmissionBoundTransactionalVertexIssuer({
					author: input.author,
					preparedBlueprintAdmission: admission,
					publicKey: Object.freeze({ bytes: new Uint8Array(input.publicKeyBytes), format: "raw" as const }),
					signRegisteredVertexDigest: input.signRegisteredVertexDigest,
					transactIssue: (selectedScope, buildAndSign) =>
						openedIssuanceStore.transactIssue(selectedScope, (sequence) =>
							buildAndSign(sequence, nativeIssuanceSignAdmissionForStore(openedIssuanceStore, selectedScope))
						),
				});
				await issuer.issue({
					anchor: material.pinnedGenesisAnchorDigest,
					dependencies: [material.pinnedGenesisAnchorDigest],
					epoch: 0,
					logicalTime: 1,
					objectId: input.objectId,
					operation: input.application.bootstrapOperation,
				});
				freshLineage = true;
				recovered = await recoverPrepared();
			}
		}
		if (!recovered.ok) throw new TypeError(`v3 room recovery failed: ${recovered.kind}`);
		return Object.freeze({
			aheStores: Object.freeze([...aheStores]),
			issuanceStore: openedIssuanceStore,
			journalStore: openedJournalStore,
			sourceJournalStores: Object.freeze([...sourceJournalStores]),
			prepared,
			recovered,
			retainedBootstrapHeld,
			freshLineage,
		});
	} catch (error) {
		if (ownedStores !== undefined) throw error;
		const closers: Promise<void>[] = aheStores.map((store) => store.close());
		if (issuanceStore !== undefined) closers.push(issuanceStore.close());
		if (journalStore !== undefined) closers.push(journalStore.close());
		closers.push(...sourceJournalStores.map((store) => store.close()));
		await Promise.allSettled(closers);
		throw error;
	}
}

function compareAcceptedVertices(left: V3RoomAcceptedVertex, right: V3RoomAcceptedVertex): number {
	return (
		left.epoch - right.epoch ||
		left.logicalTime - right.logicalTime ||
		compareText(left.author, right.author) ||
		left.authorSequence - right.authorSequence ||
		compareText(hex(left.digest), hex(right.digest))
	);
}

function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

export {
	storageFullReason,
	type V3RoomHistoryStorageStatus,
	type V3RoomStorageFullReason,
} from "./internal/creator-archive-keeper.js";
export {
	applyArchiveOverlayMutation,
	archiveManifestToColdJoinPin,
	createArchiveStorageSegmentProvider,
	createCompositeArchiveSegmentTransport,
	createHttpArchiveMirrorTransport,
	createVerifiedArchiveContentPager,
	createVerifiedArchivePager,
	createVerifiedArchivePageSource,
	fetchVerifiedArchiveContentPage,
	fetchVerifiedArchivePage,
	resolveArchivedPageWithOverlay,
	verifyColdJoinPin,
};
export type {
	ArchiveContentRecord,
	ArchiveLimits,
	ArchiveManifest,
	ArchiveOverlayEntry,
	ArchiveOverlayMutation,
	ArchivePageReadMode,
	ArchiveRecord,
	ArchiveSchemaVersion,
	ArchiveSegmentFetchRequest,
	ArchiveSegmentFetchResult,
	ArchiveSegmentTransport,
	ArchiveSegmentWireHandler,
	ColdJoinArchivePin,
	ColdJoinPinErrorCode,
	ColdJoinPinFloor,
	ColdJoinPinResult,
	CompositeArchiveSegmentTransport,
	CompositeArchiveTransportTelemetry,
	ResolvedArchivedItem,
	UntrustedArchivePageFetchResult,
	UntrustedArchivePageResponse,
	UntrustedArchivePageSource,
	VerifiedArchiveContentPage,
	VerifiedArchiveContentPager,
	VerifiedArchiveContentPageResult,
	VerifiedArchiveContentPagerOptions,
	VerifiedArchiveContentPageViewResult,
	VerifiedArchivePage,
	VerifiedArchivePageErrorCode,
	VerifiedArchivePageResult,
	VerifiedArchivePager,
	VerifiedArchivePagerOptions,
	VerifiedArchivePagerStats,
	VerifiedArchivePageViewResult,
};
export {
	createMultiSignerCloseCoordinator,
	createTopicMultiSignerTransportBridge,
	isMultiSignerProfile,
	type CertifiedEpochTransition,
	type CreateMultiSignerCloseCoordinatorInput,
	type MultiSignerByteTopicPort,
	type MultiSignerCloseCoordinatorHandle,
	type MultiSignerCloseCoordinatorStatus,
	type MultiSignerEquivocationEvidence,
	type MultiSignerProfileId,
	type MultiSignerRejectionRecord,
	type MultiSignerRoomTransport,
	type MultiSignerSealResult,
	type MultiSignerVertexEnvelope,
	type MultiSignerWireMessage,
} from "./internal/multisigner-room-close.js";
