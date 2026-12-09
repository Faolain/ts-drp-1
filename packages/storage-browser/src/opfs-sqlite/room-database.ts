import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import type { NativeReadReservation } from "@ts-drp/storage";
import { snapshotQuarantineContract } from "@ts-drp/storage/snapshot-transfer";

import { captureNativeReadReservationInput } from "../internal/native-read-reservation.js";

import {
	OpfsSqliteError,
	openOpfsSqliteDatabase,
	randomHex,
	sha256Hex,
	type SqliteSyncDb,
} from "./engine.js";

export const OPFS_ROOM_DATABASE_VERSION = 1;
export const OPFS_ROOM_AHE_SUFFIX = "--ahe";

export type OpfsRoomOwner = "ahe" | "issuance" | "journal" | "signing" | "snapshot";
export const OPFS_ROOM_OWNERS: readonly OpfsRoomOwner[] = Object.freeze([
	"ahe",
	"issuance",
	"journal",
	"signing",
	"snapshot",
]);

const ROOM_LAYOUT_KEY = "layout";
const ROOM_READY_KEY = "ready";
const ROOM_LAYOUT_LIMITS = Object.freeze({ maxBytes: 65_536, maxItems: 1_024, maxDepth: 8 });
const ROOM_BUSY_WAIT_MS = 1_000;

export const OPFS_ROOM_TABLES = Object.freeze({
	layout: "room_layout",
	ahe: Object.freeze({
		objects: "ahe_objects",
		generations: "ahe_generations",
		blobs: "ahe_blobs",
		promotions: "ahe_promotions",
		retirementControls: "ahe_retirement_controls",
	}),
	snapshot: Object.freeze({
		scopes: "snapshot_scopes_v2",
		chunks: "snapshot_chunks_v2",
		owner: "snapshot_owner_v2",
		retirementControls: "snapshot_retirement_controls",
		dependencySlots: "snapshot_dependency_slots",
	}),
	journal: Object.freeze({
		scopes: "journal_scopes",
		acceptedEntries: "journal_accepted_entries",
		retirementControls: "journal_retirement_controls",
	}),
	issuance: Object.freeze({
		lineages: "issuance_lineages",
		issuedRecords: "issuance_issued_records",
		outbox: "issuance_outbox",
		settlementPlans: "issuance_settlement_plans",
		retirementControls: "issuance_retirement_controls",
		retirementPlanBefore: "issuance_retirement_plan_before",
		sequenceBlockLineages: "issuance_sequence_block_lineages",
		sequenceBlockGaps: "issuance_sequence_block_gaps",
	}),
	signing: Object.freeze({
		rows: "signing_rows",
		meta: "signing_meta",
	}),
});

