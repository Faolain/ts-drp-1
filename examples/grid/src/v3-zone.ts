import { openTrustedBlueprintCatalogBytes } from "@ts-drp/blueprint-catalog/bytes";
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { CanonicalResourceFootprint } from "@ts-drp/canonical/resource";
import { decodeEntityDeltaBatch, encodeEntityDeltaBatch, type EphemeralChannel } from "@ts-drp/ephemeral";
import {
	createV3RoomCreatorInviteMaterial,
	createV3RoomRolloverPolicy,
	createV3RoomSession,
	emptyHostMigrationState,
	type HostMigrationState,
	openV3RoomHostMigration,
	openV3RoomMigrationSourceDelivery,
	openV3RoomSuccessorDelivery,
	prepareV3RoomPlayerDatabase,
	type V3RoomAcceptedOperation,
	type V3RoomCreatorInviteMaterial,
	type V3RoomHeadAuthority,
	type V3RoomHostMigrationController,
	type V3RoomMigrationActivationReceipt,
	type V3RoomMigrationProjection,
	type V3RoomMigrationRehearsalReceipt,
	type V3RoomOwnPendingMove,
	type V3RoomProjectionFoldInput,
	type V3RoomProjectionInput,
	type V3RoomRolloverHooks,
	type V3RoomRolloverPolicy,
	type V3RoomSession,
	type V3RoomSuccessorDelivery,
} from "@ts-drp/example-v3-room";
import type { DRPNode } from "@ts-drp/node";
import {
	createOutcomeCommitAdmissionOperation,
	createOutcomeCommitAdmissionPolicy,
	createOutcomeCommitOperation,
	createRefereeOutcomeCommitAdmissionOperation,
	type OutcomeApproval,
	type OutcomeCommitAdmissionOperation,
	type PreparedOutcomeIntent,
	prepareOutcomeIntent,
	verifyOutcomeCommitAdmissionOperation,
	verifyOutcomeCommitOperation,
} from "@ts-drp/outcome-commit";

import { fabricAgeOfInformation, fabricPercentile } from "./age-of-information.js";
import { GRID_GENESIS_PROFILE } from "./profile.js";
import { GRID_ROLLOVER_BUDGET } from "./rollover.js";
import catalogMaterial from "./zone-catalog-material.json" with { type: "json" };
import predecessorCatalogMaterial from "./zone-catalog-predecessor-material.json" with { type: "json" };
import spatialMaterial from "./zone-spatial-catalog.json" with { type: "json" };
import {
	createZoneStateKernel,
	emptyZoneState,
	emptyZoneStateV3,
	encodeZoneStateV3Canonical,
	materializeZoneBlocks,
	zoneBinaryOutcomes,
	type ZonePlacementGrowthMaterial,
	type ZonePlacementGrowthProjection,
	type ZoneState,
	type ZoneStateKernel,
	zoneStateV2ToV3,
	type ZoneStateV3,
} from "./zone-state.js";
/**
 * Grid's bounded board. A cell placement (placeCell) keys its block by its cell, so it overwrites
 * whatever block the cell holds: a zone placing by cell holds at most one block per cell however long it
 * plays, and its blocks are bounded by width x height x the widest cell. (placeBlock keeps its
 * caller-chosen ids, so its blocks grow with unique ids; the room's application state limit refuses,
 * typed, a move past it.)
 */
export const GRID_ZONE_BOARD = Object.freeze({ width: 32, height: 32, maxKindLength: 16 });
/**
 * The application state limit Grid creates its rooms with (the room's signed parameters): a full board of
 * the widest cells, a full roster and the kept trades, each of the largest size, are 88,123 canonical bytes;
 * 98,304 leaves ~10 KB for id-keyed placements, and is within the library ceiling (131,072).
 */
export const GRID_ZONE_STATE_LIMIT_BYTES = 98_304;
/**
 * The trades a zone keeps: its latest ones (TRADES_KEPT in the zone's blueprint). They fit beside a full board
 * of the widest cells and a full roster also when every one is of the largest admitted size.
 */
export const GRID_ZONE_TRADES_KEPT = 16;
/** The largest trade proof a zone admits: a trade whose identity and two asset names have 128 characters each. */
export const GRID_ZONE_TRADE_PROOF_LIMIT_BYTES = 1_403;
/** The parameters Grid signs into every new room's genesis. */
export const GRID_ZONE_ROOM_PARAMETERS = Object.freeze({
	authorShareMultiplier: 4,
	maxEpochVertices: 8192,
	maxEpochBytes: 8_388_608,
	maxDependencies: 16,
	snapshotChunkBytes: 131_072,
	maxSnapshotBytes: 268_435_456,
	maxPendingEntries: 4096,
	maxPendingBytes: 16_777_216,
	maxApplicationStateBytes: GRID_ZONE_STATE_LIMIT_BYTES,
});
const PARAMETERS = GRID_ZONE_ROOM_PARAMETERS;

/** A cell placement: the cell and the kind of block it now holds. */
export interface ZoneCell {
	readonly kind: string;
	readonly x: number;
	readonly y: number;
}

/**
 * The placement operation of a cell: a placeBlock whose block id is the cell's, so the reducer's
 * replace-by-id overwrites the block the cell holds (in the room's linearized order, last placement wins).
 * @param input - The cell (on the board) and the kind (1 to 16 printable ASCII characters).
 * @returns The frozen placeBlock operation.
 */
export function zoneCellPlacement(
	input: ZoneCell
): Readonly<{ action: "placeBlock"; id: string; kind: string; x: number; y: number }> {
	const { kind, x, y } = input ?? ({} as ZoneCell);
	if (
		!Number.isSafeInteger(x) ||
		x < 0 ||
		x >= GRID_ZONE_BOARD.width ||
		!Number.isSafeInteger(y) ||
		y < 0 ||
		y >= GRID_ZONE_BOARD.height ||
		typeof kind !== "string" ||
		kind.length === 0 ||
		kind.length > GRID_ZONE_BOARD.maxKindLength ||
		!/^[\x21-\x7e]+$/u.test(kind)
	)
		throw new TypeError("v3 zone cell placement is outside the board or its kind is invalid");
	return Object.freeze({ action: "placeBlock", id: `cell:${x}:${y}`, kind, x, y });
}
const FABRIC_CAMPAIGN_INTERVAL_MS = 33;
const FABRIC_CAMPAIGN_SAMPLE_COUNT = 600;
const FABRIC_RELIABLE_OBSERVATION_TAIL_MS = 15_000;
/** Players a creator can invite; the zone's roster, the creator and these, never changes afterwards. */
export const ZONE_INVITED_MEMBER_LIMIT = 8;
/** `@ts-drp/ephemeral` `wireVersion: 4` compact channel config for Grid movement, AOI projection, and fabric frames. */
export const ZONE_EPHEMERAL_OPTIONS = Object.freeze({
	wireVersion: 4 as const,
	maxMessageBytes: 65_536,
	maxSequencedKeys: 9,
	// Every other player in a full zone. The channel ignores the moves of any sender beyond this number.
	maxSequencedSenders: ZONE_INVITED_MEMBER_LIMIT,
});
/**
 * A position is one unacknowledged packet, and it has no recipient until the room's roster has arrived.
 * So the player's current position is sent again: soon after a move, then more rarely, down to a steady
 * rate that shows a still player to anyone who joins later.
 */
const POSITION_REPEAT_FIRST_MS = 250;
const POSITION_REPEAT_STEADY_MS = 2_000;
const ZONE_INVITE_KEYS = ["kind", "roomInvite", "version", "zoneId"] as const;

export interface ZoneBlock {
	readonly id: string;
	readonly kind: string;
	readonly x: number;
	readonly y: number;
}

/**
 * Presentation-only positions from the already admitted ephemeral channel.
 * This carries no room, signing, migration or cross-epoch authority.
 */
export interface ZoneTransientSnapshot {
	readonly ready: boolean;
	readonly zoneId: string;
	readonly transientPositions: ZoneSnapshot["transientPositions"];
}

export interface V3ZoneRoomHeadOpenContext {
	readonly author: string;
	readonly creatorInvite: string | V3RoomCreatorInviteMaterial;
	readonly objectId: string;
	readonly operation: "create" | "join";
}

export type V3ZoneRoomHeadAuthorityForOpen = (
	context: Readonly<V3ZoneRoomHeadOpenContext>
) => V3RoomHeadAuthority | Promise<V3RoomHeadAuthority>;

export type V3ZoneSettlementSourceApproval = NonNullable<
	Parameters<typeof createV3RoomSession<ZoneProjection>>[0]["approveSettlementSourceSelection"]
>;

/**
 * The application host's delivery of each adopted successor offer to the zone's other members,
 * who install it with `installCreatorSuccessor`. Without it the creator still rolls over.
 */
export type V3ZoneSuccessorPublisher = NonNullable<V3RoomRolloverHooks["publishSuccessor"]>;

type EntityDelta = ReturnType<typeof decodeEntityDeltaBatch>[number];

interface FabricRunInput {
	readonly intervalMs: number;
	readonly payloadFormat: "e3-03-ascii-v1";
	readonly payloadBytes: number;
	readonly reliableSentinelBytes: number;
	readonly sampleCount: number;
	readonly trialId: string;
}

interface FabricObservation {
	readonly byteLength: number;
	readonly lane: "raw" | "reliable";
	readonly receivedAtMs: number;
	readonly sentAtMs: number;
	readonly sequence: number;
	readonly sentinel: boolean;
}

interface FabricTrialState {
	attemptedRaw: number;
	attemptedReliable: number;
	deadlineAtMs: number | undefined;
	deadlineEmissionScheduled: boolean;
	readonly durableBaseline: number;
	intervalMs: number;
	readonly observations: FabricObservation[];
	sampleCount: number;
	readonly trialId: string;
}

export interface FabricTrialView {
	readonly durableDelta: number;
	readonly fallbackCount: 0;
	readonly maxGap: number;
	readonly rawAoIP50Ms: number;
	readonly rawAoIP95Ms: number;
	readonly rawDelivered: number;
	readonly reliableAoIP50Ms: number;
	readonly reliableAoIP95Ms: number;
	readonly reliableDelivered: number;
	readonly sampleCount: number;
	readonly trialId: string;
}

export interface ZoneFabricWorkbench {
	reset(trialId: string): Promise<void>;
	runTrial(input: FabricRunInput): Promise<void>;
	snapshot(trialId: string): Readonly<{
		readonly attempted: Readonly<{ readonly raw: number; readonly reliable: number }>;
		readonly observations: readonly Readonly<FabricObservation>[];
		readonly transport: Readonly<{
			readonly fallbackCount: 0;
			readonly raw: readonly Readonly<{
				readonly connectionId: string;
				readonly generation: number;
				readonly iceRestarts: 0;
				readonly maxRetransmits: 0;
				readonly ordered: false;
				readonly peerId: string;
				readonly remoteAddr: string;
				readonly readyState: "open";
			}>[];
		}>;
		readonly trialId: string;
	}>;
}

export interface ZoneSnapshot {
	readonly acceptedOperationDigest: string;
	readonly aclMembers: readonly Readonly<{ readonly author: string; readonly groups: readonly string[] }>[];
	readonly aclVersion: 1 | 2 | 3;
	readonly aoiBandwidth: Readonly<
		Record<
			string,
			Readonly<{
				readonly durableDelta: number;
				readonly elapsedMs: number;
				readonly inputEntityCount: number;
				readonly projectionBitsPerSecond: number;
				readonly projectionPayloadBytesSent: number;
				readonly publicationCount: number;
				readonly selectedEntityCount: number;
			}>
		>
	>;
	readonly aoiPopulations: Readonly<Record<string, readonly EntityDelta[]>>;
	readonly aoiProjection: Readonly<
		Record<
			string,
			Readonly<{
				readonly baseKeyframeId: number | null;
				readonly baseKeyframeSequence: number | null;
				readonly generation: number | null;
				readonly lastSequence: number | null;
				readonly waitingForKeyframe: boolean;
			}>
		>
	>;
	/** What the player sees: the confirmed blocks plus this player's own placements still on their way in. */
	readonly blocks: readonly ZoneBlock[];
	/** Ids of the blocks in `blocks` placed by this player and not confirmed by the room at the moment. */
	readonly pendingBlockIds: readonly string[];
	readonly durableVertexCount: number;
	readonly enrollment: string;
	readonly fabricTrials: readonly FabricTrialView[];
	readonly hostMigration: HostMigrationState;
	readonly invite: string;
	readonly localAuthor: string;
	readonly localPeerId: string;
	readonly localRoles: readonly string[];
	/** The trades the zone still keeps (its latest GRID_ZONE_TRADES_KEPT), not every trade ever made. */
	readonly outcomeCount: number;
	readonly outcomeContext: OutcomeContext | null;
	readonly ready: boolean;
	readonly rawTransport: Readonly<{
		readonly authenticatedConnectionLosses: number;
		readonly backpressuredDrops: number;
		readonly fallbackCount: 0;
		readonly handshakeFailures: number;
		readonly lastLinkDrop: string;
		readonly linkDrops: number;
		readonly links: readonly Readonly<{
			readonly label: string;
			readonly maxRetransmits: number;
			readonly ordered: boolean;
			readonly peerId: string;
		}>[];
		readonly overLimit: number;
		readonly received: number;
		readonly routedBytesReceived: number;
		readonly routedBytesSent: number;
		readonly sent: number;
	}>;
	readonly transientPositions: Readonly<Record<string, Readonly<{ readonly x: number; readonly y: number }>>>;
	readonly tradeIntent: TradeIntentView;
	readonly transportPeerAuthors: readonly Readonly<{ readonly author: string; readonly peerId: string }>[];
	readonly zoneId: string;
}

interface OutcomeContext {
	readonly aclDigest: string;
	readonly anchorDigest: string;
	readonly epoch: number;
	readonly objectId: string;
}

interface TradeIntentView extends OutcomeContext {
	readonly approvalCount: number;
	readonly clientOperationId: string;
	readonly counterparties: readonly string[];
	readonly intentDigest: string;
	readonly outcomeKind: string;
	/**
	 * `expired`: accepted here, but the creator closed the epoch without it; the trade was not made.
	 * `unlisted`: accepted here in an epoch now closed, and the zone keeps only newer trades: it may have been made.
	 */
	readonly status: "absent" | "accepted" | "approved" | "expired" | "pending" | "ready" | "recovered" | "unlisted";
}

export interface PreparedTradeIntent {
	readonly clientOperationId: string;
	readonly exactCanonicalIntentHex: string;
	readonly exactCanonicalPayloadHex: string;
	readonly intentDigest: string;
	readonly registeredDigestHex: string;
}

export interface TradeApproval {
	readonly signatureHex: string;
	readonly signer: string;
}

export interface ZoneProjection {
	readonly creatorAuthor: string;
	readonly creatorPeerId: string;
	readonly acceptedDigests: readonly string[];
	readonly blocks: readonly ZoneBlock[];
	/** The latest trades, oldest first: all that the zone's state keeps of them. */
	readonly outcomes: readonly OutcomeCommitAdmissionOperation[];
	/** Every trade accepted in the current epoch, by its client operation id, whether the state still keeps it or not. */
	readonly trades: ReadonlyMap<string, TradeIntentView>;
	readonly roster: readonly Readonly<Enrollment & { readonly order: number }>[];
	readonly transportPeerAuthors: readonly Readonly<{ readonly author: string; readonly peerId: string }>[];
	readonly writerAuthors: readonly string[];
}

interface Enrollment {
	readonly author: string;
	readonly peerId: string;
}

interface AoiProjectionSenderState {
	readonly authorityGeneration: number;
	readonly durableBaseline: number;
	durableDelta: number;
	inputEntityCount: number;
	lastPublishedAtMs: number;
	readonly maxEnvelopeBytes: number;
	nextSequence: number;
	projectionPayloadBytesSent: number;
	publicationCount: number;
	selectedEntityCount: number;
	startedAtMs: number | undefined;
	readonly sender: AoiProjectionSender;
}

