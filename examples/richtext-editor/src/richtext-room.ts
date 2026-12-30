/**
 * Real ts-drp v3 room host for the Live Collaborative Rich-Text Editor.
 *
 * Composes the complete Wave 1-3 production golden path with zero mocks:
 * - `@ts-drp/blueprints` `v3-richtext.v1` YATA/RGA + Peritext (all 7 mark types) + hard epoch compaction (N -> 0 tombstones)
 * - Trusted blueprint catalog (`v3-richtext-editor.v1`) built via `@ts-drp/blueprint-toolchain`
 * - Reserved Sequence Blocks (`authorSequenceBlocks: 1`) + `writeBehindOperationActions: ["rtEdit"]`
 * - `createV3RoomSession` selecting `opfs-sqlite-strict` inside DedicatedWorker (zero COOP/COEP) with `idb-strict` fallback
 * - `@ts-drp/ephemeral` `wireVersion: 4` compact cursor sync (`54-63 B` wire frames) with automatic rollover rebinding
 * - Phase 5 live Host Migration (`+ Backup 1/2`, `2/3 Quorum`, `3/4 BFT`, `Handoff 1/1`)
 * - Phase 7a/7c `drp-columnar-v1` v2 encrypted version history + RFC 9162 Merkle proofs + irreversible DEK erasure
 */
import { openTrustedBlueprintCatalogBytes } from "@ts-drp/blueprint-catalog/bytes";
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { EphemeralChannelOptions, EphemeralStats } from "@ts-drp/ephemeral";
import {
	createV3RoomCreatorInviteMaterial,
	createV3RoomEphemeralManager,
	createV3RoomMoveProblems,
	createV3RoomRolloverPolicy,
	createV3RoomSession,
	emptyHostMigrationState,
	type HostMigrationState,
	openV3RoomHostMigration,
	openV3RoomSuccessorDelivery,
	prepareV3RoomPlayerDatabase,
	type V3RoomAcceptedOperation,
	type V3RoomCreatorInviteMaterial,
	type V3RoomEphemeralManager,
	type V3RoomHeadAuthority,
	type V3RoomHostMigrationController,
	type V3RoomMigrationProjection,
	type V3RoomMoveProblem,
	type V3RoomProjectionFoldInput,
	type V3RoomProjectionInput,
	type V3RoomRolloverPolicy,
	type V3RoomSession,
	type V3RoomSuccessorDelivery,
} from "@ts-drp/example-v3-room";
import { closeV3RoomOwners } from "@ts-drp/example-v3-room/shutdown";
import type { DRPNode } from "@ts-drp/node";
import { detectOpfsSahpoolSupport } from "@ts-drp/storage-browser/maintenance";
import { type BrowserRoomHeadAuthority, createBrowserRoomHeadAuthority } from "@ts-drp/storage-browser/room-head";

import { AUTHOR_SEQ_COUNT, reserveAuthorSeqFloor } from "./author-seq";
import { RICHTEXT_GENESIS_PROFILE } from "./profile";
import { type ArchivedEpochReadResult, RichTextArchiveManager, type RichTextArchiveSnapshot } from "./richtext-archive";
import catalogMaterial from "./richtext-catalog-material.json" with { type: "json" };
import { RICHTEXT_ROLLOVER_BUDGET } from "./rollover";
import {
	applyRichTextOperation,
	type CompactedMarkSpan,
	compareOpId,
	createRichTextState,
	createV3RichTextDescriptor,
	deriveNextAuthorSeq,
	type PeritextExpandPolicy,
	type ProseMirrorStepLike,
	prosemirrorStepsToRichTextOps,
	rebaseDisplacedRichTextOp,
	type RichTextBaseSnapshot,
	type RichTextEditOperation,
	type RichTextMarkAttrs,
	type RichTextMarkType,
	type RichTextState,
} from "../../../packages/blueprints/dist/src/richtext/index.js";

export const RICHTEXT_ROOM_PARAMETERS = Object.freeze({
	authorShareMultiplier: 4,
	authorSequenceBlocks: RICHTEXT_GENESIS_PROFILE.authorSequenceBlocks,
	maxEpochVertices: 8192,
	maxEpochBytes: 8_388_608,
	maxDependencies: 16,
	snapshotChunkBytes: 131_072,
	maxSnapshotBytes: 268_435_456,
	maxPendingEntries: 4096,
	maxPendingBytes: 16_777_216,
	maxApplicationStateBytes: 98_304,
});

/** `@ts-drp/ephemeral` `wireVersion: 4` compact channel config for 54-63 B live cursor frames. */
export const RICHTEXT_EPHEMERAL_OPTIONS: EphemeralChannelOptions = Object.freeze({
	wireVersion: 4 as const,
	maxMessageBytes: 1_024,
	maxSequencedKeys: 16,
	maxSequencedSenders: 32,
	receiveRateLimit: Object.freeze({
		messagesPerSecond: 120,
		burstMessages: 48,
		bytesPerSecond: 65_536,
		burstBytes: 16_384,
	}),
});

const RICHTEXT_INVITE_KEYS = ["docId", "kind", "roomInvite", "version"] as const;
const descriptor = createV3RichTextDescriptor("");

interface Enrollment {
	readonly author: string;
	readonly peerId: string;
}

interface StoredBlueprintOp {
	readonly author: string;
	readonly id: string;
	readonly op: RichTextEditOperation;
}

interface BlueprintWireState {
	readonly version: 1;
	readonly creatorAuthor: string;
	readonly creatorPeerId: string;
	readonly roster: readonly Readonly<Enrollment & { readonly order: number }>[];
	readonly hosts: readonly string[];
	readonly baseEpoch: number;
	readonly base: RichTextBaseSnapshot;
	readonly ops: readonly StoredBlueprintOp[];
}

interface RichTextRoomProjection {
	readonly creatorAuthor: string;
	readonly creatorPeerId: string;
	readonly acceptedDigests: readonly string[];
	readonly roster: readonly Readonly<Enrollment & { readonly order: number }>[];
	readonly transportPeerAuthors: readonly Readonly<{ readonly author: string; readonly peerId: string }>[];
	readonly writerAuthors: readonly string[];
	readonly blueprintState: BlueprintWireState;
	readonly richTextState: RichTextState;
	readonly authenticatedClosedBase?: Readonly<{
		readonly closedEpoch: number;
		readonly base: RichTextBaseSnapshot;
	}>;
}

export type RichTextLocalEditInput =
	| Readonly<{ readonly kind: "insert"; readonly offset: number; readonly text: string }>
	| Readonly<{ readonly kind: "delete"; readonly start: number; readonly end: number }>
	| Readonly<{ readonly kind: "replaceRange"; readonly start: number; readonly end: number; readonly text: string }>
	| Readonly<{
			readonly kind: "addMark";
			readonly start: number;
			readonly end: number;
			readonly markType: RichTextMarkType;
			readonly attrs?: RichTextMarkAttrs;
			readonly expand?: PeritextExpandPolicy;
	  }>
	| Readonly<{
			readonly kind: "removeMark";
			readonly start: number;
			readonly end: number;
			readonly markType: RichTextMarkType;
			readonly attrs?: RichTextMarkAttrs;
	  }>
	| Readonly<{ readonly kind: "proseMirrorSteps"; readonly steps: readonly ProseMirrorStepLike[] }>
	| Readonly<{ readonly kind: "precomputedOps"; readonly ops: readonly RichTextEditOperation[] }>;

export interface RichTextEphemeralTelemetry {
	readonly wireVersion: 4;
	readonly generation: number;
	readonly rolloverRebinds: number;
	readonly authorizedPeers: readonly string[];
	readonly rawLinks: number;
	readonly stats: EphemeralStats;
}

export interface RichTextRoomSnapshot {
	readonly acceptedOperationDigest: string;
	readonly docId: string;
	readonly authorSequenceBlocks: boolean;
	readonly storageBackend: "opfs-sqlite-strict" | "idb-strict";
	readonly crossOriginIsolated: boolean;
	readonly visibleText: string;
	readonly marks: readonly CompactedMarkSpan[];
	readonly richTextState: RichTextState;
	readonly activeRuns: number;
	readonly markOpsCount: number;
	readonly tombstones: number;
	readonly lastTombstonesBeforeCompaction: number | null;
	readonly canonicalStateBytes: number;
	readonly connectedRoomPeers: readonly string[];
	readonly durableVertexCount: number;
	readonly enrollment: string;
	readonly ephemeral: RichTextEphemeralTelemetry;
	readonly epoch: number;
	readonly hostMigration: HostMigrationState;
	readonly archive: RichTextArchiveSnapshot;
	readonly authorizedHosts: readonly string[];
	readonly invite: string;
	readonly issueCount: number;
	readonly lastIssueMs: number | null;
	readonly localAuthor: string;
	readonly authorSeqFloor: number;
	readonly localPeerId: string;
	/** Own edits that wait long, or that were refused for good or not saved after they returned. */
	readonly moveProblems: readonly V3RoomMoveProblem[];
	readonly ready: boolean;
	readonly role: "creator" | "member" | "idle";
	readonly rollovers: number;
	readonly rolloverStatus: string;
	readonly storageNotice: string | null;
	readonly roster: readonly Readonly<{ readonly author: string; readonly order: number; readonly peerId: string }>[];
}