// Exact 24-table DDL matching Node Slice 14b (`packages/storage-node/src/internal/room-database.ts`).
export const OPFS_ROOM_TABLE_DEFINITIONS: ReadonlyMap<string, string> = new Map([
	[
		"room_layout",
		"CREATE TABLE room_layout (key TEXT PRIMARY KEY NOT NULL, value BLOB NOT NULL) WITHOUT ROWID",
	],
	["ahe_objects", "CREATE TABLE ahe_objects (object_id TEXT PRIMARY KEY, head_record BLOB)"],
	[
		"ahe_generations",
		"CREATE TABLE ahe_generations (object_id TEXT NOT NULL, generation_id TEXT NOT NULL, record BLOB NOT NULL, PRIMARY KEY (object_id, generation_id), FOREIGN KEY (object_id) REFERENCES ahe_objects(object_id))",
	],
	["ahe_blobs", "CREATE TABLE ahe_blobs (digest TEXT PRIMARY KEY, bytes BLOB NOT NULL)"],
	[
		"ahe_promotions",
		"CREATE TABLE ahe_promotions (object_id TEXT NOT NULL, generation_id TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY (object_id, generation_id, digest), FOREIGN KEY (object_id, generation_id) REFERENCES ahe_generations(object_id, generation_id), FOREIGN KEY (digest) REFERENCES ahe_blobs(digest))",
	],
	[
		"ahe_retirement_controls",
		"CREATE TABLE ahe_retirement_controls (object_id TEXT PRIMARY KEY, record BLOB NOT NULL) WITHOUT ROWID",
	],
	[
		"snapshot_scopes_v2",
		"CREATE TABLE snapshot_scopes_v2(object_id TEXT NOT NULL,epoch INTEGER NOT NULL,anchor TEXT NOT NULL,manifest_digest TEXT NOT NULL,exact_manifest_bytes BLOB NOT NULL,total_bytes INTEGER NOT NULL,chunk_count INTEGER NOT NULL,expires_at INTEGER NOT NULL,state TEXT NOT NULL,retention TEXT NOT NULL,incarnation TEXT NOT NULL,descriptors TEXT,received_certificate_bytes BLOB,PRIMARY KEY(object_id,epoch,anchor,manifest_digest)) WITHOUT ROWID",
	],
	[
		"snapshot_chunks_v2",
		"CREATE TABLE snapshot_chunks_v2(object_id TEXT NOT NULL,epoch INTEGER NOT NULL,anchor TEXT NOT NULL,manifest_digest TEXT NOT NULL,chunk_index INTEGER NOT NULL,chunk_digest TEXT NOT NULL,byte_length INTEGER NOT NULL,exact_bytes BLOB NOT NULL,PRIMARY KEY(object_id,epoch,anchor,manifest_digest,chunk_index),FOREIGN KEY(object_id,epoch,anchor,manifest_digest) REFERENCES snapshot_scopes_v2(object_id,epoch,anchor,manifest_digest) ON DELETE CASCADE) WITHOUT ROWID",
	],
	[
		"snapshot_owner_v2",
		"CREATE TABLE snapshot_owner_v2(id INTEGER NOT NULL PRIMARY KEY,max_recovery_scopes INTEGER NOT NULL,max_recovery_content_bytes INTEGER NOT NULL,recovery_scopes INTEGER NOT NULL,recovery_content_bytes INTEGER NOT NULL,legacy_unclassified_scopes INTEGER NOT NULL,legacy_unclassified_content_bytes INTEGER NOT NULL,classification_intent TEXT) WITHOUT ROWID",
	],
	[
		"snapshot_retirement_controls",
		"CREATE TABLE snapshot_retirement_controls(object_id TEXT NOT NULL PRIMARY KEY,record BLOB NOT NULL) WITHOUT ROWID",
	],
	[
		"snapshot_dependency_slots",
		"CREATE TABLE snapshot_dependency_slots(slot INTEGER NOT NULL PRIMARY KEY CHECK(slot>=0),object_id TEXT,epoch INTEGER,anchor TEXT,manifest_digest TEXT,incarnation TEXT NOT NULL,CHECK((object_id IS NULL AND epoch IS NULL AND anchor IS NULL AND manifest_digest IS NULL) OR (object_id IS NOT NULL AND epoch IS NOT NULL AND anchor IS NOT NULL AND manifest_digest IS NOT NULL)),UNIQUE(object_id,epoch,anchor,manifest_digest),FOREIGN KEY(object_id,epoch,anchor,manifest_digest) REFERENCES snapshot_scopes_v2(object_id,epoch,anchor,manifest_digest) ON DELETE SET NULL) WITHOUT ROWID",
	],
	[
		"journal_scopes",
		"CREATE TABLE journal_scopes (object_id TEXT NOT NULL, epoch INTEGER NOT NULL, anchor_digest TEXT NOT NULL, next_journal_sequence INTEGER NOT NULL, exact_anchor_preimage BLOB NOT NULL, detached_anchor_signature BLOB NOT NULL, parameters_digest TEXT NOT NULL, exact_parameters_carrier BLOB NOT NULL, closed_membership_bytes BLOB, PRIMARY KEY (object_id, epoch, anchor_digest)) WITHOUT ROWID",
	],
	[
		"journal_accepted_entries",
		"CREATE TABLE journal_accepted_entries (object_id TEXT NOT NULL, epoch INTEGER NOT NULL, anchor_digest TEXT NOT NULL, journal_sequence INTEGER NOT NULL, source_kind TEXT NOT NULL, vertex_digest TEXT NOT NULL, received_preimage BLOB, received_signature BLOB, local_author TEXT, local_author_sequence INTEGER, PRIMARY KEY (object_id, epoch, anchor_digest, journal_sequence), UNIQUE (object_id, epoch, anchor_digest, vertex_digest), UNIQUE (object_id, epoch, anchor_digest, local_author, local_author_sequence), CHECK (source_kind IN ('received', 'local-issued')), CHECK ((source_kind = 'received' AND received_preimage IS NOT NULL AND received_signature IS NOT NULL AND local_author IS NULL AND local_author_sequence IS NULL) OR (source_kind = 'local-issued' AND received_preimage IS NULL AND received_signature IS NULL AND local_author IS NOT NULL AND local_author_sequence IS NOT NULL))) WITHOUT ROWID",
	],
	[
		"journal_retirement_controls",
		"CREATE TABLE journal_retirement_controls (object_id TEXT PRIMARY KEY, record BLOB NOT NULL, plan_record BLOB) WITHOUT ROWID",
	],
	[
		"issuance_lineages",
		"CREATE TABLE issuance_lineages (object_id TEXT NOT NULL, author TEXT NOT NULL, next INTEGER NOT NULL CHECK(next BETWEEN 0 AND 9007199254740991), exhausted INTEGER NOT NULL CHECK(exhausted IN (0,1)), pruned_through_author_sequence INTEGER CHECK(pruned_through_author_sequence IS NULL OR pruned_through_author_sequence BETWEEN 0 AND 9007199254740991), pending_unsigned BLOB CHECK(pending_unsigned IS NULL OR (typeof(pending_unsigned) = 'blob' AND length(pending_unsigned) > 0)), PRIMARY KEY (object_id,author)) WITHOUT ROWID",
	],
	[
		"issuance_issued_records",
		"CREATE TABLE issuance_issued_records (object_id TEXT NOT NULL, author TEXT NOT NULL, author_sequence INTEGER NOT NULL CHECK(author_sequence BETWEEN 0 AND 9007199254740991), canonical_preimage BLOB NOT NULL CHECK(typeof(canonical_preimage) = 'blob' AND length(canonical_preimage) > 0), digest BLOB NOT NULL CHECK(typeof(digest) = 'blob' AND length(digest) > 0), signature BLOB NOT NULL CHECK(typeof(signature) = 'blob' AND length(signature) > 0), PRIMARY KEY (object_id,author,author_sequence)) WITHOUT ROWID",
	],
	[
		"issuance_outbox",
		"CREATE TABLE issuance_outbox (object_id TEXT NOT NULL, author TEXT NOT NULL, author_sequence INTEGER NOT NULL CHECK(author_sequence BETWEEN 0 AND 9007199254740991), digest BLOB NOT NULL CHECK(typeof(digest) = 'blob' AND length(digest) > 0), publish_state TEXT NOT NULL CHECK(publish_state IN ('pending','published')), PRIMARY KEY (object_id,author,author_sequence)) WITHOUT ROWID",
	],
	[
		"issuance_settlement_plans",
		"CREATE TABLE issuance_settlement_plans (object_id TEXT NOT NULL, author TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision BETWEEN 0 AND 9007199254740991), fence_sequence INTEGER CHECK(fence_sequence IS NULL OR fence_sequence BETWEEN 0 AND 9007199254740991), entries_json TEXT NOT NULL CHECK(typeof(entries_json) = 'text' AND length(entries_json) > 0), PRIMARY KEY (object_id,author)) WITHOUT ROWID",
	],
	[
		"issuance_retirement_controls",
		"CREATE TABLE issuance_retirement_controls (object_id TEXT PRIMARY KEY NOT NULL, record BLOB NOT NULL) WITHOUT ROWID",
	],
	[
		"issuance_retirement_plan_before",
		"CREATE TABLE issuance_retirement_plan_before (object_id TEXT PRIMARY KEY NOT NULL, record BLOB NOT NULL) WITHOUT ROWID",
	],
	[
		"issuance_sequence_block_lineages",
		"CREATE TABLE issuance_sequence_block_lineages (object_id TEXT NOT NULL, author TEXT NOT NULL, issued_through INTEGER NOT NULL CHECK(issued_through BETWEEN 0 AND 9007199254740991), reserved_max_row_bytes INTEGER NOT NULL CHECK(reserved_max_row_bytes BETWEEN 256 AND 16384), reserved_capacity_bytes INTEGER NOT NULL CHECK(reserved_capacity_bytes >= 0), strict_only INTEGER NOT NULL DEFAULT 0 CHECK(strict_only IN (0,1)), PRIMARY KEY (object_id,author)) WITHOUT ROWID",
	],
	[
		"issuance_sequence_block_gaps",
		"CREATE TABLE issuance_sequence_block_gaps (object_id TEXT NOT NULL, author TEXT NOT NULL, gap_from INTEGER NOT NULL CHECK(gap_from BETWEEN 0 AND 9007199254740991), gap_to INTEGER NOT NULL CHECK(gap_to BETWEEN 1 AND 9007199254740991 AND gap_from < gap_to), gap_sequence INTEGER NOT NULL CHECK(gap_sequence BETWEEN 1 AND 9007199254740991 AND gap_to <= gap_sequence), max_row_bytes INTEGER NOT NULL CHECK(max_row_bytes BETWEEN 256 AND 16384), PRIMARY KEY (object_id,author,gap_from)) WITHOUT ROWID",
	],
	[
		"signing_rows",
		"CREATE TABLE signing_rows (family TEXT NOT NULL CHECK(family IN ('signerState','sealEvidence','voteSlots','voteOutbox')), object_id TEXT NOT NULL, epoch INTEGER NOT NULL CHECK(epoch BETWEEN 0 AND 9007199254740991), row_key BLOB NOT NULL, value BLOB NOT NULL, PRIMARY KEY(family,row_key)) WITHOUT ROWID",
	],
	["signing_meta", "CREATE TABLE signing_meta (key TEXT PRIMARY KEY NOT NULL, value BLOB NOT NULL) WITHOUT ROWID"],
]);

const EXPECTED_AUTOINDEXES: ReadonlySet<string> = new Set([
	"sqlite_autoindex_ahe_objects_1",
	"sqlite_autoindex_ahe_generations_1",
	"sqlite_autoindex_ahe_blobs_1",
	"sqlite_autoindex_ahe_promotions_1",
	"sqlite_autoindex_snapshot_dependency_slots_1",
	"sqlite_autoindex_journal_accepted_entries_2",
	"sqlite_autoindex_journal_accepted_entries_3",
]);

function roomLayoutBytes(): Uint8Array {
	return encodeCanonical({ version: 1, kind: "room-database-layout-1" }, ROOM_LAYOUT_LIMITS);
}

function roomReadyRecordBytes(
	sources: readonly Readonly<{ database: string; fencedVersion: number; receiptDigest: string }>[]
): Uint8Array {
	return encodeCanonical(
		{
			version: 1,
			kind: "room-database-ready-1",
			sources: sources.map((source) => ({
				database: source.database,
				fencedVersion: source.fencedVersion,
				receiptDigest: source.receiptDigest,
			})),
		},
		ROOM_LAYOUT_LIMITS
	);
}

function sameBytes(left: unknown, right: Uint8Array): boolean {
	return (
		left instanceof Uint8Array && left.length === right.length && left.every((byte, index) => byte === right[index])
	);
}

function validRoomReadyRecord(value: unknown): boolean {
	if (!(value instanceof Uint8Array)) return false;
	try {
		const decoded = decodeCanonical(value, ROOM_LAYOUT_LIMITS) as Readonly<Record<string, unknown>>;
		const sources = decoded.sources;
		if (!Array.isArray(sources)) return false;
		return sameBytes(value, roomReadyRecordBytes(sources as never));
	} catch {
		return false;
	}
}

function compactSql(sql: string): string {
	return sql.replace(/\s+/gu, " ").trim();
}

export function normalizeOpfsRoomDatabaseName(name: string): string {
	return name.endsWith(OPFS_ROOM_AHE_SUFFIX) ? name.slice(0, -OPFS_ROOM_AHE_SUFFIX.length) : name;
}

