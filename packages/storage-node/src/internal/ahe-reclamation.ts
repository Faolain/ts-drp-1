import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { canonicalValuesEqual } from "@ts-drp/canonical/exact";
import {
	AHE_BOUNDED_READ_LIMITS,
	type AheDurableStore,
	type AheRetirementControl,
	aheRetirementGenerationBindingMatches,
	aheRetirementGenerationIdentity,
	captureAheRetirementControl,
	captureAheRetirementGenerationSource,
	decodeAheRetirementControl,
	decodeGenerationRecordV1,
	decodeHeadRecordV1,
	digestBlob,
	encodeAheRetirementControl,
	encodeGenerationRecordV1,
	type ExpectedHead,
	type GenerationRecord,
	parseStorageObjectId,
} from "@ts-drp/storage";
import {
	AHE_LOCAL_CONTROL_CENSUS_LIMITS,
	BoundedReadBudgetError,
	isBoundedReadCorruption,
	PersistedStorageError,
} from "@ts-drp/storage/adapter";
import {
	AheReclamationError,
	type AheReclamationMaintenance,
	type AheReclamationPromotion,
	type AheReclamationReceipt,
	type AheReclamationSnapshot,
	bindAheReclamationMaintenance,
	captureAheReclamationInput,
	classifyAheReclamation,
	createAheReclamationError,
	createAheReclamationReceipt,
} from "@ts-drp/storage/maintenance";
import {
	roomRetentionControlDigest,
	type RoomRetentionLabels,
	type RoomRetentionProofBook,
	RoomRetentionRefusal,
} from "@ts-drp/storage/room-head";
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { nativeWriterWaits } from "./native-writer-gate.js";
import {
	admitNodeRetirementControl,
	advanceNodeRetirementControl,
	readNodeRetirementControl,
	readNodeRetirementControlRecord,
} from "./retirement-control.js";
import {
	acquireNodeRoomOwnerWriteLockSync,
	aheTablesFor,
	nodeRoomConnectionInfo,
	nodeRoomOwnerWriteFiles,
	releaseNodeRoomOwnerWriteLockAfterOutcome,
} from "./room-database.js";
import {
	chargeRetentionRow,
	type NodeRoomRetentionDraftDelete,
	type NodeRoomRetentionDraftRewrite,
	type NodeRoomRetentionSection,
	type NodeRoomRetentionSectionDraft,
	type NodeRoomRetentionTarget,
	RETENTION_ABSENT_BASE,
	retentionStale,
	retentionValueDigest,
} from "./room-retention.js";
import { cachedStatement } from "./sqlite-statement-cache.js";

export type NodeAheReclamationCrashEdge =
	| "after-floor-rewrite"
	| "after-promotion-delete"
	| "after-generation-delete"
	| "after-blob-delete"
	| "before-commit"
	| "after-commit";

export type NodeAheReclamationCrashObserver = (edge: NodeAheReclamationCrashEdge) => void;

export type NodeAheReclamationCountFault = "blob delete" | "floor rewrite" | "generation delete" | "promotion delete";

type Lifecycle = Readonly<{
	isClosed(): boolean;
	isPoisoned(): boolean;
	latchPoison(): void;
}>;

type Row = Record<string, unknown>;

const maintenanceByStore = new WeakMap<AheDurableStore, AheReclamationMaintenance>();
const crashObserverByStore = new WeakMap<AheDurableStore, NodeAheReclamationCrashObserver>();
const countFaultByStore = new WeakMap<AheDurableStore, NodeAheReclamationCountFault>();

function databaseBytes(value: unknown): Uint8Array {
	if (!(value instanceof Uint8Array)) throw createAheReclamationError("AHE_RECLAMATION_CORRUPT", "row bytes invalid");
	return new Uint8Array(value);
}