interface AoiProjectionReceiverState {
	readonly authorityGeneration: number;
	expiryTimer: ReturnType<typeof setTimeout> | undefined;
	readonly receiver: AoiProjectionReceiver;
}

interface AoiProjectionSender {
	encode(
		input: Readonly<{ readonly entities: readonly EntityDelta[]; readonly sequence: number }>
	): readonly Uint8Array[];
}

interface AoiProjectionReceiver {
	expire(nowMs: number): void;
	ingest(
		input: Readonly<{ readonly authorityGeneration: number; readonly bytes: Uint8Array; readonly receivedAtMs: number }>
	): boolean;
	nextExpiryAtMs(): number | null;
	snapshot(): Readonly<{
		readonly baseKeyframeId: number | null;
		readonly baseKeyframeSequence: number | null;
		readonly entities: readonly EntityDelta[];
		readonly generation: number | null;
		readonly lastSequence: number | null;
		readonly waitingForKeyframe: boolean;
	}>;
}

function projectionView(
	snapshot: ReturnType<AoiProjectionReceiver["snapshot"]>
): ZoneSnapshot["aoiProjection"][string] {
	return Object.freeze({
		baseKeyframeId: snapshot.baseKeyframeId,
		baseKeyframeSequence: snapshot.baseKeyframeSequence,
		generation: snapshot.generation,
		lastSequence: snapshot.lastSequence,
		waitingForKeyframe: snapshot.waitingForKeyframe,
	});
}

interface ZoneInvite {
	readonly roomInvite: string;
	readonly zoneId: string;
}

export interface V3ZoneApi {
	sealEpoch(): ReturnType<V3RoomSession<ZoneProjection>["sealEpoch"]>;
	exportCreatorSuccessor(): ReturnType<V3RoomSession<ZoneProjection>["exportCreatorSuccessor"]>;
	adoptCreatorSuccessor(): ReturnType<V3RoomSession<ZoneProjection>["adoptCreatorSuccessor"]>;
	installCreatorSuccessor(
		input: Parameters<V3RoomSession<ZoneProjection>["installCreatorSuccessor"]>[0]
	): ReturnType<V3RoomSession<ZoneProjection>["installCreatorSuccessor"]>;
	activateMigration(receipt: V3RoomMigrationRehearsalReceipt): Promise<V3RoomMigrationActivationReceipt>;
	approveTradeIntent(
		input: Readonly<{ readonly exactCanonicalIntentHex: string; readonly exactCanonicalPayloadHex: string }>
	): Promise<TradeApproval>;
	approveTradeIntentAsReferee(
		input: Readonly<{ readonly exactCanonicalIntentHex: string; readonly exactCanonicalPayloadHex: string }>
	): Promise<TradeApproval>;
	close(): Promise<void>;
	create(memberEnrollments: string | readonly string[]): Promise<void>;
	readonly fabric: ZoneFabricWorkbench;
	join(invite: string): Promise<void>;
	move(dx: number, dy: number): void;
	placeBlock(input: ZoneBlock): Promise<void>;
	/** Places a block of `kind` on a cell of the board, overwriting the block the cell holds. */
	placeCell(input: ZoneCell): Promise<void>;
	prepareTradeIntent(
		input: Readonly<{
			readonly clientOperationId: string;
			readonly counterpartyAuthor: string;
			readonly offeredAsset: string;
			readonly requestedAsset: string;
		}>
	): Promise<PreparedTradeIntent>;
	publishAoiPopulation(
		input: Readonly<{
			readonly entities: readonly EntityDelta[];
			readonly observerPeerId: string;
			readonly observerX: number;
			readonly observerY: number;
			readonly radius: number;
		}>
	): Promise<boolean>;
	rehearseMigration(): Promise<V3RoomMigrationRehearsalReceipt>;
	finalizeTradeIntent(
		input: Readonly<{
			readonly approvals: readonly TradeApproval[];
			readonly exactCanonicalIntentHex: string;
			readonly exactCanonicalPayloadHex: string;
		}>
	): Promise<Readonly<{ readonly action: "commit-outcome-v1"; readonly clientOperationId: string }>>;
	commitTradeIntent(
		input: Readonly<{
			readonly approvals: readonly TradeApproval[];
			readonly exactCanonicalIntentHex: string;
			readonly exactCanonicalPayloadHex: string;
		}>
	): Promise<Readonly<{ readonly kind: "accepted" | "duplicate" }>>;
	hostMigrationBackup(targetPeerId?: string): Promise<HostMigrationState>;
	hostMigrationQuorum2of3(targetPeerIds?: readonly string[]): Promise<HostMigrationState>;
	hostMigrationBft3of4(targetPeerIds?: readonly string[]): Promise<HostMigrationState>;
	hostMigrationHandoff(targetPeerId?: string): Promise<HostMigrationState>;
	hostMigrationSeal(): Promise<HostMigrationState>;
	setRefereeRole(input: Readonly<{ readonly author: string; readonly enabled: boolean }>): Promise<void>;
	snapshot(): ZoneSnapshot;
}

/**
 * Create the grid-specific durable projection over the shared v3 room.
 * @param node Authenticated node that owns the room transport and signer.
 * @param onProjection Observer for deterministic durable and transient projections.
 * @param roomHeadAuthorityForOpen Host-owned authority acquisition; initialization belongs to the host.
 * @param approveSettlementSourceSelection - Host approval hook for the settlement source.
 * @param onTransient Optional UI-only position observer; full public snapshots remain fresh.
 * @param publishSuccessor Test override of the creator's successor announcement. By default the
 * zone's successor delivery (examples/v3-room) announces each adopted offer to the zone's members
 * over this node and answers their requests; with this hook, the hook receives the offers instead.
 * @returns The bounded zone application API.
 */