export function verifyOpfsRoomDatabaseCatalog(db: SqliteSyncDb): boolean {
	const versionRow = db.prepare("PRAGMA user_version").get();
	if (Number(versionRow?.user_version) !== OPFS_ROOM_DATABASE_VERSION) return false;
	if (db.synchronous !== 2) return false;

	const expectedTotal = OPFS_ROOM_TABLE_DEFINITIONS.size + EXPECTED_AUTOINDEXES.size;
	const rows = db
		.prepare(
			"SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' OR type = 'index' ORDER BY type, name LIMIT ?"
		)
		.all(expectedTotal + 2);
	if (rows.length !== expectedTotal) return false;

	for (const row of rows) {
		if (typeof row.name !== "string" || typeof row.type !== "string") return false;
		if (row.type === "table") {
			const expected = OPFS_ROOM_TABLE_DEFINITIONS.get(row.name);
			if (expected === undefined || typeof row.sql !== "string") return false;
			if (compactSql(row.sql) !== compactSql(expected)) return false;
		} else if (row.type === "index") {
			if (!EXPECTED_AUTOINDEXES.has(row.name) || row.sql !== null) return false;
		} else {
			return false;
		}
	}

	const layoutRows = db.prepare("SELECT key, value FROM room_layout ORDER BY key LIMIT 3").all();
	if (layoutRows.length !== 2) return false;
	if (layoutRows[0]?.key !== ROOM_LAYOUT_KEY || !sameBytes(layoutRows[0]?.value, roomLayoutBytes())) return false;
	if (layoutRows[1]?.key !== ROOM_READY_KEY || !validRoomReadyRecord(layoutRows[1]?.value)) return false;
	return true;
}

function initializeOpfsRoomDatabaseSchema(db: SqliteSyncDb): void {
	db.exec("BEGIN IMMEDIATE");
	try {
		const existingTables = db
			.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1")
			.all();
		const userVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
		if (existingTables.length === 0 && userVersion === 0) {
			for (const ddl of OPFS_ROOM_TABLE_DEFINITIONS.values()) {
				db.exec(ddl);
			}
			const defaults = snapshotQuarantineContract.defaultRecoveryLimits;
			db.prepare(
				"INSERT INTO snapshot_owner_v2(id,max_recovery_scopes,max_recovery_content_bytes,recovery_scopes,recovery_content_bytes,legacy_unclassified_scopes,legacy_unclassified_content_bytes,classification_intent) VALUES(1,?,?,0,0,0,0,NULL)"
			).run(defaults.maxRecoveryScopes, defaults.maxRecoveryContentBytes);
			db.prepare("INSERT INTO signing_meta(key,value) VALUES('incarnation',?)").run(
				encodeCanonical({ key: "incarnation", value: randomHex(16) })
			);
			db.prepare("INSERT INTO room_layout(key,value) VALUES(?,?)").run(ROOM_LAYOUT_KEY, roomLayoutBytes());
			db.prepare("INSERT INTO room_layout(key,value) VALUES(?,?)").run(ROOM_READY_KEY, roomReadyRecordBytes([]));
			db.exec(`PRAGMA user_version = ${OPFS_ROOM_DATABASE_VERSION}`);
		}
		db.exec("COMMIT");
	} catch (cause) {
		try {
			db.exec("ROLLBACK");
		} catch {
			// Original failure owns outcome.
		}
		throw cause;
	}
	if (!verifyOpfsRoomDatabaseCatalog(db)) {
		throw new OpfsSqliteError("UNSUPPORTED_STORAGE_SCHEMA", "OPFS room database catalog verification failed");
	}
}

// ============================================================================
// Ref-Counted Single-Connection Room Session (Exclusive per-room SAHPool)
// ============================================================================

export interface OpfsExclusiveWriteTx {
	readonly db: SqliteSyncDb;
	commit(): void;
	rollback(): void;
}

export interface OpfsRetirementTransaction {
	readonly runRead: <T>(fn: (db: SqliteSyncDb) => T) => Promise<T>;
	readonly runReadSync: <T>(fn: (db: SqliteSyncDb) => T) => T;
	readonly runWrite: <T>(owners: readonly OpfsRoomOwner[], fn: (db: SqliteSyncDb) => T) => Promise<T>;
	readonly captureTxEpoch: () => number;
	readonly isTxEpochCurrent: (epoch: number) => boolean;
}