function loadSnapshot(connection: DatabaseSync, objectId: string, bounded = false): AheReclamationSnapshot {
	const t = aheTablesFor(connection);
	const parsedObjectId = parseStorageObjectId(objectId);
	if (!parsedObjectId.ok) throw createAheReclamationError("AHE_RECLAMATION_INVALID_ARGUMENT", "object ID invalid");
	const objectRow = cachedStatement(connection, `SELECT head_record FROM ${t.objects} WHERE object_id = ?`).get(
		objectId
	) as Row | undefined;
	let head: ExpectedHead = { kind: "none", objectId: parsedObjectId.value };
	if (objectRow !== undefined && objectRow.head_record !== null) {
		const decoded = decodeHeadRecordV1(databaseBytes(objectRow.head_record));
		if (!decoded.ok || decoded.value.objectId !== objectId) {
			throw createAheReclamationError("AHE_RECLAMATION_CORRUPT", "head row was malformed or misbound");
		}
		head = decoded.value;
	}

	const generations: GenerationRecord[] = [];
	for (const row of cachedStatement(
		connection,
		`SELECT object_id, generation_id, record FROM ${t.generations} ORDER BY object_id, generation_id`
	).all() as Row[]) {
		const decoded = decodeGenerationRecordV1(databaseBytes(row.record));
		if (!decoded.ok || decoded.value.objectId !== row.object_id || decoded.value.generationId !== row.generation_id) {
			throw createAheReclamationError("AHE_RECLAMATION_CORRUPT", "generation row was malformed or misbound");
		}
		if (
			bounded &&
			decoded.value.objectId === objectId &&
			decoded.value.closure.length > AHE_BOUNDED_READ_LIMITS.maxClosureReferences
		)
			throw createAheReclamationError(
				"AHE_RECLAMATION_RETRY_REQUIRED",
				"shared native generation census exceeds bound"
			);
		generations.push(decoded.value);
	}

	if (
		bounded &&
		generations.filter((row) => row.objectId === objectId).length > AHE_BOUNDED_READ_LIMITS.maxObjectGenerations
	)
		throw createAheReclamationError(
			"AHE_RECLAMATION_RETRY_REQUIRED",
			"addressed native generation census exceeds bound"
		);
	const promotions = (
		cachedStatement(
			connection,
			`SELECT object_id, generation_id, digest FROM ${t.promotions} ORDER BY object_id, generation_id, digest`
		).all() as Row[]
	).map(
		(row) =>
			({ objectId: row.object_id, generationId: row.generation_id, digest: row.digest }) as AheReclamationPromotion
	);
	const blobs = [];
	for (const row of cachedStatement(
		connection,
		`SELECT ${t.blobs}.digest, ${t.blobs}.bytes FROM ${t.blobs} ` +
			`INNER JOIN (SELECT DISTINCT digest FROM ${t.promotions}) AS referenced ON referenced.digest = ${t.blobs}.digest ` +
			`ORDER BY ${t.blobs}.digest`
	).all() as Row[]) {
		const capturedBytes = databaseBytes(row.bytes);
		blobs.push({ digest: row.digest, bytes: capturedBytes });
	}
	return { blobs, generations, head, promotions } as AheReclamationSnapshot;
}

function changed(result: { readonly changes: number | bigint }): number {
	return Number(result.changes);
}

function expectCount(
	store: AheDurableStore,
	actual: number,
	expected: number,
	label: NodeAheReclamationCountFault
): void {
	const observed = countFaultByStore.get(store) === label ? actual + 1 : actual;
	if (observed !== expected) {
		throw createAheReclamationError("AHE_RECLAMATION_CORRUPT", `${label} count mismatch`);
	}
}

class NodeAheReclamationMaintenance implements AheReclamationMaintenance {
	public constructor(
		private readonly store: AheDurableStore,
		private readonly connection: DatabaseSync,
		private readonly lifecycle: Lifecycle
	) {}

	#requireAvailable(): void {
		if (this.lifecycle.isClosed()) {
			throw createAheReclamationError("AHE_RECLAMATION_STORE_CLOSED", "store is closed");
		}
		if (this.lifecycle.isPoisoned()) {
			throw createAheReclamationError("AHE_RECLAMATION_STORE_POISONED", "store is poisoned");
		}
	}

	public async reclaimClosedEpoch(input: unknown): Promise<AheReclamationReceipt> {
		await Promise.resolve();
		const captured = captureAheReclamationInput(input);
		this.#requireAvailable();
		let releaseOwner: (() => void) | undefined;
		let transaction = false;
		let committed = false;
		try {
			// As every AHE write of a room database: the owner's lock (a read reservation holds it) and the room file
			// (another owner's signing issue does), in the frame that found both free (native-writer-gate.ts).
			const roomFilename = nodeRoomConnectionInfo(this.connection)?.roomFilename;
			if (roomFilename !== undefined) {
				for (const wait of nativeWriterWaits(nodeRoomOwnerWriteFiles(roomFilename, "ahe"), 1000)) {
					await wait;
					this.#requireAvailable();
				}
				releaseOwner = acquireNodeRoomOwnerWriteLockSync(roomFilename, "ahe");
			}
			this.connection.exec("BEGIN IMMEDIATE");
			transaction = true;
			const objectId = parseStorageObjectId(captured.objectId);
			if (!objectId.ok) throw createAheReclamationError("AHE_RECLAMATION_INVALID_ARGUMENT", "object ID invalid");
			const control = readNodeRetirementControl(this.connection, objectId.value);
			if (
				control !== null &&
				(control.active !== null || control.completed !== null || control.revision === Number.MAX_SAFE_INTEGER)
			)
				throw createAheReclamationError(
					"AHE_RECLAMATION_RETRY_REQUIRED",
					"native AHE retirement reservation prevents reclamation"
				);
			if (control !== null) {
				const admitted = admitNodeRetirementControl(
					this.connection,
					control.objectId,
					encodeAheRetirementControl(control)
				);
				if (!admitted.ok)
					throw createAheReclamationError(
						isBoundedReadCorruption(admitted) ? "AHE_RECLAMATION_CORRUPT" : "AHE_RECLAMATION_RETRY_REQUIRED",
						`native control admission refused: ${admitted.reason}`
					);
			}
			const decision = applyNodeBoundedAheReclamation(this.connection, this.store, captured);
			const observer = crashObserverByStore.get(this.store);
			observer?.("before-commit");
			const advanced = advanceNodeRetirementControl(this.connection, control);
			if (!advanced.ok)
				throw createAheReclamationError(
					isBoundedReadCorruption(advanced) ? "AHE_RECLAMATION_CORRUPT" : "AHE_RECLAMATION_RETRY_REQUIRED",
					`native control postimage refused: ${advanced.reason}`
				);
			this.connection.exec("COMMIT");
			transaction = false;
			committed = true;
			observer?.("after-commit");
			return createAheReclamationReceipt(decision);
		} catch (error) {
			if (transaction) {
				try {
					this.connection.exec("ROLLBACK");
				} catch {
					// Preserve the primary classified failure.
				}
			}
			if (error instanceof AheReclamationError) {
				if (error.code === "AHE_RECLAMATION_CORRUPT") this.lifecycle.latchPoison();
				throw error;
			}
			if (error instanceof PersistedStorageError) {
				this.lifecycle.latchPoison();
				throw createAheReclamationError("AHE_RECLAMATION_CORRUPT", "retirement metadata was malformed", error);
			}
			if (committed)
				throw createAheReclamationError("AHE_RECLAMATION_SUBSTRATE_FAILURE", "post-commit observer failed", error);
			throw createAheReclamationError("AHE_RECLAMATION_SUBSTRATE_FAILURE", "SQLite reclamation failed", error);
		} finally {
			releaseNodeRoomOwnerWriteLockAfterOutcome(releaseOwner);
		}
	}
}

