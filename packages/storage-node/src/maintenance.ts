import type { DurableIssuanceRetirementControlRead } from "@ts-drp/issuance-store/maintenance";
import type { LiveJournalRetirementControlRead, LiveJournalRetirementResult } from "@ts-drp/live-journal";
import type { SigningRetirementObservation } from "@ts-drp/seal/internal/storage-port";
import type { AheDurableStore, AheRetirementControlRead, StorageObjectId, StoreResult } from "@ts-drp/storage";
import type { AheReclamationMaintenance } from "@ts-drp/storage/maintenance";
import type {
	RoomRetentionApplied,
	RoomRetentionLabels,
	RoomRetentionPlanned,
	RoomRetentionSelection,
	RoomRetentionTransactionLimits,
} from "@ts-drp/storage/room-head";
import type { SnapshotRetirementControlRead } from "@ts-drp/storage/snapshot-transfer";
import { resolve } from "node:path";

import { nodeAheReclamationMaintenanceForStore, nodeAheRetentionSection } from "./internal/ahe-reclamation.js";
import {
	acquireNodeRoomAheRetirement,
	createNodeRoomAheDurableStore as createRoomAheStore,
	isNodeRoomAheStore,
} from "./internal/create-scaffold.js";
import {
	acquireNodeRoomIssuanceRetirement,
	acquireNodeRoomIssuanceStoreRetirement,
	createNodeRoomDurableIssuanceStore,
	nodeRoomIssuanceRetentionSection,
} from "./internal/node-issuance-store.js";
import {
	openNodeRoomRetirementSession,
	prepareNodeRoomDatabase as prepareRoomDatabase,
} from "./internal/room-database.js";
import {
	applyNodeRoomRetention,
	type NodeRoomRetentionSections,
	planNodeRoomRetention,
} from "./internal/room-retention.js";
import {
	acquireNodeRoomSigningRetirement,
	nodeRoomSigningRetentionSection,
	nodeRoomSigningStore,
} from "./internal/signing-retirement.js";
import {
	acquireNodeRoomJournalRetirement,
	createNodeRoomLiveJournalStore,
	nodeRoomJournalRetentionSection,
} from "./live-journal.js";
import {
	acquireNodeRoomSnapshotRetirement,
	createNodeRoomSnapshotQuarantineStore,
	nodeRoomSnapshotRetentionSection,
} from "./snapshot-transfer.js";

export { createNodeRoomDurableIssuanceStore, createNodeRoomLiveJournalStore, createNodeRoomSnapshotQuarantineStore };

/**
 * Resolves reclamation authority only for the exact genuine Node AHE facade.
 * @param store - Candidate ordinary AHE facade.
 * @returns Its Node-owned maintenance capability when identity matches.
 */
export function resolveNodeAheReclamationMaintenance(store: AheDurableStore): AheReclamationMaintenance | undefined {
	return nodeAheReclamationMaintenanceForStore(store);
}

/**
 * Slice 14b (Node): prepares or verifies a single-file SQLite room database. Refuses
 * fail-closed with `V3_ROOM_DATABASE_MIGRATION_UNAVAILABLE` if any legacy 6-file owner
 * exists in the room directory.
 * @param input - Room SQLite filename, acquisition policy, and legacy file paths to reject.
 */
export function prepareNodeRoomDatabase(
	input: Readonly<{ filename: string; initialization: "create" | "reopen"; legacyFiles?: readonly string[] }>
): void {
	prepareRoomDatabase(input);
}

/**
 * Slice 14b (Node): opens the AHE durable store inside a ready single-DB room file.
 * @param options - The room SQLite filename.
 * @returns The strict AHE durable store bound to this room database.
 */
export function createNodeRoomAheDurableStore(
	options: Readonly<{ filename: string }>
): ReturnType<typeof createRoomAheStore> {
	return createRoomAheStore(options);
}

/** The genuine Node room owners one retention decision acts for (slice 14b). */
export interface NodeRoomRetentionOwners {
	readonly ahe: AheDurableStore;
	readonly snapshot: unknown;
	readonly journal: unknown;
	readonly issuance?: unknown;
	readonly signing?: unknown;
}

/**
 * Slice 14b (Node): one single-DB SQLite room retirement session. `planRetention` reads
 * every owner inside one snapshot transaction without writing; `applyRetention` acquires
 * native per-owner write locks and executes all 5 owners' rechecks, deletions, rewrites,
 * and target control updates in one atomic `BEGIN IMMEDIATE` `synchronous=FULL` transaction.
 */