export class OpfsRoomDatabaseSession {
	readonly databaseName: string;
	readonly db: SqliteSyncDb;
	#refs = 0;
	#closed = false;
	#inTransaction = false;
	#writeDepth = 0;
	#externalTxActive = false;
	#externalTxTail: Promise<void> = Promise.resolve();
	#memberInstallBatchArmed = false;
	#batchTxActive = false;
	#batchSavepointSeq = 0;
	#batchTokenSeq = 0;
	#activeBatchToken: number | null = null;
	#batchObjectId: string | undefined = undefined;
	#batchIdleWaiters: Set<() => void> = new Set();
	readonly #batchAllowedOwners = new Set<OpfsRoomOwner>();
	readonly #batchTouchedOwners = new Set<OpfsRoomOwner>();
	readonly #revisions: Record<OpfsRoomOwner, number> = {
		ahe: 0,
		issuance: 0,
		journal: 0,
		signing: 0,
		snapshot: 0,
	};
	readonly #readHolds: Record<OpfsRoomOwner, number> = {
		ahe: 0,
		issuance: 0,
		journal: 0,
		signing: 0,
		snapshot: 0,
	};
	readonly #readWaiters: Record<OpfsRoomOwner, Set<() => void>> = {
		ahe: new Set(),
		issuance: new Set(),
		journal: new Set(),
		signing: new Set(),
		snapshot: new Set(),
	};
	readonly #pendingCommitCallbacks: Array<() => void> = [];

	constructor(databaseName: string, db: SqliteSyncDb) {
		this.databaseName = databaseName;
		this.db = db;
	}

	get closed(): boolean {
		return this.#closed || this.db.closed;
	}

	get inTransaction(): boolean {
		return this.#inTransaction;
	}

	get isMemberInstallBatchArmed(): boolean {
		return this.#memberInstallBatchArmed;
	}

	get isMemberInstallBatchOpen(): boolean {
		return this.#batchTxActive;
	}

	armMemberInstallBatch(
		allowedOwners: readonly OpfsRoomOwner[] = ["snapshot", "ahe", "journal", "issuance"],
		objectId?: string
	): number | null {
		if (this.closed || this.#memberInstallBatchArmed || this.#batchTxActive) return null;
		if (allowedOwners.length === 0) return null;
		for (const owner of allowedOwners) {
			if (owner === "signing") {
				throw new TypeError("signing owner cannot join a coalesced OPFS batch");
			}
		}
		this.#batchAllowedOwners.clear();
		for (const owner of allowedOwners) this.#batchAllowedOwners.add(owner);
		this.#batchObjectId = objectId;
		const token = ++this.#batchTokenSeq;
		this.#activeBatchToken = token;
		this.#memberInstallBatchArmed = true;
		return token;
	}

	#notifyBatchIdle(): void {
		if (this.#batchIdleWaiters.size === 0) return;
		const waiters = [...this.#batchIdleWaiters];
		this.#batchIdleWaiters.clear();
		for (const wake of waiters) wake();
	}

	commitMemberInstallBatch(disarm = true, expectedToken?: number): boolean {
		if (expectedToken !== undefined && this.#activeBatchToken !== expectedToken) {
			return false;
		}
		if (disarm) {
			this.#memberInstallBatchArmed = false;
			this.#activeBatchToken = null;
			this.#batchObjectId = undefined;
			this.#batchAllowedOwners.clear();
		}
		if (!this.#batchTxActive) return false;
		const touched = [...this.#batchTouchedOwners];
		// If no SAVEPOINT succeeded inside the open transaction, roll back the empty tx with 0 fsyncs.
		if (touched.length === 0) {
			this.#batchTxActive = false;
			this.#inTransaction = false;
			this.#pendingCommitCallbacks.length = 0;
			try {
				this.db.exec("ROLLBACK");
			} catch {
				// Best-effort cleanup of empty tx.
			}
			this.#notifyBatchIdle();
			return false;
		}
		try {
			this.db.exec("COMMIT");
			this.#batchTxActive = false;
			this.#inTransaction = false;
			this.#batchTouchedOwners.clear();
			this.bumpOwners(touched);
			const callbacks = this.#pendingCommitCallbacks.splice(0, this.#pendingCommitCallbacks.length);
			for (const cb of callbacks) cb();
			this.#notifyBatchIdle();
			return true;
		} catch (error) {
			this.#batchTxActive = false;
			this.#inTransaction = false;
			this.#batchTouchedOwners.clear();
			this.#pendingCommitCallbacks.length = 0;
			try {
				this.db.exec("ROLLBACK");
			} catch {
				// Preserve primary commit error.
			}
			this.bumpOwners(touched);
			this.#notifyBatchIdle();
			throw error;
		}
	}

	checkpointMemberInstallBatch(expectedToken?: number): boolean {
		return this.commitMemberInstallBatch(false, expectedToken);
	}

	commitMemberInstallBatchForObject(objectId: string, disarm = true): boolean {
		if (!this.#memberInstallBatchArmed && !this.#batchTxActive) return false;
		if (this.#batchObjectId !== undefined && this.#batchObjectId !== objectId) return false;
		return this.commitMemberInstallBatch(disarm);
	}

	checkpointMemberInstallBatchForObject(objectId: string): boolean {
		if (!this.#batchTxActive) return false;
		if (this.#batchObjectId !== undefined && this.#batchObjectId !== objectId) return false;
		return this.commitMemberInstallBatch(false);
	}

	rollbackMemberInstallBatch(expectedToken?: number): boolean {
		if (expectedToken !== undefined && this.#activeBatchToken !== expectedToken) {
			return false;
		}
		this.#memberInstallBatchArmed = false;
		this.#activeBatchToken = null;
		this.#batchObjectId = undefined;
		this.#batchAllowedOwners.clear();
		if (!this.#batchTxActive) return false;
		const touched = [...this.#batchTouchedOwners];
		this.#batchTxActive = false;
		this.#inTransaction = false;
		this.#batchTouchedOwners.clear();
		this.#pendingCommitCallbacks.length = 0;
		try {
			this.db.exec("ROLLBACK");
		} catch {
			// Best-effort rollback on abort/cleanup.
		}
		// Invalidate any owner caches that may have observed uncommitted state inside the batch.
		if (touched.length > 0) this.bumpOwners(touched);
		this.#notifyBatchIdle();
		return true;
	}

	async runMemberInstallBatch<T>(
		fn: () => Promise<T>,
		allowedOwners: readonly OpfsRoomOwner[] = ["snapshot", "ahe", "journal", "issuance"],
		objectId?: string
	): Promise<T> {
		if (this.closed) throw new OpfsSqliteError("STORE_CLOSED", "OPFS room session is closed");
		const token = this.armMemberInstallBatch(allowedOwners, objectId);
		try {
			const result = await fn();
			if (token !== null) {
				this.commitMemberInstallBatch(true, token);
			}
			return result;
		} catch (error) {
			if (token !== null) {
				this.rollbackMemberInstallBatch(token);
			}
			throw error;
		}
	}

	addRef(): void {
		if (this.#closed) throw new OpfsSqliteError("STORE_CLOSED", "OPFS room session is closed");
		this.#refs++;
	}

	releaseRef(): void {
		if (this.#refs > 0) this.#refs--;
		if (this.#refs === 0) {
			this.forceClose();
		}
	}

	forceClose(): void {
		if (this.#closed) return;
		this.#closed = true;
		if (activeRoomSessions.get(this.databaseName) === this) {
			activeRoomSessions.delete(this.databaseName);
		}
		for (const owner of OPFS_ROOM_OWNERS) {
			for (const wake of this.#readWaiters[owner]) wake();
			this.#readWaiters[owner].clear();
		}
		if (this.#inTransaction) {
			this.#memberInstallBatchArmed = false;
			this.#activeBatchToken = null;
			this.#batchObjectId = undefined;
			this.#batchAllowedOwners.clear();
			this.#batchTxActive = false;
			this.#batchTouchedOwners.clear();
			this.#pendingCommitCallbacks.length = 0;
			this.#inTransaction = false;
			try {
				this.db.exec("ROLLBACK");
			} catch {
				// Best-effort rollback on teardown.
			}
		} else {
			this.#memberInstallBatchArmed = false;
			this.#activeBatchToken = null;
			this.#batchObjectId = undefined;
			this.#batchAllowedOwners.clear();
		}
		this.#notifyBatchIdle();
		this.db.close();
	}

	ownerRevision(owner: OpfsRoomOwner): number {
		return this.#revisions[owner];
	}

	bumpOwners(owners: readonly OpfsRoomOwner[]): void {
		for (const owner of owners) {
			this.#revisions[owner]++;
		}
	}

	hasReadHold(owner: OpfsRoomOwner): boolean {
		return this.#readHolds[owner] > 0;
	}

	async waitForReadHoldsClear(owners: readonly OpfsRoomOwner[], timeoutMs = ROOM_BUSY_WAIT_MS): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			if (this.closed) throw new OpfsSqliteError("STORE_CLOSED", "OPFS room session is closed");
			const blocked = owners.find((o) => this.#readHolds[o] > 0);
			if (blocked === undefined) return;
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				throw new Error("NATIVE_READ_RESERVATION_BUSY");
			}
			await new Promise<void>((resolve) => {
				const timer = setTimeout(() => {
					this.#readWaiters[blocked].delete(wake);
					resolve();
				}, Math.min(remaining, 25));
				const wake = (): void => {
					clearTimeout(timer);
					this.#readWaiters[blocked].delete(wake);
					resolve();
				};
				this.#readWaiters[blocked].add(wake);
			});
		}
	}

	createFacadeReadReservationTracker(
		owner: OpfsRoomOwner
	): Readonly<{
		acquire(input: unknown): Promise<NativeReadReservation>;
		releaseAll(): Promise<void>;
	}> {
		const held = new Set<NativeReadReservation>();
		let facadeClosed = false;
		return Object.freeze({
			acquire: async (input: unknown): Promise<NativeReadReservation> => {
				if (facadeClosed) throw new OpfsSqliteError("STORE_CLOSED", "OPFS store facade is closed");
				const raw = await this.acquireNativeReadReservation(owner, input);
				if (facadeClosed) {
					await raw.release();
					throw new OpfsSqliteError("STORE_CLOSED", "OPFS store facade is closed");
				}
				const wrapped: NativeReadReservation = Object.freeze({
					check: async (): Promise<void> => {
						if (facadeClosed) throw new Error("NATIVE_READ_RESERVATION_RELEASED");
						await raw.check();
					},
					release: async (): Promise<void> => {
						held.delete(wrapped);
						await raw.release();
					},
				});
				held.add(wrapped);
				return wrapped;
			},
			releaseAll: async (): Promise<void> => {
				facadeClosed = true;
				const active = [...held];
				held.clear();
				for (const res of active) {
					await res.release().catch(() => undefined);
				}
			},
		});
	}

	async acquireNativeReadReservation(owner: OpfsRoomOwner, input: unknown): Promise<NativeReadReservation> {
		captureNativeReadReservationInput(input);
		while (this.#externalTxActive) {
			await this.#externalTxTail;
		}
		if (this.closed) throw new OpfsSqliteError("STORE_CLOSED", "OPFS room session is closed");
		// Never allow a read reservation to pin uncommitted member-install batch state or deadlock turnover.
		if (this.#batchTxActive) {
			this.checkpointMemberInstallBatch();
		}
		const pinnedRevision = this.#revisions[owner];
		this.#readHolds[owner]++;
		let released = false;
		const assertValid = (): void => {
			if (released || this.closed) throw new Error("NATIVE_READ_RESERVATION_RELEASED");
			if (this.#revisions[owner] !== pinnedRevision) throw new Error("NATIVE_READ_RESERVATION_STALE");
		};
		return Object.freeze({
			check: async (): Promise<void> => {
				assertValid();
			},
			release: async (): Promise<void> => {
				if (released) return;
				released = true;
				if (this.#readHolds[owner] > 0) this.#readHolds[owner]--;
				if (this.#readHolds[owner] === 0) {
					for (const wake of [...this.#readWaiters[owner]]) wake();
				}
			},
		});
	}

	runReadSync<T>(fn: (db: SqliteSyncDb) => T): T {
		if (this.closed) throw new OpfsSqliteError("STORE_CLOSED", "OPFS room session is closed");
		if (this.#externalTxActive) {
			throw new OpfsSqliteError("TRANSACTION_BUSY", "OPFS room session exclusive write transaction is active");
		}
		return fn(this.db);
	}

	async runRead<T>(fn: (db: SqliteSyncDb) => T): Promise<T> {
		while (this.#externalTxActive) {
			await this.#externalTxTail;
		}
		if (this.closed) throw new OpfsSqliteError("STORE_CLOSED", "OPFS room session is closed");
		return fn(this.db);
	}

	async runWrite<T>(
		owners: readonly OpfsRoomOwner[],
		fn: (db: SqliteSyncDb) => T,
		options?: Readonly<{
			allowDuringReadHold?: boolean;
			nonBlocking?: boolean;
			bypassMemberInstallBatch?: boolean;
			isolateFromMemberInstallBatch?: boolean;
			objectId?: string;
		}>
	): Promise<T> {
		if (this.closed) throw new OpfsSqliteError("STORE_CLOSED", "OPFS room session is closed");
		const explicitlyIsolated = options?.isolateFromMemberInstallBatch === true;
		const explicitlyBypassed = options?.bypassMemberInstallBatch === true;
		const ownersEligibleForBatch = (): boolean =>
			this.#memberInstallBatchArmed &&
			!explicitlyIsolated &&
			!explicitlyBypassed &&
			owners.length > 0 &&
			owners.every((o) => o !== "signing" && this.#batchAllowedOwners.has(o)) &&
			(this.#batchObjectId === undefined ||
				(options?.objectId !== undefined && options.objectId === this.#batchObjectId));
		for (;;) {
			if (this.#externalTxActive) {
				await this.#externalTxTail;
				if (this.closed) throw new OpfsSqliteError("STORE_CLOSED", "OPFS room session is closed");
				continue;
			}
			// Any isolated or non-enrolled write (including signing evidence writes) MUST wait for an open
			// batch transaction to commit/rollback rather than piggybacking into it or aborting with it.
			const mustWaitForBatchIdle =
				this.#batchTxActive && (explicitlyIsolated || (!explicitlyBypassed && !ownersEligibleForBatch()));
			if (mustWaitForBatchIdle) {
				await new Promise<void>((resolve) => {
					this.#batchIdleWaiters.add(resolve);
				});
				if (this.closed) throw new OpfsSqliteError("STORE_CLOSED", "OPFS room session is closed");
				continue;
			}
			if (options?.allowDuringReadHold !== true && owners.some((o) => this.#readHolds[o] > 0)) {
				if (options?.nonBlocking === true) {
					throw new Error("NATIVE_READ_RESERVATION_BUSY");
				}
				await this.waitForReadHoldsClear(owners);
				if (this.closed) throw new OpfsSqliteError("STORE_CLOSED", "OPFS room session is closed");
				continue;
			}
			// Synchronous re-check passed with zero intervening awaits before opening/joining write tx.
			break;
		}
		if (ownersEligibleForBatch()) {
			if (!this.#batchTxActive) {
				this.db.exec("BEGIN IMMEDIATE");
				this.#inTransaction = true;
				this.#batchTxActive = true;
				this.#batchTouchedOwners.clear();
			}
			const spName = `opfs_mi_op_${++this.#batchSavepointSeq}`;
			const callbackMark = this.#pendingCommitCallbacks.length;
			this.db.exec(`SAVEPOINT ${spName}`);
			this.#writeDepth++;
			try {
				const result = fn(this.db);
				this.db.exec(`RELEASE SAVEPOINT ${spName}`);
				for (const owner of owners) this.#batchTouchedOwners.add(owner);
				this.bumpOwners(owners);
				return result;
			} catch (error) {
				this.#pendingCommitCallbacks.length = callbackMark;
				try {
					this.db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
					this.db.exec(`RELEASE SAVEPOINT ${spName}`);
				} catch {
					// Preserve primary step error.
				}
				throw error;
			} finally {
				this.#writeDepth--;
			}
		}
		// Establish a durable transaction boundary if a non-isolated bypass (e.g., pre-sign admission)
		// arrives while a batch transaction is already open, preventing TRANSACTION_BUSY.
		if (this.#batchTxActive) {
			this.checkpointMemberInstallBatch();
		}
		return this.runWriteSync(owners, fn);
	}

	async beginExclusiveWriteTransaction(owners: readonly OpfsRoomOwner[]): Promise<OpfsExclusiveWriteTx> {
		if (this.closed) throw new OpfsSqliteError("STORE_CLOSED", "OPFS room session is closed");
		const hasActiveReadHold = (): boolean => owners.some((o) => this.#readHolds[o] > 0);
		const previous = this.#externalTxTail;
		let releaseGate!: () => void;
		this.#externalTxTail = new Promise<void>((resolve) => {
			releaseGate = resolve;
		});
		await previous;
		try {
			if (this.closed) throw new OpfsSqliteError("STORE_CLOSED", "OPFS room session is closed");
			while (hasActiveReadHold()) {
				await this.waitForReadHoldsClear(owners);
				if (this.closed) throw new OpfsSqliteError("STORE_CLOSED", "OPFS room session is closed");
			}
			// Synchronous re-check passed with zero intervening awaits before arming #externalTxActive.
			if (this.#batchTxActive) {
				this.checkpointMemberInstallBatch();
			}
			this.#externalTxActive = true;
			this.db.exec("BEGIN IMMEDIATE");
			this.#inTransaction = true;
		} catch (error) {
			this.#externalTxActive = false;
			this.#inTransaction = false;
			releaseGate();
			throw error;
		}
		let finished = false;
		const finish = (shouldCommit: boolean): void => {
			if (finished) return;
			finished = true;
			try {
				if (this.#inTransaction) {
					if (shouldCommit) {
						this.db.exec("COMMIT");
						this.#inTransaction = false;
						this.bumpOwners(owners);
						const callbacks = this.#pendingCommitCallbacks.splice(0, this.#pendingCommitCallbacks.length);
						for (const cb of callbacks) cb();
					} else {
						this.#inTransaction = false;
						this.#pendingCommitCallbacks.length = 0;
						try {
							this.db.exec("ROLLBACK");
						} catch {
							// Preserve caller rollback path.
						}
					}
				}
			} catch (error) {
				if (this.#inTransaction) {
					this.#inTransaction = false;
					this.#pendingCommitCallbacks.length = 0;
					try {
						this.db.exec("ROLLBACK");
					} catch {
						// Preserve primary commit error.
					}
				}
				throw error;
			} finally {
				this.#externalTxActive = false;
				releaseGate();
			}
		};
		return Object.freeze({
			db: this.db,
			commit: () => finish(true),
			rollback: () => finish(false),
		});
	}

	async runExclusiveWriteTransaction<T>(
		owners: readonly OpfsRoomOwner[],
		fn: (db: SqliteSyncDb) => Promise<T>
	): Promise<T> {
		const tx = await this.beginExclusiveWriteTransaction(owners);
		try {
			const result = await fn(tx.db);
			tx.commit();
			return result;
		} catch (error) {
			tx.rollback();
			throw error;
		}
	}

	onWriteCommit(callback: () => void): void {
		if (this.#inTransaction) {
			this.#pendingCommitCallbacks.push(callback);
		} else {
			callback();
		}
	}

	runWriteSync<T>(owners: readonly OpfsRoomOwner[], fn: (db: SqliteSyncDb) => T): T {
		if (this.closed) throw new OpfsSqliteError("STORE_CLOSED", "OPFS room session is closed");
		if (this.#inTransaction) {
			if (this.#writeDepth === 0) {
				throw new OpfsSqliteError("TRANSACTION_BUSY", "OPFS room session external write transaction is active");
			}
			this.#writeDepth++;
			try {
				const result = fn(this.db);
				this.bumpOwners(owners);
				return result;
			} finally {
				this.#writeDepth--;
			}
		}
		this.db.exec("BEGIN IMMEDIATE");
		this.#inTransaction = true;
		this.#writeDepth++;
		try {
			const result = fn(this.db);
			this.db.exec("COMMIT");
			this.#inTransaction = false;
			this.bumpOwners(owners);
			const callbacks = this.#pendingCommitCallbacks.splice(0, this.#pendingCommitCallbacks.length);
			for (const cb of callbacks) cb();
			return result;
		} catch (error) {
			this.#inTransaction = false;
			this.#pendingCommitCallbacks.length = 0;
			try {
				this.db.exec("ROLLBACK");
			} catch {
				// Preserve primary error.
			}
			throw error;
		} finally {
			this.#writeDepth--;
		}
	}

	beginExternalTransaction(): void {
		if (this.closed) throw new OpfsSqliteError("STORE_CLOSED", "OPFS room session is closed");
		if (this.#inTransaction) return;
		this.db.exec("BEGIN IMMEDIATE");
		this.#inTransaction = true;
	}

	commitExternalTransaction(owners: readonly OpfsRoomOwner[] = OPFS_ROOM_OWNERS): void {
		if (this.closed) throw new OpfsSqliteError("STORE_CLOSED", "OPFS room session is closed");
		if (!this.#inTransaction) return;
		this.db.exec("COMMIT");
		this.#inTransaction = false;
		this.bumpOwners(owners);
	}

	rollbackExternalTransaction(): void {
		if (!this.#inTransaction) return;
		this.#inTransaction = false;
		try {
			this.db.exec("ROLLBACK");
		} catch {
			// Best-effort rollback.
		}
	}

	readIncarnation(): string {
		const row = this.db.prepare("SELECT value FROM signing_meta WHERE key = 'incarnation'").get();
		if (!(row?.value instanceof Uint8Array)) {
			throw new OpfsSqliteError("STORAGE_CORRUPT", "signing_meta incarnation missing");
		}
		const decoded = decodeCanonical(row.value) as Readonly<Record<string, unknown>>;
		if (typeof decoded.value !== "string" || decoded.value.length === 0) {
			throw new OpfsSqliteError("STORAGE_CORRUPT", "signing_meta incarnation invalid");
		}
		return decoded.value;
	}
}

const activeRoomSessions = new Map<string, OpfsRoomDatabaseSession>();
const openingRoomSessions = new Map<string, Promise<OpfsRoomDatabaseSession>>();

export async function acquireOpfsRoomSession(rawName: string): Promise<OpfsRoomDatabaseSession> {
	const databaseName = normalizeOpfsRoomDatabaseName(rawName);
	const existing = activeRoomSessions.get(databaseName);
	if (existing !== undefined && !existing.closed) {
		existing.addRef();
		return existing;
	}
	let pending = openingRoomSessions.get(databaseName);
	if (pending === undefined) {
		pending = (async () => {
			try {
				const db = await openOpfsSqliteDatabase(databaseName);
				try {
					initializeOpfsRoomDatabaseSchema(db);
				} catch (error) {
					db.close();
					throw error;
				}
				const session = new OpfsRoomDatabaseSession(databaseName, db);
				activeRoomSessions.set(databaseName, session);
				return session;
			} finally {
				if (openingRoomSessions.get(databaseName) === pending) {
					openingRoomSessions.delete(databaseName);
				}
			}
		})();
		openingRoomSessions.set(databaseName, pending);
	}
	const session = await pending;
	if (session.closed) {
		return acquireOpfsRoomSession(databaseName);
	}
	session.addRef();
	return session;
}

/**
 * Prepares (creates or verifies) an OPFS SQLite room database, then releases its temporary ref
 * unless other room facets already hold it open.
 */
export async function prepareOpfsBrowserRoomDatabase(
	input: Readonly<{ databaseName: string }>
): Promise<Readonly<{ databaseName: string; version: number; backend: "opfs-sqlite-strict" }>> {
	const databaseName = normalizeOpfsRoomDatabaseName(input.databaseName);
	const session = await acquireOpfsRoomSession(databaseName);
	try {
		return Object.freeze({
			databaseName,
			version: OPFS_ROOM_DATABASE_VERSION,
			backend: "opfs-sqlite-strict" as const,
		});
	} finally {
		session.releaseRef();
	}
}

// ============================================================================
// Single-Commit Strict Coordinator Registry (Slice 14b parity with storage-node)
// ============================================================================

export const ROOM_SINGLE_COMMIT_COORDINATOR_SYMBOL = Symbol.for(
	"ts-drp.storage-node.roomSingleCommitCoordinator.v1"
);

export interface OpfsRoomMaintenanceSnapshot {
	readonly aheGenerationCount: number;
	readonly aheRetirementControlBytes: Uint8Array | null;
	readonly snapshotOwner: Readonly<{
		readonly maxRecoveryScopes: number;
		readonly maxRecoveryContentBytes: number;
		readonly recoveryScopes: number;
		readonly recoveryContentBytes: number;
		readonly legacyUnclassifiedScopes: number;
		readonly legacyUnclassifiedContentBytes: number;
		readonly classificationIntent: string | null;
	}> | null;
	readonly journalScopeCount: number;
	readonly journalRetirementControlBytes: Uint8Array | null;
	readonly pendingOutboxCount: number;
}

export interface OpfsIssuanceCoordinatorParticipant {
	readonly session: OpfsRoomDatabaseSession;
	readonly originalTransactIssue: unknown;
	readonly originalCompareAndMarkOutboxPublished: unknown;
	isClosed(): boolean;
	commitInTx(
		db: SqliteSyncDb,
		input: Readonly<{
			readonly scope: Readonly<{ readonly author: string; readonly objectId: string }>;
			readonly commits: readonly unknown[];
			readonly publishState?: "pending" | "published";
			readonly expectedIssuanceImageDigest?: string;
			readonly expectedIssuanceControlBytes?: Uint8Array | null;
			readonly settlementReplacementReserve?: Readonly<{ readonly maxDependencies: number }>;
		}>
	): Readonly<{ readonly commits: readonly unknown[]; readonly flushedPublishedMarks: number }>;
	bufferOutboxPublishedMark(input: unknown, quiescentOrDelay?: boolean | number): void;
	flushPendingPublishedMarks(): Promise<void>;
	hasPendingPublishedMarks(): boolean;
	pauseIdlePublishedFlush(): () => void;
}

export interface OpfsJournalCoordinatorParticipant {
	readonly session: OpfsRoomDatabaseSession;
	readonly originalAppendAccepted: unknown;
	readonly originalAppendAcceptedLocalBatch: unknown;
	isClosed(): boolean;
	appendInTx(
		db: SqliteSyncDb,
		input: Readonly<{
			readonly scope: Readonly<{ readonly objectId: string; readonly epoch: number; readonly anchorDigest: string }>;
			readonly rows: readonly Readonly<{
				readonly author: string;
				readonly authorSequence: number;
				readonly vertexDigest: string;
			}>[];
			readonly expectedNativeImage?: Readonly<{
				readonly imageDigest: string;
				readonly controlBytes: Uint8Array | null;
			}>;
			readonly includeNativeImage?: boolean;
		}>
	): Readonly<{
		readonly journalRows: readonly Readonly<{ readonly journalSequence: number; readonly vertexDigest: string }>[];
		readonly journalNativeImage?: Readonly<{
			readonly imageDigest: string;
			readonly controlBytes: Uint8Array | null;
		}>;
	}>;
}

const opfsIssuanceParticipants = new WeakMap<object, OpfsIssuanceCoordinatorParticipant>();
const opfsJournalParticipants = new WeakMap<object, OpfsJournalCoordinatorParticipant>();

function computeRoomCurrencyDigestInTx(db: SqliteSyncDb, objectId: string): string {
	const parts: Uint8Array[] = [];
	const pushField = (tag: string, value: unknown): void => {
		parts.push(encodeCanonical([tag, value ?? null]));
	};
	const aheHead = db.prepare("SELECT head_record FROM ahe_objects WHERE object_id = ?").get(objectId);
	pushField("ahe_head", aheHead?.head_record ?? null);
	for (const row of db
		.prepare("SELECT generation_id, record FROM ahe_generations WHERE object_id = ? ORDER BY generation_id")
		.all(objectId)) {
		pushField("ahe_gen", [row.generation_id, row.record]);
	}
	for (const row of db
		.prepare("SELECT generation_id, digest FROM ahe_promotions WHERE object_id = ? ORDER BY generation_id, digest")
		.all(objectId)) {
		pushField("ahe_promo", [row.generation_id, row.digest]);
	}
	for (const row of db
		.prepare(
			"SELECT b.digest, b.bytes FROM ahe_blobs b WHERE b.digest IN (SELECT digest FROM ahe_promotions WHERE object_id = ?) ORDER BY b.digest"
		)
		.all(objectId)) {
		pushField("ahe_blob", [row.digest, row.bytes]);
	}
	const aheCtrl = db.prepare("SELECT record FROM ahe_retirement_controls WHERE object_id = ?").get(objectId);
	pushField("ahe_ctrl", aheCtrl?.record ?? null);
	const snapOwner = db
		.prepare(
			"SELECT max_recovery_scopes, max_recovery_content_bytes, recovery_scopes, recovery_content_bytes, legacy_unclassified_scopes, legacy_unclassified_content_bytes, classification_intent FROM snapshot_owner_v2 WHERE id = 1"
		)
		.get();
	pushField("snap_owner", snapOwner ?? null);
	for (const row of db
		.prepare(
			"SELECT epoch, anchor, manifest_digest, exact_manifest_bytes, total_bytes, chunk_count, expires_at, state, retention, incarnation, descriptors, received_certificate_bytes FROM snapshot_scopes_v2 WHERE object_id = ? ORDER BY epoch, anchor, manifest_digest"
		)
		.all(objectId)) {
		pushField("snap_scope", [
			row.epoch,
			row.anchor,
			row.manifest_digest,
			row.exact_manifest_bytes,
			row.total_bytes,
			row.chunk_count,
			row.expires_at,
			row.state,
			row.retention,
			row.incarnation,
			row.descriptors,
			row.received_certificate_bytes,
		]);
	}
	for (const row of db
		.prepare(
			"SELECT epoch, anchor, manifest_digest, chunk_index, chunk_digest, byte_length, exact_bytes FROM snapshot_chunks_v2 WHERE object_id = ? ORDER BY epoch, anchor, manifest_digest, chunk_index"
		)
		.all(objectId)) {
		pushField("snap_chunk", [
			row.epoch,
			row.anchor,
			row.manifest_digest,
			row.chunk_index,
			row.chunk_digest,
			row.byte_length,
			row.exact_bytes,
		]);
	}
	const snapCtrl = db.prepare("SELECT record FROM snapshot_retirement_controls WHERE object_id = ?").get(objectId);
	pushField("snap_ctrl", snapCtrl?.record ?? null);
	for (const row of db
		.prepare("SELECT family, epoch, row_key, value FROM signing_rows WHERE object_id = ? ORDER BY family, epoch, row_key")
		.all(objectId)) {
		pushField("sig_row", [row.family, row.epoch, row.row_key, row.value]);
	}
	for (const row of db.prepare("SELECT key, value FROM signing_meta ORDER BY key").all()) {
		pushField("sig_meta", [row.key, row.value]);
	}
	let totalBytes = 0;
	for (const p of parts) totalBytes += p.byteLength;
	const combined = new Uint8Array(totalBytes);
	let offset = 0;
	for (const p of parts) {
		combined.set(p, offset);
		offset += p.byteLength;
	}
	return sha256Hex("ts-drp-opfs-room-currency-v1", combined);
}

export function readOpfsMaintenanceSnapshotInTx(db: SqliteSyncDb, objectId: string): OpfsRoomMaintenanceSnapshot {
	const genRow = db.prepare("SELECT count(*) AS n FROM ahe_generations WHERE object_id = ?").get(objectId);
	const aheControlRow = db.prepare("SELECT record FROM ahe_retirement_controls WHERE object_id = ?").get(objectId);
	const snapRow = db
		.prepare(
			"SELECT max_recovery_scopes, max_recovery_content_bytes, recovery_scopes, recovery_content_bytes, legacy_unclassified_scopes, legacy_unclassified_content_bytes, classification_intent FROM snapshot_owner_v2 WHERE id = 1"
		)
		.get();
	const journalScopesRow = db.prepare("SELECT count(*) AS n FROM journal_scopes WHERE object_id = ?").get(objectId);
	const journalControlRow = db
		.prepare("SELECT record FROM journal_retirement_controls WHERE object_id = ?")
		.get(objectId);
	const outboxPendingRow = db
		.prepare("SELECT count(*) AS n FROM issuance_outbox WHERE object_id = ? AND publish_state = 'pending'")
		.get(objectId);

	return Object.freeze({
		aheGenerationCount: typeof genRow?.n === "number" ? genRow.n : 0,
		aheRetirementControlBytes:
			aheControlRow?.record instanceof Uint8Array ? new Uint8Array(aheControlRow.record) : null,
		snapshotOwner:
			snapRow !== undefined &&
			typeof snapRow.max_recovery_scopes === "number" &&
			typeof snapRow.max_recovery_content_bytes === "number" &&
			typeof snapRow.recovery_scopes === "number" &&
			typeof snapRow.recovery_content_bytes === "number" &&
			typeof snapRow.legacy_unclassified_scopes === "number" &&
			typeof snapRow.legacy_unclassified_content_bytes === "number"
				? Object.freeze({
						maxRecoveryScopes: snapRow.max_recovery_scopes,
						maxRecoveryContentBytes: snapRow.max_recovery_content_bytes,
						recoveryScopes: snapRow.recovery_scopes,
						recoveryContentBytes: snapRow.recovery_content_bytes,
						legacyUnclassifiedScopes: snapRow.legacy_unclassified_scopes,
						legacyUnclassifiedContentBytes: snapRow.legacy_unclassified_content_bytes,
						classificationIntent:
							typeof snapRow.classification_intent === "string" ? snapRow.classification_intent : null,
					})
				: null,
		journalScopeCount: typeof journalScopesRow?.n === "number" ? journalScopesRow.n : 0,
		journalRetirementControlBytes:
			journalControlRow?.record instanceof Uint8Array ? new Uint8Array(journalControlRow.record) : null,
		pendingOutboxCount: typeof outboxPendingRow?.n === "number" ? outboxPendingRow.n : 0,
	});
}

let coordinatorInstalled = false;

function ensureOpfsCoordinatorRegistryInstalled(): void {
	if (coordinatorInstalled) return;
	coordinatorInstalled = true;

	type GlobalCoordinatorRegistry = Readonly<{
		resolveCoordinator?(issuanceStore: unknown, liveJournalStore: unknown): unknown;
		flushStorePublishedMarks?(issuanceStore: unknown): Promise<void>;
		readMaintenanceSnapshot?(liveJournalStore: unknown, objectId: string): Promise<OpfsRoomMaintenanceSnapshot | undefined>;
		armMemberInstallBatch?(
			liveJournalStore: unknown,
			allowedOwners?: readonly OpfsRoomOwner[],
			objectId?: string
		): number | null;
		commitMemberInstallBatch?(liveJournalStore: unknown, token?: number): boolean;
		checkpointMemberInstallBatch?(liveJournalStore: unknown, token?: number): boolean;
		checkpointMemberInstallBatchForObject?(liveJournalStore: unknown, objectId: string): boolean;
		rollbackMemberInstallBatch?(liveJournalStore: unknown, token?: number): boolean;
	}>;

	const previous = Reflect.get(globalThis, ROOM_SINGLE_COMMIT_COORDINATOR_SYMBOL) as
		| GlobalCoordinatorRegistry
		| undefined;

	const resolveOpfsCoordinator = (issuanceStore: unknown, liveJournalStore: unknown): unknown => {
		if (
			issuanceStore !== null &&
			typeof issuanceStore === "object" &&
			liveJournalStore !== null &&
			typeof liveJournalStore === "object"
		) {
			const issuance = opfsIssuanceParticipants.get(issuanceStore);
			const journal = opfsJournalParticipants.get(liveJournalStore);
			if (
				issuance !== undefined &&
				journal !== undefined &&
				issuance.session === journal.session &&
				!issuance.isClosed() &&
				!journal.isClosed() &&
				Reflect.get(issuanceStore, "transactIssue") === issuance.originalTransactIssue &&
				Reflect.get(issuanceStore, "compareAndMarkOutboxPublished") ===
					issuance.originalCompareAndMarkOutboxPublished &&
				Reflect.get(liveJournalStore, "appendAccepted") === journal.originalAppendAccepted &&
				Reflect.get(liveJournalStore, "appendAcceptedLocalBatch") === journal.originalAppendAcceptedLocalBatch
			) {
				const session = issuance.session;
				return Object.freeze({
					roomFilename: session.databaseName,
					commitSingleAtomic: async (input: {
						readonly issuance: Parameters<OpfsIssuanceCoordinatorParticipant["commitInTx"]>[1];
						readonly journal: Parameters<OpfsJournalCoordinatorParticipant["appendInTx"]>[1];
						readonly expectedCreatorRoomCurrencyDigest?: string;
					}) => {
						if (issuance.isClosed() || journal.isClosed() || session.closed) {
							throw new OpfsSqliteError("STORE_CLOSED", "OPFS room store is closed");
						}
						if (
							input.issuance.scope.objectId !== input.journal.scope.objectId ||
							input.issuance.commits.length === 0 ||
							input.issuance.commits.length !== input.journal.rows.length
						) {
							throw new TypeError("single-commit issuance and journal batches do not correspond");
						}
						return session.runWrite(
							["issuance", "journal"],
							(db) => {
								if (input.expectedCreatorRoomCurrencyDigest !== undefined) {
									const actual = computeRoomCurrencyDigestInTx(db, input.issuance.scope.objectId);
									if (actual !== input.expectedCreatorRoomCurrencyDigest) {
										throw new Error("CREATOR_ROOM_CURRENCY_STALE");
									}
								}
								const issued = issuance.commitInTx(db, input.issuance);
								const appended = journal.appendInTx(db, input.journal);
								return Object.freeze({
									commits: issued.commits,
									journalRows: appended.journalRows,
									...(appended.journalNativeImage === undefined
										? {}
										: { journalNativeImage: appended.journalNativeImage }),
									flushedPublishedMarks: issued.flushedPublishedMarks,
								});
							},
							{ isolateFromMemberInstallBatch: true }
						);
					},
					captureCreatorRoomCurrencyDigest: async (objectId: string): Promise<string> => {
						if (session.closed) throw new OpfsSqliteError("STORE_CLOSED", "OPFS room session is closed");
						return session.runReadSync((db) => computeRoomCurrencyDigestInTx(db, objectId));
					},
					synchronousPiggybackOutboxMarks: true as const,
					bufferOutboxPublishedMark: (mark: unknown, quiescentOrDelay?: boolean | number): void =>
						issuance.bufferOutboxPublishedMark(mark, quiescentOrDelay),
					flushPendingPublishedMarks: () => issuance.flushPendingPublishedMarks(),
					hasPendingPublishedMarks: (): boolean => issuance.hasPendingPublishedMarks(),
					pauseIdlePublishedFlush: (): (() => void) => issuance.pauseIdlePublishedFlush(),
				});
			}
		}
		return previous?.resolveCoordinator?.(issuanceStore, liveJournalStore);
	};

	const flushStorePublishedMarks = async (issuanceStore: unknown): Promise<void> => {
		if (issuanceStore !== null && typeof issuanceStore === "object") {
			const issuance = opfsIssuanceParticipants.get(issuanceStore);
			if (issuance !== undefined) {
				await issuance.flushPendingPublishedMarks();
				return;
			}
		}
		await previous?.flushStorePublishedMarks?.(issuanceStore);
	};

	const readMaintenanceSnapshot = async (
		liveJournalStore: unknown,
		objectId: string
	): Promise<OpfsRoomMaintenanceSnapshot | undefined> => {
		if (liveJournalStore !== null && typeof liveJournalStore === "object") {
			const journal = opfsJournalParticipants.get(liveJournalStore);
			if (journal !== undefined && !journal.isClosed() && !journal.session.closed) {
				return journal.session.runReadSync((db) => readOpfsMaintenanceSnapshotInTx(db, objectId));
			}
		}
		return previous?.readMaintenanceSnapshot?.(liveJournalStore, objectId);
	};

	const armMemberInstallBatch = (
		liveJournalStore: unknown,
		allowedOwners?: readonly OpfsRoomOwner[],
		objectId?: string
	): number | null => {
		if (liveJournalStore !== null && typeof liveJournalStore === "object") {
			const journal = opfsJournalParticipants.get(liveJournalStore);
			if (journal !== undefined && !journal.isClosed() && !journal.session.closed) {
				return journal.session.armMemberInstallBatch(allowedOwners, objectId);
			}
		}
		return previous?.armMemberInstallBatch?.(liveJournalStore, allowedOwners, objectId) ?? null;
	};

	const commitMemberInstallBatch = (liveJournalStore: unknown, token?: number): boolean => {
		if (liveJournalStore !== null && typeof liveJournalStore === "object") {
			const journal = opfsJournalParticipants.get(liveJournalStore);
			if (journal !== undefined && !journal.isClosed() && !journal.session.closed) {
				return journal.session.commitMemberInstallBatch(true, token);
			}
		}
		return previous?.commitMemberInstallBatch?.(liveJournalStore, token) ?? false;
	};

	const checkpointMemberInstallBatch = (liveJournalStore: unknown, token?: number): boolean => {
		if (liveJournalStore !== null && typeof liveJournalStore === "object") {
			const journal = opfsJournalParticipants.get(liveJournalStore);
			if (journal !== undefined && !journal.isClosed() && !journal.session.closed) {
				return journal.session.checkpointMemberInstallBatch(token);
			}
		}
		return previous?.checkpointMemberInstallBatch?.(liveJournalStore, token) ?? false;
	};

	const checkpointMemberInstallBatchForObject = (liveJournalStore: unknown, objectId: string): boolean => {
		if (liveJournalStore !== null && typeof liveJournalStore === "object") {
			const journal = opfsJournalParticipants.get(liveJournalStore);
			if (journal !== undefined && !journal.isClosed() && !journal.session.closed) {
				return journal.session.checkpointMemberInstallBatchForObject(objectId);
			}
		}
		return previous?.checkpointMemberInstallBatchForObject?.(liveJournalStore, objectId) ?? false;
	};

	const rollbackMemberInstallBatch = (liveJournalStore: unknown, token?: number): boolean => {
		if (liveJournalStore !== null && typeof liveJournalStore === "object") {
			const journal = opfsJournalParticipants.get(liveJournalStore);
			if (journal !== undefined && !journal.isClosed() && !journal.session.closed) {
				return journal.session.rollbackMemberInstallBatch(token);
			}
		}
		return previous?.rollbackMemberInstallBatch?.(liveJournalStore, token) ?? false;
	};

	const chainedRegistry = Object.freeze({
		...(previous ?? {}),
		resolveCoordinator: resolveOpfsCoordinator,
		flushStorePublishedMarks,
		readMaintenanceSnapshot,
		armMemberInstallBatch,
		commitMemberInstallBatch,
		checkpointMemberInstallBatch,
		checkpointMemberInstallBatchForObject,
		rollbackMemberInstallBatch,
	});

	Object.defineProperty(globalThis, ROOM_SINGLE_COMMIT_COORDINATOR_SYMBOL, {
		configurable: true,
		enumerable: false,
		value: chainedRegistry,
		writable: true,
	});
}

export function registerOpfsIssuanceCoordinatorParticipant(
	store: object,
	participant: OpfsIssuanceCoordinatorParticipant
): void {
	ensureOpfsCoordinatorRegistryInstalled();
	opfsIssuanceParticipants.set(store, participant);
}

export function registerOpfsJournalCoordinatorParticipant(
	store: object,
	participant: OpfsJournalCoordinatorParticipant
): void {
	ensureOpfsCoordinatorRegistryInstalled();
	opfsJournalParticipants.set(store, participant);
}