/**
 * Applies the original classified OLD/NEW rewrite in its caller-owned native
 * transaction. Bounded retirement is mechanical CAS enforcement, not eligibility.
 * @param connection Original native transaction/connection.
 * @param store Exact maintenance facade.
 * @param captured Original detached reclamation input.
 * @param bounded Whether the existing seven-row admission and fixed16 deletes apply.
 * @returns The original exact reclamation decision; caller still joins COMMIT.
 */
export function applyNodeBoundedAheReclamation(
	connection: DatabaseSync,
	store: AheDurableStore,
	captured: ReturnType<typeof captureAheReclamationInput>,
	bounded = false
): ReturnType<typeof classifyAheReclamation> {
	const t = aheTablesFor(connection);
	const decision = classifyAheReclamation(captured, loadSnapshot(connection, captured.objectId, bounded));
	if (
		bounded &&
		(decision.deleteGenerationIds.length > 1 ||
			decision.deleteGenerationIds.length + decision.deletePromotions.length + decision.deleteBlobDigests.length > 16)
	)
		throw createAheReclamationError("AHE_RECLAMATION_RETRY_REQUIRED", "bounded native reclamation exceeds fixed batch");
	const observer = crashObserverByStore.get(store);
	for (const source of decision.independentSourceFloors ?? [])
		if (source.normalizedThisCall) {
			expectCount(
				store,
				changed(
					cachedStatement(
						connection,
						`UPDATE ${t.generations} SET record = ? WHERE object_id = ? AND generation_id = ?`
					).run(encodeGenerationRecordV1(source.rewrittenGeneration), captured.objectId, source.generation.generationId)
				),
				1,
				"floor rewrite"
			);
		}
	if (decision.floor.normalizedThisCall) {
		expectCount(
			store,
			changed(
				cachedStatement(
					connection,
					`UPDATE ${t.generations} SET record = ? WHERE object_id = ? AND generation_id = ?`
				).run(
					encodeGenerationRecordV1(decision.floor.rewrittenGeneration),
					captured.objectId,
					captured.lineageFloor.generationId
				)
			),
			1,
			"floor rewrite"
		);
		observer?.("after-floor-rewrite");
	}
	let promotionDeletes = 0;
	const deletePromotion = cachedStatement(
		connection,
		`DELETE FROM ${t.promotions} WHERE object_id = ? AND generation_id = ? AND digest = ?`
	);
	for (const promotion of decision.deletePromotions) {
		promotionDeletes += changed(deletePromotion.run(promotion.objectId, promotion.generationId, promotion.digest));
	}
	expectCount(store, promotionDeletes, decision.deletePromotions.length, "promotion delete");
	if (decision.floor.normalizedThisCall) observer?.("after-promotion-delete");

	let generationDeletes = 0;
	const deleteGeneration = cachedStatement(
		connection,
		`DELETE FROM ${t.generations} WHERE object_id = ? AND generation_id = ?`
	);
	for (const generationId of decision.deleteGenerationIds) {
		generationDeletes += changed(deleteGeneration.run(captured.objectId, generationId));
	}
	expectCount(store, generationDeletes, decision.deleteGenerationIds.length, "generation delete");
	if (decision.floor.normalizedThisCall) observer?.("after-generation-delete");

	let blobDeletes = 0;
	const deleteBlob = cachedStatement(connection, `DELETE FROM ${t.blobs} WHERE digest = ?`);
	for (const digest of decision.deleteBlobDigests) blobDeletes += changed(deleteBlob.run(digest));
	expectCount(store, blobDeletes, decision.deleteBlobDigests.length, "blob delete");
	if (decision.floor.normalizedThisCall) observer?.("after-blob-delete");

	const post = classifyAheReclamation(captured, loadSnapshot(connection, captured.objectId, bounded));
	if (
		post.floor.normalizedThisCall ||
		post.independentSourceFloors?.some((source) => source.normalizedThisCall) ||
		post.deleteGenerationIds.length !== 0 ||
		post.deletePromotions.length !== 0 ||
		post.deleteBlobDigests.length !== 0
	) {
		throw createAheReclamationError("AHE_RECLAMATION_CORRUPT", "post-state was not a complete replay");
	}
	return decision;
}