export interface RichTextRoomHeadOpenContext {
	readonly author: string;
	readonly creatorInvite: string | V3RoomCreatorInviteMaterial;
	readonly objectId: string;
	readonly operation: "create" | "join";
}

export type RichTextRoomHeadAuthorityFactory = (
	context: Readonly<RichTextRoomHeadOpenContext>
) => V3RoomHeadAuthority | Promise<V3RoomHeadAuthority>;

export interface RichTextRoomApi {
	readonly ephemeralManager: V3RoomEphemeralManager;
	create(memberEnrollments: string | readonly string[]): Promise<RichTextRoomSnapshot>;
	join(invite: string): Promise<RichTextRoomSnapshot>;
	applyEdit(edit: RichTextLocalEditInput): Promise<Readonly<{ readonly issueMs: number; readonly opCount: number }>>;
	flush(): Promise<void>;
	triggerRollover(): Promise<
		Readonly<{
			readonly epoch: number;
			readonly rolloverMs: number;
			readonly tombstonesBefore: number;
			readonly tombstonesAfter: number;
		}>
	>;
	readArchivedEpoch(epoch: number): Promise<ArchivedEpochReadResult>;
	eraseArchivedEpoch(
		epoch: number
	): Promise<Readonly<{ readonly erasedCount: number; readonly erasedAtMs: number; readonly epoch: number }>>;
	hostMigrationBackup(targetPeerId?: string): Promise<HostMigrationState>;
	hostMigrationQuorum2of3(targetPeerIds?: readonly string[]): Promise<HostMigrationState>;
	hostMigrationBft3of4(targetPeerIds?: readonly string[]): Promise<HostMigrationState>;
	hostMigrationHandoff(targetPeerId?: string): Promise<HostMigrationState>;
	hostMigrationSeal(): Promise<HostMigrationState>;
	snapshot(): RichTextRoomSnapshot;
	close(): Promise<void>;
}

const RICHTEXT_CATALOG = openTrustedBlueprintCatalogBytes({
	catalogBytes: bytes(catalogMaterial.catalogBytes),
	assets: Object.fromEntries(
		Object.entries(catalogMaterial.assets).map(([filename, value]) => [filename, bytes(value)])
	),
});

function richtextApplicationMaterial(): Readonly<{
	readonly blueprintDigest: string;
	readonly canonicalBlueprintPackageBytes: Uint8Array;
	readonly catalog: Parameters<typeof createV3RoomSession<RichTextRoomProjection>>[0]["application"]["catalog"];
}> {
	const blueprintDigest = RICHTEXT_CATALOG.blueprintDigests[0];
	if (blueprintDigest === undefined || RICHTEXT_CATALOG.blueprintDigests.length !== 1) {
		throw new TypeError("richtext editor requires its exact single-entry blueprint catalog");
	}
	return Object.freeze({
		blueprintDigest,
		canonicalBlueprintPackageBytes: RICHTEXT_CATALOG.resolve(blueprintDigest).canonicalBlueprintPackageBytes,
		catalog: RICHTEXT_CATALOG,
	});
}

async function indexedDbExists(databaseName: string): Promise<boolean> {
	const factory = Reflect.get(globalThis, "indexedDB") as IDBFactory | undefined;
	if (factory === undefined) return false;
	if (typeof factory.databases === "function") {
		const list = await factory.databases();
		return list.some((entry) => entry.name === databaseName);
	}
	return new Promise<boolean>((resolve, reject) => {
		const request = factory.open(databaseName);
		let absent = false;
		request.onupgradeneeded = (event): void => {
			if (event.oldVersion !== 0) return;
			absent = true;
			request.transaction?.abort();
		};
		request.onsuccess = (): void => {
			request.result.close();
			resolve(true);
		};
		request.onerror = (): void => {
			if (absent) resolve(false);
			else reject(request.error ?? new Error("RICHTEXT_HEAD_DB_PROBE_FAILED"));
		};
	});
}

async function defaultBrowserHeadAuthority(
	context: Readonly<RichTextRoomHeadOpenContext>
): Promise<BrowserRoomHeadAuthority> {
	const databaseName =
		"ts-drp-v3-richtext-head--" +
		hex(
			hashDomain(
				"ts-drp/richtext-editor-head/v1",
				new TextEncoder().encode(`${context.objectId}\u0000${context.author}`)
			)
		);
	const exists = await indexedDbExists(databaseName);
	return createBrowserRoomHeadAuthority({
		databaseName,
		initialization: exists ? { kind: "reopen" } : { kind: "create" },
	});
}

async function isOpfsStorageAvailable(): Promise<boolean> {
	if (!detectOpfsSahpoolSupport()) return false;
	const storage = globalThis.navigator?.storage;
	if (typeof storage?.getDirectory !== "function") return true;
	try {
		await storage.getDirectory();
		return true;
	} catch (error) {
		const name =
			error instanceof DOMException
				? error.name
				: error !== null && typeof error === "object"
					? Reflect.get(error, "name")
					: undefined;
		if (name === "SecurityError" || name === "NotAllowedError" || name === "UnknownError") {
			return false;
		}
		throw error;
	}
}

function emptyArchiveSnapshot(): RichTextArchiveSnapshot {
	return Object.freeze({ archiveRootDigest: null, treeSize: 0, entries: Object.freeze([]) });
}

/**
 * @param node - Authenticated editor node.
 * @param onSnapshot - Receives updated room snapshots.
 * @param roomHeadAuthorityForOpen - Factory for the room head authority.
 * @returns The editor room controls.
 */