export function createV3ZoneApi(
	node: DRPNode,
	onProjection: (snapshot: ZoneSnapshot) => void,
	roomHeadAuthorityForOpen: V3ZoneRoomHeadAuthorityForOpen,
	approveSettlementSourceSelection?: V3ZoneSettlementSourceApproval,
	onTransient?: (snapshot: ZoneTransientSnapshot) => void,
	publishSuccessor?: V3ZoneSuccessorPublisher
): V3ZoneApi {
	if (typeof roomHeadAuthorityForOpen !== "function") {
		throw new TypeError("v3 zone room-head authority factory is required");
	}
	if (approveSettlementSourceSelection !== undefined && typeof approveSettlementSourceSelection !== "function")
		throw new TypeError("v3 zone settlement approval policy is invalid");
	if (onTransient !== undefined && typeof onTransient !== "function")
		throw new TypeError("v3 zone transient presentation observer is invalid");
	if (publishSuccessor !== undefined && typeof publishSuccessor !== "function")
		throw new TypeError("v3 zone successor publisher is invalid");
	const localAuthor = node.keychain.localAuthorId;
	const localPeerId = node.networkNode.peerId;
	const enrollment = encodeEnrollment({ author: localAuthor, peerId: localPeerId });
	const projectionModule = import("@ts-drp/ephemeral");
	const aoiPopulations = new Map<string, readonly EntityDelta[]>();
	const aoiReceivers = new Map<string, AoiProjectionReceiverState>();
	const aoiSenders = new Map<string, AoiProjectionSenderState>();
	const fabricTrials = new Map<string, FabricTrialState>();
	const transientPositions = new Map<string, Readonly<{ x: number; y: number }>>();
	let room: Awaited<ReturnType<typeof createV3RoomSession<ZoneProjection>>> | undefined;
	// The creator's rollover policy (examples/grid/src/rollover.ts); a member's only offers a refused
	// block placement again once its room installed the next epoch.
	let rollover: V3RoomRolloverPolicy | undefined;
	// The zone's successor delivery: the creator announces offers, members install them.
	let delivery: V3RoomSuccessorDelivery | undefined;
	let hostMigration: V3RoomHostMigrationController | undefined;
	// Referee changes run one at a time, in the order asked: each reads the roles the one before it latched.
	let refereeChange: Promise<void> = Promise.resolve();
	let ephemeral: EphemeralChannel | undefined;
	let projection = emptyProjection(localAuthor, localPeerId);
	// What the player sees (the room's onViewProjection): the confirmed blocks plus this player's own placements
	// still on their way into the room, named by pendingBlockIds. Everything else reads the confirmed projection.
	let viewBlocks = projection.blocks;
	let pendingBlockIds: readonly string[] = Object.freeze([]);
	const installView = (value: ZoneProjection, pending: readonly V3RoomOwnPendingMove[] = []): void => {
		viewBlocks = value.blocks;
		pendingBlockIds = Object.freeze(
			pending.flatMap(({ operation: { action, id } }) =>
				action === "placeBlock" && typeof id === "string" ? [id] : []
			)
		);
	};
	// Accepted-history identity belongs to the durable projection, not to an
	// input event or a frame. No parsed authority or native observation is cached.
	let acceptedOperationDigest = digest(
		"ts-drp/d9346-zone-accepted-operations/v1",
		encodeCanonical(projection.acceptedDigests)
	);
	const installProjection = (value: ZoneProjection): void => {
		projection = value;
		acceptedOperationDigest = digest(
			"ts-drp/d9346-zone-accepted-operations/v1",
			encodeCanonical(value.acceptedDigests)
		);
	};
	let migrationCreatorAuthor = "";
	let migrationMembers: readonly Readonly<Enrollment & { readonly order: number }>[] = Object.freeze([]);
	let invite = "";
	let zoneId = "";
	let localX = 0;
	let localY = 0;
	let localMovementSequence = 0;
	let positionRepeatTimer: ReturnType<typeof setTimeout> | undefined;
	let tradeIntent: TradeIntentView | undefined;
	let recoveredTradeIntent = false;
	let closeRequested = false;
	let closing: Promise<void> | undefined;
	let opening: Promise<void> | undefined;
	const retainedSourceBridges = new Set<Awaited<ReturnType<typeof createV3RoomSession<ZoneProjection>>>>();
	// The creator's deliveries of the zones it moved on from, one for each move after a rollover. Kept until the
	// zone closes: a member or reader still behind learns of the move only here, and none reports that it did.
	const sourceDeliveries = new Set<V3RoomSuccessorDelivery>();
	const closeSourceDeliveries = (): void => {
		for (const served of sourceDeliveries) served.close();
		sourceDeliveries.clear();
	};
	const clearAoiProjection = (): void => {
		for (const state of aoiReceivers.values()) clearTimeout(state.expiryTimer);
		aoiPopulations.clear();
		aoiReceivers.clear();
		aoiSenders.clear();
	};
	const publishLocalPosition = (): void => {
		void ephemeral?.publish({
			class: "unreliable-sequenced",
			key: localPeerId,
			payload: encodeEntityDeltaBatch([{ entityId: 0, sequence: localMovementSequence, x: localX, y: localY }]),
		});
	};
	const repeatLocalPosition = (delayMs = POSITION_REPEAT_FIRST_MS): void => {
		clearTimeout(positionRepeatTimer);
		positionRepeatTimer = setTimeout(() => {
			publishLocalPosition();
			repeatLocalPosition(Math.min(delayMs * 2, POSITION_REPEAT_STEADY_MS));
		}, delayMs);
	};
	const resetZoneState = (): void => {
		clearTimeout(positionRepeatTimer);
		const empty = emptyProjection(localAuthor, localPeerId);
		installProjection(empty);
		installView(empty);
		migrationCreatorAuthor = "";
		migrationMembers = Object.freeze([]);
		refereeChange = Promise.resolve();
		clearAoiProjection();
		transientPositions.clear();
		invite = "";
		zoneId = "";
		localX = 0;
		localY = 0;
		localMovementSequence = 0;
		tradeIntent = undefined;
		recoveredTradeIntent = false;
		fabricTrials.clear();
	};
	const latchedAclViewFor = (
		selected: V3RoomSession<ZoneProjection> | undefined
	): Readonly<{
		readonly aclMembers: ZoneSnapshot["aclMembers"];
		readonly aclVersion: 1 | 2 | 3;
		readonly exactCanonicalLatchedAclBytes: Uint8Array | undefined;
		readonly localRoles: readonly string[];
	}> => {
		if (selected === undefined) {
			return Object.freeze({
				aclMembers: Object.freeze([]),
				aclVersion: GRID_GENESIS_PROFILE.latchedAclVersion,
				exactCanonicalLatchedAclBytes: undefined,
				localRoles: Object.freeze([]),
			});
		}
		let preview: Readonly<Record<string, unknown>>;
		try {
			preview = selected.previewLatchedAcl();
		} catch {
			return Object.freeze({
				aclMembers: Object.freeze([]),
				aclVersion: GRID_GENESIS_PROFILE.latchedAclVersion,
				exactCanonicalLatchedAclBytes: undefined,
				localRoles: Object.freeze([]),
			});
		}
		const acl = Reflect.get(preview, "current");
		if (acl === null || typeof acl !== "object" || Array.isArray(acl)) {
			throw new TypeError("v3 zone outcome ACL context is invalid");
		}
		const rawVersion = Reflect.get(acl, "version");
		const aclVersion: 1 | 2 | 3 =
			rawVersion === 1 || rawVersion === 2 || rawVersion === 3 ? rawVersion : GRID_GENESIS_PROFILE.latchedAclVersion;
		const rawMembers = Reflect.get(acl, "members");
		const aclMembers: ZoneSnapshot["aclMembers"] = Array.isArray(rawMembers)
			? Object.freeze(
					rawMembers
						.filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object")
						.map((entry) => {
							const author = Reflect.get(entry, "author");
							const groups = Reflect.get(entry, "groups");
							return Object.freeze({
								author: typeof author === "string" ? author : "",
								groups: Array.isArray(groups)
									? Object.freeze(groups.filter((group): group is string => typeof group === "string"))
									: Object.freeze([]),
							});
						})
				)
			: Object.freeze([]);
		const localRoles = aclMembers.find((member) => member.author === localAuthor)?.groups ?? Object.freeze([]);
		const exactCanonicalLatchedAclBytes =
			rawVersion === 1 || rawVersion === 2 || rawVersion === 3 ? encodeCanonical(acl) : undefined;
		return Object.freeze({ aclMembers, aclVersion, exactCanonicalLatchedAclBytes, localRoles });
	};
	const outcomeContextFor = (selected: V3RoomSession<ZoneProjection>): OutcomeContext => {
		const preview = selected.previewLatchedAcl();
		const acl = Reflect.get(preview, "current");
		if (acl === null || typeof acl !== "object" || Array.isArray(acl)) {
			throw new TypeError("v3 zone outcome ACL context is invalid");
		}
		const epoch = Reflect.get(acl, "epoch");
		if (!Number.isSafeInteger(epoch) || (epoch as number) < 0) {
			throw new TypeError("v3 zone outcome context is invalid");
		}
		const authority = typeof selected.authority === "function" ? selected.authority() : null;
		return Object.freeze({
			aclDigest: digest("ts-drp/latched-acl/v3", encodeCanonical(acl)),
			anchorDigest: authority?.anchorDigest ?? selected.roomId,
			epoch: epoch as number,
			objectId: authority?.objectId ?? selected.objectId,
		});
	};
	const requireCurrentPrepared = (
		exactCanonicalIntentHex: string,
		exactCanonicalPayloadHex: string
	): Readonly<{ readonly context: OutcomeContext; readonly prepared: PreparedOutcomeIntent }> => {
		const selected = room;
		if (selected === undefined) throw new TypeError("v3 zone is not open");
		const context = outcomeContextFor(selected);
		const prepared = openPreparedTradeIntent(exactCanonicalIntentHex, exactCanonicalPayloadHex);
		if (
			prepared.intent.aclDigest !== context.aclDigest ||
			prepared.intent.anchorDigest !== context.anchorDigest ||
			prepared.intent.epoch !== context.epoch ||
			prepared.intent.objectId !== context.objectId
		) {
			throw new TypeError("v3 zone trade intent context differs");
		}
		return Object.freeze({ context, prepared });
	};

	// Opening ends by setting the invite: a zone without one is not ready to be shared.
	const isReady = (): boolean => room !== undefined && invite !== "";
	const snapshot = (): ZoneSnapshot => {
		const aoiEntries = [...aoiPopulations.entries()].sort(([left], [right]) => compareText(left, right));
		const aoiBandwidthEntries = [...aoiSenders.entries()]
			.filter(([, state]) => state.publicationCount > 0)
			.map(([peerId, state]) => {
				const elapsedMs = Math.max(0, state.lastPublishedAtMs - (state.startedAtMs ?? state.lastPublishedAtMs));
				return [
					peerId,
					Object.freeze({
						durableDelta: state.durableDelta,
						elapsedMs,
						inputEntityCount: state.inputEntityCount,
						projectionBitsPerSecond: elapsedMs === 0 ? 0 : (state.projectionPayloadBytesSent * 8_000) / elapsedMs,
						projectionPayloadBytesSent: state.projectionPayloadBytesSent,
						publicationCount: state.publicationCount,
						selectedEntityCount: state.selectedEntityCount,
					}),
				] as const;
			})
			.sort(([left], [right]) => compareText(left, right));
		const aoiProjectionEntries = [...aoiReceivers.entries()]
			.map(([peerId, { receiver }]) => [peerId, projectionView(receiver.snapshot())] as const)
			.sort(([left], [right]) => compareText(left, right));
		const positionEntries = [...transientPositions.entries()].sort(([left], [right]) => compareText(left, right));
		const raw = zoneId.length === 0 ? undefined : node.ephemeralUnreliableWebRtcSnapshot(zoneId);
		const aclView = latchedAclViewFor(room);
		let outcomeContext: OutcomeContext | null = null;
		if (room !== undefined) {
			try {
				outcomeContext = outcomeContextFor(room);
			} catch {
				outcomeContext = null;
			}
		}
		const contextualTradeIntent =
			tradeIntent !== undefined && outcomeContext !== null && sameOutcomeContext(tradeIntent, outcomeContext)
				? tradeIntent
				: undefined;
		const committed =
			contextualTradeIntent === undefined ? undefined : projection.trades.get(contextualTradeIntent.clientOperationId);
		const closedTradeIntent =
			contextualTradeIntent === undefined
				? closedEpochTradeIntent(tradeIntent, outcomeContext, projection, localAuthor)
				: undefined;
		// Decided once: the trades that prove it leave the zone's state later.
		if (closedTradeIntent !== undefined) tradeIntent = closedTradeIntent;
		const currentTradeIntent =
			contextualTradeIntent !== undefined
				? committed === undefined ||
					(contextualTradeIntent.intentDigest === committed.intentDigest &&
						(contextualTradeIntent.status === "accepted" || contextualTradeIntent.status === "recovered"))
					? contextualTradeIntent
					: committed
				: (closedTradeIntent ?? absentTradeIntent());
		return Object.freeze({
			acceptedOperationDigest,
			aclMembers: aclView.aclMembers,
			aclVersion: aclView.aclVersion,
			aoiBandwidth: Object.freeze(Object.fromEntries(aoiBandwidthEntries)),
			aoiPopulations: Object.freeze(Object.fromEntries(aoiEntries)),
			aoiProjection: Object.freeze(Object.fromEntries(aoiProjectionEntries)),
			blocks: viewBlocks,
			pendingBlockIds,
			durableVertexCount: projection.acceptedDigests.length,
			enrollment,
			fabricTrials: Object.freeze(
				[...fabricTrials.values()]
					.map((trial) => fabricTrialView(trial, projection.acceptedDigests.length))
					.filter((trial): trial is FabricTrialView => trial !== undefined)
					.sort((left, right) => compareText(left.trialId, right.trialId))
			),
			hostMigration: hostMigration?.state() ?? emptyHostMigrationState(localPeerId),
			invite,
			localAuthor,
			localPeerId,
			localRoles: aclView.localRoles,
			outcomeCount: projection.outcomes.length,
			outcomeContext,
			ready: isReady(),
			rawTransport: Object.freeze({
				authenticatedConnectionLosses: raw?.authenticatedConnectionLosses ?? 0,
				backpressuredDrops: raw?.backpressuredDrops ?? 0,
				fallbackCount: 0,
				handshakeFailures: raw?.handshakeFailures ?? 0,
				lastLinkDrop: raw?.lastLinkDrop ?? "none",
				linkDrops: raw?.linkDrops ?? 0,
				links: Object.freeze(
					(raw?.links ?? []).map(({ label, maxRetransmits, ordered, peerId }) =>
						Object.freeze({ label, maxRetransmits, ordered, peerId })
					)
				),
				overLimit: ephemeral?.stats().overLimit ?? 0,
				received: raw?.received ?? 0,
				routedBytesReceived: raw?.routedBytesReceived ?? 0,
				routedBytesSent: raw?.routedBytesSent ?? 0,
				sent: raw?.sent ?? 0,
			}),
			transientPositions: Object.freeze(Object.fromEntries(positionEntries)),
			tradeIntent: currentTradeIntent,
			transportPeerAuthors: projection.transportPeerAuthors,
			zoneId,
		});
	};
	const emit = (): void => onProjection(snapshot());
	const emitPositions = (): void => {
		if (onTransient === undefined) return emit();
		// Detach the map on every delivery. Positions themselves are frozen at
		// capture; a subscriber cannot mutate the owner's next visual frame.
		onTransient(
			Object.freeze({
				ready: isReady(),
				zoneId,
				transientPositions: Object.freeze(
					Object.fromEntries([...transientPositions.entries()].sort(([left], [right]) => compareText(left, right)))
				),
			})
		);
	};
	const scheduleAoiExpiry = (channel: EphemeralChannel, sender: string, state: AoiProjectionReceiverState): void => {
		clearTimeout(state.expiryTimer);
		const expiresAt = state.receiver.nextExpiryAtMs();
		if (expiresAt === null) {
			state.expiryTimer = undefined;
			return;
		}
		state.expiryTimer = setTimeout(
			() => {
				state.expiryTimer = undefined;
				if (room === undefined || ephemeral !== channel || aoiReceivers.get(sender) !== state) return;
				state.receiver.expire(Date.now());
				scheduleAoiExpiry(channel, sender, state);
				emit();
			},
			Math.max(0, expiresAt - Date.now()) + 1
		);
	};
	const scheduleFabricDeadlineEmission = (trial: FabricTrialState): void => {
		if (trial.deadlineAtMs === undefined || trial.deadlineEmissionScheduled) return;
		trial.deadlineEmissionScheduled = true;
		setTimeout(
			() => {
				if (fabricTrials.get(trial.trialId) === trial) emit();
			},
			Math.max(0, trial.deadlineAtMs - Date.now()) + 10
		);
	};
	const subscribeEphemeral = (channel: EphemeralChannel): void => {
		channel.subscribe(({ class: deliveryClass, key, payload, sender }) => {
			// A previously admitted callback must not repaint a reopened room.
			// Current channel authority is still checked by the original channel.
			if (room === undefined || ephemeral !== channel) return;
			const fabricObservation = decodeFabricPayload(payload);
			if (fabricObservation !== undefined) {
				const trial = fabricTrials.get(fabricObservation.trialId);
				if (trial === undefined) return;
				const receivedAtMs = Date.now();
				if (trial.deadlineAtMs === undefined && /^e3-03-[0-2]$/u.test(fabricObservation.trialId)) {
					trial.intervalMs = FABRIC_CAMPAIGN_INTERVAL_MS;
					trial.sampleCount = FABRIC_CAMPAIGN_SAMPLE_COUNT;
					const startedAtMs = fabricObservation.sentAtMs - fabricObservation.sequence * FABRIC_CAMPAIGN_INTERVAL_MS;
					trial.deadlineAtMs =
						startedAtMs +
						(FABRIC_CAMPAIGN_SAMPLE_COUNT - 1) * FABRIC_CAMPAIGN_INTERVAL_MS +
						FABRIC_RELIABLE_OBSERVATION_TAIL_MS;
					scheduleFabricDeadlineEmission(trial);
				}
				if (trial.deadlineAtMs !== undefined && receivedAtMs > trial.deadlineAtMs) return;
				trial.observations.push(
					Object.freeze({
						byteLength: payload.byteLength,
						lane: fabricObservation.lane,
						receivedAtMs,
						sentAtMs: fabricObservation.sentAtMs,
						sequence: fabricObservation.sequence,
						sentinel: fabricObservation.sentinel,
					})
				);
				if (fabricObservation.sentinel) emit();
				return;
			}
			if (deliveryClass === "unreliable-unordered" && key === null) {
				const authorityGeneration = channel.authorityGeneration?.();
				if (authorityGeneration === undefined || payload.byteLength < 6) return;
				const packetGeneration = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(
					2,
					false
				);
				if (packetGeneration !== authorityGeneration) return;
				void projectionModule.then(({ createAoiProjectionReceiver }) => {
					if (room === undefined || ephemeral !== channel || channel.authorityGeneration?.() !== authorityGeneration) {
						return;
					}
					let state = aoiReceivers.get(sender);
					if (state === undefined || state.authorityGeneration !== authorityGeneration) {
						clearTimeout(state?.expiryTimer);
						state = {
							authorityGeneration,
							expiryTimer: undefined,
							receiver: createAoiProjectionReceiver({ authorityGeneration }),
						};
						aoiReceivers.set(sender, state);
						aoiPopulations.delete(sender);
					}
					const accepted = state.receiver.ingest({ authorityGeneration, bytes: payload, receivedAtMs: Date.now() });
					if (accepted) aoiPopulations.set(sender, state.receiver.snapshot().entities);
					scheduleAoiExpiry(channel, sender, state);
					emit();
				});
				return;
			}
			const position = decodePosition(payload);
			if (position === undefined) return;
			const before = transientPositions.get(sender);
			// A repeat of a position already shown needs no repaint.
			if (before?.x === position.x && before.y === position.y) return;
			transientPositions.set(sender, position);
			// A player seen for the first time has probably not seen this one yet either.
			if (before === undefined && localMovementSequence > 0) repeatLocalPosition();
			emitPositions();
		});
	};
	const performOpen = async (
		selectedZoneId: string,
		creatorInvite: string | V3RoomCreatorInviteMaterial,
		bootstrapMembers: readonly Readonly<Enrollment & { readonly order: number }>[],
		operation: "create" | "join"
	): Promise<void> => {
		resetZoneState();
		zoneId = selectedZoneId;
		let opened: Awaited<ReturnType<typeof createV3RoomSession<ZoneProjection>>> | undefined;
		let sourceRoom: Awaited<ReturnType<typeof createV3RoomSession<ZoneProjection>>> | undefined;
		let redirectedDuringOpen: Awaited<ReturnType<typeof createV3RoomSession<ZoneProjection>>> | undefined;
		try {
			const separator = selectedZoneId.indexOf(":");
			if (separator <= 0) throw new TypeError("v3 zone creator identity is invalid");
			const creatorPeerId = selectedZoneId.slice(0, separator);
			const creatorAuthor = creatorAuthorFromInvite(creatorInvite);
			const roomHeadAuthority = await roomHeadAuthorityForOpen(
				Object.freeze({ author: localAuthor, creatorInvite, objectId: selectedZoneId, operation })
			);
			validateRoomHeadAuthority(roomHeadAuthority);
			if (closeRequested) throw new Error("v3 zone closed during open");
			// Creator custody comes from the configured Keychain, including creator
			// reopen. An independently enrolled recipient never acquires this authority.
			const creatorFinalitySigner =
				localAuthor === creatorAuthor ? await node.keychain.acquireLocalAuthorFinalitySigner() : undefined;
			if (closeRequested) throw new Error("v3 zone closed during open");
			const application = createV3ZoneApplication(
				bootstrapMembers,
				creatorPeerId,
				creatorAuthor,
				blueprintDigestFromInvite(creatorInvite)
			);
			// Delivery runs on the room's own object id and installs into its own session, so it
			// follows a migration redirect: the migrated room's members (redirected or joined
			// afterwards) are on the target's queue, and only the target session installs its offers.
			const openDelivery = (objectId: string): V3RoomSuccessorDelivery =>
				openV3RoomSuccessorDelivery(node, objectId, creatorFinalitySigner === undefined ? "member" : "creator", {
					onError: (error) => console.warn("v3 zone successor delivery failed; it is retried", error),
					onRefused: (error) => console.warn("v3 zone successor offer was refused", error),
					// A successor the room adopted outside the policy (its own close retry) is published on a member's pull.
					onMemberBehind: () => void rollover?.publishCurrent(),
				});
			delivery = openDelivery(selectedZoneId);
			// Only the creator, which holds the finality signer, seals.
			// One policy per room: it counts that room's moves and epochs.
			const openPolicy = (kept?: ReturnType<V3RoomRolloverPolicy["handOver"]>): V3RoomRolloverPolicy =>
				createV3RoomRolloverPolicy({
					...(kept === undefined ? {} : { kept }),
					role: creatorFinalitySigner === undefined ? "member" : "creator",
					budget: GRID_ROLLOVER_BUDGET,
					// A later placement of a block supersedes an earlier one (the zone's displacement identity):
					// a kept or given-back placement never lands after a newer accepted one of the same block.
					identity: (operation) => {
						const action = operation.action;
						return typeof action === "string" && application.displacementPolicies[action] === "rebase"
							? `${action}\u0000${application.displacedOperationIdentity(operation)}`
							: undefined;
					},
					writerCapacity: { maxDependencies: PARAMETERS.maxDependencies, profileId: GRID_GENESIS_PROFILE.profileId },
					hooks: {
						publishSuccessor:
							publishSuccessor ??
							((offer, epoch): Promise<void> => delivery?.publish(offer, epoch) ?? Promise.resolve()),
						requestSuccessor: () => delivery?.request(),
						// Between zones (no delivery yet) the creator is not judged unreachable.
						creatorReachable: () => hostMigration?.epochsClosable() ?? delivery?.creatorReachable() ?? true,
						onStatus: (status) => {
							if (status.state === "successor-unavailable")
								console.warn("v3 zone is waiting for the creator's next epoch; kept placements", status.kept);
							if (status.state === "not-reaching-host")
								console.warn(
									`v3 zone: your moves are not reaching the host (${status.unsettledEpochs} epochs); kept placements`,
									status.kept
								);
							if (status.state === "read-only")
								console.warn(
									"v3 zone: the host is unreachable; read-only until it is back; kept placements",
									status.kept
								);
						},
						// A given-back placement the room refused again for good (its state limit or admission policy).
						onDeclined: (declined) =>
							console.warn(
								`v3 zone: a placement that did not reach the host was dropped: ${declined.message}`,
								declined.operation
							),
						onError: (error) => console.warn("v3 zone rollover failed; it is retried", error),
					},
				});
			rollover = openPolicy();
			let policyBound = false;
			// Decision A: this player's own room database; the shared (zoneId-only) one migrates once.
			const { databaseName } = await prepareV3RoomPlayerDatabase({
				application: "zone",
				objectId: zoneId,
				author: localAuthor,
			});
			opened = await createV3RoomSession<ZoneProjection>({
				application,
				author: localAuthor,
				creatorInvite,
				...(approveSettlementSourceSelection === undefined ? {} : { approveSettlementSourceSelection }),
				...(creatorFinalitySigner === undefined ? {} : { creatorFinalitySigner }),
				// Creator restore currency: a reopened creator asks the zone's members before it signs.
				...(delivery?.role === "creator" ? { creatorMemberView: delivery.creatorMemberView } : {}),
				createOperationAdmissionPolicy: (context) =>
					createOutcomeCommitAdmissionPolicy({
						aclDigest: context.aclDigest,
						anchorDigest: context.anchorDigest,
						epoch: context.epoch,
						objectId: context.objectId,
						maxEntries: PARAMETERS.maxEpochVertices,
						maxProofBytes: GRID_ZONE_TRADE_PROOF_LIMIT_BYTES,
						...(context.exactCanonicalLatchedAclBytes === undefined
							? {}
							: { exactCanonicalLatchedAclBytes: context.exactCanonicalLatchedAclBytes }),
						...(context.maxApplicationStateBytes === undefined
							? {}
							: { maxApplicationStateBytes: context.maxApplicationStateBytes }),
						...(context.authenticatedApplicationStateBytes === undefined
							? {}
							: { authenticatedApplicationStateBytes: context.authenticatedApplicationStateBytes }),
					}),
				databaseName,
				initialLogicalTime: 3,
				issuanceDatabaseName: databaseName,
				migrationDatabaseNamespace: `${localAuthor}:${zoneId}`,
				objectId: zoneId,
				onAcceptedVertex: (vertex) => rollover?.observe(vertex),
				// A hot Writer's move refused at the creator's capacity: seal now, it lands in the successor.
				onIngressCapacityRefusal: (reason) => rollover?.refused(reason),
				onMigrationTarget: (target, targetObjectId, source): void => {
					redirectedDuringOpen = target;
					if (sourceRoom !== undefined) retainedSourceBridges.add(sourceRoom);
					room = target;
					zoneId = targetObjectId;
					delivery?.close();
					// Members still behind the source's last epoch are led to its end, where the move is.
					if (creatorFinalitySigner !== undefined) {
						const served = openV3RoomMigrationSourceDelivery(node, source, (error) =>
							console.warn("v3 zone could not serve the moved zone's last epoch; it is retried", error)
						);
						if (served !== undefined) sourceDeliveries.add(served);
					}
					const followed = openDelivery(targetObjectId);
					delivery = followed;
					followed.bind(target);
					// The source takes no more moves and its epochs say nothing about the target's.
					const policy = openPolicy(rollover?.handOver());
					rollover = policy;
					// A creator reopening a migrated zone seals through the source session, whose restore
					// check holds its finality key; only a reopened source forwards moves too.
					if (creatorFinalitySigner === undefined || sourceRoom !== undefined) {
						policy.bind(target);
						policyBound = true;
					}
					tradeIntent = undefined;
					recoveredTradeIntent = false;
					ephemeral?.close();
					clearAoiProjection();
					const redirectedEphemeral = target.openEphemeral(ZONE_EPHEMERAL_OPTIONS);
					subscribeEphemeral(redirectedEphemeral);
					ephemeral = redirectedEphemeral;
				},
				onProjection: (value): void => {
					installProjection(value);
					if (tradeIntent !== undefined) {
						const committed = value.trades.get(tradeIntent.clientOperationId);
						if (committed?.intentDigest === tradeIntent.intentDigest) {
							if (tradeIntent.status !== "recovered") tradeIntent = committed;
						} else if (tradeIntent.status === "accepted" && keepsTrade(value, tradeIntent)) {
							// Made: it is in the state of the epoch's successor, and may leave it later.
							tradeIntent = undefined;
						}
					}
					const latestOutcome = value.outcomes.at(-1);
					// Only a trade of the current epoch is followed: an older one is in the zone's state, so it was made.
					if (latestOutcome !== undefined && value.trades.has(latestOutcome.proof.clientOperationId)) {
						const preparedOutcome = preparedOutcomeCarrier(latestOutcome);
						const isCounterparty = preparedOutcome.intent.counterparties.includes(localAuthor);
						const isRefereeSigner =
							latestOutcome.proof.approvals.length === 1 &&
							latestOutcome.proof.approvals.some((entry) => entry.signer === localAuthor);
						if ((isCounterparty || isRefereeSigner) && tradeIntent?.intentDigest !== preparedOutcome.intentDigest) {
							const recoveredStatus =
								isRefereeSigner && !isCounterparty && room === undefined ? "recovered" : "accepted";
							tradeIntent = tradeIntentView(preparedOutcome, recoveredStatus, latestOutcome.proof.approvals.length);
							recoveredTradeIntent = room === undefined;
						}
					}
					const selectedRoom = room;
					const selectedEphemeral = ephemeral;
					if (selectedRoom !== undefined && selectedEphemeral !== undefined) {
						queueMicrotask((): void => {
							if (room !== selectedRoom || ephemeral !== selectedEphemeral) return;
							try {
								selectedRoom.openEphemeral(ZONE_EPHEMERAL_OPTIONS);
							} catch {
								// Optional raw reconciliation cannot terminalize an accepted durable projection.
							}
						});
					}
				},
				// The room calls this right after every onProjection, so one snapshot shows both.
				onViewProjection: (value, pending): void => {
					installView(value, pending);
					emit();
				},
				openTransport: (openedObjectId) => node.openRoomNetwork(openedObjectId),
				publicKeyBytes: bytes(localAuthor),
				roomHeadAuthority,
				signRegisteredVertexDigest: (registeredDigest) => node.keychain.signWithLocalAuthor(registeredDigest),
			});
			sourceRoom = opened;
			// A redirect during the open bound these to the target instead.
			if (!policyBound) rollover.bind(opened);
			if (redirectedDuringOpen === undefined) delivery?.bind(opened);
			if (redirectedDuringOpen !== undefined) retainedSourceBridges.add(opened);
			if (closeRequested) throw new Error("v3 zone closed during open");
			if (redirectedDuringOpen === undefined) {
				const openedEphemeral = opened.openEphemeral(ZONE_EPHEMERAL_OPTIONS);
				subscribeEphemeral(openedEphemeral);
				room = opened;
				zoneId = opened.objectId;
				ephemeral = openedEphemeral;
			}
			migrationCreatorAuthor = creatorAuthor;
			migrationMembers = Object.freeze(bootstrapMembers.map((member) => Object.freeze({ ...member })));
			if (typeof Reflect.get(node, "messageQueueManager")?.subscribe === "function") {
				const hm = openV3RoomHostMigration({
					browserCustody: {
						custodyMode: "fate-shared-webcrypto",
						correlatedEvictionTrustLabel: "Browser quorum · simultaneous eviction may stall the room",
					},
					epochCloserPresent: () => delivery?.creatorReachable() ?? true,
					isCreator: creatorFinalitySigner !== undefined,
					node,
					objectId: zoneId,
					onStateChange: () => emit(),
					roomPeers: () => room?.connectedPeers() ?? [],
				});
				hostMigration = hm;
				await hm.start();
			}
			emit();
		} catch (error) {
			await hostMigration?.close().catch(() => undefined);
			hostMigration = undefined;
			rollover?.close();
			rollover = undefined;
			delivery?.close();
			delivery = undefined;
			closeSourceDeliveries();
			await Promise.allSettled([opened?.close(), redirectedDuringOpen?.close()]);
			resetZoneState();
			throw error;
		}
	};
	const trackOpen = (operation: () => Promise<void>): Promise<void> => {
		if (room !== undefined || opening !== undefined || closing !== undefined) {
			throw new TypeError("v3 zone is already open or closing");
		}
		closeRequested = false;
		const attempt = operation().finally(() => {
			if (opening === attempt) opening = undefined;
		});
		opening = attempt;
		return attempt;
	};
	let activeFabricTrial: string | undefined;
	const fabric: ZoneFabricWorkbench = Object.freeze({
		async reset(trialId: string): Promise<void> {
			validateFabricTrialId(trialId);
			if (activeFabricTrial === trialId) throw new TypeError("fabric trial is active");
			if (room === undefined || ephemeral === undefined) throw new TypeError("fabric trial is not ready");
			// A trial counts every packet, and sends on the key positions use; the next move resumes them.
			clearTimeout(positionRepeatTimer);
			await Promise.all([ephemeral.resetReliable(), ephemeral.restartUnreliable()]);
			fabricTrials.set(trialId, {
				attemptedRaw: 0,
				attemptedReliable: 0,
				deadlineAtMs: undefined,
				deadlineEmissionScheduled: false,
				durableBaseline: projection.acceptedDigests.length,
				intervalMs: 0,
				observations: [],
				sampleCount: 0,
				trialId,
			});
			if (
				!(await ephemeral.publish({
					class: "reliable-unordered",
					key: null,
					payload: new Uint8Array(),
				}))
			) {
				throw new Error("fabric reliable drain is not ready");
			}
			emit();
		},
		async runTrial(input: FabricRunInput): Promise<void> {
			validateFabricRunInput(input);
			const channel = ephemeral;
			const trial = fabricTrials.get(input.trialId);
			if (room === undefined || channel === undefined || trial === undefined) {
				throw new TypeError("fabric trial is not ready");
			}
			if (activeFabricTrial !== undefined) throw new TypeError("fabric trial is active");
			trial.intervalMs = input.intervalMs;
			trial.sampleCount = input.sampleCount;
			trial.deadlineAtMs = /^e3-03-[0-2]$/u.test(input.trialId)
				? Date.now() + (input.sampleCount - 1) * input.intervalMs + FABRIC_RELIABLE_OBSERVATION_TAIL_MS
				: undefined;
			scheduleFabricDeadlineEmission(trial);
			activeFabricTrial = input.trialId;
			try {
				const startedAtMs = Date.now();
				for (let sequence = 0; sequence < input.sampleCount; sequence += 1) {
					if (sequence > 0) {
						const dueAtMs = startedAtMs + sequence * input.intervalMs;
						await new Promise((resolve) => setTimeout(resolve, Math.max(0, dueAtMs - Date.now())));
					}
					const sentAtMs = Date.now();
					trial.attemptedRaw += 1;
					trial.attemptedReliable += 1;
					void channel
						.publish({
							class: "unreliable-sequenced",
							key: localPeerId,
							payload: encodeFabricPayload(input, "raw", sequence, sentAtMs, false, input.payloadBytes),
						})
						.catch(() => false);
					void channel
						.publish({
							class: "reliable-unordered",
							key: null,
							payload: encodeFabricPayload(input, "reliable", sequence, sentAtMs, false, input.payloadBytes),
						})
						.catch(() => false);
				}
				void channel
					.publish({
						class: "reliable-unordered",
						key: null,
						payload: encodeFabricPayload(
							input,
							"reliable",
							input.sampleCount,
							Date.now(),
							true,
							input.reliableSentinelBytes
						),
					})
					.catch(() => false);
			} finally {
				activeFabricTrial = undefined;
				emit();
			}
		},
		snapshot(trialId: string) {
			validateFabricTrialId(trialId);
			const trial = fabricTrials.get(trialId);
			if (trial === undefined) throw new TypeError("fabric trial is absent");
			if (fabricTrialView(trial, projection.acceptedDigests.length) !== undefined) emit();
			const raw = node.ephemeralUnreliableWebRtcSnapshot(zoneId);
			return Object.freeze({
				attempted: Object.freeze({ raw: trial.attemptedRaw, reliable: trial.attemptedReliable }),
				observations: Object.freeze([...trial.observations]),
				transport: Object.freeze({
					fallbackCount: 0 as const,
					raw: Object.freeze(
						(raw?.links ?? []).map(({ connectionId, generation, maxRetransmits, ordered, peerId, remoteAddr }) =>
							Object.freeze({
								connectionId,
								generation,
								iceRestarts: 0 as const,
								maxRetransmits: maxRetransmits as 0,
								ordered: ordered as false,
								peerId,
								remoteAddr,
								readyState: "open" as const,
							})
						)
					),
				}),
				trialId,
			});
		},
	});

	const api: V3ZoneApi = {
		async activateMigration(receipt: V3RoomMigrationRehearsalReceipt): Promise<V3RoomMigrationActivationReceipt> {
			const selected = room;
			if (selected === undefined) throw new TypeError("v3 zone is not open");
			if (migrationCreatorAuthor !== localAuthor) throw new TypeError("v3 zone migration requires the creator");
			const record = decodeCanonical(receipt.exactCanonicalRecordBytes);
			const nonce = record !== null && typeof record === "object" ? Reflect.get(record, "rehearsalNonce") : undefined;
			const targetObjectId =
				record !== null && typeof record === "object" ? Reflect.get(record, "targetObjectId") : undefined;
			if (!(nonce instanceof Uint8Array) || nonce.byteLength !== 32 || typeof targetObjectId !== "string") {
				throw new TypeError("v3 zone migration receipt is invalid");
			}
			const sourceMembers = migrationMembers;
			const targetCreatorInvite = await createCreatorInviteMaterial(node, targetObjectId, sourceMembers);
			const activated = await selected.activateMigration({
				exactCanonicalRecordBytes: new Uint8Array(receipt.exactCanonicalRecordBytes),
				recordVertexDigest: receipt.recordVertexDigest,
				targetCreatorInvite,
			});
			tradeIntent = undefined;
			recoveredTradeIntent = false;
			invite = encodeZoneInvite({ roomInvite: selected.invite, zoneId: targetObjectId });
			emit();
			return activated;
		},
		async approveTradeIntent(input): Promise<TradeApproval> {
			const selected = room;
			if (
				selected === undefined ||
				input === null ||
				typeof input !== "object" ||
				typeof input.exactCanonicalIntentHex !== "string" ||
				typeof input.exactCanonicalPayloadHex !== "string"
			) {
				throw new TypeError("v3 zone trade approval input is invalid");
			}
			const { context, prepared } = requireCurrentPrepared(
				input.exactCanonicalIntentHex,
				input.exactCanonicalPayloadHex
			);
			if (!prepared.intent.counterparties.includes(localAuthor)) {
				throw new TypeError("v3 zone trade intent excludes the local author");
			}
			const signature = await node.keychain.signWithLocalAuthor(prepared.registeredDigest);
			if (room !== selected || !sameOutcomeContext(context, outcomeContextFor(selected))) {
				tradeIntent = undefined;
				recoveredTradeIntent = false;
				throw new TypeError("v3 zone trade context changed while approving");
			}
			tradeIntent = tradeIntentView(prepared, "approved", 1);
			emit();
			return Object.freeze({ signatureHex: hex(signature), signer: localAuthor });
		},
		async approveTradeIntentAsReferee(input): Promise<TradeApproval> {
			const selected = room;
			if (
				selected === undefined ||
				input === null ||
				typeof input !== "object" ||
				typeof input.exactCanonicalIntentHex !== "string" ||
				typeof input.exactCanonicalPayloadHex !== "string"
			) {
				throw new TypeError("v3 zone referee approval input is invalid");
			}
			const { context, prepared } = requireCurrentPrepared(
				input.exactCanonicalIntentHex,
				input.exactCanonicalPayloadHex
			);
			const aclView = latchedAclViewFor(selected);
			if (aclView.aclVersion === 1 || !aclView.localRoles.includes("referee")) {
				throw new TypeError("v3 zone local author is not an authenticated referee");
			}
			const signature = await node.keychain.signWithLocalAuthor(prepared.registeredDigest);
			if (
				room !== selected ||
				!sameOutcomeContext(context, outcomeContextFor(selected)) ||
				!latchedAclViewFor(selected).localRoles.includes("referee")
			) {
				tradeIntent = undefined;
				recoveredTradeIntent = false;
				throw new TypeError("v3 zone trade context changed while approving as referee");
			}
			tradeIntent = tradeIntentView(prepared, "approved", 1);
			emit();
			return Object.freeze({ signatureHex: hex(signature), signer: localAuthor });
		},
		close(): Promise<void> {
			if (closing !== undefined) return closing;
			closeRequested = true;
			const attempt = (async (): Promise<void> => {
				await opening?.catch(() => undefined);
				const selected = room;
				const selectedEphemeral = ephemeral;
				const sources = [...retainedSourceBridges];
				retainedSourceBridges.clear();
				rollover?.close();
				const hm = hostMigration;
				hostMigration = undefined;
				rollover = undefined;
				delivery?.close();
				delivery = undefined;
				closeSourceDeliveries();
				room = undefined;
				ephemeral = undefined;
				resetZoneState();
				let failure: unknown;
				try {
					selectedEphemeral?.close();
				} catch (error) {
					failure = error;
				}
				const closed = await Promise.allSettled([
					hm?.close(),
					selected?.close(),
					...sources.map((source) => source.close()),
				]);
				for (const result of closed) {
					if (result.status === "rejected") failure ??= result.reason;
				}
				resetZoneState();
				if (failure !== undefined) throw failure;
			})().finally(() => {
				if (closing === attempt) closing = undefined;
				closeRequested = false;
				emit();
			});
			closing = attempt;
			return attempt;
		},
		// The application delegates to its original current room owner. These
		// methods mint no transition authority and do not bridge the ephemeral
		// authority gap while the original successor lifecycle is joining.
		sealEpoch() {
			const selected = room;
			if (selected === undefined || closeRequested) return Promise.reject(new TypeError("v3 zone is not open"));
			return selected.sealEpoch();
		},
		exportCreatorSuccessor() {
			const selected = room;
			if (selected === undefined || closeRequested) return Promise.reject(new TypeError("v3 zone is not open"));
			return selected.exportCreatorSuccessor();
		},
		adoptCreatorSuccessor() {
			const selected = room;
			if (selected === undefined || closeRequested) return Promise.reject(new TypeError("v3 zone is not open"));
			return selected.adoptCreatorSuccessor();
		},
		installCreatorSuccessor(request) {
			const selected = room;
			if (selected === undefined || closeRequested) return Promise.reject(new TypeError("v3 zone is not open"));
			return selected.installCreatorSuccessor(request);
		},
		async commitTradeIntent(input): Promise<Readonly<{ readonly kind: "accepted" | "duplicate" }>> {
			const selected = room;
			if (
				selected === undefined ||
				input === null ||
				typeof input !== "object" ||
				!Array.isArray(input.approvals) ||
				typeof input.exactCanonicalIntentHex !== "string" ||
				typeof input.exactCanonicalPayloadHex !== "string"
			) {
				throw new TypeError("v3 zone trade commit input is invalid");
			}
			const { context, prepared } = requireCurrentPrepared(
				input.exactCanonicalIntentHex,
				input.exactCanonicalPayloadHex
			);
			const approvals: readonly OutcomeApproval[] = input.approvals.map((approval) =>
				Object.freeze({ signature: bytes(approval.signatureHex), signer: approval.signer })
			);
			const aclView = latchedAclViewFor(selected);
			const isRefereeDecision = approvals.length === 1;
			const candidateOperation = isRefereeDecision
				? createRefereeOutcomeCommitAdmissionOperation({ decision: approvals[0] as OutcomeApproval, prepared })
				: createOutcomeCommitAdmissionOperation(createOutcomeCommitOperation({ approvals, prepared }));
			const verified = verifyOutcomeCommitAdmissionOperation({
				...(aclView.exactCanonicalLatchedAclBytes === undefined
					? {}
					: { exactCanonicalLatchedAclBytes: aclView.exactCanonicalLatchedAclBytes }),
				expectedAclDigest: context.aclDigest,
				expectedAnchorDigest: context.anchorDigest,
				expectedEpoch: context.epoch,
				expectedObjectId: context.objectId,
				operation: candidateOperation,
			});
			if (!verified.ok) throw new TypeError(`v3 zone trade proof was rejected: ${verified.reason}`);
			const operation = createOutcomeCommitAdmissionOperation(verified.verified.operation);
			try {
				await selected.issue(operation);
			} catch (error) {
				const existing = projection.trades.get(verified.verified.clientOperationId);
				if (existing?.intentDigest === verified.verified.intentDigest) {
					if (recoveredTradeIntent) {
						tradeIntent = tradeIntentView(prepared, "recovered", existing.approvalCount);
						recoveredTradeIntent = false;
						emit();
					}
					return Object.freeze({ kind: "duplicate" as const });
				}
				throw error;
			}
			if (room !== selected || !sameOutcomeContext(context, outcomeContextFor(selected))) {
				tradeIntent = undefined;
				recoveredTradeIntent = false;
				throw new TypeError("v3 zone trade context changed while committing");
			}
			const accepted = projection.trades.get(verified.verified.clientOperationId);
			if (accepted?.intentDigest !== verified.verified.intentDigest) {
				throw new TypeError("v3 zone trade commit was not projected");
			}
			tradeIntent = accepted;
			emit();
			return Object.freeze({ kind: "accepted" as const });
		},
		async create(memberEnrollments: string | readonly string[]): Promise<void> {
			await trackOpen(async (): Promise<void> => {
				const encodedMembers = typeof memberEnrollments === "string" ? [memberEnrollments] : [...memberEnrollments];
				if (encodedMembers.length < 1 || encodedMembers.length > ZONE_INVITED_MEMBER_LIMIT) {
					throw new TypeError("v3 zone member enrollment count differs");
				}
				const decodedMembers = encodedMembers.map((encoded) => decodeEnrollment(encoded));
				const authors = new Set([localAuthor]);
				const peerIds = new Set([localPeerId]);
				for (const member of decodedMembers) {
					if (authors.has(member.author) || peerIds.has(member.peerId)) {
						throw new TypeError("v3 zone member enrollment duplicates a member");
					}
					authors.add(member.author);
					peerIds.add(member.peerId);
				}
				const salt = new Uint8Array(16);
				crypto.getRandomValues(salt);
				const selectedZoneId = `${localPeerId}:${hex(salt)}`;
				const members = Object.freeze([
					Object.freeze({ author: localAuthor, order: 0, peerId: localPeerId }),
					...decodedMembers.map((member, index) => Object.freeze({ ...member, order: index + 1 })),
				]);
				const material = await createCreatorInviteMaterial(node, selectedZoneId, members);
				await performOpen(selectedZoneId, material, members, "create");
				if (room === undefined) throw new Error("v3 zone did not open");
				invite = encodeZoneInvite({ roomInvite: room.invite, zoneId: selectedZoneId });
				emit();
			});
		},
		fabric,
		finalizeTradeIntent(input) {
			if (
				input === null ||
				typeof input !== "object" ||
				!Array.isArray(input.approvals) ||
				typeof input.exactCanonicalIntentHex !== "string" ||
				typeof input.exactCanonicalPayloadHex !== "string"
			) {
				throw new TypeError("v3 zone trade finalization input is invalid");
			}
			const { context, prepared } = requireCurrentPrepared(
				input.exactCanonicalIntentHex,
				input.exactCanonicalPayloadHex
			);
			const approvals: readonly OutcomeApproval[] = input.approvals.map((approval) =>
				Object.freeze({ signature: bytes(approval.signatureHex), signer: approval.signer })
			);
			const aclView = latchedAclViewFor(room);
			const isRefereeDecision = approvals.length === 1;
			const operation = isRefereeDecision
				? createRefereeOutcomeCommitAdmissionOperation({ decision: approvals[0] as OutcomeApproval, prepared }).proof
				: createOutcomeCommitOperation({ approvals, prepared });
			const verified = verifyOutcomeCommitOperation({
				...(aclView.exactCanonicalLatchedAclBytes === undefined
					? {}
					: { exactCanonicalLatchedAclBytes: aclView.exactCanonicalLatchedAclBytes }),
				expectedAclDigest: context.aclDigest,
				expectedAnchorDigest: context.anchorDigest,
				expectedEpoch: context.epoch,
				expectedObjectId: context.objectId,
				operation,
			});
			if (!verified.ok) throw new TypeError(`v3 zone trade proof was rejected: ${verified.reason}`);
			tradeIntent = tradeIntentView(prepared, "ready", approvals.length);
			emit();
			return Promise.resolve(
				Object.freeze({
					action: "commit-outcome-v1" as const,
					clientOperationId: verified.verified.clientOperationId,
				})
			);
		},
		async join(encodedInvite: string): Promise<void> {
			await trackOpen(async (): Promise<void> => {
				const decoded = decodeZoneInvite(encodedInvite);
				await performOpen(
					decoded.zoneId,
					decoded.roomInvite,
					Object.freeze([Object.freeze({ author: localAuthor, order: 1, peerId: localPeerId })]),
					"join"
				);
				invite = encodedInvite;
				emit();
			});
		},
		move(dx: number, dy: number): void {
			if (room === undefined || ephemeral === undefined) return;
			const nextX = localX + dx;
			const nextY = localY + dy;
			if (
				!Number.isInteger(dx) ||
				!Number.isInteger(dy) ||
				nextX < -2_147_483_648 ||
				nextX > 2_147_483_647 ||
				nextY < -2_147_483_648 ||
				nextY > 2_147_483_647
			) {
				throw new TypeError("v3 zone movement is outside its integer range");
			}
			localX = nextX;
			localY = nextY;
			localMovementSequence = (localMovementSequence + 1) >>> 0;
			transientPositions.set(localPeerId, Object.freeze({ x: localX, y: localY }));
			publishLocalPosition();
			repeatLocalPosition();
			emitPositions();
		},
		async placeBlock(input: ZoneBlock): Promise<void> {
			const selected = room;
			if (selected === undefined) throw new TypeError("v3 zone is not open");
			if (
				typeof input.id !== "string" ||
				input.id.length === 0 ||
				typeof input.kind !== "string" ||
				input.kind.length === 0 ||
				!Number.isSafeInteger(input.x) ||
				!Number.isSafeInteger(input.y)
			) {
				throw new TypeError("v3 zone block is invalid");
			}
			// A placement refused at the epoch's capacity is offered again after the next rollover.
			await (rollover ?? selected).issue(
				Object.freeze({ action: "placeBlock", id: input.id, kind: input.kind, x: input.x, y: input.y })
			);
		},
		async placeCell(input: ZoneCell): Promise<void> {
			const selected = room;
			if (selected === undefined) throw new TypeError("v3 zone is not open");
			await (rollover ?? selected).issue(zoneCellPlacement(input));
		},
		prepareTradeIntent(input): Promise<PreparedTradeIntent> {
			const selected = room;
			if (
				selected === undefined ||
				input === null ||
				typeof input !== "object" ||
				typeof input.clientOperationId !== "string" ||
				typeof input.counterpartyAuthor !== "string" ||
				!/^[0-9a-f]{64}$/u.test(input.counterpartyAuthor) ||
				input.counterpartyAuthor === localAuthor ||
				!validTradeAsset(input.offeredAsset) ||
				!validTradeAsset(input.requestedAsset)
			) {
				throw new TypeError("v3 zone trade preparation input is invalid");
			}
			const context = outcomeContextFor(selected);
			const prepared = prepareOutcomeIntent({
				...context,
				clientOperationId: input.clientOperationId,
				counterparties: [localAuthor, input.counterpartyAuthor],
				exactCanonicalPayloadBytes: encodeCanonical({
					counterparty: input.counterpartyAuthor,
					kind: "same-zone-trade-v1",
					offeredAsset: input.offeredAsset,
					proposer: localAuthor,
					requestedAsset: input.requestedAsset,
					version: 1,
				}),
				outcomeKind: "same-zone-trade-v1",
			});
			tradeIntent = tradeIntentView(prepared, "pending", 0);
			emit();
			return Promise.resolve(
				Object.freeze({
					clientOperationId: prepared.intent.clientOperationId,
					exactCanonicalIntentHex: hex(prepared.exactCanonicalIntentBytes),
					exactCanonicalPayloadHex: hex(prepared.exactCanonicalPayloadBytes),
					intentDigest: prepared.intentDigest,
					registeredDigestHex: hex(prepared.registeredDigest),
				})
			);
		},
		async publishAoiPopulation(input): Promise<boolean> {
			if (room === undefined || ephemeral === undefined) return false;
			if (
				input === null ||
				typeof input !== "object" ||
				typeof input.observerPeerId !== "string" ||
				input.observerPeerId.length === 0
			) {
				throw new TypeError("v3 zone AOI publication differs");
			}
			const authorityGeneration = ephemeral.authorityGeneration?.();
			const maxEnvelopeBytes = ephemeral.maxEnvelopeBytes?.("unreliable-unordered");
			if (authorityGeneration === undefined || maxEnvelopeBytes === undefined || maxEnvelopeBytes < 42) return false;
			const { createAoiProjectionSender, selectAoiEntityDeltas } = await projectionModule;
			const inputEntityCount = input.entities.length;
			const selected = selectAoiEntityDeltas({
				entities: input.entities,
				maxEntities: 32,
				observerX: input.observerX,
				observerY: input.observerY,
				radius: input.radius,
			});
			let senderState = aoiSenders.get(input.observerPeerId);
			if (
				senderState === undefined ||
				senderState.authorityGeneration !== authorityGeneration ||
				senderState.maxEnvelopeBytes !== maxEnvelopeBytes
			) {
				const nowMs = Date.now();
				senderState = {
					authorityGeneration,
					durableBaseline: projection.acceptedDigests.length,
					durableDelta: 0,
					inputEntityCount: 0,
					lastPublishedAtMs: nowMs,
					maxEnvelopeBytes,
					nextSequence: 0,
					projectionPayloadBytesSent: 0,
					publicationCount: 0,
					selectedEntityCount: 0,
					startedAtMs: undefined,
					sender: createAoiProjectionSender({ generation: authorityGeneration, maxPayloadBytes: maxEnvelopeBytes }),
				};
				aoiSenders.set(input.observerPeerId, senderState);
			}
			const packets = senderState.sender.encode({ entities: selected, sequence: senderState.nextSequence });
			senderState.nextSequence += 1;
			let projectionPayloadBytesSent = 0;
			for (const payload of packets) {
				if (
					!(await ephemeral.publishTo([input.observerPeerId], {
						class: "unreliable-unordered",
						key: null,
						payload,
					}))
				) {
					return false;
				}
				projectionPayloadBytesSent += payload.byteLength;
			}
			const publishedAtMs = Date.now();
			senderState.durableDelta = projection.acceptedDigests.length - senderState.durableBaseline;
			senderState.inputEntityCount = inputEntityCount;
			senderState.lastPublishedAtMs = publishedAtMs;
			senderState.projectionPayloadBytesSent += projectionPayloadBytesSent;
			senderState.publicationCount += 1;
			senderState.selectedEntityCount = selected.length;
			senderState.startedAtMs ??= publishedAtMs;
			emit();
			return true;
		},
		async rehearseMigration(): Promise<V3RoomMigrationRehearsalReceipt> {
			const selected = room;
			if (selected === undefined) throw new TypeError("v3 zone is not open");
			if (migrationCreatorAuthor !== localAuthor) throw new TypeError("v3 zone migration requires the creator");
			const rehearsalNonce = new Uint8Array(32);
			crypto.getRandomValues(rehearsalNonce);
			const targetObjectId = migrationTargetObjectId(zoneId, rehearsalNonce);
			return selected.rehearseMigration({
				rehearsalNonce,
				targetCreatorInvite: await createCreatorInviteMaterial(node, targetObjectId, migrationMembers),
			});
		},
		async hostMigrationBackup(targetPeerId?: string): Promise<HostMigrationState> {
			if (hostMigration === undefined || closeRequested) throw new TypeError("v3 zone host migration is not open");
			const next = await hostMigration.addBackupHost(targetPeerId);
			emit();
			return next;
		},
		async hostMigrationQuorum2of3(targetPeerIds?: readonly string[]): Promise<HostMigrationState> {
			if (hostMigration === undefined || closeRequested) throw new TypeError("v3 zone host migration is not open");
			const next = await hostMigration.upgradeToLobbyQuorum(targetPeerIds);
			emit();
			return next;
		},
		async hostMigrationBft3of4(targetPeerIds?: readonly string[]): Promise<HostMigrationState> {
			if (hostMigration === undefined || closeRequested) throw new TypeError("v3 zone host migration is not open");
			const next = await hostMigration.upgradeToBft(targetPeerIds);
			emit();
			return next;
		},
		async hostMigrationHandoff(targetPeerId?: string): Promise<HostMigrationState> {
			if (hostMigration === undefined || closeRequested) throw new TypeError("v3 zone host migration is not open");
			const next = await hostMigration.handoffHost(targetPeerId);
			emit();
			return next;
		},
		async hostMigrationSeal(): Promise<HostMigrationState> {
			if (hostMigration === undefined || closeRequested) throw new TypeError("v3 zone host migration is not open");
			const next = await hostMigration.sealEpoch("grid:certified-seal");
			emit();
			return next;
		},
		async setRefereeRole(input): Promise<void> {
			const selected = room;
			if (
				selected === undefined ||
				closeRequested ||
				input === null ||
				typeof input !== "object" ||
				typeof input.author !== "string" ||
				!/^[0-9a-f]{64}$/u.test(input.author) ||
				typeof input.enabled !== "boolean"
			) {
				throw new TypeError("v3 zone referee role input is invalid");
			}
			const aclView = latchedAclViewFor(selected);
			if (aclView.aclVersion === 1 || !aclView.localRoles.includes("admin")) {
				throw new TypeError("v3 zone referee role transition requires an admin on a referee-capable ACL");
			}
			const { author, enabled } = input;
			const change = refereeChange.then(async (): Promise<void> => {
				if (room !== selected || closeRequested)
					throw new TypeError("v3 zone closed or migrated before the referee role changed");
				const targetGroups =
					latchedAclViewFor(selected).aclMembers.find((member) => member.author === author)?.groups ?? [];
				// Through the policy, as a placement is: a change asked while an epoch closes waits for the next.
				const offer = (group: "referee" | "writer", kind: "grant" | "revoke"): Promise<void> =>
					(rollover ?? selected).issue(Object.freeze({ action: "acl", group, kind, target: author }));
				if (enabled) {
					if (!targetGroups.includes("referee")) await offer("referee", "grant");
					if (targetGroups.includes("writer")) await offer("writer", "revoke");
				} else if (targetGroups.includes("referee")) {
					await offer("referee", "revoke");
				}
				await selected.sealEpoch();
				await selected.adoptCreatorSuccessor();
				await rollover?.publishCurrent();
				emit();
			});
			refereeChange = change.catch(() => undefined);
			return change;
		},
		snapshot,
	};
	emit();
	return Object.freeze(api);
}