/**
 * Registers maintenance authority for one genuine SQLite facade.
 * @param store - Exact facade identity.
 * @param connection - Live owning SQLite connection.
 * @param lifecycle - Owning facade lifecycle controls.
 */
export function registerNodeAheReclamationMaintenance(
	store: AheDurableStore,
	connection: DatabaseSync,
	lifecycle: Lifecycle
): void {
	const maintenance = new NodeAheReclamationMaintenance(store, connection, lifecycle);
	if (!bindAheReclamationMaintenance(store, maintenance)) {
		throw new TypeError("AHE maintenance facade is already registered");
	}
	maintenanceByStore.set(store, maintenance);
}

/**
 * Resolves maintenance only for the registered facade identity.
 * @param store - Candidate facade identity.
 * @returns The identity-bound maintenance owner, if registered.
 */
export function nodeAheReclamationMaintenanceForStore(store: AheDurableStore): AheReclamationMaintenance | undefined {
	return maintenanceByStore.get(store);
}

/**
 * Installs the maintenance-only process-death observer for a package-local test.
 * @param store - Exact registered SQLite facade.
 * @param observer - Fixed checkpoint observer.
 */
export function installNodeAheReclamationCrashObserver(
	store: AheDurableStore,
	observer: NodeAheReclamationCrashObserver
): void {
	if (!maintenanceByStore.has(store)) throw new TypeError("D109C_NODE_MAINTENANCE_MISSING");
	crashObserverByStore.set(store, observer);
}

/**
 * Installs one fixed maintenance-only count mismatch for a package-local test.
 * @param store - Exact registered SQLite facade.
 * @param fault - Fixed row-count category to misreport.
 */
export function installNodeAheReclamationCountFault(store: AheDurableStore, fault: NodeAheReclamationCountFault): void {
	if (!maintenanceByStore.has(store)) throw new TypeError("D109C_NODE_MAINTENANCE_MISSING");
	countFaultByStore.set(store, fault);
}

// ============================================================================
// Slice 14b: Node AHE Retention Section (runs inside single SQLite txn)
// ============================================================================

const RETENTION_IMAGE_DOMAIN = "ts-drp-storage/retirement-image/v1";
const RETENTION_INCARNATION_DOMAIN = "ts-drp/closed-snapshot-incarnation/v1";
const RETENTION_SMALL_LIMITS = { maxBytes: 65_536, maxItems: 4096, maxDepth: 16 };
const RETENTION_IMAGE_LIMITS = {
	maxBytes:
		AHE_BOUNDED_READ_LIMITS.maxHeadBytes +
		AHE_BOUNDED_READ_LIMITS.maxObjectGenerations * (AHE_BOUNDED_READ_LIMITS.maxGenerationBytes + 8) +
		AHE_LOCAL_CONTROL_CENSUS_LIMITS.maxPromotions * 256 +
		256,
	maxItems: 32 + AHE_BOUNDED_READ_LIMITS.maxObjectGenerations * 4 + AHE_LOCAL_CONTROL_CENSUS_LIMITS.maxPromotions * 12,
	maxDepth: 3,
};

function aheRetentionCorrupt(detail: string): never {
	throw new RoomRetentionRefusal("RETENTION_CORRUPT", `ahe:${detail}`);
}

function retentionHex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function equalRetentionBytes(left: Uint8Array, right: Uint8Array): boolean {
	return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}

function recordBytes(record: GenerationRecord): Uint8Array {
	return encodeGenerationRecordV1(record);
}

function recordDigest(record: GenerationRecord): string {
	const digest = digestBlob(recordBytes(record));
	if (!digest.ok) return aheRetentionCorrupt("record-digest");
	return digest.value;
}

interface NodeAheRetentionState {
	readonly headRecordBytes: Uint8Array;
	readonly head: ExpectedHead;
	readonly generations: Map<string, Readonly<{ record: GenerationRecord; raw: unknown; key: readonly string[] }>>;
	readonly promotions: Map<
		string,
		Readonly<{ promotion: AheReclamationPromotion; raw: unknown; key: readonly string[] }>
	>;
	readonly blobs: Map<string, Readonly<{ bytes: Uint8Array; raw: unknown }>>;
}