export function createRichTextRoom(
	node: DRPNode,
	onSnapshot: (snapshot: RichTextRoomSnapshot) => void,
	roomHeadAuthorityForOpen?: RichTextRoomHeadAuthorityFactory
): RichTextRoomApi {
	const localAuthor = node.keychain.localAuthorId;
	const localPeerId = node.networkNode.peerId;
	const enrollment = encodeEnrollment({ author: localAuthor, peerId: localPeerId });
	let storageBackend: "opfs-sqlite-strict" | "idb-strict" = detectOpfsSahpoolSupport()
		? "opfs-sqlite-strict"
		: "idb-strict";
	if (storageBackend === "opfs-sqlite-strict") {
		void isOpfsStorageAvailable()
			.then((available) => {
				if (!available && storageBackend !== "idb-strict") {
					storageBackend = "idb-strict";
					emit();
				}
			})
			.catch(() => undefined);
	}

	let room: V3RoomSession<RichTextRoomProjection> | undefined;
	let ownedHead: BrowserRoomHeadAuthority | undefined;
	let rollover: V3RoomRolloverPolicy | undefined;
	let delivery: V3RoomSuccessorDelivery | undefined;
	let hostMigration: V3RoomHostMigrationController | undefined;
	let archiveManager: RichTextArchiveManager | undefined;
	let projection = emptyProjection(localAuthor, localPeerId);
	let acceptedOperationDigest = digest("ts-drp/richtext-accepted/v1", encodeCanonical(projection.acceptedDigests));
	let docId = "";
	let invite = "";
	let role: "creator" | "member" | "idle" = "idle";
	let currentEpoch = 0;
	let rollovers = 0;
	let rolloverRebinds = 0;
	let rolloverStatus = "ready";
	let lastIssueMs: number | null = null;
	let issueCount = 0;
	let localEditCounter = 0;
	let sessionNonce = randomHex(8);
	// The page and this room issue from the same reservation, even across epoch changes.
	let authorSeqFloor = 0;
	let nextAuthorSeq = 0;
	let lastTombstonesBeforeCompaction: number | null = null;
	const pendingArchives = new Map<number, RichTextBaseSnapshot>();
	const committedArchiveEpochs = new Set<number>();
	let closeRequested = false;
	let opening: Promise<RichTextRoomSnapshot> | undefined;
	let closing: Promise<void> | undefined;
	let manualRolloverInFlight:
		| Promise<
				Readonly<{
					readonly epoch: number;
					readonly rolloverMs: number;
					readonly tombstonesBefore: number;
					readonly tombstonesAfter: number;
				}>
		  >
		| undefined;
	let stopRoomAdopted: (() => void) | undefined;

	const ephemeralManager = createV3RoomEphemeralManager({
		options: RICHTEXT_EPHEMERAL_OPTIONS,
		onChannelRebound: (event) => {
			if (event.reason === "rollover" || event.reason === "redirect") {
				rolloverRebinds += 1;
				emit();
			}
		},
		onError: (error) => console.warn("Rich-text ephemeral manager error", error),
	});

	const enqueuePendingArchiveBase = (closedEpoch: number, base: RichTextBaseSnapshot): void => {
		if (closedEpoch < 0) return;
		if (committedArchiveEpochs.has(closedEpoch)) {
			pendingArchives.delete(closedEpoch);
			return;
		}
		if (!pendingArchives.has(closedEpoch)) {
			pendingArchives.set(closedEpoch, base);
		}
	};

	const flushPendingArchives = async (): Promise<number> => {
		const manager = archiveManager;
		if (manager === undefined || pendingArchives.size === 0) return 0;
		const epochs = [...pendingArchives.keys()].sort((a, b) => a - b);
		let archived = 0;
		for (const epoch of epochs) {
			if (archiveManager !== manager) break;
			const base = pendingArchives.get(epoch);
			if (base === undefined) continue;
			await manager.archiveClosedEpoch({
				epoch,
				author: localAuthor,
				base,
			});
			if (archiveManager === manager) {
				committedArchiveEpochs.add(epoch);
				pendingArchives.delete(epoch);
				archived += 1;
			}
		}
		return archived;
	};

	const installProjection = (value: RichTextRoomProjection): void => {
		const prevState = projection.richTextState;
		if (value.richTextState.epoch > prevState.epoch) {
			const prevTombstones = descriptor.getTombstoneCount(prevState);
			if (prevTombstones > 0) {
				lastTombstonesBeforeCompaction = prevTombstones;
			}
		}
		projection = value;
		acceptedOperationDigest = digest("ts-drp/richtext-accepted/v1", encodeCanonical(value.acceptedDigests));
		if (value.authenticatedClosedBase !== undefined) {
			enqueuePendingArchiveBase(value.authenticatedClosedBase.closedEpoch, value.authenticatedClosedBase.base);
			void flushPendingArchives()
				.then((count) => {
					if (count > 0) emit();
				})
				.catch((error: unknown) => console.warn("Rich-text epoch archival failed; retained for retry", error));
		}
	};

	const archiveClosedEpochIfNeeded = async (closedEpoch: number, sourceState: RichTextState): Promise<void> => {
		if (closedEpoch < 0) return;
		const compacted = descriptor.compactEpoch(sourceState);
		enqueuePendingArchiveBase(
			closedEpoch,
			Object.freeze({
				epoch: closedEpoch,
				text: compacted.base.text,
				marks: compacted.base.marks,
			})
		);
		await flushPendingArchives();
	};

	const applyEpochAdvance = (nextEpoch: number): boolean => {
		if (!Number.isSafeInteger(nextEpoch) || nextEpoch <= currentEpoch) return false;
		currentEpoch = nextEpoch;
		rollovers += 1;
		if (!ephemeralManager.closed()) {
			ephemeralManager.onRollover(nextEpoch);
		}
		if (pendingArchives.size > 0) {
			void flushPendingArchives()
				.then((count) => {
					if (count > 0) emit();
				})
				.catch((error: unknown) => console.warn("Rich-text epoch archival retry failed", error));
		}
		return true;
	};

	const recordEpochTransition = (nextEpoch: number): void => {
		if (applyEpochAdvance(nextEpoch)) emit();
	};

	const snapshot = (): RichTextRoomSnapshot => {
		const liveEpoch = room?.authority()?.epoch ?? currentEpoch;
		if (liveEpoch > currentEpoch) {
			applyEpochAdvance(liveEpoch);
		}
		const rtState = projection.richTextState;
		const rawSnap = docId.length === 0 ? undefined : node.ephemeralUnreliableWebRtcSnapshot(docId);
		return Object.freeze({
			acceptedOperationDigest,
			docId,
			authorSequenceBlocks: RICHTEXT_ROOM_PARAMETERS.authorSequenceBlocks === 1,
			storageBackend,
			crossOriginIsolated: Boolean(Reflect.get(globalThis, "crossOriginIsolated")),
			visibleText: descriptor.getVisibleText(rtState),
			marks: descriptor.getMarks(rtState),
			richTextState: rtState,
			activeRuns: rtState.runs.length,
			markOpsCount: rtState.markOps.length,
			tombstones: descriptor.getTombstoneCount(rtState),
			lastTombstonesBeforeCompaction,
			canonicalStateBytes: descriptor.canonicalStateBytes(rtState).byteLength,
			connectedRoomPeers: Object.freeze([...(room?.connectedPeers() ?? [])]),
			durableVertexCount: projection.acceptedDigests.length,
			enrollment,
			ephemeral: Object.freeze({
				wireVersion: 4 as const,
				generation: ephemeralManager.generation(),
				rolloverRebinds,
				authorizedPeers: ephemeralManager.authorizedPeers(),
				rawLinks: rawSnap?.links.length ?? 0,
				stats: ephemeralManager.stats(),
			}),
			epoch: currentEpoch,
			hostMigration: hostMigration?.state() ?? emptyHostMigrationState(localPeerId),
			archive: archiveManager?.snapshot() ?? emptyArchiveSnapshot(),
			authorizedHosts: Object.freeze([...projection.blueprintState.hosts]),
			invite,
			issueCount,
			lastIssueMs,
			localAuthor,
			authorSeqFloor,
			localPeerId,
			moveProblems: moveProblems.list(),
			ready: room !== undefined,
			role,
			rollovers,
			rolloverStatus,
			storageNotice:
				room?.historyStorage?.().state === "full"
					? "This device has no storage left. Keep this tab open and free some space. Saving will retry automatically."
					: delivery?.creatorStorage().state === "full"
						? "The document creator is out of storage. Editing will resume when the creator has space again."
						: null,
			roster: projection.roster,
		});
	};

	const emit = (): void => {
		onSnapshot(snapshot());
	};

	const moveProblems = createV3RoomMoveProblems(() => emit());

	const resetState = (): void => {
		pendingArchives.clear();
		committedArchiveEpochs.clear();
		installProjection(emptyProjection(localAuthor, localPeerId));
		archiveManager = undefined;
		docId = "";
		invite = "";
		role = "idle";
		currentEpoch = 0;
		rollovers = 0;
		rolloverRebinds = 0;
		rolloverStatus = "ready";
		lastIssueMs = null;
		issueCount = 0;
		localEditCounter = 0;
		sessionNonce = randomHex(8);
		authorSeqFloor = 0;
		nextAuthorSeq = 0;
		lastTombstonesBeforeCompaction = null;
		moveProblems.clear();
	};

	const performOpen = async (
		selectedDocId: string,
		creatorInvite: string | V3RoomCreatorInviteMaterial,
		bootstrapMembers: readonly Readonly<Enrollment & { readonly order: number }>[],
		operation: "create" | "join"
	): Promise<RichTextRoomSnapshot> => {
		resetState();
		authorSeqFloor = await reserveAuthorSeqFloor(localAuthor);
		nextAuthorSeq = authorSeqFloor;
		docId = selectedDocId;
		archiveManager = new RichTextArchiveManager(selectedDocId, selectedDocId, localAuthor, (digestBytes) =>
			node.keychain.signWithLocalAuthor(digestBytes)
		);
		await archiveManager
			.hydrate()
			.catch((error: unknown) => console.warn("Rich-text archive hydration deferred after read error", error));
		let opened: V3RoomSession<RichTextRoomProjection> | undefined;
		let openingMigration: V3RoomHostMigrationController | undefined;
		let headToClose: BrowserRoomHeadAuthority | undefined;
		try {
			const separator = selectedDocId.indexOf(":");
			if (separator <= 0) throw new TypeError("richtext creator identity is invalid");
			const creatorPeerId = selectedDocId.slice(0, separator);
			const creatorAuthor = creatorAuthorFromInvite(creatorInvite);
			const headContext = Object.freeze({
				author: localAuthor,
				creatorInvite,
				objectId: selectedDocId,
				operation,
			});
			const roomHeadAuthority: V3RoomHeadAuthority =
				roomHeadAuthorityForOpen !== undefined
					? await roomHeadAuthorityForOpen(headContext)
					: (headToClose = await defaultBrowserHeadAuthority(headContext));
			if (closeRequested) throw new Error("richtext room closed during open");

			const isCreator = localAuthor === creatorAuthor;
			const creatorFinalitySigner = isCreator ? await node.keychain.acquireLocalAuthorFinalitySigner() : undefined;
			if (closeRequested) throw new Error("richtext room closed during open");

			const application = createRichTextRoomApplication(bootstrapMembers, creatorPeerId, creatorAuthor);

			// Subscribe before joining the room. Start discovery only once the room is bound.
			openingMigration = openV3RoomHostMigration({
				browserCustody: {
					custodyMode: "fate-shared-webcrypto",
					correlatedEvictionTrustLabel: "Browser quorum · simultaneous eviction may stall the room",
				},
				epochCloserPresent: () => delivery?.creatorReachable() ?? true,
				isCreator,
				node,
				objectId: selectedDocId,
				onStateChange: () => emit(),
				roomPeers: () => room?.connectedPeers() ?? [],
			});

			const successorDeliveryHooks = ephemeralManager.wrapSuccessorDeliveryHooks({
				onError: (error) => console.warn("Rich-text successor delivery error; retrying", error),
				onRefused: (error) => console.warn("Rich-text successor offer refused", error),
				onMemberBehind: () => void rollover?.publishCurrent(),
				onCreatorStorage: () => emit(),
				onInstalled: (installedEpoch) => {
					recordEpochTransition(installedEpoch);
				},
			});
			delivery = openV3RoomSuccessorDelivery(
				node,
				selectedDocId,
				isCreator ? "creator" : "member",
				successorDeliveryHooks
			);

			const rolloverHooks = ephemeralManager.wrapRolloverHooks({
				publishSuccessor: (offer, epoch) => delivery?.publish(offer, epoch) ?? Promise.resolve(),
				requestSuccessor: () => delivery?.request(),
				creatorStorageFull: () => delivery?.creatorStorage().state === "full",
				creatorReachable: () => hostMigration?.epochsClosable() ?? delivery?.creatorReachable() ?? true,
				onRollover: (event) => {
					recordEpochTransition(event.successorEpoch);
				},
				onStatus: (status) => {
					rolloverStatus = status.state;
					emit();
				},
				onDeclined: (declined) => {
					console.warn("Rich-text edit declined:", declined.message);
					moveProblems.declined(declined);
				},
				onError: (error) => console.warn("Rich-text rollover failed; retrying", error),
			});

			const policy = createV3RoomRolloverPolicy({
				role: isCreator ? "creator" : "member",
				budget: RICHTEXT_ROLLOVER_BUDGET,
				identity: (op) => {
					const action = op.action;
					return typeof action === "string" && application.displacementPolicies[action] === "rebase"
						? `${action}\u0000${application.displacedOperationIdentity(op)}`
						: undefined;
				},
				writerCapacity: {
					maxDependencies: RICHTEXT_ROOM_PARAMETERS.maxDependencies,
					profileId: RICHTEXT_GENESIS_PROFILE.profileId,
				},
				hooks: rolloverHooks,
			});
			rollover = policy;

			const { databaseName } = await prepareV3RoomPlayerDatabase({
				application: "chat",
				objectId: selectedDocId,
				author: localAuthor,
			});

			storageBackend =
				detectOpfsSahpoolSupport() && (await isOpfsStorageAvailable()) ? "opfs-sqlite-strict" : "idb-strict";

			opened = await createV3RoomSession<RichTextRoomProjection>({
				application,
				author: localAuthor,
				creatorInvite,
				...(creatorFinalitySigner === undefined ? {} : { creatorFinalitySigner }),
				...(delivery.role === "creator" ? { creatorMemberView: delivery.creatorMemberView } : {}),
				databaseName,
				initialLogicalTime: 3,
				issuanceDatabaseName: databaseName,
				migrationDatabaseNamespace: `${localAuthor}:${selectedDocId}`,
				objectId: selectedDocId,
				onAcceptedVertex: (vertex) => policy.observe(vertex),
				onIngressCapacityRefusal: (reason) => policy.refused(reason),
				onMovesUnsaved: (failure) => {
					console.error("Rich-text edits could not be saved", failure);
					moveProblems.unsaved(failure);
				},
				onProjection: (value) => {
					installProjection(value);
					const selected = room;
					if (selected !== undefined && !ephemeralManager.closed()) {
						queueMicrotask(() => {
							if (room !== selected || ephemeralManager.closed()) return;
							try {
								ephemeralManager.openEphemeralChannel(selected);
							} catch {
								// Best-effort raw WebRTC route reconciliation.
							}
						});
					}
					emit();
				},
				openTransport: (openedObjectId) => node.openRoomNetwork(openedObjectId),
				publicKeyBytes: bytes(localAuthor),
				roomHeadAuthority,
				signRegisteredVertexDigest: (registeredDigest) => node.keychain.signWithLocalAuthor(registeredDigest),
				storageBackend: "auto",
			});

			if (closeRequested) throw new Error("richtext room closed during open");

			ownedHead = headToClose;
			headToClose = undefined;
			room = opened;
			role = isCreator ? "creator" : "member";
			currentEpoch = opened.authority()?.epoch ?? 0;
			// Wrap `sealEpoch` for the automatic rollover coordinator so every automatic rollover ALSO
			// commits `rtCompact` into the authenticated blueprint state, keeping `blueprintState.ops`
			// bounded across unlimited automatic epoch cuts (not just manual rollovers).
			const boundSession = opened;
			const autoRolloverSession: V3RoomSession<RichTextRoomProjection> = isCreator
				? Object.freeze({
						...boundSession,
						sealEpoch: async (): ReturnType<V3RoomSession<RichTextRoomProjection>["sealEpoch"]> => {
							if (manualRolloverInFlight === undefined) {
								const beforeEpoch = boundSession.authority()?.epoch ?? currentEpoch;
								const targetBaseEpoch = beforeEpoch + 1;
								const preSealState = projection.richTextState;
								const clearedIds = projection.blueprintState.ops.map((item) => `${item.author}\u001f${item.id}`);
								const alreadyCompactedForCut =
									projection.blueprintState.baseEpoch >= targetBaseEpoch ||
									projection.blueprintState.base.epoch >= targetBaseEpoch;
								if (
									!alreadyCompactedForCut &&
									(clearedIds.length > 0 || descriptor.getTombstoneCount(preSealState) > 0)
								) {
									const compacted = descriptor.compactEpoch(preSealState);
									const compactedBase =
										compacted.base.epoch === targetBaseEpoch
											? compacted.base
											: Object.freeze({ ...compacted.base, epoch: targetBaseEpoch });
									try {
										await boundSession.issue(
											Object.freeze({
												action: "rtCompact",
												epoch: targetBaseEpoch,
												payload: Object.freeze({
													base: compactedBase,
													clearedIds: Object.freeze(clearedIds),
												}),
											})
										);
									} catch (error) {
										const detail = error instanceof Error ? error.message : String(error);
										if (
											!/ISSUANCE_CAPACITY_FORECAST_EXCEEDED|MAINTENANCE_[A-Z_]+|proof capacity refused/u.test(detail)
										) {
											throw error;
										}
										// Pre-seal compaction hit epoch capacity; proceed with sealEpoch so rollover clears it.
									}
								}
							}
							return boundSession.sealEpoch();
						},
					})
				: boundSession;
			policy.bind(autoRolloverSession);
			delivery.bind(opened);
			opened.onHistoryStorage?.(() => emit());
			ephemeralManager.openEphemeralChannel(opened);
			stopRoomAdopted = opened.onAdopted?.((adopted) => {
				recordEpochTransition(adopted.epoch);
			});

			hostMigration = openingMigration;
			openingMigration = undefined;
			await hostMigration.start();

			if (operation === "create") {
				invite = encodeRichTextInvite({ docId: selectedDocId, roomInvite: opened.invite });
			}
			const readySnapshot = snapshot();
			emit();
			return readySnapshot;
		} catch (error) {
			stopRoomAdopted?.();
			stopRoomAdopted = undefined;
			await openingMigration?.close().catch(() => undefined);
			await hostMigration?.close().catch(() => undefined);
			hostMigration = undefined;
			rollover?.close();
			rollover = undefined;
			delivery?.close();
			delivery = undefined;
			await opened?.close().catch(() => undefined);
			await headToClose?.close().catch(() => undefined);
			await ownedHead?.close().catch(() => undefined);
			ownedHead = undefined;
			room = undefined;
			resetState();
			throw error;
		}
	};

	const trackOpen = (task: () => Promise<RichTextRoomSnapshot>): Promise<RichTextRoomSnapshot> => {
		if (room !== undefined || opening !== undefined || closing !== undefined) {
			throw new TypeError("richtext room is already open or closing");
		}
		closeRequested = false;
		const attempt = task().finally(() => {
			if (opening === attempt) opening = undefined;
		});
		opening = attempt;
		return attempt;
	};

	const authorizeSignerHosts = async (signerPeers: readonly string[]): Promise<void> => {
		const selected = room;
		if (selected === undefined || closeRequested) return;
		hostMigration?.assertEpochsClosable();
		const knownHosts = new Set(projection.blueprintState.hosts);
		for (const peerId of signerPeers) {
			const entry = projection.roster.find((m) => m.peerId === peerId);
			if (entry === undefined || knownHosts.has(entry.author)) continue;
			knownHosts.add(entry.author);
			await (rollover ?? selected).issue(
				Object.freeze({
					action: "rtAuthorizeHost",
					hostAuthor: entry.author,
				})
			);
		}
	};

	return Object.freeze({
		ephemeralManager,
		create(memberEnrollments: string | readonly string[]): Promise<RichTextRoomSnapshot> {
			return trackOpen(async () => {
				const rawList =
					typeof memberEnrollments === "string"
						? memberEnrollments
								.split(/[\s,]+/u)
								.map((s) => s.trim())
								.filter(Boolean)
						: memberEnrollments.map((s) => s.trim()).filter(Boolean);
				if (rawList.length > 8) throw new TypeError("richtext editor supports at most 8 additional members");
				const decodedMembers = rawList.map((entry) => decodeEnrollment(entry));
				const authors = new Set([localAuthor]);
				const peerIds = new Set([localPeerId]);
				for (const member of decodedMembers) {
					if (authors.has(member.author) || peerIds.has(member.peerId)) {
						throw new TypeError("richtext member enrollment duplicates an existing member");
					}
					authors.add(member.author);
					peerIds.add(member.peerId);
				}
				const salt = new Uint8Array(16);
				crypto.getRandomValues(salt);
				const selectedDocId = `${localPeerId}:${hex(salt)}`;
				const members = Object.freeze([
					Object.freeze({ author: localAuthor, order: 0, peerId: localPeerId }),
					...decodedMembers.map((member, index) => Object.freeze({ ...member, order: index + 1 })),
				]);
				const material = await createRichTextCreatorInviteMaterial(node, selectedDocId, members);
				return performOpen(selectedDocId, material, members, "create");
			});
		},
		join(encodedInvite: string): Promise<RichTextRoomSnapshot> {
			return trackOpen(async () => {
				const trimmed = encodedInvite.trim();
				const decoded = decodeRichTextInvite(trimmed);
				const snap = await performOpen(
					decoded.docId,
					decoded.roomInvite,
					Object.freeze([Object.freeze({ author: localAuthor, order: 1, peerId: localPeerId })]),
					"join"
				);
				invite = trimmed;
				emit();
				return { ...snap, invite: trimmed };
			});
		},
		async applyEdit(
			edit: RichTextLocalEditInput
		): Promise<Readonly<{ readonly issueMs: number; readonly opCount: number }>> {
			if (manualRolloverInFlight !== undefined) {
				const op = edit.kind === "precomputedOps" ? edit.ops[0] : { ...edit, action: edit.kind };
				await moveProblems.watch({ action: "rtEdit", op }, manualRolloverInFlight).catch(() => undefined);
			}
			const selected = room;
			if (selected === undefined || closeRequested) throw new TypeError("richtext room is not open");
			let workingState = projection.richTextState;
			const seq = Math.max(nextAuthorSeq, deriveNextAuthorSeq(workingState, localAuthor));
			const ops: RichTextEditOperation[] = [];

			if (edit.kind === "precomputedOps") {
				for (const rawOp of edit.ops) {
					const opToApply =
						rawOp.sourceEpoch === workingState.epoch ? rawOp : rebaseDisplacedRichTextOp(workingState, rawOp);
					if (opToApply === null) continue;
					workingState = applyRichTextOperation(workingState, opToApply);
					ops.push(opToApply);
				}
			} else if (edit.kind === "proseMirrorSteps") {
				const converted = prosemirrorStepsToRichTextOps(workingState, localAuthor, seq, edit.steps);
				workingState = converted.nextState;
				ops.push(...converted.ops);
			} else if (edit.kind === "insert") {
				if (edit.text.length > 0) {
					const op = descriptor.createInsertOp(workingState, localAuthor, seq, edit.offset, edit.text);
					workingState = applyRichTextOperation(workingState, op);
					ops.push(op);
				}
			} else if (edit.kind === "delete") {
				if (edit.end > edit.start) {
					const op = descriptor.createDeleteOp(workingState, localAuthor, seq, edit.start, edit.end);
					workingState = applyRichTextOperation(workingState, op);
					ops.push(op);
				}
			} else if (edit.kind === "replaceRange") {
				if (edit.end > edit.start || edit.text.length > 0) {
					const op = descriptor.createReplaceRangeOp(workingState, localAuthor, seq, edit.start, edit.end, edit.text);
					workingState = applyRichTextOperation(workingState, op);
					ops.push(op);
				}
			} else if (edit.kind === "addMark") {
				if (edit.end > edit.start) {
					const op = descriptor.createAddMarkOp(
						workingState,
						localAuthor,
						seq,
						edit.start,
						edit.end,
						edit.markType,
						edit.attrs,
						edit.expand
					);
					workingState = applyRichTextOperation(workingState, op);
					ops.push(op);
				}
			} else if (edit.kind === "removeMark") {
				if (edit.end > edit.start) {
					const op = descriptor.createRemoveMarkOp(
						workingState,
						localAuthor,
						seq,
						edit.start,
						edit.end,
						edit.markType,
						edit.attrs
					);
					workingState = applyRichTextOperation(workingState, op);
					ops.push(op);
				}
			}

			if (ops.length === 0) {
				return Object.freeze({ issueMs: 0, opCount: 0 });
			}
			// Check the whole batch before publishing any part. A displaced edit may now have an epoch-qualified
			// author, so counting only the runs still under localAuthor can accidentally release its numbers.
			let next = seq;
			for (const op of ops) {
				const insert = op.action === "insert" ? op : op.action === "replaceRange" ? op.insert : undefined;
				// A pure deletion creates neither character IDs nor a mark in the state the page observes.
				if (insert === undefined && (op.action === "delete" || op.action === "replaceRange")) continue;
				const start = op.opId[2];
				if (start < next || (insert !== undefined && insert.itemId[1] !== start)) {
					throw new RangeError("Rich-text edit reuses an author sequence");
				}
				next = start + (insert?.text.length ?? 1);
				if (!Number.isSafeInteger(next) || next > authorSeqFloor + AUTHOR_SEQ_COUNT) {
					throw new RangeError("Rich-text author sequence exhausted. Reopen the room.");
				}
			}
			nextAuthorSeq = next;

			const start = performance.now();
			let hasMarkToggle = false;
			for (const op of ops) {
				if (op.action === "addMark" || op.action === "removeMark") hasMarkToggle = true;
				localEditCounter += 1;
				const id = `${localAuthor.slice(0, 12)}:e${currentEpoch}:${sessionNonce}:${localEditCounter}`;
				const operation = Object.freeze({ action: "rtEdit", id, op });
				await moveProblems.watch(operation, (rollover ?? selected).issue(operation));
				void hostMigration?.recordOperation({
					key: `rt:head:${localAuthor.slice(0, 12)}`,
					type: "set",
					value: { action: op.action, epoch: currentEpoch, seq: localEditCounter },
				});
			}
			if (hasMarkToggle) {
				await selected.flushWriteBehind?.();
			}
			const issueMs = Math.round((performance.now() - start) * 100) / 100;
			lastIssueMs = issueMs;
			issueCount += ops.length;
			emit();
			return Object.freeze({ issueMs, opCount: ops.length });
		},
		async flush(): Promise<void> {
			const selected = room;
			if (selected === undefined || closeRequested) return;
			await selected.flushWriteBehind?.();
		},
		async triggerRollover(): Promise<
			Readonly<{
				readonly epoch: number;
				readonly rolloverMs: number;
				readonly tombstonesBefore: number;
				readonly tombstonesAfter: number;
			}>
		> {
			const selected = room;
			if (selected === undefined || closeRequested) throw new TypeError("richtext room is not open");
			hostMigration?.assertEpochsClosable();
			if (role !== "creator" && !(hostMigration?.isLocalHostAuthority() ?? false)) {
				throw new TypeError("only the active richtext host can trigger an epoch rollover");
			}
			if (manualRolloverInFlight !== undefined) return manualRolloverInFlight;
			const run = (async (): Promise<
				Readonly<{
					readonly epoch: number;
					readonly rolloverMs: number;
					readonly tombstonesBefore: number;
					readonly tombstonesAfter: number;
				}>
			> => {
				const start = performance.now();
				const tombstonesBefore = descriptor.getTombstoneCount(projection.richTextState);
				lastTombstonesBeforeCompaction = tombstonesBefore;

				if (role !== "creator" && hostMigration !== undefined) {
					const beforeEpoch = currentEpoch;
					const targetBaseEpoch = beforeEpoch + 1;
					const preSealState = projection.richTextState;
					const clearedIds = projection.blueprintState.ops.map((item) => `${item.author}\u001f${item.id}`);
					const compacted = descriptor.compactEpoch(preSealState);
					const compactedBase =
						compacted.base.epoch === targetBaseEpoch
							? compacted.base
							: Object.freeze({ ...compacted.base, epoch: targetBaseEpoch });
					// Authoritatively commit rtCompact into the room session before sealing the host-migration epoch!
					await (rollover ?? selected).issue(
						Object.freeze({
							action: "rtCompact",
							epoch: targetBaseEpoch,
							payload: Object.freeze({
								base: compactedBase,
								clearedIds: Object.freeze(clearedIds),
							}),
						})
					);
					const sealed = await hostMigration.sealEpoch("richtext:host-migration-rollover");
					currentEpoch = Math.max(currentEpoch + 1, sealed.epoch);
					try {
						await archiveClosedEpochIfNeeded(beforeEpoch, preSealState);
					} catch (error) {
						console.warn("Rich-text epoch archival failed after failover rollover", error);
					}
					const rolloverMs = Math.round((performance.now() - start) * 100) / 100;
					emit();
					return Object.freeze({
						epoch: sealed.epoch,
						rolloverMs,
						tombstonesBefore,
						tombstonesAfter: descriptor.getTombstoneCount(projection.richTextState),
					});
				}

				await rollover?.settled();
				const beforeEpoch = selected.authority()?.epoch ?? currentEpoch;
				const targetBaseEpoch = beforeEpoch + 1;
				const preSealState = projection.richTextState;
				const clearedIds = projection.blueprintState.ops.map((item) => `${item.author}\u001f${item.id}`);
				const alreadyCompactedForCut =
					projection.blueprintState.baseEpoch >= targetBaseEpoch ||
					projection.blueprintState.base.epoch >= targetBaseEpoch;

				// Commit compacted zero-tombstone base synchronously (no async await before seal!)
				// carrying exact `clearedIds` so any concurrent remote edit arriving mid-cut survives untouched.
				// Retry-safe: if a prior attempt already committed `rtCompact` for `targetBaseEpoch` before
				// `sealEpoch` failed, reuse that compaction directly without re-compacting under the same epoch.
				if (!alreadyCompactedForCut) {
					const compacted = descriptor.compactEpoch(preSealState);
					const compactedBase =
						compacted.base.epoch === targetBaseEpoch
							? compacted.base
							: Object.freeze({ ...compacted.base, epoch: targetBaseEpoch });
					await selected.issue(
						Object.freeze({
							action: "rtCompact",
							epoch: targetBaseEpoch,
							payload: Object.freeze({
								base: compactedBase,
								clearedIds: Object.freeze(clearedIds),
							}),
						})
					);
				}
				await selected.sealEpoch();
				const offer = await selected.exportCreatorSuccessor();
				await selected.adoptCreatorSuccessor();
				const nextEpoch = selected.authority()?.epoch ?? beforeEpoch + 1;
				await delivery?.publish(offer, nextEpoch);
				try {
					await archiveClosedEpochIfNeeded(beforeEpoch, preSealState);
				} catch (error) {
					console.warn("Rich-text epoch archival failed after rollover publish", error);
				}
				if (nextEpoch > beforeEpoch) {
					recordEpochTransition(nextEpoch);
				}
				const rolloverMs = Math.round((performance.now() - start) * 100) / 100;
				emit();
				return Object.freeze({
					epoch: nextEpoch,
					rolloverMs,
					tombstonesBefore,
					tombstonesAfter: descriptor.getTombstoneCount(projection.richTextState),
				});
			})().finally(() => {
				manualRolloverInFlight = undefined;
			});
			manualRolloverInFlight = run;
			return run;
		},
		async readArchivedEpoch(epoch: number): Promise<ArchivedEpochReadResult> {
			if (archiveManager === undefined) {
				throw new TypeError("richtext room is not open");
			}
			await flushPendingArchives().catch(() => 0);
			return archiveManager.readEpoch(epoch);
		},
		async eraseArchivedEpoch(
			epoch: number
		): Promise<Readonly<{ readonly erasedCount: number; readonly erasedAtMs: number; readonly epoch: number }>> {
			if (archiveManager === undefined) {
				throw new TypeError("richtext room is not open");
			}
			await flushPendingArchives().catch(() => 0);
			const result = await archiveManager.eraseEpoch(epoch);
			emit();
			return result;
		},
		async hostMigrationBackup(targetPeerId?: string): Promise<HostMigrationState> {
			if (hostMigration === undefined || closeRequested) throw new TypeError("richtext room is not open");
			const candidatePeers =
				targetPeerId !== undefined
					? [targetPeerId]
					: hostMigration
							.state()
							.availablePeers.filter((peer) => peer.connected)
							.slice(0, 1)
							.map((peer) => peer.peerId);
			await authorizeSignerHosts(candidatePeers);
			const next = await hostMigration.addBackupHost(targetPeerId);
			await authorizeSignerHosts(next.signerPeers);
			emit();
			return next;
		},
		async hostMigrationQuorum2of3(targetPeerIds?: readonly string[]): Promise<HostMigrationState> {
			if (hostMigration === undefined || closeRequested) throw new TypeError("richtext room is not open");
			const candidatePeers =
				targetPeerIds !== undefined ? targetPeerIds : hostMigration.state().quorumPeerIds.slice(0, 2);
			await authorizeSignerHosts(candidatePeers);
			const next = await hostMigration.upgradeToLobbyQuorum(targetPeerIds);
			await authorizeSignerHosts(next.signerPeers);
			emit();
			return next;
		},
		async hostMigrationBft3of4(targetPeerIds?: readonly string[]): Promise<HostMigrationState> {
			if (hostMigration === undefined || closeRequested) throw new TypeError("richtext room is not open");
			const candidatePeers =
				targetPeerIds !== undefined ? targetPeerIds : hostMigration.state().quorumPeerIds.slice(0, 3);
			await authorizeSignerHosts(candidatePeers);
			const next = await hostMigration.upgradeToBft(targetPeerIds);
			await authorizeSignerHosts(next.signerPeers);
			emit();
			return next;
		},
		async hostMigrationHandoff(targetPeerId?: string): Promise<HostMigrationState> {
			if (hostMigration === undefined || closeRequested) throw new TypeError("richtext room is not open");
			const candidatePeers =
				targetPeerId !== undefined
					? [targetPeerId]
					: hostMigration
							.state()
							.availablePeers.filter((peer) => peer.connected)
							.slice(0, 1)
							.map((peer) => peer.peerId);
			await authorizeSignerHosts(candidatePeers);
			const next = await hostMigration.handoffHost(targetPeerId);
			await authorizeSignerHosts(next.signerPeers);
			emit();
			return next;
		},
		async hostMigrationSeal(): Promise<HostMigrationState> {
			if (hostMigration === undefined || closeRequested) throw new TypeError("richtext room is not open");
			const next = await hostMigration.sealEpoch("richtext:certified-seal");
			emit();
			return next;
		},
		snapshot,
		close(): Promise<void> {
			if (closing !== undefined) return closing;
			closeRequested = true;
			const attempt = (async (): Promise<void> => {
				await opening?.catch(() => undefined);
				await manualRolloverInFlight?.catch(() => undefined);
				stopRoomAdopted?.();
				stopRoomAdopted = undefined;
				const selected = room;
				const head = ownedHead;
				const hm = hostMigration;
				hostMigration = undefined;
				rollover?.close();
				rollover = undefined;
				delivery?.close();
				delivery = undefined;
				room = undefined;
				ownedHead = undefined;
				ephemeralManager.close();
				resetState();
				await closeV3RoomOwners(selected, hm, head);
			})().finally(() => {
				if (closing === attempt) closing = undefined;
				emit();
			});
			closing = attempt;
			return attempt;
		},
	});
}