/**
 * Encodes the durable zone projection shared by genesis and migration.
 * @param projection - Product-owned durable zone state.
 * @param spatial - Whether to use the spatial state format.
 * @returns Exact canonical durable zone state bytes.
 */
function canonicalZoneStateBytes(projection: ZoneProjection, spatial = true): Uint8Array {
	const state = projectionState(projection, spatial);
	return state.version === 3 ? encodeZoneStateV3Canonical(state) : encodeCanonical(state);
}
const states = new WeakMap<ZoneProjection, ZoneStateV3>();
function projectionState(projection: ZoneProjection, spatial: boolean): ZoneState | ZoneStateV3 {
	const kept = states.get(projection);
	if (spatial && kept) return kept;
	const flat: ZoneState = {
		version: 2,
		creatorAuthor: projection.creatorAuthor,
		creatorPeerId: projection.creatorPeerId,
		blocks: projection.blocks,
		outcomes: projection.outcomes,
		roster: projection.roster,
	};
	return spatial ? zoneStateV2ToV3(flat, true) : flat;
}

/**
 * Creates the one production zone composition installed by the zone entry path.
 * @param members - Ordered creator-approved bootstrap roster.
 * @param creatorPeerId - Transport identity bound to the creator roster entry.
 * @param creatorAuthor - Durable creator author bound to the signed invite.
 * @param blueprintDigest - Blueprint to use for the zone.
 * @returns Exact blueprint, catalog, bootstrap and projection authority.
 */