function loadNodeRetentionState(
	connection: DatabaseSync,
	objectId: string,
	book: RoomRetentionProofBook
): NodeAheRetentionState {
	const t = aheTablesFor(connection);
	const headRow = cachedStatement(connection, `SELECT head_record FROM ${t.objects} WHERE object_id = ?`).get(
		objectId
	) as Row | undefined;
	if (headRow === undefined || !(headRow.head_record instanceof Uint8Array)) return aheRetentionCorrupt("head-absent");
	const headRecordBytes = new Uint8Array(headRow.head_record);
	const rawHead = { objectId, record: headRecordBytes };
	chargeRetentionRow(book, "ahe", "objects", objectId, rawHead);
	const decodedHead = decodeHeadRecordV1(headRecordBytes);
	if (!decodedHead.ok || decodedHead.value.objectId !== objectId) return aheRetentionCorrupt("head");

	const generationBound = AHE_BOUNDED_READ_LIMITS.maxObjectGenerations;
	const generationRows = cachedStatement(
		connection,
		`SELECT object_id, generation_id, record FROM ${t.generations} ORDER BY object_id, generation_id LIMIT ?`
	).all(generationBound + 1) as Row[];
	if (generationRows.length > generationBound) throw new RoomRetentionRefusal("RETENTION_CAPACITY", "ahe:generations");
	if (generationRows.some((row) => row.object_id !== objectId))
		throw new RoomRetentionRefusal("RETENTION_CAPACITY", "ahe:foreign-generations");

	const generations = new Map<string, Readonly<{ record: GenerationRecord; raw: unknown; key: readonly string[] }>>();
	for (const row of generationRows) {
		if (!(row.record instanceof Uint8Array) || typeof row.generation_id !== "string")
			return aheRetentionCorrupt("generation");
		const recBytes = new Uint8Array(row.record);
		const decoded = decodeGenerationRecordV1(recBytes);
		if (!decoded.ok || decoded.value.objectId !== objectId || decoded.value.generationId !== row.generation_id)
			return aheRetentionCorrupt("generation");
		const key = [objectId, decoded.value.generationId];
		const raw = { objectId, generationId: decoded.value.generationId, record: recBytes };
		chargeRetentionRow(book, "ahe", "generations", key, raw);
		if (decoded.value.closure.length > AHE_BOUNDED_READ_LIMITS.maxClosureReferences)
			throw new RoomRetentionRefusal("RETENTION_CAPACITY", "ahe:closure");
		generations.set(decoded.value.generationId, Object.freeze({ record: decoded.value, raw, key }));
	}

	const promotionBound = generationBound * AHE_BOUNDED_READ_LIMITS.maxClosureReferences;
	const promotionRows = cachedStatement(
		connection,
		`SELECT object_id, generation_id, digest FROM ${t.promotions} ORDER BY object_id, generation_id, digest LIMIT ?`
	).all(promotionBound + 1) as Row[];
	if (promotionRows.length > promotionBound) throw new RoomRetentionRefusal("RETENTION_CAPACITY", "ahe:promotions");
	if (promotionRows.some((row) => row.object_id !== objectId))
		throw new RoomRetentionRefusal("RETENTION_CAPACITY", "ahe:foreign-promotions");

	const promotions = new Map<
		string,
		Readonly<{ promotion: AheReclamationPromotion; raw: unknown; key: readonly string[] }>
	>();
	for (const row of promotionRows) {
		const promotion = {
			objectId: row.object_id,
			generationId: row.generation_id,
			digest: row.digest,
		} as AheReclamationPromotion;
		const key = [promotion.objectId, promotion.generationId, promotion.digest] as string[];
		const raw = { objectId: promotion.objectId, generationId: promotion.generationId, digest: promotion.digest };
		chargeRetentionRow(book, "ahe", "promotions", key, raw);
		promotions.set(JSON.stringify(key), Object.freeze({ promotion, raw, key }));
	}

	const blobs = new Map<string, Readonly<{ bytes: Uint8Array; raw: unknown }>>();
	const wanted = new Set<string>([...promotions.values()].map((row) => row.promotion.digest));
	for (const row of generations.values()) for (const ref of row.record.closure) wanted.add(ref.digest);
	const selectBlob = cachedStatement(connection, `SELECT bytes FROM ${t.blobs} WHERE digest = ?`);
	for (const digest of [...wanted].sort()) {
		const row = selectBlob.get(digest) as Row | undefined;
		if (row === undefined) continue;
		if (!(row.bytes instanceof Uint8Array)) return aheRetentionCorrupt("blob");
		const blobBytes = new Uint8Array(row.bytes);
		const raw = { digest, bytes: blobBytes };
		chargeRetentionRow(book, "ahe", "blobs", digest, raw);
		blobs.set(digest, Object.freeze({ bytes: blobBytes, raw }));
	}
	return { headRecordBytes, head: decodedHead.value, generations, promotions, blobs };
}

function retentionRows(state: NodeAheRetentionState): readonly GenerationRecord[] {
	return [...state.generations.values()]
		.map((row) => row.record)
		.sort((left, right) =>
			left.generationId < right.generationId ? -1 : left.generationId > right.generationId ? 1 : 0
		);
}

function retentionCensus(state: NodeAheRetentionState): Readonly<{
	recordDigests: readonly string[];
	identities: readonly Readonly<{ generationId: string; identityDigest: string }>[];
}> {
	const rows = retentionRows(state);
	return {
		recordDigests: rows.map(recordDigest),
		identities: rows.map((row) => ({
			generationId: row.generationId,
			identityDigest: aheRetirementGenerationIdentity(row),
		})),
	};
}

function retentionSnapshot(state: NodeAheRetentionState): AheReclamationSnapshot {
	const promoted = new Set([...state.promotions.values()].map((row) => row.promotion.digest as string));
	return {
		blobs: [...state.blobs]
			.filter(([digest]) => promoted.has(digest))
			.map(([digest, row]) => ({ bytes: new Uint8Array(row.bytes), digest })),
		generations: [...state.generations.values()].map((row) => row.record),
		head: state.head,
		promotions: [...state.promotions.values()].map((row) => row.promotion),
	} as unknown as AheReclamationSnapshot;
}