function emptyBlueprintState(creatorAuthor: string, creatorPeerId: string): BlueprintWireState {
	return Object.freeze({
		version: 1 as const,
		creatorAuthor,
		creatorPeerId,
		roster: Object.freeze([]),
		hosts: Object.freeze([creatorAuthor]),
		baseEpoch: 0,
		base: Object.freeze({ epoch: 0, text: "", marks: Object.freeze([]) }),
		ops: Object.freeze([]),
	});
}

function compareStoredOps(left: StoredBlueprintOp, right: StoredBlueprintOp): number {
	const opCmp = compareOpId(left.op.opId, right.op.opId);
	return opCmp !== 0 ? opCmp : compareText(left.id, right.id);
}

function randomHex(byteCount: number): string {
	const buf = new Uint8Array(byteCount);
	crypto.getRandomValues(buf);
	return hex(buf);
}

function canonicalBlueprintStateBytes(state: BlueprintWireState): Uint8Array {
	return encodeCanonical(state);
}

function decodeBlueprintState(stateBytes: Uint8Array): BlueprintWireState {
	const value = decodeCanonical(stateBytes, {
		maxBytes: RICHTEXT_ROOM_PARAMETERS.maxSnapshotBytes,
		maxDepth: 32,
		maxItems: RICHTEXT_ROOM_PARAMETERS.maxSnapshotBytes,
	}) as BlueprintWireState;
	if (value === null || typeof value !== "object" || value.version !== 1) {
		throw new TypeError("richtext authenticated projection state is invalid");
	}
	return value;
}