export function createV3ZoneApplication(
	members: readonly Readonly<Enrollment & { readonly order: number }>[],
	creatorPeerId: string,
	creatorAuthor: string,
	blueprintDigest?: string
): Parameters<typeof createV3RoomSession<ZoneProjection>>[0]["application"] {
	const material = applicationMaterial(blueprintDigest);
	const kernel = createZoneStateKernel(creatorAuthor, creatorPeerId, material.artifactVersion);
	// The projection is a pure fold. Keep this application's last fold so the next projection over
	// the same base and an exact prefix of the same frozen accepted-operation records continues it
	// instead of replaying the whole epoch.
	let lastFold: ZoneFold | undefined;
	const folds = new WeakMap<ZoneProjection, ZoneFold>();
	const resolved = material.catalog.resolve(material.blueprintDigest);
	// Capture this application's exact resolved entry once. Public catalog/package
	// readouts cannot mutate these private expected carriers between invocations.
	const expectedResourceCatalog = Object.freeze({
		blueprintDigest: resolved.blueprintDigest,
		artifactId: resolved.artifactId,
		artifactDigest: resolved.artifactDigest,
		catalogDigest: resolved.evidence.catalogDigest,
		runtimeProfile: resolved.runtimeProfile,
		exactArtifactBytes: resolved.exactArtifactBytes.slice(),
		canonicalBlueprintPackageBytes: resolved.canonicalBlueprintPackageBytes.slice(),
	});
	type ResourceReader = NonNullable<
		Parameters<typeof createV3RoomSession<ZoneProjection>>[0]["application"]["readOrdinaryApplicationResourceBound"]
	>;
	type ResourceInput<Material> = Readonly<{ catalog: Parameters<ResourceReader>[0]["catalog"]; material: Material }>;
	const captureResourceMaterial = <Material>(input: ResourceInput<Material>): Material | undefined => {
		if (input === null || typeof input !== "object" || Reflect.ownKeys(input).length !== 2) return undefined;
		const descriptors = Object.getOwnPropertyDescriptors(input);
		if (
			descriptors.catalog === undefined ||
			!Object.hasOwn(descriptors.catalog, "value") ||
			descriptors.material === undefined ||
			!Object.hasOwn(descriptors.material, "value")
		)
			return undefined;
		const catalog = descriptors.catalog.value;
		if (catalog === null || typeof catalog !== "object" || Reflect.ownKeys(catalog).length !== 7) return undefined;
		const fields = Object.getOwnPropertyDescriptors(catalog);
		const identityKeys = [
			"blueprintDigest",
			"artifactId",
			"artifactDigest",
			"catalogDigest",
			"runtimeProfile",
		] as const;
		if (
			identityKeys.some(
				(key) =>
					fields[key] === undefined ||
					!Object.hasOwn(fields[key], "value") ||
					fields[key].value !== expectedResourceCatalog[key]
			)
		)
			return undefined;
		for (const key of ["exactArtifactBytes", "canonicalBlueprintPackageBytes"] as const) {
			if (
				fields[key] === undefined ||
				!Object.hasOwn(fields[key], "value") ||
				!(fields[key].value instanceof Uint8Array) ||
				!sameBytes(expectedResourceCatalog[key], fields[key].value)
			)
				return undefined;
		}
		return descriptors.material.value as Material | undefined;
	};
	const resourceFootprint = (bound: CanonicalResourceFootprint | undefined): CanonicalResourceFootprint | undefined =>
		bound === undefined
			? undefined
			: Object.freeze({ byteLength: bound.byteLength, items: bound.items, maxDepth: bound.maxDepth });
	const projectionFacade = (
		projection: ZonePlacementGrowthProjection | undefined
	): ReturnType<NonNullable<ResourceReader["createIncrementalProjection"]>> =>
		projection === undefined
			? undefined
			: Object.freeze({
					advance: (operations: readonly unknown[]) => projection.advance(operations),
					quote: (candidateOperation: unknown) => resourceFootprint(projection.quote(candidateOperation)),
					quoteWithoutApplicationCandidate: () => resourceFootprint(projection.quoteWithoutApplicationCandidate()),
					quoteWindow: (declaration: Parameters<typeof projection.quoteWindow>[0]) =>
						resourceFootprint(projection.quoteWindow(declaration)),
				});
	/**
	 * Local numerical policy only. The original source owner authenticates the
	 * exact catalog/material and retains one source-bound projection. Neither
	 * complete nor delta planning grants admission, authority or proof credit.
	 */
	const resourceBoundReader = Object.assign(
		(input: ResourceInput<ZonePlacementGrowthMaterial>): CanonicalResourceFootprint | undefined => {
			try {
				const captured = captureResourceMaterial(input);
				return captured === undefined ? undefined : resourceFootprint(kernel.readPlacementGrowthBound(captured));
			} catch {
				return undefined;
			}
		},
		{
			createIncrementalProjection: (input: ResourceInput<Omit<ZonePlacementGrowthMaterial, "candidateOperation">>) => {
				try {
					const captured = captureResourceMaterial(input);
					return projectionFacade(
						captured === undefined ? undefined : kernel.createPlacementGrowthProjection(captured)
					);
				} catch {
					return undefined;
				}
			},
			// The same projection, seeded in bounded steps over the base bytes (the room drives it in short turns).
			beginIncrementalProjection: (input: ResourceInput<Omit<ZonePlacementGrowthMaterial, "candidateOperation">>) => {
				try {
					const captured = captureResourceMaterial(input);
					const seed = captured === undefined ? undefined : kernel.beginPlacementGrowthProjection(captured);
					return seed === undefined
						? undefined
						: Object.freeze({
								step: (byteBudget: number) => seed.step(byteBudget),
								finish: () => projectionFacade(seed.finish()),
							});
				} catch {
					return undefined;
				}
			},
		}
	);
	return Object.freeze({
		batchableOperationActions: Object.freeze(["placeBlock"]),
		writeBehindOperationActions: Object.freeze(["placeBlock"]),
		bootstrapOperation: Object.freeze({
			action: "installRoster",
			roster: Object.freeze({ entries: Object.freeze(members.map((entry) => Object.freeze({ ...entry }))) }),
		}),
		canonicalBlueprintPackageBytes: material.canonicalBlueprintPackageBytes,
		catalog: material.catalog,
		snapshotReadPolicy: "authenticated-public" as const,
		readOrdinaryApplicationResourceBound: resourceBoundReader,
		displacedOperationIdentity: (operation: Readonly<Record<string, unknown>>) => {
			const proof = Reflect.get(operation, "proof");
			const identity =
				Reflect.get(operation, "action") === "commit-outcome-v1" && proof !== null && typeof proof === "object"
					? Reflect.get(proof, "clientOperationId")
					: Reflect.get(operation, "id");
			if (typeof identity !== "string" || identity.length === 0) {
				throw new TypeError("v3 zone block identity is invalid");
			}
			return identity;
		},
		displacementPolicies: Object.freeze({ placeBlock: "rebase" as const }),
		// A trade's proof is signed for one epoch: displaced, it can only expire (tradeIntent says so).
		expiringOperationActions: Object.freeze(["commit-outcome-v1"]),
		migration: Object.freeze({
			...(material.artifactVersion === "current"
				? { upgradeTarget: createV3ZoneApplication(members, creatorPeerId, creatorAuthor) }
				: {}),
			...(material.artifactVersion === "spatial"
				? {
						upgradeSource: Object.freeze({
							blueprintDigest: legacyZoneDigest(),
							...zoneMigrationCodec(createZoneStateKernel(creatorAuthor, creatorPeerId), false),
						}),
					}
				: {}),
			...(material.artifactVersion !== "predecessor" ? { inheritAuthenticatedState: true as const } : {}),
			...zoneMigrationCodec(kernel, material.artifactVersion === "predecessor"),
		}),
		projectAcceptedOperations: (input: V3RoomProjectionInput) => {
			const baseBytes = input.authenticatedBase?.exactCanonicalApplicationStateBytes;
			const prior = continuableFold(lastFold, baseBytes, input.currentEpochOperations);
			const base = prior !== undefined || baseBytes === undefined ? undefined : decodeZoneState(baseBytes, kernel);
			const fold = foldZone(input.currentEpochOperations, kernel, base, prior, baseBytes);
			lastFold = fold;
			const projection = zoneProjection([...fold.acceptedDigests], fold.state, fold.trades);
			folds.set(projection, fold);
			return projection;
		},
		// P1 (docs/realtime-latency/tracks/51-p1-projection-fold): the projection is a left fold of the epoch's
		// operations, so one step continues the fold that produced `projection` (kept beside it), applying only the new
		// operations. The continued fold is also the memo a later full projection of the same rows continues
		// (the presentation overlay's rows). For a projection this instance did not produce, the step continues from the
		// state and accepted digests the projection itself carries, exactly as a fold from a decoded base does.
		foldAcceptedOperations: (input: V3RoomProjectionFoldInput<ZoneProjection>) => {
			const kept = folds.get(input.projection);
			const prior = kept ?? carriedFold(input.projection, !!kernel.spatial);
			const operations = Object.freeze(prior.operations.concat(input.operations));
			const continued = foldZone(operations, kernel, undefined, prior, prior.baseBytes);
			const fold = prior.continuable ? continued : Object.freeze({ ...continued, continuable: false });
			if (kept !== undefined) lastFold = fold;
			const projection = zoneProjection([...fold.acceptedDigests], fold.state, fold.trades);
			folds.set(projection, fold);
			return projection;
		},
	});
}