function retentionImageDigest(state: NodeAheRetentionState, objectId: string): string {
	const rows = retentionRows(state);
	const promoted = [...state.promotions.values()]
		.filter((row) => row.promotion.objectId === objectId)
		.map((row) => `${row.promotion.generationId}:${row.promotion.digest}`)
		.sort();
	const referenced = new Set<string>();
	for (const row of rows) for (const ref of row.closure) referenced.add(ref.digest);
	const present = [...referenced].filter((digest) => state.blobs.has(digest)).sort();
	const imageBytes = encodeCanonical(
		{
			head: state.headRecordBytes,
			generations: rows.map(recordBytes),
			promotions: promoted,
			presentBlobs: present,
		},
		RETENTION_IMAGE_LIMITS
	);
	return retentionHex(hashDomain(RETENTION_IMAGE_DOMAIN, imageBytes));
}

function retentionReclamationRefusal(cause: unknown): never {
	if (cause instanceof RoomRetentionRefusal) throw cause;
	if (cause instanceof AheReclamationError && cause.code === "AHE_RECLAMATION_CORRUPT")
		return aheRetentionCorrupt(`reclamation:${cause.message}`);
	if (cause instanceof AheReclamationError) return retentionStale(`ahe:reclamation:${cause.message}`);
	throw cause;
}