function richTextStateFromBase(base: RichTextBaseSnapshot, targetEpoch: number): RichTextState {
	const baseEpoch = Math.max(base.epoch, targetEpoch);
	return Object.freeze({
		version: 1 as const,
		epoch: baseEpoch,
		base: Object.freeze({
			epoch: baseEpoch,
			text: base.text,
			marks: base.marks,
			...(base.boundaryMarks === undefined ? {} : { boundaryMarks: base.boundaryMarks }),
			...(base.prevBaseRemap === undefined ? {} : { prevBaseRemap: base.prevBaseRemap }),
		}),
		runs: Object.freeze([]),
		markOps: Object.freeze([]),
		maxLamport: 0,
	});
}

function applyOperationsIntoProjection(
	operations: readonly V3RoomAcceptedOperation[],
	creatorAuthor: string,
	creatorPeerId: string,
	initialWire: BlueprintWireState,
	initialRtState: RichTextState,
	initialDigests: readonly string[],
	authenticatedClosedBase?: Readonly<{ readonly closedEpoch: number; readonly base: RichTextBaseSnapshot }>
): RichTextRoomProjection {
	let roster = initialWire.roster;
	let hosts = initialWire.hosts.length === 0 ? Object.freeze([creatorAuthor]) : initialWire.hosts;
	let baseEpoch = initialWire.baseEpoch;
	let base = initialWire.base;
	let ops = [...initialWire.ops];
	const opKey = (opAuthor: string, id: string): string => `${opAuthor}\u001f${id}`;
	const seenOpIds = new Set(ops.map((item) => opKey(item.author, item.id)));
	const acceptedDigests = new Set<string>(initialDigests);
	let rtState = initialRtState;

	const isAuthorizedHost = (author: string): boolean => author === creatorAuthor || hosts.includes(author);

	const applyOne = (op: Readonly<Record<string, unknown>>, author: string): void => {
		const action = op.action;
		if (action === "installRoster") {
			if (author === creatorAuthor) {
				const rosterObj = op.roster as { entries?: readonly Readonly<Enrollment & { readonly order: number }>[] };
				if (Array.isArray(rosterObj?.entries)) {
					roster = Object.freeze([...rosterObj.entries].sort((a, b) => a.order - b.order));
				}
			}
			return;
		}
		if (action === "rtAuthorizeHost") {
			if (!isAuthorizedHost(author)) {
				throw new TypeError("v3 richtext rtAuthorizeHost requires active host authority");
			}
			const hostAuthor = op.hostAuthor as string;
			if (!hosts.includes(hostAuthor)) {
				hosts = Object.freeze([...hosts, hostAuthor].sort(compareText));
			}
			return;
		}
		if (action === "rtEdit") {
			const id = op.id as string;
			const editOp = op.op as RichTextEditOperation;
			const key = opKey(author, id);
			if (!seenOpIds.has(key)) {
				seenOpIds.add(key);
				ops.push(Object.freeze({ author, id, op: editOp }));
				const opToApply = editOp.sourceEpoch === rtState.epoch ? editOp : rebaseDisplacedRichTextOp(rtState, editOp);
				if (opToApply !== null) {
					rtState = applyRichTextOperation(rtState, opToApply);
				}
			}
			return;
		}
		if (action === "rtCompact") {
			if (!isAuthorizedHost(author)) {
				throw new TypeError("v3 richtext rtCompact requires active host authority");
			}
			const nextEpoch = op.epoch as number;
			const payload = op.payload as Readonly<{
				readonly base: RichTextBaseSnapshot;
				readonly clearedIds: readonly string[];
			}>;
			const clearedScoped = new Set<string>();
			const clearedUnscoped = new Set<string>();
			for (const entry of payload.clearedIds) {
				if (entry.length > 65 && entry[64] === "\u001f" && /^[0-9a-f]{64}$/u.test(entry.slice(0, 64))) {
					clearedScoped.add(entry);
				} else {
					clearedUnscoped.add(entry);
				}
			}
			const remainingOps = ops.filter(
				(existing) => !clearedScoped.has(opKey(existing.author, existing.id)) && !clearedUnscoped.has(existing.id)
			);
			remainingOps.sort(compareStoredOps);
			let nextRt = richTextStateFromBase(payload.base, nextEpoch);
			for (const surviving of remainingOps) {
				const rebased =
					surviving.op.sourceEpoch === nextRt.epoch ? surviving.op : rebaseDisplacedRichTextOp(nextRt, surviving.op);
				if (rebased !== null) {
					nextRt = applyRichTextOperation(nextRt, rebased);
				}
			}
			rtState = nextRt;
			baseEpoch = nextEpoch;
			base = payload.base;
			ops = remainingOps;
			seenOpIds.clear();
			for (const surviving of ops) seenOpIds.add(opKey(surviving.author, surviving.id));
			return;
		}
		if (action === "applicationBatch") {
			const batch = op.batch as { entries?: readonly Readonly<{ operation: Readonly<Record<string, unknown>> }>[] };
			if (Array.isArray(batch?.entries)) {
				for (const entry of batch.entries) {
					applyOne(entry.operation, author);
				}
			}
		}
	};

	for (const accepted of operations) {
		acceptedDigests.add(accepted.vertexDigest);
		applyOne(accepted.operation, accepted.author);
	}

	ops.sort(compareStoredOps);
	const blueprintState: BlueprintWireState = Object.freeze({
		version: 1 as const,
		creatorAuthor,
		creatorPeerId,
		roster,
		hosts,
		baseEpoch,
		base,
		ops: Object.freeze(ops),
	});

	return Object.freeze({
		acceptedDigests: Object.freeze([...acceptedDigests]),
		creatorAuthor,
		creatorPeerId,
		roster,
		transportPeerAuthors: Object.freeze(roster.map(({ author, peerId }) => Object.freeze({ author, peerId }))),
		writerAuthors: Object.freeze(roster.map(({ author }) => author)),
		blueprintState,
		richTextState: rtState,
		...(authenticatedClosedBase === undefined ? {} : { authenticatedClosedBase }),
	});
}