/**
 * A fold record for a projection with no kept fold: its own state and accepted digests, never continuable.
 * @param projection - The projection to continue.
 * @param spatial - Whether to use the spatial state format.
 * @returns Its fold record.
 */
function carriedFold(projection: ZoneProjection, spatial: boolean): ZoneFold {
	return Object.freeze({
		baseBytes: undefined,
		operations: Object.freeze([]),
		acceptedDigests: new Set(projection.acceptedDigests),
		trades: projection.trades,
		state: projectionState(projection, spatial),
		continuable: false,
	});
}

/** One completed fold: its base bytes (a private copy), its exact operation records and its result. */
type ZoneFold = Readonly<{
	baseBytes: Uint8Array | undefined;
	operations: readonly V3RoomAcceptedOperation[];
	acceptedDigests: ReadonlySet<string>;
	trades: ZoneProjection["trades"];
	state: ZoneState | ZoneStateV3;
	continuable: boolean;
}>;

/**
 * The prior fold, when the new projection only appends to it: equal base bytes, and the prior
 * operations are the new list's prefix by identity of frozen accepted-operation records (whose
 * operation is a frozen detached copy). Otherwise undefined: the caller folds from the base.
 * @param prior - Cached fold from the last projection.
 * @param baseBytes - Canonical projection base, when present.
 * @param operations - Accepted operations in projection order.
 * @returns The reusable fold, or undefined when a fresh fold is needed.
 */
function continuableFold(
	prior: ZoneFold | undefined,
	baseBytes: Uint8Array | undefined,
	operations: readonly V3RoomAcceptedOperation[]
): ZoneFold | undefined {
	if (prior === undefined || !prior.continuable || prior.operations.length > operations.length) return undefined;
	const sameBase =
		baseBytes === undefined
			? prior.baseBytes === undefined
			: prior.baseBytes !== undefined && sameBytes(prior.baseBytes, baseBytes);
	if (!sameBase) return undefined;
	for (let index = 0; index < prior.operations.length; index++)
		if (prior.operations[index] !== operations[index]) return undefined;
	return prior;
}

function projectZone(
	operations: readonly V3RoomAcceptedOperation[],
	kernel: ZoneStateKernel,
	base?: ZoneProjection
): ZoneProjection {
	const fold = foldZone(operations, kernel, base);
	return zoneProjection([...fold.acceptedDigests], fold.state, fold.trades);
}

function foldZone(
	operations: readonly V3RoomAcceptedOperation[],
	kernel: ZoneStateKernel,
	base?: ZoneProjection,
	prior?: ZoneFold,
	baseBytes?: Uint8Array
): ZoneFold {
	let state: ZoneState | ZoneStateV3 =
		prior?.state ??
		(base === undefined ? (kernel.spatial ?? kernel).emptyState() : projectionState(base, !!kernel.spatial));
	const acceptedDigests = new Set<string>(prior?.acceptedDigests);
	const trades = new Map(prior?.trades);
	const start = prior?.operations.length ?? 0;
	for (const accepted of operations.slice(start)) {
		acceptedDigests.add(accepted.vertexDigest);
		if (accepted.operation.action === "acl") continue;
		// Signature and current-room admission remain owned by the authenticated
		// boundary. The exact same pure transition owns live and folded state.
		const operation =
			accepted.operation.action === "commit-outcome-v1"
				? verifiedOutcomeCarrier(accepted.operation)
				: accepted.operation;
		if (state.version === 3) {
			const spatial = kernel.spatial;
			if (!spatial) throw new TypeError("unexpected spatial state");
			state = spatial.apply(state, operation, accepted.author).state;
		} else state = kernel.apply(state, operation, accepted.author).state;
		if (operation.action === "commit-outcome-v1") {
			const { approvals } = (operation as OutcomeCommitAdmissionOperation).proof;
			const trade = tradeIntentView(preparedOutcomeCarrier(operation), "accepted", approvals.length);
			trades.set(trade.clientOperationId, trade);
		}
	}
	// Continuable only over frozen records and a frozen (captured) state: identity then proves
	// the prefix and its result are unchanged.
	let continuable = Object.isFrozen(state);
	for (let index = start; continuable && index < operations.length; index++) {
		const record = operations[index];
		continuable = Object.isFrozen(record) && Object.isFrozen(record?.operation);
	}
	return Object.freeze({
		baseBytes: prior !== undefined ? prior.baseBytes : baseBytes === undefined ? undefined : baseBytes.slice(),
		// A frozen list is already immutable: it is kept as is (no copy per move).
		operations: Object.isFrozen(operations) ? operations : Object.freeze([...operations]),
		acceptedDigests,
		trades,
		state,
		continuable,
	});
}