export interface NodeRoomRetirement {
	acquireAhe(store: AheDurableStore, objectId: StorageObjectId): Promise<StoreResult<AheRetirementControlRead>>;
	acquireSnapshot(store: unknown, input: Readonly<{ objectId: string }>): Promise<SnapshotRetirementControlRead>;
	acquireJournal(
		store: unknown,
		input: Readonly<{ objectId: string }>
	): Promise<LiveJournalRetirementResult<LiveJournalRetirementControlRead>>;
	acquireIssuance(
		input: Readonly<{ objectId: string }>,
		store?: unknown
	): Promise<DurableIssuanceRetirementControlRead>;
	acquireSigning(
		input: Readonly<{ objectId: string }>,
		recovery?: boolean,
		store?: unknown
	): Promise<SigningRetirementObservation>;
	planRetention(
		owners: NodeRoomRetentionOwners,
		selection: RoomRetentionSelection,
		limits?: RoomRetentionTransactionLimits
	): Promise<RoomRetentionPlanned>;
	applyRetention(
		owners: NodeRoomRetentionOwners,
		selection: RoomRetentionSelection,
		labels: RoomRetentionLabels,
		options?: Readonly<{
			limits?: RoomRetentionTransactionLimits;
			snapshotAuthority?: Readonly<{ capability: object; custody: object }>;
		}>
	): Promise<RoomRetentionApplied>;
	checkpoint(): Promise<void>;
	commit(): Promise<void>;
	abort(cause?: unknown): Promise<void>;
}

function nodeRoomAheRetentionSection(store: unknown, roomFilename: string): NodeRoomRetentionSections["ahe"] {
	if (!isNodeRoomAheStore(store, roomFilename)) throw new TypeError("RETENTION_FOREIGN_OWNER");
	return nodeAheRetentionSection;
}

function retentionSections(
	roomFilename: string,
	owners: NodeRoomRetentionOwners,
	snapshotAuthority?: Readonly<{ capability: object; custody: object }>
): NodeRoomRetentionSections {
	if (owners === null || typeof owners !== "object") throw new TypeError("INVALID_ARGUMENT");
	return Object.freeze({
		snapshot: nodeRoomSnapshotRetentionSection(owners.snapshot, roomFilename, snapshotAuthority),
		journal: nodeRoomJournalRetentionSection(owners.journal, roomFilename),
		signing: nodeRoomSigningRetentionSection(roomFilename, owners.signing),
		ahe: nodeRoomAheRetentionSection(owners.ahe, roomFilename),
		issuance: nodeRoomIssuanceRetentionSection(roomFilename, owners.issuance),
	});
}

/**
 * Slice 14b (Node): opens one retirement session on a ready single-DB SQLite room file.
 * @param input - The room SQLite filename.
 * @returns The session; it refuses missing, tampered, or foreign databases.
 */
export async function openNodeRoomRetirement(input: Readonly<{ filename: string }>): Promise<NodeRoomRetirement> {
	if (input === null || typeof input !== "object" || typeof input.filename !== "string" || !input.filename)
		throw new TypeError("INVALID_ARGUMENT");
	const roomFilename = resolve(input.filename);
	const session = await openNodeRoomRetirementSession({ filename: roomFilename });
	return Object.freeze({
		acquireAhe: async (store: AheDurableStore, objectId: StorageObjectId) =>
			(await acquireNodeRoomAheRetirement(
				store,
				roomFilename,
				session,
				objectId
			)) as StoreResult<AheRetirementControlRead>,
		acquireSnapshot: async (store: unknown, request: Readonly<{ objectId: string }>) =>
			acquireNodeRoomSnapshotRetirement(store, roomFilename, session, request),
		acquireJournal: async (store: unknown, request: Readonly<{ objectId: string }>) =>
			acquireNodeRoomJournalRetirement(store, roomFilename, session, request),
		acquireIssuance: async (request: Readonly<{ objectId: string }>, store?: unknown) =>
			store === undefined
				? acquireNodeRoomIssuanceRetirement(session, request)
				: acquireNodeRoomIssuanceStoreRetirement(store, roomFilename, session, request),
		acquireSigning: async (request: Readonly<{ objectId: string }>, recovery?: boolean, store?: unknown) => {
			let incarnation: string | undefined;
			if (store !== undefined) {
				const owner = nodeRoomSigningStore(store);
				if (owner === undefined || owner.roomFilename !== roomFilename) throw new TypeError("RETENTION_FOREIGN_OWNER");
				if (owner.isClosed()) throw new Error("STORE_CLOSED");
				incarnation = owner.incarnation;
			}
			return acquireNodeRoomSigningRetirement(session, request, recovery ?? false, incarnation);
		},
		planRetention: async (
			owners: NodeRoomRetentionOwners,
			selection: RoomRetentionSelection,
			limits?: RoomRetentionTransactionLimits
		) => planNodeRoomRetention(session, retentionSections(roomFilename, owners), selection, limits),
		applyRetention: async (
			owners: NodeRoomRetentionOwners,
			selection: RoomRetentionSelection,
			labels: RoomRetentionLabels,
			options?: Readonly<{
				limits?: RoomRetentionTransactionLimits;
				snapshotAuthority?: Readonly<{ capability: object; custody: object }>;
			}>
		) =>
			applyNodeRoomRetention(
				session,
				retentionSections(roomFilename, owners, options?.snapshotAuthority),
				selection,
				labels,
				options?.limits
			),
		checkpoint: () => session.checkpoint(),
		commit: () => session.commit(),
		abort: (cause?: unknown) => session.abort(cause),
	});
}