export const nodeAheRetentionSection: NodeRoomRetentionSection = Object.freeze<NodeRoomRetentionSection>({
	owner: "ahe" as const,
	prepare: async ({ session, selection, book, context }) => {
		const database = session.database;
		const t = aheTablesFor(database);
		const objectId = selection.objectId;
		const through = selection.throughEpoch;
		const parsed = parseStorageObjectId(objectId);
		if (!parsed.ok) return aheRetentionCorrupt("object");

		const rawControlRow = cachedStatement(
			database,
			`SELECT record FROM ${t.retirementControls} WHERE object_id = ?`
		).get(objectId) as Row | undefined;
		const birth = rawControlRow === undefined;
		const base = birth
			? RETENTION_ABSENT_BASE
			: chargeRetentionRow(book, "ahe", "retirement_controls", objectId, {
					objectId,
					record:
						rawControlRow.record instanceof Uint8Array ? new Uint8Array(rawControlRow.record) : rawControlRow.record,
				});

		let control: AheRetirementControl;
		let admitted: ReturnType<typeof admitNodeRetirementControl>;
		try {
			if (birth) {
				control = {
					kind: "ahe-retirement-control-2",
					objectId: parsed.value,
					incarnation: randomBytes(32).toString("hex"),
					revision: 0,
					sequence: 0,
					active: null,
					completed: null,
				};
			} else {
				const rec = readNodeRetirementControlRecord(database, parsed.value);
				if (rec === null) return retentionStale("ahe:control-absent");
				control = rec.control;
			}
			admitted = admitNodeRetirementControl(database, parsed.value, encodeAheRetirementControl(control));
		} catch (cause) {
			if (cause instanceof BoundedReadBudgetError) throw new RoomRetentionRefusal("RETENTION_CAPACITY", "ahe:census");
			if (cause instanceof PersistedStorageError) return aheRetentionCorrupt("control");
			throw cause;
		}
		if (!admitted.ok)
			throw admitted.reason === "READ_BUDGET_EXCEEDED"
				? new RoomRetentionRefusal("RETENTION_CAPACITY", "ahe:census")
				: new RoomRetentionRefusal("RETENTION_CORRUPT", `ahe:census:${admitted.reason}`);

		if (
			control.active !== null ||
			control.nominee ||
			control.binding ||
			control.completed?.generationDrain?.phase === "pending" ||
			(control.completed !== null && control.kind !== "ahe-retirement-control-3")
		)
			retentionStale("ahe:fenced");
		if (control.revision >= Number.MAX_SAFE_INTEGER - 1 || control.sequence === Number.MAX_SAFE_INTEGER)
			retentionStale("ahe:revision");
		if (!aheRetirementGenerationBindingMatches(control, admitted.value.generations)) retentionStale("ahe:binding");

		const state = loadNodeRetentionState(database, objectId, book);
		if (retentionImageDigest(state, objectId) !== admitted.value.imageDigest) aheRetentionCorrupt("image-census");
		if (retentionImageDigest(state, objectId) !== selection.survivors.aheImage) retentionStale("ahe:survivors");

		const deletes: NodeRoomRetentionDraftDelete[] = [];
		const rewritten = new Map<string, NodeRoomRetentionDraftRewrite>();
		const original = new Map([...state.generations].map(([id, row]) => [id, row]));
		const originalPromotions = new Map(state.promotions);
		const originalBlobs = new Map(state.blobs);
		const generationDeletes: string[] = [];
		const promotionDeletes: string[] = [];
		const blobDeletes: string[] = [];
		const headBytes = encodeCanonical(state.head, RETENTION_SMALL_LIMITS);

		for (const value of selection.ahe.units) {
			let unit: ReturnType<typeof captureAheRetirementGenerationSource>;
			try {
				unit = captureAheRetirementGenerationSource(value);
			} catch {
				return aheRetentionCorrupt("unit");
			}
			const census = retentionCensus(state);
			if (
				unit.reclamation.objectId !== objectId ||
				unit.reclamation.closedEpoch !== through ||
				!equalRetentionBytes(encodeCanonical(unit.reclamation.expectedHead, RETENTION_SMALL_LIMITS), headBytes) ||
				JSON.stringify(unit.generations.recordDigests) !== JSON.stringify(census.recordDigests) ||
				JSON.stringify(unit.generations.identities) !== JSON.stringify(census.identities) ||
				unit.sourceImageDigest !== retentionImageDigest(state, objectId)
			)
				retentionStale("ahe:unit-source");

			let decision: ReturnType<typeof classifyAheReclamation>;
			try {
				decision = classifyAheReclamation(unit.reclamation, retentionSnapshot(state));
			} catch (cause) {
				return retentionReclamationRefusal(cause);
			}
			if (
				decision.deleteGenerationIds.length > 1 ||
				decision.deleteGenerationIds.length + decision.deletePromotions.length + decision.deleteBlobDigests.length > 16
			)
				throw new RoomRetentionRefusal("RETENTION_CAPACITY", "ahe:unit");

			const rewrite = (record: GenerationRecord): void => {
				const prior = original.get(record.generationId);
				if (prior === undefined || !state.generations.has(record.generationId)) return aheRetentionCorrupt("rewrite");
				const nextValue = { generationId: record.generationId, objectId, record: recordBytes(record) };
				rewritten.set(
					record.generationId,
					Object.freeze({
						store: "generations",
						key: prior.key,
						before: chargeRetentionRow(book, "ahe", "generations", prior.key, prior.raw, false),
						after: retentionValueDigest("generations", prior.key, nextValue),
						value: nextValue,
					})
				);
				state.generations.set(record.generationId, Object.freeze({ record, raw: nextValue, key: prior.key }));
			};
			for (const source of decision.independentSourceFloors ?? [])
				if (source.normalizedThisCall) rewrite(source.rewrittenGeneration);
			if (decision.floor.normalizedThisCall) rewrite(decision.floor.rewrittenGeneration);
			for (const promotion of decision.deletePromotions) {
				const id = JSON.stringify([promotion.objectId, promotion.generationId, promotion.digest]);
				if (!state.promotions.has(id) || !originalPromotions.has(id)) return aheRetentionCorrupt("promotion");
				state.promotions.delete(id);
				promotionDeletes.push(id);
			}
			for (const generationId of decision.deleteGenerationIds) {
				if (!state.generations.has(generationId) || !original.has(generationId))
					return aheRetentionCorrupt("generation");
				state.generations.delete(generationId);
				rewritten.delete(generationId);
				generationDeletes.push(generationId);
			}
			for (const digest of decision.deleteBlobDigests) {
				if (!state.blobs.has(digest) || !originalBlobs.has(digest)) return aheRetentionCorrupt("blob");
				state.blobs.delete(digest);
				blobDeletes.push(digest);
			}

			let post: ReturnType<typeof classifyAheReclamation>;
			try {
				post = classifyAheReclamation(unit.reclamation, retentionSnapshot(state));
			} catch (cause) {
				return retentionReclamationRefusal(cause);
			}
			if (
				post.floor.normalizedThisCall ||
				post.independentSourceFloors?.some((source) => source.normalizedThisCall) ||
				post.deleteGenerationIds.length !== 0 ||
				post.deletePromotions.length !== 0 ||
				post.deleteBlobDigests.length !== 0
			)
				aheRetentionCorrupt("post-replay");
			const after = retentionCensus(state);
			if (
				JSON.stringify(unit.postGenerations.recordDigests) !== JSON.stringify(after.recordDigests) ||
				JSON.stringify(unit.postGenerations.identities) !== JSON.stringify(after.identities) ||
				unit.postImageDigest !== retentionImageDigest(state, objectId)
			)
				retentionStale("ahe:unit-post");
		}

		for (const id of promotionDeletes) {
			const row = originalPromotions.get(id);
			if (row === undefined) throw new TypeError("missing original reclamation row");
			deletes.push(
				Object.freeze({
					store: "promotions",
					key: row.key,
					digest: chargeRetentionRow(book, "ahe", "promotions", row.key, row.raw, false),
				})
			);
		}
		for (const generationId of generationDeletes) {
			const row = original.get(generationId);
			if (row === undefined) throw new TypeError("missing original reclamation row");
			deletes.push(
				Object.freeze({
					store: "generations",
					key: row.key,
					digest: chargeRetentionRow(book, "ahe", "generations", row.key, row.raw, false),
				})
			);
		}
		for (const digest of blobDeletes) {
			const row = originalBlobs.get(digest);
			if (row === undefined) throw new TypeError("missing original reclamation row");
			deletes.push(
				Object.freeze({
					store: "blobs",
					key: digest,
					digest: chargeRetentionRow(book, "ahe", "blobs", digest, row.raw, false),
				})
			);
		}

		const rewrites = [...rewritten.values()];
		const survivors = context.snapshotSurvivors;
		if (survivors === undefined) return retentionStale("ahe:snapshot-order");
		const snapshotHoles = survivors
			.filter((row) => row.scope.epoch <= through)
			.map((row) =>
				Object.freeze({
					epoch: row.scope.epoch,
					anchor: row.scope.anchor,
					manifestDigest: row.scope.manifestDigest,
					incarnationDigest: retentionHex(
						hashDomain(
							RETENTION_INCARNATION_DOMAIN,
							encodeCanonical({ scope: row.scope, incarnation: row.incarnation }, RETENTION_SMALL_LIMITS)
						)
					),
				})
			);
		if (snapshotHoles.length > 4) throw new RoomRetentionRefusal("RETENTION_CAPACITY", "ahe:snapshot-holes");
		const completed = control.completed;
		if (
			completed !== null &&
			(through < completed.throughEpoch ||
				snapshotHoles
					.filter((hole) => hole.epoch <= completed.throughEpoch)
					.some(
						(hole) =>
							!completed.snapshotHoles.some((prior) => canonicalValuesEqual(prior, hole, RETENTION_SMALL_LIMITS))
					))
		)
			retentionStale("ahe:monotone");

		const post = retentionCensus(state);
		const current = control;
		let composed:
			| Readonly<{ value: { objectId: string; record: Uint8Array }; control: AheRetirementControl }>
			| undefined;

		const section: NodeRoomRetentionSectionDraft = Object.freeze({
			owner: "ahe" as const,
			base,
			control: roomRetentionControlDigest(birth ? null : encodeAheRetirementControl(current)),
			through,
			census: admitted.value.imageDigest,
			deletes: Object.freeze(deletes),
			rewrites: Object.freeze(rewrites),
			compose: async (labels: RoomRetentionLabels) => {
				await Promise.resolve();
				let next: AheRetirementControl;
				try {
					next = captureAheRetirementControl({
						kind: "ahe-retirement-control-3",
						objectId,
						incarnation: current.incarnation,
						revision: current.revision + 2,
						sequence: current.sequence + 1,
						completed: {
							throughEpoch: through,
							decisionDigest: labels.decisionDigest,
							sourceProofDigest: labels.sourceProofDigest,
							snapshotHoles,
							generationHoles: post.recordDigests,
							generationIdentities: post.identities,
						},
						active: null,
						binding: null,
						nominee: null,
					});
				} catch {
					return retentionStale("ahe:transition");
				}
				const encoded = encodeAheRetirementControl(next);
				const value = { objectId, record: encoded };
				composed = Object.freeze({ value, control: next });
				return Object.freeze({
					value,
					digest: retentionValueDigest("retirement_controls", objectId, value),
					control: roomRetentionControlDigest(encoded),
				});
			},
			write: async (target: NodeRoomRetentionTarget, writeBook: RoomRetentionProofBook) => {
				await Promise.resolve();
				if (composed === undefined || composed.value !== target.value) return aheRetentionCorrupt("target");
				const updateGeneration = cachedStatement(
					database,
					`UPDATE ${t.generations} SET record = ? WHERE object_id = ? AND generation_id = ?`
				);
				for (const row of rewrites) {
					writeBook.write({ kind: "rewrite", owner: "ahe", store: row.store });
					const v = row.value as { objectId: string; generationId: string; record: Uint8Array };
					const res = updateGeneration.run(v.record, v.objectId, v.generationId);
					if (Number(res.changes) !== 1) return aheRetentionCorrupt("rewrite-count");
				}
				const deletePromotion = cachedStatement(
					database,
					`DELETE FROM ${t.promotions} WHERE object_id = ? AND generation_id = ? AND digest = ?`
				);
				const deleteGeneration = cachedStatement(
					database,
					`DELETE FROM ${t.generations} WHERE object_id = ? AND generation_id = ?`
				);
				const deleteBlob = cachedStatement(database, `DELETE FROM ${t.blobs} WHERE digest = ?`);
				for (const row of deletes) {
					writeBook.write({ kind: "delete", owner: "ahe", store: row.store });
					if (row.store === "promotions") {
						const k = row.key as readonly [string, string, string];
						if (Number(deletePromotion.run(k[0], k[1], k[2]).changes) !== 1)
							return aheRetentionCorrupt("promotion-count");
					} else if (row.store === "generations") {
						const k = row.key as readonly [string, string];
						if (Number(deleteGeneration.run(k[0], k[1]).changes) !== 1) return aheRetentionCorrupt("generation-count");
					} else if (row.store === "blobs") {
						if (Number(deleteBlob.run(row.key as string).changes) !== 1) return aheRetentionCorrupt("blob-count");
					}
				}
				writeBook.write({ kind: "control", owner: "ahe" });
				const decoded = decodeAheRetirementControl(composed.value.record);
				if (!decoded.ok) return aheRetentionCorrupt("control-encode");
				const postAdmit = admitNodeRetirementControl(database, parsed.value, composed.value.record);
				if (!postAdmit.ok) throw new RoomRetentionRefusal("RETENTION_CAPACITY", "ahe:post-admit");
				if (birth) {
					const ins = cachedStatement(
						database,
						`INSERT INTO ${t.retirementControls}(object_id, record) VALUES (?, ?)`
					).run(objectId, composed.value.record);
					if (Number(ins.changes) !== 1) return aheRetentionCorrupt("control-insert");
				} else {
					const upd = cachedStatement(
						database,
						`UPDATE ${t.retirementControls} SET record = ? WHERE object_id = ?`
					).run(composed.value.record, objectId);
					if (Number(upd.changes) !== 1) return aheRetentionCorrupt("control-update");
				}
			},
		});
		return Promise.resolve(section);
	},
});