function zoneProjection(
	acceptedDigests: readonly string[],
	state: ZoneState | ZoneStateV3,
	trades: ZoneProjection["trades"] = new Map()
): ZoneProjection {
	const projection = Object.freeze({
		acceptedDigests: Object.freeze([...acceptedDigests]),
		creatorAuthor: state.creatorAuthor,
		creatorPeerId: state.creatorPeerId,
		blocks:
			state.version === 2
				? state.blocks
				: Object.freeze(materializeZoneBlocks(state).sort((a, b) => compareText(a.id, b.id))),
		outcomes: state.version === 2 ? state.outcomes : zoneBinaryOutcomes(state.outcomes),
		roster: state.roster,
		trades,
		transportPeerAuthors: Object.freeze(state.roster.map(({ author, peerId }) => Object.freeze({ author, peerId }))),
		writerAuthors: Object.freeze(state.roster.map(({ author }) => author)),
	});
	if (state.version === 3) states.set(projection, state);
	return projection;
}

function decodeZoneState(stateBytes: Uint8Array, kernel: ZoneStateKernel): ZoneProjection {
	const invalidState = (): never => {
		throw new TypeError("v3 zone authenticated projection state is invalid");
	};
	let value: unknown;
	try {
		value = decodeCanonical(stateBytes, {
			maxBytes: PARAMETERS.maxSnapshotBytes,
			maxDepth: 32,
			maxItems: PARAMETERS.maxSnapshotBytes,
		});
	} catch {
		return invalidState();
	}
	const state = (kernel.spatial ?? kernel).captureState(value);
	const projection = zoneProjection([], state);
	try {
		for (const outcome of projection.outcomes) verifiedOutcomeCarrier(outcome);
	} catch {
		return invalidState();
	}
	if (!sameBytes(canonicalZoneStateBytes(projection, !!kernel.spatial), stateBytes)) return invalidState();
	return projection;
}

function preparedOutcomeCarrier(operation: Readonly<Record<string, unknown>>): PreparedOutcomeIntent {
	const proof = Reflect.get(operation, "proof");
	if (proof === null || typeof proof !== "object" || Array.isArray(proof)) {
		throw new TypeError("v3 zone outcome proof is invalid");
	}
	const intentBytes = Reflect.get(proof, "exactCanonicalIntentBytes");
	const payloadBytes = Reflect.get(proof, "exactCanonicalPayloadBytes");
	if (!(intentBytes instanceof Uint8Array) || !(payloadBytes instanceof Uint8Array)) {
		throw new TypeError("v3 zone outcome proof bytes are invalid");
	}
	return openPreparedTradeIntent(hex(intentBytes), hex(payloadBytes));
}

function verifiedOutcomeCarrier(operation: Readonly<Record<string, unknown>>): OutcomeCommitAdmissionOperation {
	const prepared = preparedOutcomeCarrier(operation);
	const proof = Reflect.get(operation, "proof");
	const approvals = proof !== null && typeof proof === "object" ? Reflect.get(proof, "approvals") : undefined;
	if (Array.isArray(approvals) && approvals.length === 1) {
		const decision = approvals[0] as OutcomeApproval;
		return createRefereeOutcomeCommitAdmissionOperation({ decision, prepared });
	}
	const verified = verifyOutcomeCommitAdmissionOperation({
		expectedAclDigest: prepared.intent.aclDigest,
		expectedAnchorDigest: prepared.intent.anchorDigest,
		expectedEpoch: prepared.intent.epoch,
		expectedObjectId: prepared.intent.objectId,
		operation,
	});
	if (!verified.ok) throw new TypeError(`v3 zone outcome projection was rejected: ${verified.reason}`);
	return createOutcomeCommitAdmissionOperation(verified.verified.operation);
}

function creatorAuthorFromSignerSet(exactCanonicalSignerSetBytes: Uint8Array): string {
	const decoded = decodeCanonical(exactCanonicalSignerSetBytes, { maxBytes: 4_096, maxDepth: 3, maxItems: 32 });
	if (!Array.isArray(decoded) || decoded.length !== 1) throw new TypeError("v3 zone creator signer is invalid");
	const signer = decoded[0];
	if (typeof signer !== "object" || signer === null) throw new TypeError("v3 zone creator signer is invalid");
	const keys = Reflect.ownKeys(signer);
	const publicKey = Reflect.get(signer, "publicKey");
	if (
		keys.length !== 2 ||
		!keys.includes("publicKey") ||
		!keys.includes("signerId") ||
		Reflect.get(signer, "signerId") !== "creator" ||
		typeof publicKey !== "string" ||
		!/^[0-9a-f]{64}$/u.test(publicKey)
	) {
		throw new TypeError("v3 zone creator signer is invalid");
	}
	return publicKey;
}

function validateRoomHeadAuthority(value: unknown): asserts value is V3RoomHeadAuthority {
	if (
		typeof value !== "object" ||
		value === null ||
		Array.isArray(value) ||
		!["begin", "commit", "create", "migrate", "read"].every(
			(method) => typeof Reflect.get(value, method) === "function"
		)
	) {
		throw new TypeError("v3 zone room-head authority provider is invalid");
	}
	const initialization: unknown = Reflect.get(value, "initialization");
	if (typeof initialization !== "object" || initialization === null || Array.isArray(initialization)) {
		throw new TypeError("v3 zone room-head authority initialization is invalid");
	}
	const kind: unknown = Reflect.get(initialization, "kind");
	const keys = Object.keys(initialization);
	if ((kind === "create" || kind === "reopen") && keys.length === 1 && keys.includes("kind")) return;
	if (kind === "migrate" && keys.length === 2 && keys.includes("kind") && keys.includes("head")) {
		const head: unknown = Reflect.get(initialization, "head");
		if (typeof head === "object" && head !== null && !Array.isArray(head)) {
			const headKeys = Object.keys(head);
			const currentAnchorDigest: unknown = Reflect.get(head, "currentAnchorDigest");
			const epoch: unknown = Reflect.get(head, "epoch");
			const objectId: unknown = Reflect.get(head, "objectId");
			if (
				headKeys.length === 3 &&
				["currentAnchorDigest", "epoch", "objectId"].every((key) => headKeys.includes(key)) &&
				typeof currentAnchorDigest === "string" &&
				/^[0-9a-f]{64}$/u.test(currentAnchorDigest) &&
				typeof epoch === "number" &&
				Number.isSafeInteger(epoch) &&
				epoch >= 0 &&
				typeof objectId === "string" &&
				objectId.length > 0
			) {
				return;
			}
		}
	}
	throw new TypeError("v3 zone room-head authority initialization is invalid");
}

function creatorAuthorFromInvite(invite: string | V3RoomCreatorInviteMaterial): string {
	if (typeof invite !== "string") return creatorAuthorFromSignerSet(invite.exactCanonicalSignerSetBytes);
	const decoded = decodeCanonical(bytes(invite), { maxBytes: 131_072, maxDepth: 4, maxItems: 128 });
	if (typeof decoded !== "object" || decoded === null) throw new TypeError("v3 zone creator invite is invalid");
	const signerSet = Reflect.get(decoded, "exactCanonicalSignerSetBytes");
	if (!(signerSet instanceof Uint8Array)) throw new TypeError("v3 zone creator invite is invalid");
	return creatorAuthorFromSignerSet(signerSet);
}

/**
 * @param invite - Encoded invite or decoded creator material.
 * @returns The blueprint digest from the invite.
 */
export function blueprintDigestFromInvite(invite: string | V3RoomCreatorInviteMaterial): string {
	const decoded =
		typeof invite === "string"
			? decodeCanonical(bytes(invite), { maxBytes: 131072, maxDepth: 4, maxItems: 128 })
			: invite;
	if (decoded === null || typeof decoded !== "object") throw new TypeError("v3 zone creator invite is invalid");
	const exact = Reflect.get(decoded, "exactCanonicalGenesisAnchorPreimageBytes");
	if (!(exact instanceof Uint8Array)) throw new TypeError("v3 zone creator genesis is invalid");
	const genesis = decodeCanonical(exact, { maxBytes: 65536, maxDepth: 4, maxItems: 128 });
	const selected =
		genesis === null || typeof genesis !== "object" ? undefined : Reflect.get(genesis, "blueprintDigest");
	if (typeof selected !== "string" || !/^[0-9a-f]{64}$/u.test(selected))
		throw new TypeError("v3 zone creator blueprint is invalid");
	return selected;
}

/**
 * @param creatorAuthor - Creator author identifier.
 * @param creatorPeerId - Creator transport identifier.
 * @returns The initial projection for this creator.
 */
export function emptyProjection(creatorAuthor: string, creatorPeerId: string): ZoneProjection {
	return zoneProjection([], emptyZoneState(creatorAuthor, creatorPeerId));
}

function legacyZoneDigest(): string {
	const digest = ZONE_CATALOG.blueprintDigests[0];
	if (!digest || ZONE_CATALOG.blueprintDigests.length !== 1) throw new TypeError("invalid legacy zone catalog");
	return digest;
}

function zoneMigrationCodec(
	kernel: ZoneStateKernel,
	predecessor: boolean
): NonNullable<ReturnType<typeof createV3ZoneApplication>["migration"]> {
	return {
		containsInheritedOperation(operation: Readonly<Record<string, unknown>>, bytes: Uint8Array): boolean {
			if (operation.action !== "commit-outcome-v1") return false;
			const exact = encodeCanonical(verifiedOutcomeCarrier(operation));
			return decodeZoneState(bytes, kernel).outcomes.some((outcome) => sameBytes(exact, encodeCanonical(outcome)));
		},
		canonicalStateBytes: (projection: ZoneProjection): Uint8Array =>
			canonicalZoneStateBytes(projection, !!kernel.spatial),
		prepare(operations: readonly V3RoomAcceptedOperation[], source?: Uint8Array): V3RoomMigrationProjection {
			const prepared = prepareZoneMigration(operations, kernel, source);
			if (predecessor && decodeZoneState(prepared.exactCanonicalApplicationStateBytes, kernel).outcomes.length !== 0)
				throw new TypeError("retained Grid blueprint has no authenticated outcome-transfer reducer");
			return prepared;
		},
	};
}

function prepareZoneMigration(
	operations: readonly V3RoomAcceptedOperation[],
	kernel: ZoneStateKernel,
	exactCanonicalSourceStateBytes?: Uint8Array
): V3RoomMigrationProjection {
	// An id may be placed more than once: the zone's own fold, whose result moves, keeps its last placement.
	for (const row of operations) {
		const action = Reflect.get(row.operation, "action");
		if (action === "commit-outcome-v1") {
			verifiedOutcomeCarrier(row.operation);
			continue;
		}
		if (action === "placeBlock" && kernel.blockForOperation(row.operation) === undefined)
			throw new TypeError("v3 zone migration block is invalid");
	}
	const projection =
		exactCanonicalSourceStateBytes === undefined
			? projectZone(operations, kernel)
			: decodeZoneState(exactCanonicalSourceStateBytes, kernel);
	return Object.freeze({
		exactCanonicalApplicationStateBytes: canonicalZoneStateBytes(projection, !!kernel.spatial),
		importOperations: Object.freeze(
			projection.blocks.map((block) => Object.freeze({ action: "placeBlock", ...block }))
		),
	});
}

function validateFabricTrialId(trialId: string): void {
	if (!/^[a-z0-9-]{1,64}$/u.test(trialId)) throw new TypeError("fabric trial identity is invalid");
}

function validateFabricRunInput(input: FabricRunInput): void {
	if (
		Reflect.ownKeys(input).sort().join(",") !==
		"intervalMs,payloadBytes,payloadFormat,reliableSentinelBytes,sampleCount,trialId"
	) {
		throw new TypeError("fabric trial input differs");
	}
	validateFabricTrialId(input.trialId);
	if (
		input.payloadFormat !== "e3-03-ascii-v1" ||
		!Number.isSafeInteger(input.intervalMs) ||
		input.intervalMs < 1 ||
		input.intervalMs > 1_000 ||
		!Number.isSafeInteger(input.payloadBytes) ||
		input.payloadBytes < 128 ||
		input.payloadBytes > 1_024 ||
		!Number.isSafeInteger(input.reliableSentinelBytes) ||
		input.reliableSentinelBytes < input.payloadBytes ||
		input.reliableSentinelBytes > 16_000 ||
		!Number.isSafeInteger(input.sampleCount) ||
		input.sampleCount < 1 ||
		input.sampleCount > 600
	) {
		throw new TypeError("fabric trial input is invalid");
	}
	const fixedCampaign = /^e3-03-[0-2]$/u.test(input.trialId) && input.intervalMs === 33 && input.sampleCount === 600;
	const fixedCalibration =
		input.trialId === "e3-03-total-loss-calibration" && input.intervalMs === 20 && input.sampleCount === 300;
	const fixedDurableReadinessDiagnostic =
		input.trialId === "e3-03-durable-readiness" &&
		input.intervalMs === 1 &&
		input.sampleCount === 1 &&
		input.payloadBytes === 256 &&
		input.reliableSentinelBytes === 12_000;
	if (!fixedCampaign && !fixedCalibration && !fixedDurableReadinessDiagnostic) {
		throw new TypeError("fabric trial profile differs");
	}
}

function encodeFabricPayload(
	input: FabricRunInput,
	lane: FabricObservation["lane"],
	sequence: number,
	sentAtMs: number,
	sentinel: boolean,
	byteLength: number
): Uint8Array {
	const prefix = `E303|${input.trialId}|${lane}|${String(sequence)}|${String(sentAtMs)}|${sentinel ? "1" : "0"}|`;
	const suffix = "|E303END";
	const padding = byteLength - prefix.length - suffix.length;
	if (padding < 0) throw new TypeError("fabric payload size is invalid");
	const encoded = new TextEncoder().encode(prefix + "x".repeat(padding) + suffix);
	if (encoded.byteLength !== byteLength) throw new TypeError("fabric payload bytes differ");
	return encoded;
}

function decodeFabricPayload(payload: Uint8Array):
	| Readonly<{
			readonly lane: FabricObservation["lane"];
			readonly sentAtMs: number;
			readonly sequence: number;
			readonly sentinel: boolean;
			readonly trialId: string;
	  }>
	| undefined {
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
	} catch {
		return undefined;
	}
	const match = /^E303\|([a-z0-9-]{1,64})\|(raw|reliable)\|([0-9]+)\|([0-9]+)\|([01])\|x*\|E303END$/u.exec(text);
	if (match === null) return undefined;
	const lane = match[2];
	const sequence = Number(match[3]);
	const sentAtMs = Number(match[4]);
	if (
		(lane !== "raw" && lane !== "reliable") ||
		!Number.isSafeInteger(sequence) ||
		sequence < 0 ||
		!Number.isSafeInteger(sentAtMs) ||
		sentAtMs < 0
	) {
		return undefined;
	}
	return Object.freeze({ lane, sentAtMs, sequence, sentinel: match[5] === "1", trialId: match[1] ?? "" });
}