function foldRichTextOperations(
	operations: readonly V3RoomAcceptedOperation[],
	creatorAuthor: string,
	creatorPeerId: string,
	authenticatedBase?: Readonly<{ readonly epoch: number; readonly exactCanonicalApplicationStateBytes: Uint8Array }>
): RichTextRoomProjection {
	const baseWire =
		authenticatedBase === undefined
			? emptyBlueprintState(creatorAuthor, creatorPeerId)
			: decodeBlueprintState(authenticatedBase.exactCanonicalApplicationStateBytes);

	// `authenticatedBase.epoch` is ALREADY the successor's authoritative epoch; do NOT add 1.
	const targetEpoch = authenticatedBase === undefined ? 0 : authenticatedBase.epoch;
	// Replay inherited ops grouped by `sourceEpoch` ascending, compacting across each automatic epoch
	// boundary so repeated automatic rollovers (0 -> 1 -> 2 -> ...) reconstruct deterministically
	// without `sourceEpoch > rtState.epoch` mismatches, while keeping `baseWire` byte-identical to `authenticatedBase`.
	const sortedBaseOps = [...baseWire.ops].sort((left, right) => {
		const leftEpoch = left.op.sourceEpoch ?? baseWire.base.epoch;
		const rightEpoch = right.op.sourceEpoch ?? baseWire.base.epoch;
		if (leftEpoch !== rightEpoch) return leftEpoch - rightEpoch;
		return compareStoredOps(left, right);
	});
	let rtState = richTextStateFromBase(baseWire.base, baseWire.base.epoch);
	for (const stored of sortedBaseOps) {
		const opEpoch = stored.op.sourceEpoch ?? rtState.epoch;
		while (rtState.epoch < opEpoch) {
			rtState = descriptor.compactEpoch(rtState);
		}
		const opToApply =
			stored.op.sourceEpoch === rtState.epoch ? stored.op : rebaseDisplacedRichTextOp(rtState, stored.op);
		if (opToApply !== null) {
			rtState = applyRichTextOperation(rtState, opToApply);
		}
	}
	// Hard epoch compaction on boundary transition: guarantees N -> 0 tombstones even on automatic rollovers
	// (when rtCompact wasn't explicitly issued), while keeping `baseWire` byte-identical to `authenticatedBase`.
	let authenticatedClosedBase:
		| Readonly<{ readonly closedEpoch: number; readonly base: RichTextBaseSnapshot }>
		| undefined;
	if (authenticatedBase !== undefined) {
		while (rtState.epoch < targetEpoch) {
			rtState = descriptor.compactEpoch(rtState);
		}
		if (targetEpoch > 0) {
			const closedEpoch = targetEpoch - 1;
			const closedBase =
				rtState.runs.length > 0 || rtState.markOps.length > 0 ? descriptor.compactEpoch(rtState).base : rtState.base;
			authenticatedClosedBase = Object.freeze({
				closedEpoch,
				base: Object.freeze({
					epoch: closedEpoch,
					text: closedBase.text,
					marks: closedBase.marks,
				}),
			});
		}
	}

	return applyOperationsIntoProjection(
		operations,
		creatorAuthor,
		creatorPeerId,
		baseWire,
		rtState,
		[],
		authenticatedClosedBase
	);
}