function fabricTrialView(trial: FabricTrialState, durableVertexCount: number): FabricTrialView | undefined {
	if (
		trial.deadlineAtMs === undefined ||
		Date.now() < trial.deadlineAtMs ||
		trial.intervalMs === 0 ||
		trial.sampleCount === 0
	) {
		return undefined;
	}
	const raw = trial.observations.filter(({ lane, sentinel }) => lane === "raw" && !sentinel);
	const reliableBySequence = new Map<number, FabricObservation>();
	for (const observation of trial.observations) {
		if (observation.lane !== "reliable" || observation.sentinel || reliableBySequence.has(observation.sequence)) {
			continue;
		}
		reliableBySequence.set(observation.sequence, observation);
	}
	const reliable = [...reliableBySequence.values()];
	const startedAtMs = Math.min(
		...trial.observations.filter(({ sentinel }) => !sentinel).map(({ sentAtMs }) => sentAtMs)
	);
	const rawAoI = fabricAgeOfInformation(raw, startedAtMs, trial.deadlineAtMs, trial.intervalMs);
	const reliableAoI = fabricAgeOfInformation(reliable, startedAtMs, trial.deadlineAtMs, trial.intervalMs);
	const receivedRaw = [...raw].sort((left, right) => left.receivedAtMs - right.receivedAtMs);
	let maxGap = receivedRaw[0]?.sequence ?? 0;
	for (let index = 1; index < receivedRaw.length; index += 1) {
		maxGap = Math.max(maxGap, (receivedRaw[index]?.sequence ?? 0) - (receivedRaw[index - 1]?.sequence ?? 0));
	}
	return Object.freeze({
		durableDelta: durableVertexCount - trial.durableBaseline,
		fallbackCount: 0,
		maxGap,
		rawAoIP50Ms: fabricPercentile(rawAoI, 0.5),
		rawAoIP95Ms: fabricPercentile(rawAoI, 0.95),
		rawDelivered: raw.length,
		reliableAoIP50Ms: fabricPercentile(reliableAoI, 0.5),
		reliableAoIP95Ms: fabricPercentile(reliableAoI, 0.95),
		reliableDelivered: reliable.length,
		sampleCount: trial.sampleCount,
		trialId: trial.trialId,
	});
}

function decodePosition(payload: Uint8Array): Readonly<{ x: number; y: number }> | undefined {
	try {
		const entities = decodeEntityDeltaBatch(payload);
		const value = entities[0];
		return entities.length === 1 && value?.entityId === 0 ? Object.freeze({ x: value.x, y: value.y }) : undefined;
	} catch {
		return undefined;
	}
}

async function createCreatorInviteMaterial(
	node: DRPNode,
	objectId: string,
	members: readonly Readonly<Enrollment & { readonly order: number }>[]
): Promise<V3RoomCreatorInviteMaterial> {
	const creator = members.find(({ author, order }) => author === node.keychain.localAuthorId && order === 0);
	if (creator === undefined) throw new TypeError("v3 zone creator enrollment is unavailable");
	const application = applicationMaterial();
	const exactCanonicalLatchedAclBytes = encodeCanonical({
		epoch: 0,
		kind: "drp-v3-latched-acl",
		members: [...members]
			.map(({ author }, index) =>
				Object.freeze({
					author,
					finalityKey: index === 0 ? author : null,
					groups: Object.freeze(index === 0 ? ["admin", "finality", "writer"] : ["writer"]),
				})
			)
			.sort((left, right) => compareText(left.author, right.author)),
		objectId,
		permissionless: false,
		version: GRID_GENESIS_PROFILE.latchedAclVersion,
	});
	const signerSet = Object.freeze([Object.freeze({ publicKey: node.keychain.localAuthorId, signerId: "creator" })]);
	const exactCanonicalSignerSetBytes = encodeCanonical(signerSet);
	const exactCanonicalProfileBytes = encodeCanonical({
		cryptoSuiteId: "ed25519-sha256-v3",
		profileId: GRID_GENESIS_PROFILE.profileId,
		quorum: 1,
		signers: signerSet,
	});
	const exactCanonicalParametersCarrierBytes = encodeCanonical(PARAMETERS);
	return createV3RoomCreatorInviteMaterial({
		blueprintDigest: application.blueprintDigest,
		exactCanonicalApplicationStateBytes: encodeCanonical(emptyZoneStateV3(node.keychain.localAuthorId, creator.peerId)),
		exactCanonicalLatchedAclBytes,
		exactCanonicalParametersCarrierBytes,
		exactCanonicalProfileBytes,
		exactCanonicalSignerSetBytes,
		objectId,
		signGenesisAnchorDigest: (anchorDigest) => node.keychain.signWithLocalAuthor(anchorDigest),
	});
}

const SPATIAL_CATALOG = openTrustedBlueprintCatalogBytes({
	catalogBytes: bytes(spatialMaterial.catalogBytes),
	assets: Object.fromEntries(
		Object.entries(spatialMaterial.assets).map(([filename, value]) => [filename, bytes(value)])
	),
});
const ZONE_CATALOG = openTrustedBlueprintCatalogBytes({
	catalogBytes: bytes(catalogMaterial.catalogBytes),
	assets: Object.fromEntries(
		Object.entries(catalogMaterial.assets).map(([filename, value]) => [filename, bytes(value)])
	),
});
const PREDECESSOR_ZONE_CATALOG = openTrustedBlueprintCatalogBytes({
	catalogBytes: bytes(predecessorCatalogMaterial.catalogBytes),
	assets: Object.fromEntries(
		Object.entries(predecessorCatalogMaterial.assets).map(([filename, value]) => [filename, bytes(value)])
	),
});

/**
 * @param selectedDigest - Requested blueprint digest.
 * @returns The artifact and blueprint for the selected version.
 */
export function applicationMaterial(selectedDigest?: string): Readonly<{
	readonly artifactVersion: "current" | "predecessor" | "spatial";
	readonly blueprintDigest: string;
	readonly canonicalBlueprintPackageBytes: Uint8Array;
	readonly catalog: Parameters<typeof createV3RoomSession<ZoneProjection>>[0]["application"]["catalog"];
}> {
	const catalog =
		selectedDigest === undefined || SPATIAL_CATALOG.blueprintDigests.includes(selectedDigest)
			? SPATIAL_CATALOG
			: ZONE_CATALOG.blueprintDigests.includes(selectedDigest)
				? ZONE_CATALOG
				: PREDECESSOR_ZONE_CATALOG;
	const blueprintDigest = catalog.blueprintDigests[0];
	if (
		blueprintDigest === undefined ||
		catalog.blueprintDigests.length !== 1 ||
		(selectedDigest !== undefined && selectedDigest !== blueprintDigest)
	)
		throw new TypeError("v3 zone requires its exact single-entry catalog");
	return Object.freeze({
		artifactVersion:
			catalog === SPATIAL_CATALOG
				? ("spatial" as const)
				: catalog === ZONE_CATALOG
					? ("current" as const)
					: ("predecessor" as const),
		blueprintDigest,
		canonicalBlueprintPackageBytes: catalog.resolve(blueprintDigest).canonicalBlueprintPackageBytes,
		catalog,
	});
}

function encodeEnrollment(value: Enrollment): string {
	return hex(encodeCanonical({ ...value, kind: "ts-drp-v3-zone-enrollment", version: 1 }));
}

function decodeEnrollment(value: string): Enrollment {
	const decoded = decodeCanonical(bytes(value), { maxBytes: 4_096, maxDepth: 3, maxItems: 64 });
	if (typeof decoded !== "object" || decoded === null) throw new TypeError("v3 zone enrollment is invalid");
	const author = Reflect.get(decoded, "author");
	const peerId = Reflect.get(decoded, "peerId");
	if (
		Reflect.get(decoded, "kind") !== "ts-drp-v3-zone-enrollment" ||
		Reflect.get(decoded, "version") !== 1 ||
		typeof author !== "string" ||
		!/^[0-9a-f]{64}$/u.test(author) ||
		typeof peerId !== "string" ||
		peerId.length === 0
	) {
		throw new TypeError("v3 zone enrollment is invalid");
	}
	return Object.freeze({ author, peerId });
}

function encodeZoneInvite(value: ZoneInvite): string {
	return hex(encodeCanonical({ ...value, kind: "ts-drp-v3-zone-invite", version: 1 }));
}

function decodeZoneInvite(value: string): ZoneInvite {
	const decoded = decodeCanonical(bytes(value), { maxBytes: 131_072, maxDepth: 4, maxItems: 32 });
	if (typeof decoded !== "object" || decoded === null) throw new TypeError("v3 zone invite is invalid");
	const keys = Reflect.ownKeys(decoded);
	if (
		keys.length !== ZONE_INVITE_KEYS.length ||
		keys.some((key) => typeof key !== "string" || !ZONE_INVITE_KEYS.some((candidate) => candidate === key)) ||
		Reflect.get(decoded, "kind") !== "ts-drp-v3-zone-invite" ||
		Reflect.get(decoded, "version") !== 1
	) {
		throw new TypeError("v3 zone invite is invalid");
	}
	const roomInvite = Reflect.get(decoded, "roomInvite");
	const zoneId = Reflect.get(decoded, "zoneId");
	if (
		typeof roomInvite !== "string" ||
		!/^[0-9a-f]+$/u.test(roomInvite) ||
		typeof zoneId !== "string" ||
		zoneId.length === 0
	) {
		throw new TypeError("v3 zone invite is invalid");
	}
	return Object.freeze({ roomInvite, zoneId });
}

function openPreparedTradeIntent(
	exactCanonicalIntentHex: string,
	exactCanonicalPayloadHex: string
): PreparedOutcomeIntent {
	const exactCanonicalIntentBytes = bytes(exactCanonicalIntentHex);
	const exactCanonicalPayloadBytes = bytes(exactCanonicalPayloadHex);
	const decoded = decodeCanonical(exactCanonicalIntentBytes);
	if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) {
		throw new TypeError("v3 zone trade intent is invalid");
	}
	const aclDigest = Reflect.get(decoded, "aclDigest");
	const anchorDigest = Reflect.get(decoded, "anchorDigest");
	const clientOperationId = Reflect.get(decoded, "clientOperationId");
	const counterparties = Reflect.get(decoded, "counterparties");
	const epoch = Reflect.get(decoded, "epoch");
	const objectId = Reflect.get(decoded, "objectId");
	const outcomeKind = Reflect.get(decoded, "outcomeKind");
	if (
		typeof aclDigest !== "string" ||
		typeof anchorDigest !== "string" ||
		typeof clientOperationId !== "string" ||
		!Array.isArray(counterparties) ||
		counterparties.some((counterparty) => typeof counterparty !== "string") ||
		typeof epoch !== "number" ||
		typeof objectId !== "string" ||
		typeof outcomeKind !== "string"
	) {
		throw new TypeError("v3 zone trade intent is invalid");
	}
	const prepared = prepareOutcomeIntent({
		aclDigest,
		anchorDigest,
		clientOperationId,
		counterparties: counterparties as string[],
		epoch,
		exactCanonicalPayloadBytes,
		objectId,
		outcomeKind,
	});
	if (!sameBytes(prepared.exactCanonicalIntentBytes, exactCanonicalIntentBytes)) {
		throw new TypeError("v3 zone trade intent bytes differ");
	}
	return prepared;
}

function tradeIntentView(
	prepared: PreparedOutcomeIntent,
	status: "accepted" | "approved" | "pending" | "ready" | "recovered",
	approvalCount: number
): TradeIntentView {
	return Object.freeze({
		aclDigest: prepared.intent.aclDigest,
		anchorDigest: prepared.intent.anchorDigest,
		approvalCount,
		clientOperationId: prepared.intent.clientOperationId,
		counterparties: Object.freeze([...prepared.intent.counterparties]),
		epoch: prepared.intent.epoch,
		intentDigest: prepared.intentDigest,
		objectId: prepared.intent.objectId,
		outcomeKind: prepared.intent.outcomeKind,
		status,
	});
}

function keepsTrade(projection: ZoneProjection, trade: TradeIntentView): boolean {
	return projection.outcomes.some(
		(outcome) =>
			outcome.proof.clientOperationId === trade.clientOperationId &&
			preparedOutcomeCarrier(outcome).intentDigest === trade.intentDigest
	);
}

/**
 * What the page says of a trade it accepted in an epoch that has closed. Its proof is bound to that epoch,
 * so the room never offers it again. The state keeps the trades in order and drops only the oldest, so a trade
 * that is absent beside an older one, or while nothing was dropped yet, was not made. Beside only trades of
 * its own epoch or later, it may have been made and dropped.
 * @param intent - The last trade this page followed.
 * @param context - The zone's current context.
 * @param projection - The zone's current projection.
 * @param localAuthor - This page's author.
 * @returns The expired or unlisted view, or undefined when the trade was made or was never accepted.
 */
function closedEpochTradeIntent(
	intent: TradeIntentView | undefined,
	context: OutcomeContext | null,
	projection: ZoneProjection,
	localAuthor: string
): TradeIntentView | undefined {
	if (
		intent === undefined ||
		context === null ||
		context.objectId !== intent.objectId ||
		context.anchorDigest === intent.anchorDigest
	)
		return undefined;
	if (intent.status === "expired" || intent.status === "unlisted") return intent;
	if (
		intent.status !== "accepted" ||
		// The creator closes its epoch with every trade it accepted.
		localAuthor === projection.creatorAuthor ||
		projection.trades.get(intent.clientOperationId)?.intentDigest === intent.intentDigest ||
		keepsTrade(projection, intent)
	)
		return undefined;
	const [oldest] = projection.outcomes;
	const oldestIntent = oldest === undefined ? undefined : preparedOutcomeCarrier(oldest).intent;
	const mayBeDropped =
		projection.outcomes.length >= GRID_ZONE_TRADES_KEPT &&
		oldestIntent?.objectId === intent.objectId &&
		oldestIntent.epoch >= intent.epoch;
	return Object.freeze({ ...intent, status: mayBeDropped ? ("unlisted" as const) : ("expired" as const) });
}

function absentTradeIntent(): TradeIntentView {
	return Object.freeze({
		aclDigest: "",
		anchorDigest: "",
		approvalCount: 0,
		clientOperationId: "",
		counterparties: Object.freeze([]),
		epoch: 0,
		intentDigest: "",
		objectId: "",
		outcomeKind: "",
		status: "absent",
	});
}

function sameOutcomeContext(left: OutcomeContext, right: OutcomeContext): boolean {
	return (
		left.aclDigest === right.aclDigest &&
		left.anchorDigest === right.anchorDigest &&
		left.epoch === right.epoch &&
		left.objectId === right.objectId
	);
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
	return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}

function validTradeAsset(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/u.test(value);
}

function digest(domain: string, value: Uint8Array): string {
	return hex(hashDomain(domain, value));
}

function migrationTargetObjectId(sourceObjectId: string, rehearsalNonce: Uint8Array): string {
	const separator = sourceObjectId.indexOf(":");
	if (separator <= 0 || separator === sourceObjectId.length - 1) {
		throw new TypeError("v3 zone migration source object id is invalid");
	}
	const identity = hashDomain(
		"ts-drp/v3-room-migration-target-object/v1",
		encodeCanonical({ rehearsalNonce: new Uint8Array(rehearsalNonce), sourceObjectId })
	);
	const targetObjectId = `${sourceObjectId.slice(0, separator)}:${hex(identity.subarray(0, 16))}`;
	if (targetObjectId === sourceObjectId) throw new TypeError("v3 zone migration target object id is invalid");
	return targetObjectId;
}

function hex(value: Uint8Array): string {
	return Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function bytes(value: string): Uint8Array {
	if (value.length === 0 || value.length % 2 !== 0 || !/^[0-9a-f]+$/u.test(value)) {
		throw new TypeError("v3 zone hex value is invalid");
	}
	return Uint8Array.from(value.match(/.{2}/gu) ?? [], (pair) => Number.parseInt(pair, 16));
}

function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}