function emptyProjection(creatorAuthor: string, creatorPeerId: string): RichTextRoomProjection {
	const blueprintState = emptyBlueprintState(creatorAuthor, creatorPeerId);
	return Object.freeze({
		acceptedDigests: Object.freeze([]),
		creatorAuthor,
		creatorPeerId,
		roster: Object.freeze([]),
		transportPeerAuthors: Object.freeze([]),
		writerAuthors: Object.freeze([]),
		blueprintState,
		richTextState: createRichTextState("", 0),
	});
}

function createRichTextRoomApplication(
	members: readonly Readonly<Enrollment & { readonly order: number }>[],
	creatorPeerId: string,
	creatorAuthor: string
): Parameters<typeof createV3RoomSession<RichTextRoomProjection>>[0]["application"] {
	const material = richtextApplicationMaterial();
	return Object.freeze({
		batchableOperationActions: Object.freeze(["rtEdit"]),
		writeBehindOperationActions: Object.freeze(["rtEdit"]),
		bootstrapOperation: Object.freeze({
			action: "installRoster",
			roster: Object.freeze({ entries: Object.freeze(members.map((entry) => Object.freeze({ ...entry }))) }),
		}),
		canonicalBlueprintPackageBytes: material.canonicalBlueprintPackageBytes,
		catalog: material.catalog,
		displacedOperationIdentity: (operation: Readonly<Record<string, unknown>>) => {
			const identity = Reflect.get(operation, "id");
			if (typeof identity !== "string" || identity.length === 0) {
				throw new TypeError("richtext edit identity is invalid");
			}
			return identity;
		},
		displacementPolicies: Object.freeze({ rtEdit: "rebase" as const }),
		migration: Object.freeze({
			inheritAuthenticatedState: true as const,
			containsInheritedOperation: () => false,
			canonicalStateBytes: (projection: RichTextRoomProjection) =>
				canonicalBlueprintStateBytes(projection.blueprintState),
			prepare: (
				operations: readonly V3RoomAcceptedOperation[],
				exactCanonicalSourceStateBytes?: Uint8Array
			): V3RoomMigrationProjection => {
				const projected = foldRichTextOperations(
					operations,
					creatorAuthor,
					creatorPeerId,
					exactCanonicalSourceStateBytes === undefined
						? undefined
						: { epoch: 0, exactCanonicalApplicationStateBytes: exactCanonicalSourceStateBytes }
				);
				return Object.freeze({
					exactCanonicalApplicationStateBytes: canonicalBlueprintStateBytes(projected.blueprintState),
					importOperations: Object.freeze([]),
				});
			},
		}),
		projectAcceptedOperations: (input: V3RoomProjectionInput) =>
			foldRichTextOperations(input.currentEpochOperations, creatorAuthor, creatorPeerId, input.authenticatedBase),
		foldAcceptedOperations: (input: V3RoomProjectionFoldInput<RichTextRoomProjection>) =>
			applyOperationsIntoProjection(
				input.operations,
				creatorAuthor,
				creatorPeerId,
				input.projection.blueprintState,
				input.projection.richTextState,
				input.projection.acceptedDigests,
				input.projection.authenticatedClosedBase
			),
	});
}

function createRichTextCreatorInviteMaterial(
	node: DRPNode,
	objectId: string,
	members: readonly Readonly<Enrollment & { readonly order: number }>[]
): Promise<V3RoomCreatorInviteMaterial> {
	const creator = members.find(({ author, order }) => author === node.keychain.localAuthorId && order === 0);
	if (creator === undefined) throw new TypeError("richtext creator enrollment is unavailable");
	const application = richtextApplicationMaterial();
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
		version: RICHTEXT_GENESIS_PROFILE.latchedAclVersion,
	});
	const signerSet = Object.freeze([Object.freeze({ publicKey: node.keychain.localAuthorId, signerId: "creator" })]);
	const exactCanonicalSignerSetBytes = encodeCanonical(signerSet);
	const exactCanonicalProfileBytes = encodeCanonical({
		cryptoSuiteId: "ed25519-sha256-v3",
		profileId: RICHTEXT_GENESIS_PROFILE.profileId,
		quorum: 1,
		signers: signerSet,
	});
	const exactCanonicalParametersCarrierBytes = encodeCanonical(RICHTEXT_ROOM_PARAMETERS);
	return createV3RoomCreatorInviteMaterial({
		blueprintDigest: application.blueprintDigest,
		exactCanonicalApplicationStateBytes: canonicalBlueprintStateBytes(
			emptyBlueprintState(node.keychain.localAuthorId, creator.peerId)
		),
		exactCanonicalLatchedAclBytes,
		exactCanonicalParametersCarrierBytes,
		exactCanonicalProfileBytes,
		exactCanonicalSignerSetBytes,
		objectId,
		signGenesisAnchorDigest: (anchorDigest) => node.keychain.signWithLocalAuthor(anchorDigest),
	});
}

function creatorAuthorFromSignerSet(exactCanonicalSignerSetBytes: Uint8Array): string {
	const decoded = decodeCanonical(exactCanonicalSignerSetBytes, { maxBytes: 4_096, maxDepth: 3, maxItems: 32 });
	if (!Array.isArray(decoded) || decoded.length !== 1) throw new TypeError("richtext creator signer is invalid");
	const signer = decoded[0];
	if (typeof signer !== "object" || signer === null) throw new TypeError("richtext creator signer is invalid");
	const publicKey = Reflect.get(signer, "publicKey");
	if (
		Reflect.get(signer, "signerId") !== "creator" ||
		typeof publicKey !== "string" ||
		!/^[0-9a-f]{64}$/u.test(publicKey)
	) {
		throw new TypeError("richtext creator signer is invalid");
	}
	return publicKey;
}

function creatorAuthorFromInvite(invite: string | V3RoomCreatorInviteMaterial): string {
	if (typeof invite !== "string") return creatorAuthorFromSignerSet(invite.exactCanonicalSignerSetBytes);
	const decoded = decodeCanonical(bytes(invite), { maxBytes: 131_072, maxDepth: 4, maxItems: 128 });
	if (typeof decoded !== "object" || decoded === null) throw new TypeError("richtext invite is invalid");
	const signerSet = Reflect.get(decoded, "exactCanonicalSignerSetBytes");
	if (!(signerSet instanceof Uint8Array)) throw new TypeError("richtext invite is invalid");
	return creatorAuthorFromSignerSet(signerSet);
}

function encodeEnrollment(value: Enrollment): string {
	return hex(encodeCanonical({ ...value, kind: "ts-drp-v3-richtext-enrollment", version: 1 }));
}

function decodeEnrollment(value: string): Enrollment {
	const decoded = decodeCanonical(bytes(value), { maxBytes: 4_096, maxDepth: 3, maxItems: 64 });
	if (typeof decoded !== "object" || decoded === null) throw new TypeError("richtext enrollment is invalid");
	const kind = Reflect.get(decoded, "kind");
	const author = Reflect.get(decoded, "author");
	const peerId = Reflect.get(decoded, "peerId");
	if (
		kind !== "ts-drp-v3-richtext-enrollment" ||
		Reflect.get(decoded, "version") !== 1 ||
		typeof author !== "string" ||
		!/^[0-9a-f]{64}$/u.test(author) ||
		typeof peerId !== "string" ||
		peerId.length === 0
	) {
		throw new TypeError("richtext enrollment is invalid");
	}
	return Object.freeze({ author, peerId });
}

function encodeRichTextInvite(value: Readonly<{ docId: string; roomInvite: string }>): string {
	return hex(encodeCanonical({ ...value, kind: "ts-drp-v3-richtext-invite", version: 1 }));
}

function decodeRichTextInvite(value: string): Readonly<{ docId: string; roomInvite: string }> {
	const decoded = decodeCanonical(bytes(value), { maxBytes: 131_072, maxDepth: 4, maxItems: 32 });
	if (typeof decoded !== "object" || decoded === null) throw new TypeError("richtext invite is invalid");
	const keys = Reflect.ownKeys(decoded);
	if (
		keys.length !== RICHTEXT_INVITE_KEYS.length ||
		keys.some((key) => typeof key !== "string" || !RICHTEXT_INVITE_KEYS.some((candidate) => candidate === key)) ||
		Reflect.get(decoded, "kind") !== "ts-drp-v3-richtext-invite" ||
		Reflect.get(decoded, "version") !== 1
	) {
		throw new TypeError("richtext invite is invalid");
	}
	const roomInvite = Reflect.get(decoded, "roomInvite");
	const docId = Reflect.get(decoded, "docId");
	if (
		typeof roomInvite !== "string" ||
		!/^[0-9a-f]+$/u.test(roomInvite) ||
		typeof docId !== "string" ||
		docId.length === 0
	) {
		throw new TypeError("richtext invite is invalid");
	}
	return Object.freeze({ docId, roomInvite });
}

function digest(domain: string, value: Uint8Array): string {
	return hex(hashDomain(domain, value));
}

function hex(value: Uint8Array): string {
	return Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function bytes(value: string): Uint8Array {
	if (value.length === 0 || value.length % 2 !== 0 || !/^[0-9a-f]+$/u.test(value)) {
		throw new TypeError("richtext hex value is invalid");
	}
	return Uint8Array.from(value.match(/.{2}/gu) ?? [], (pair) => Number.parseInt(pair, 16));
}

function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}
