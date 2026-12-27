import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import type { NativeReadReservation } from "@ts-drp/storage";
import { snapshotQuarantineContract } from "@ts-drp/storage/snapshot-transfer";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { nativeTransactionOpen } from "./native-read-reservation.js";
import { holdNativeWriter, nativeWriterBusyError, nativeWriterHeld, nativeWriterWaits } from "./native-writer-gate.js";
import { sqliteFilename } from "./sqlite-filename.js";
import { cachedStatement } from "./sqlite-statement-cache.js";
import { enterWalMode } from "./sqlite-wal.js";

/**
 * Node SQLite Single-DB Room Database (Track 3c / Slice 14a+14b).
 *
 * Hosts all five retention owners (AHE, snapshot, journal, issuance, signing) in disjoint
 * table namespaces inside ONE WAL + synchronous=FULL SQLite database file, plus `room_layout`.
 * The host floor (`room-head`) stays its own separate database (G6/G24).
 *
 * Per-owner native read reservations use SQLite DELETE-mode native lock files
 * (`<room>.<owner>.rsv.lock`, zero `.sqlite` files added, zero fsyncs) so an owner's read
 * reservation natively excludes foreign writers to that owner across processes (G12) without
 * blocking sibling owners in the same room database from committing writes.
 *
 * Step B (`applyRetention`) acquires all owner native locks in canonical order and executes
 * one `BEGIN IMMEDIATE` + `synchronous=FULL` SQLite transaction over all five owners
 * atomically (G12/G14/G15/G16).
 */

export const NODE_ROOM_DATABASE_VERSION = 1;
export const ROOM_AHE_SUFFIX = "--ahe";

export type NodeRoomNamespace = "ahe" | "issuance" | "journal" | "signing" | "snapshot";
export type NodeRoomLockOwner = "ahe" | "issuance" | "journal" | "signing";
export const NODE_ROOM_LOCK_OWNERS: readonly NodeRoomLockOwner[] = Object.freeze([
	"ahe",
	"issuance",
	"journal",
	"signing",
]);

const ROOM_LAYOUT_KEY = "layout";
const ROOM_READY_KEY = "ready";
const ROOM_LAYOUT_LIMITS = Object.freeze({ maxBytes: 65_536, maxItems: 1_024, maxDepth: 8 });
const ROOM_BUSY_TIMEOUT_MS = 1_000;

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

/** Disjoint physical table names inside the single SQLite room database. */
export const NODE_ROOM_TABLES = Object.freeze({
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

/** Legacy standalone table names (used when an owner runs outside room-database mode). */
export const LEGACY_AHE_TABLES = Object.freeze({
	objects: "objects",
	generations: "generations",
	blobs: "blobs",
	promotions: "promotions",
	retirementControls: "retirement_controls",
});

export const LEGACY_JOURNAL_TABLES = Object.freeze({
	scopes: "scopes",
	acceptedEntries: "accepted_entries",
	retirementControls: "retirement_controls",
});

export const LEGACY_ISSUANCE_TABLES = Object.freeze({
	lineages: "lineages",
	issuedRecords: "issued_records",
	outbox: "issuance_outbox",
	settlementPlans: "settlement_plans",
	retirementControls: "retirement_controls",
	retirementPlanBefore: "retirement_plan_before",
	sequenceBlockLineages: "sequence_block_lineages",
	sequenceBlockGaps: "sequence_block_gaps",
});

export type AheTableNames = Readonly<{
	objects: string;
	generations: string;
	blobs: string;
	promotions: string;
	retirementControls: string;
}>;

export type JournalTableNames = Readonly<{
	scopes: string;
	acceptedEntries: string;
	retirementControls: string;
}>;

export type IssuanceTableNames = Readonly<{
	lineages: string;
	issuedRecords: string;
	outbox: string;
	settlementPlans: string;
	retirementControls: string;
	retirementPlanBefore: string;
	sequenceBlockLineages: string;
	sequenceBlockGaps: string;
}>;

// ============================================================================
// Single-DB Schema DDL (exact table/trigger definitions verified on every open)
// ============================================================================

const ROOM_LAYOUT_DDL = "CREATE TABLE room_layout (key TEXT PRIMARY KEY NOT NULL, value BLOB NOT NULL) WITHOUT ROWID";

const AHE_OBJECTS_DDL = "CREATE TABLE ahe_objects (object_id TEXT PRIMARY KEY, head_record BLOB)";
const AHE_GENERATIONS_DDL =
	"CREATE TABLE ahe_generations (object_id TEXT NOT NULL, generation_id TEXT NOT NULL, record BLOB NOT NULL, PRIMARY KEY (object_id, generation_id), FOREIGN KEY (object_id) REFERENCES ahe_objects(object_id))";
const AHE_BLOBS_DDL = "CREATE TABLE ahe_blobs (digest TEXT PRIMARY KEY, bytes BLOB NOT NULL)";
const AHE_PROMOTIONS_DDL =
	"CREATE TABLE ahe_promotions (object_id TEXT NOT NULL, generation_id TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY (object_id, generation_id, digest), FOREIGN KEY (object_id, generation_id) REFERENCES ahe_generations(object_id, generation_id), FOREIGN KEY (digest) REFERENCES ahe_blobs(digest))";
const AHE_CONTROLS_DDL =
	"CREATE TABLE ahe_retirement_controls (object_id TEXT PRIMARY KEY, record BLOB NOT NULL) WITHOUT ROWID";

const SNAPSHOT_SCOPES_DDL =
	"CREATE TABLE snapshot_scopes_v2(object_id TEXT NOT NULL,epoch INTEGER NOT NULL,anchor TEXT NOT NULL,manifest_digest TEXT NOT NULL,exact_manifest_bytes BLOB NOT NULL,total_bytes INTEGER NOT NULL,chunk_count INTEGER NOT NULL,expires_at INTEGER NOT NULL,state TEXT NOT NULL,retention TEXT NOT NULL,incarnation TEXT NOT NULL,descriptors TEXT,received_certificate_bytes BLOB,PRIMARY KEY(object_id,epoch,anchor,manifest_digest)) WITHOUT ROWID";
const SNAPSHOT_CHUNKS_DDL =
	"CREATE TABLE snapshot_chunks_v2(object_id TEXT NOT NULL,epoch INTEGER NOT NULL,anchor TEXT NOT NULL,manifest_digest TEXT NOT NULL,chunk_index INTEGER NOT NULL,chunk_digest TEXT NOT NULL,byte_length INTEGER NOT NULL,exact_bytes BLOB NOT NULL,PRIMARY KEY(object_id,epoch,anchor,manifest_digest,chunk_index),FOREIGN KEY(object_id,epoch,anchor,manifest_digest) REFERENCES snapshot_scopes_v2(object_id,epoch,anchor,manifest_digest) ON DELETE CASCADE) WITHOUT ROWID";
const SNAPSHOT_OWNER_DDL =
	"CREATE TABLE snapshot_owner_v2(id INTEGER NOT NULL PRIMARY KEY,max_recovery_scopes INTEGER NOT NULL,max_recovery_content_bytes INTEGER NOT NULL,recovery_scopes INTEGER NOT NULL,recovery_content_bytes INTEGER NOT NULL,legacy_unclassified_scopes INTEGER NOT NULL,legacy_unclassified_content_bytes INTEGER NOT NULL,classification_intent TEXT) WITHOUT ROWID";
const SNAPSHOT_CONTROLS_DDL =
	"CREATE TABLE snapshot_retirement_controls(object_id TEXT NOT NULL PRIMARY KEY,record BLOB NOT NULL) WITHOUT ROWID";
const SNAPSHOT_DEPENDENCY_SLOTS_DDL =
	"CREATE TABLE snapshot_dependency_slots(slot INTEGER NOT NULL PRIMARY KEY CHECK(slot>=0),object_id TEXT,epoch INTEGER,anchor TEXT,manifest_digest TEXT,incarnation TEXT NOT NULL,CHECK((object_id IS NULL AND epoch IS NULL AND anchor IS NULL AND manifest_digest IS NULL) OR (object_id IS NOT NULL AND epoch IS NOT NULL AND anchor IS NOT NULL AND manifest_digest IS NOT NULL)),UNIQUE(object_id,epoch,anchor,manifest_digest),FOREIGN KEY(object_id,epoch,anchor,manifest_digest) REFERENCES snapshot_scopes_v2(object_id,epoch,anchor,manifest_digest) ON DELETE SET NULL) WITHOUT ROWID";

const JOURNAL_SCOPES_DDL =
	"CREATE TABLE journal_scopes (object_id TEXT NOT NULL, epoch INTEGER NOT NULL, anchor_digest TEXT NOT NULL, next_journal_sequence INTEGER NOT NULL, exact_anchor_preimage BLOB NOT NULL, detached_anchor_signature BLOB NOT NULL, parameters_digest TEXT NOT NULL, exact_parameters_carrier BLOB NOT NULL, closed_membership_bytes BLOB, PRIMARY KEY (object_id, epoch, anchor_digest)) WITHOUT ROWID";
const JOURNAL_ENTRIES_DDL =
	"CREATE TABLE journal_accepted_entries (object_id TEXT NOT NULL, epoch INTEGER NOT NULL, anchor_digest TEXT NOT NULL, journal_sequence INTEGER NOT NULL, source_kind TEXT NOT NULL, vertex_digest TEXT NOT NULL, received_preimage BLOB, received_signature BLOB, local_author TEXT, local_author_sequence INTEGER, PRIMARY KEY (object_id, epoch, anchor_digest, journal_sequence), UNIQUE (object_id, epoch, anchor_digest, vertex_digest), UNIQUE (object_id, epoch, anchor_digest, local_author, local_author_sequence), CHECK (source_kind IN ('received', 'local-issued')), CHECK ((source_kind = 'received' AND received_preimage IS NOT NULL AND received_signature IS NOT NULL AND local_author IS NULL AND local_author_sequence IS NULL) OR (source_kind = 'local-issued' AND received_preimage IS NULL AND received_signature IS NULL AND local_author IS NOT NULL AND local_author_sequence IS NOT NULL))) WITHOUT ROWID";
const JOURNAL_CONTROLS_DDL =
	"CREATE TABLE journal_retirement_controls (object_id TEXT PRIMARY KEY, record BLOB NOT NULL, plan_record BLOB) WITHOUT ROWID";

const ISSUANCE_LINEAGES_DDL =
	"CREATE TABLE issuance_lineages (object_id TEXT NOT NULL, author TEXT NOT NULL, next INTEGER NOT NULL CHECK(next BETWEEN 0 AND 9007199254740991), exhausted INTEGER NOT NULL CHECK(exhausted IN (0,1)), pruned_through_author_sequence INTEGER CHECK(pruned_through_author_sequence IS NULL OR pruned_through_author_sequence BETWEEN 0 AND 9007199254740991), pending_unsigned BLOB CHECK(pending_unsigned IS NULL OR (typeof(pending_unsigned) = 'blob' AND length(pending_unsigned) > 0)), PRIMARY KEY (object_id,author)) WITHOUT ROWID";
const ISSUANCE_RECORDS_DDL =
	"CREATE TABLE issuance_issued_records (object_id TEXT NOT NULL, author TEXT NOT NULL, author_sequence INTEGER NOT NULL CHECK(author_sequence BETWEEN 0 AND 9007199254740991), canonical_preimage BLOB NOT NULL CHECK(typeof(canonical_preimage) = 'blob' AND length(canonical_preimage) > 0), digest BLOB NOT NULL CHECK(typeof(digest) = 'blob' AND length(digest) > 0), signature BLOB NOT NULL CHECK(typeof(signature) = 'blob' AND length(signature) > 0), PRIMARY KEY (object_id,author,author_sequence)) WITHOUT ROWID";
const ISSUANCE_OUTBOX_DDL =
	"CREATE TABLE issuance_outbox (object_id TEXT NOT NULL, author TEXT NOT NULL, author_sequence INTEGER NOT NULL CHECK(author_sequence BETWEEN 0 AND 9007199254740991), digest BLOB NOT NULL CHECK(typeof(digest) = 'blob' AND length(digest) > 0), publish_state TEXT NOT NULL CHECK(publish_state IN ('pending','published')), PRIMARY KEY (object_id,author,author_sequence)) WITHOUT ROWID";
const ISSUANCE_PLANS_DDL =
	"CREATE TABLE issuance_settlement_plans (object_id TEXT NOT NULL, author TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision BETWEEN 0 AND 9007199254740991), fence_sequence INTEGER CHECK(fence_sequence IS NULL OR fence_sequence BETWEEN 0 AND 9007199254740991), entries_json TEXT NOT NULL CHECK(typeof(entries_json) = 'text' AND length(entries_json) > 0), PRIMARY KEY (object_id,author)) WITHOUT ROWID";
const ISSUANCE_CONTROLS_DDL =
	"CREATE TABLE issuance_retirement_controls (object_id TEXT PRIMARY KEY NOT NULL, record BLOB NOT NULL) WITHOUT ROWID";
const ISSUANCE_PLAN_BEFORE_DDL =
	"CREATE TABLE issuance_retirement_plan_before (object_id TEXT PRIMARY KEY NOT NULL, record BLOB NOT NULL) WITHOUT ROWID";
const ISSUANCE_SEQ_LINEAGES_LEGACY_DDL =
	"CREATE TABLE issuance_sequence_block_lineages (object_id TEXT NOT NULL, author TEXT NOT NULL, issued_through INTEGER NOT NULL CHECK(issued_through BETWEEN 0 AND 9007199254740991), reserved_max_row_bytes INTEGER NOT NULL CHECK(reserved_max_row_bytes BETWEEN 256 AND 16384), reserved_capacity_bytes INTEGER NOT NULL CHECK(reserved_capacity_bytes >= 0), PRIMARY KEY (object_id,author)) WITHOUT ROWID";
const ISSUANCE_SEQ_LINEAGES_DDL =
	"CREATE TABLE issuance_sequence_block_lineages (object_id TEXT NOT NULL, author TEXT NOT NULL, issued_through INTEGER NOT NULL CHECK(issued_through BETWEEN 0 AND 9007199254740991), reserved_max_row_bytes INTEGER NOT NULL CHECK(reserved_max_row_bytes BETWEEN 256 AND 16384), reserved_capacity_bytes INTEGER NOT NULL CHECK(reserved_capacity_bytes >= 0), strict_only INTEGER NOT NULL DEFAULT 0 CHECK(strict_only IN (0,1)), PRIMARY KEY (object_id,author)) WITHOUT ROWID";
const ISSUANCE_SEQ_GAPS_DDL =
	"CREATE TABLE issuance_sequence_block_gaps (object_id TEXT NOT NULL, author TEXT NOT NULL, gap_from INTEGER NOT NULL CHECK(gap_from BETWEEN 0 AND 9007199254740991), gap_to INTEGER NOT NULL CHECK(gap_to BETWEEN 1 AND 9007199254740991 AND gap_from < gap_to), gap_sequence INTEGER NOT NULL CHECK(gap_sequence BETWEEN 1 AND 9007199254740991 AND gap_to <= gap_sequence), max_row_bytes INTEGER NOT NULL CHECK(max_row_bytes BETWEEN 256 AND 16384), PRIMARY KEY (object_id,author,gap_from)) WITHOUT ROWID";

const SIGNING_ROWS_DDL =
	"CREATE TABLE signing_rows (family TEXT NOT NULL CHECK(family IN ('signerState','sealEvidence','voteSlots','voteOutbox')), object_id TEXT NOT NULL, epoch INTEGER NOT NULL CHECK(epoch BETWEEN 0 AND 9007199254740991), row_key BLOB NOT NULL, value BLOB NOT NULL, PRIMARY KEY(family,row_key)) WITHOUT ROWID";
const SIGNING_META_DDL = "CREATE TABLE signing_meta (key TEXT PRIMARY KEY NOT NULL, value BLOB NOT NULL) WITHOUT ROWID";

function snapshotRoomTriggers(): readonly Readonly<{ name: string; sql: string }>[] {
	const result: Readonly<{ name: string; sql: string }>[] = [];
	for (const table of ["snapshot_scopes_v2", "snapshot_chunks_v2", "snapshot_owner_v2"]) {
		for (const event of ["INSERT", "UPDATE", "DELETE"]) {
			const sources = event === "UPDATE" ? ["OLD", "NEW"] : [event === "DELETE" ? "OLD" : "NEW"];
			const checks = sources
				.map((row) => {
					if (table === "snapshot_owner_v2") return "SELECT snapshot_writer_v4('owner','','','','','');";
					const incarnation =
						table === "snapshot_scopes_v2"
							? `${row}.incarnation`
							: `coalesce((SELECT incarnation FROM snapshot_scopes_v2 WHERE object_id=${row}.object_id AND epoch=${row}.epoch AND anchor=${row}.anchor AND manifest_digest=${row}.manifest_digest),'')`;
					return `SELECT snapshot_writer_v4('${event}',${row}.object_id,${row}.epoch,${row}.anchor,${row}.manifest_digest,${incarnation});`;
				})
				.join(" ");
			const name = `snapshot_v4_${table}_${event.toLowerCase()}`;
			result.push(
				Object.freeze({
					name,
					sql: `CREATE TRIGGER ${name} BEFORE ${event} ON ${table} BEGIN ${checks} END`,
				})
			);
		}
	}
	return Object.freeze(result);
}

function journalRoomTriggers(): readonly Readonly<{ name: string; sql: string }>[] {
	const result: Readonly<{ name: string; sql: string }>[] = [];
	for (const table of ["journal_accepted_entries", "journal_scopes"]) {
		for (const operation of ["DELETE", "INSERT", "UPDATE"]) {
			const name = `retirement_${table}_${operation.toLowerCase()}`;
			const refs = operation === "UPDATE" ? ["OLD", "NEW"] : [operation === "DELETE" ? "OLD" : "NEW"];
			const conditions = refs
				.map((ref) => `journal_retirement_allows(${ref}.object_id,${ref}.epoch,${ref}.anchor_digest)=0`)
				.join(" OR ");
			result.push(
				Object.freeze({
					name,
					sql: `CREATE TRIGGER ${name} BEFORE ${operation} ON ${table} WHEN ${conditions} BEGIN SELECT RAISE(ABORT,'retirement-fenced'); END`,
				})
			);
		}
	}
	return Object.freeze(result);
}

function issuanceRoomTriggers(): readonly Readonly<{ name: string; sql: string }>[] {
	const result: Readonly<{ name: string; sql: string }>[] = [];
	for (const table of [
		"issuance_lineages",
		"issuance_issued_records",
		"issuance_outbox",
		"issuance_settlement_plans",
		"issuance_sequence_block_lineages",
		"issuance_sequence_block_gaps",
	]) {
		for (const op of ["INSERT", "UPDATE", "DELETE"]) {
			const name = `room_retirement_${table}_${op.toLowerCase()}`;
			const row = op === "DELETE" ? "OLD" : "NEW";
			const address =
				table === "issuance_issued_records" && op !== "DELETE"
					? ` OR issuance_retirement_record(${row}.object_id,${row}.author,${row}.author_sequence,${row}.canonical_preimage,${row}.digest) != 1`
					: "";
			result.push(
				Object.freeze({
					name,
					sql: `CREATE TRIGGER ${name} BEFORE ${op} ON ${table} WHEN issuance_retirement_connection(${row}.object_id) != 1${address} BEGIN SELECT RAISE(ABORT, 'issuance retirement fence'); END`,
				})
			);
		}
	}
	return Object.freeze(result);
}

const ROOM_TABLE_DEFINITIONS: ReadonlyMap<string, string> = new Map([
	["room_layout", ROOM_LAYOUT_DDL],
	["ahe_objects", AHE_OBJECTS_DDL],
	["ahe_generations", AHE_GENERATIONS_DDL],
	["ahe_blobs", AHE_BLOBS_DDL],
	["ahe_promotions", AHE_PROMOTIONS_DDL],
	["ahe_retirement_controls", AHE_CONTROLS_DDL],
	["snapshot_scopes_v2", SNAPSHOT_SCOPES_DDL],
	["snapshot_chunks_v2", SNAPSHOT_CHUNKS_DDL],
	["snapshot_owner_v2", SNAPSHOT_OWNER_DDL],
	["snapshot_retirement_controls", SNAPSHOT_CONTROLS_DDL],
	["snapshot_dependency_slots", SNAPSHOT_DEPENDENCY_SLOTS_DDL],
	["journal_scopes", JOURNAL_SCOPES_DDL],
	["journal_accepted_entries", JOURNAL_ENTRIES_DDL],
	["journal_retirement_controls", JOURNAL_CONTROLS_DDL],
	["issuance_lineages", ISSUANCE_LINEAGES_DDL],
	["issuance_issued_records", ISSUANCE_RECORDS_DDL],
	["issuance_outbox", ISSUANCE_OUTBOX_DDL],
	["issuance_settlement_plans", ISSUANCE_PLANS_DDL],
	["issuance_retirement_controls", ISSUANCE_CONTROLS_DDL],
	["issuance_retirement_plan_before", ISSUANCE_PLAN_BEFORE_DDL],
	["issuance_sequence_block_lineages", ISSUANCE_SEQ_LINEAGES_DDL],
	["issuance_sequence_block_gaps", ISSUANCE_SEQ_GAPS_DDL],
	["signing_rows", SIGNING_ROWS_DDL],
	["signing_meta", SIGNING_META_DDL],
]);

const ROOM_TRIGGER_DEFINITIONS: ReadonlyMap<string, string> = new Map(
	[...snapshotRoomTriggers(), ...journalRoomTriggers(), ...issuanceRoomTriggers()].map((t) => [t.name, t.sql])
);

const ROOM_EXPECTED_AUTOINDEXES: ReadonlySet<string> = new Set([
	"sqlite_autoindex_ahe_objects_1",
	"sqlite_autoindex_ahe_generations_1",
	"sqlite_autoindex_ahe_blobs_1",
	"sqlite_autoindex_ahe_promotions_1",
	"sqlite_autoindex_snapshot_dependency_slots_1",
	"sqlite_autoindex_journal_accepted_entries_2",
	"sqlite_autoindex_journal_accepted_entries_3",
]);

function compactSql(sql: string): string {
	return sql.replace(/\s+/gu, " ").trim();
}

/**
 * Installs default fail-closed trigger UDFs on a room database connection so any
 * non-owning connection attempting to write another owner's triggered tables fails closed.
 */
export function installDefaultRoomTriggerFunctions(database: DatabaseSync): void {
	database.function("snapshot_writer_v4", (_e, _o, _ep, _a, _m, _i) => {
		throw new Error("SNAPSHOT_TRIGGER_REFUSED");
	});
	database.function("journal_retirement_allows", (_o, _ep, _a) => 0);
	database.function("issuance_retirement_connection", (_o) => 0);
	database.function("issuance_retirement_record", (_o, _a, _s, _p, _d) => 0);
}

/**
 * Verifies exact single-DB room catalog, schema version, WAL + synchronous=FULL durability,
 * and canonical ready `room_layout` record. Fails closed on any mismatch or tampering (G5/G16/G25).
 */
export function verifyNodeRoomDatabaseCatalog(database: DatabaseSync): boolean {
	if (Number(cachedStatement(database, "PRAGMA user_version").get()?.user_version) !== NODE_ROOM_DATABASE_VERSION)
		return false;
	const journalMode = String(cachedStatement(database, "PRAGMA journal_mode").get()?.journal_mode ?? "").toLowerCase();
	if (journalMode !== "wal") return false;
	const synchronous = Number(cachedStatement(database, "PRAGMA synchronous").get()?.synchronous);
	if (synchronous !== 2) return false;

	const expectedTotal = ROOM_TABLE_DEFINITIONS.size + ROOM_TRIGGER_DEFINITIONS.size + ROOM_EXPECTED_AUTOINDEXES.size;
	const rows = cachedStatement(
		database,
		"SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' OR type = 'index' ORDER BY type, name LIMIT ?"
	).all(expectedTotal + 2) as Array<{ type: unknown; name: unknown; sql: unknown }>;
	if (rows.length !== expectedTotal) return false;

	for (const row of rows) {
		if (typeof row.name !== "string" || typeof row.type !== "string") return false;
		if (row.type === "table") {
			const expected = ROOM_TABLE_DEFINITIONS.get(row.name);
			if (expected === undefined || typeof row.sql !== "string") return false;
			const actualSql = compactSql(row.sql);
			if (
				actualSql !== compactSql(expected) &&
				!(row.name === "issuance_sequence_block_lineages" && actualSql === compactSql(ISSUANCE_SEQ_LINEAGES_LEGACY_DDL))
			) {
				return false;
			}
		} else if (row.type === "trigger") {
			const expected = ROOM_TRIGGER_DEFINITIONS.get(row.name);
			if (expected === undefined || typeof row.sql !== "string" || compactSql(row.sql) !== compactSql(expected))
				return false;
		} else if (row.type === "index") {
			if (!ROOM_EXPECTED_AUTOINDEXES.has(row.name) || row.sql !== null) return false;
		} else {
			return false;
		}
	}

	const layoutRows = cachedStatement(
		database,
		"SELECT key, value FROM room_layout ORDER BY key LIMIT 3"
	).all() as Array<{
		key: unknown;
		value: unknown;
	}>;
	if (layoutRows.length !== 2) return false;
	if (layoutRows[0]?.key !== ROOM_LAYOUT_KEY || !sameBytes(layoutRows[0]?.value, roomLayoutBytes())) return false;
	if (layoutRows[1]?.key !== ROOM_READY_KEY || !validRoomReadyRecord(layoutRows[1]?.value)) return false;
	return true;
}

/**
 * Throws if `verifyNodeRoomDatabaseCatalog(database)` fails.
 */
export function assertNodeRoomDatabaseReady(database: DatabaseSync): void {
	if (!verifyNodeRoomDatabaseCatalog(database)) throw new Error("UNSUPPORTED_STORAGE_SCHEMA");
}

/**
 * Creates (when `initialization === "create"` and empty) or verifies an existing single-DB
 * Node SQLite room database. Enforces G25: if any legacy 6-file store exists for this room,
 * refuses immediately with `V3_ROOM_DATABASE_MIGRATION_UNAVAILABLE` and writes nothing.
 */
export function prepareNodeRoomDatabase(
	input: Readonly<{
		filename: string;
		initialization: "create" | "reopen";
		legacyFiles?: readonly string[];
	}>
): void {
	const filename = resolve(input.filename);
	if (input.legacyFiles !== undefined) {
		for (const candidate of input.legacyFiles) {
			if (existsSync(candidate)) throw new Error("V3_ROOM_DATABASE_MIGRATION_UNAVAILABLE");
		}
	}
	const uri = sqliteFilename(filename, input.initialization);
	const database = new DatabaseSync(uri, {
		allowExtension: false,
		enableDoubleQuotedStringLiterals: false,
		enableForeignKeyConstraints: true,
	});
	try {
		database.exec(`PRAGMA busy_timeout=${ROOM_BUSY_TIMEOUT_MS}`);
		database.exec("PRAGMA foreign_keys=ON");
		if (input.initialization === "create") enterWalMode(database, ROOM_BUSY_TIMEOUT_MS);
		database.exec("PRAGMA synchronous=FULL");
		if (String(cachedStatement(database, "PRAGMA journal_mode").get()?.journal_mode ?? "").toLowerCase() !== "wal")
			throw new Error("ROOM_DATABASE_UNSUPPORTED_DURABILITY");
		if (Number(cachedStatement(database, "PRAGMA synchronous").get()?.synchronous) !== 2)
			throw new Error("ROOM_DATABASE_UNSUPPORTED_DURABILITY");

		// A room that is ready needs no write, and its file may be held across another owner's signature. (Every
		// in-process holder of the file holds a ready room.)
		if (input.initialization === "create" && !verifyNodeRoomDatabaseCatalog(database)) {
			database.exec("BEGIN IMMEDIATE");
			try {
				const existingTables = cachedStatement(
					database,
					"SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1"
				).all();
				const userVersion = Number(cachedStatement(database, "PRAGMA user_version").get()?.user_version);
				if (existingTables.length === 0 && userVersion === 0) {
					for (const sql of ROOM_TABLE_DEFINITIONS.values()) database.exec(sql);
					for (const sql of ROOM_TRIGGER_DEFINITIONS.values()) database.exec(sql);
					// Seed room layout, snapshot owner limits, and signing incarnation atomically.
					const defaults = snapshotQuarantineContract.defaultRecoveryLimits;
					database.function("snapshot_writer_v4", (_e, _o, _ep, _a, _m, _i) => 1);
					cachedStatement(
						database,
						"INSERT INTO snapshot_owner_v2(id,max_recovery_scopes,max_recovery_content_bytes,recovery_scopes,recovery_content_bytes,legacy_unclassified_scopes,legacy_unclassified_content_bytes,classification_intent) VALUES(1,?,?,0,0,0,0,NULL)"
					).run(defaults.maxRecoveryScopes, defaults.maxRecoveryContentBytes);
					cachedStatement(database, "INSERT INTO signing_meta(key,value) VALUES('incarnation',?)").run(
						encodeCanonical({ key: "incarnation", value: randomBytes(16).toString("hex") })
					);
					cachedStatement(database, "INSERT INTO room_layout(key,value) VALUES(?,?)").run(
						ROOM_LAYOUT_KEY,
						roomLayoutBytes()
					);
					cachedStatement(database, "INSERT INTO room_layout(key,value) VALUES(?,?)").run(
						ROOM_READY_KEY,
						roomReadyRecordBytes([])
					);
					database.exec(`PRAGMA user_version = ${NODE_ROOM_DATABASE_VERSION}`);
				}
				database.exec("COMMIT");
			} catch (cause) {
				try {
					database.exec("ROLLBACK");
				} catch {
					/* original failure owns outcome */
				}
				throw cause;
			}
		}
		installDefaultRoomTriggerFunctions(database);
		assertNodeRoomDatabaseReady(database);
	} finally {
		database.close();
	}
}

// ============================================================================
// Per-Owner Native SQLite Lock Gate (G12 cross-process exclusion, zero deadlock)
// ============================================================================

const LOCK_TABLE_SQL = "CREATE TABLE room_owner_lock(id INTEGER PRIMARY KEY CHECK(id=1)) STRICT";
// Another process may create it first; SQLite stores the text without IF NOT EXISTS, so the check below stays exact.
const CREATE_LOCK_TABLE_SQL = LOCK_TABLE_SQL.replace("CREATE TABLE", "CREATE TABLE IF NOT EXISTS");

function ownerLockFilename(roomFilename: string, owner: NodeRoomLockOwner): string {
	return `${resolve(roomFilename)}.${owner}.rsv.lock`;
}

function openOwnerLockDatabase(lockFile: string, nonBlocking = false): DatabaseSync {
	const uri = pathToFileURL(lockFile);
	uri.searchParams.set("mode", "rwc");
	const db = new DatabaseSync(uri.href, {
		allowExtension: false,
		enableDoubleQuotedStringLiterals: false,
		enableForeignKeyConstraints: false,
	});
	try {
		db.exec(`PRAGMA busy_timeout=${nonBlocking ? 0 : ROOM_BUSY_TIMEOUT_MS}`);
		const names = cachedStatement(db, "SELECT name FROM sqlite_schema WHERE type='table'").all();
		if (names.length === 0) {
			db.exec(
				`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE; ${CREATE_LOCK_TABLE_SQL}; INSERT OR IGNORE INTO room_owner_lock VALUES(1); COMMIT`
			);
		}
		if (
			String(cachedStatement(db, "PRAGMA journal_mode").get()?.journal_mode ?? "").toLowerCase() !== "delete" ||
			cachedStatement(db, "SELECT sql FROM sqlite_schema WHERE name='room_owner_lock'").get()?.sql !== LOCK_TABLE_SQL
		) {
			throw new Error("ROOM_OWNER_LOCK_POISONED");
		}
		return db;
	} catch (cause) {
		db.close();
		throw cause;
	}
}

const MAX_IDLE_OWNER_LOCK_CONNECTIONS = 32;
const idleOwnerLockConnections = new Map<string, Readonly<{ database: DatabaseSync; dev: number; ino: number }>>();
const activeRoomParticipantCounts = new Map<string, number>();

function hasActiveRoomParticipants(roomFilename: string): boolean {
	return (activeRoomParticipantCounts.get(resolve(roomFilename)) ?? 0) > 0;
}

function retainActiveRoomParticipant(roomFilename: string): void {
	const key = resolve(roomFilename);
	activeRoomParticipantCounts.set(key, (activeRoomParticipantCounts.get(key) ?? 0) + 1);
}

function releaseActiveRoomParticipant(roomFilename: string): void {
	const key = resolve(roomFilename);
	const next = (activeRoomParticipantCounts.get(key) ?? 0) - 1;
	if (next <= 0) activeRoomParticipantCounts.delete(key);
	else activeRoomParticipantCounts.set(key, next);
}

function parkIdleOwnerLockConnection(
	lockFile: string,
	roomFilename: string,
	entry: Readonly<{ database: DatabaseSync; dev: number; ino: number }>
): boolean {
	if (!hasActiveRoomParticipants(roomFilename) || idleOwnerLockConnections.has(lockFile)) {
		return false;
	}
	while (idleOwnerLockConnections.size >= MAX_IDLE_OWNER_LOCK_CONNECTIONS) {
		const oldest = idleOwnerLockConnections.entries().next();
		if (oldest.done) break;
		idleOwnerLockConnections.delete(oldest.value[0]);
		try {
			oldest.value[1].database.close();
		} catch {
			/* ignore eviction close failure */
		}
	}
	idleOwnerLockConnections.set(lockFile, entry);
	return true;
}

function takeIdleOwnerLockDatabase(
	lockFile: string
): Readonly<{ database: DatabaseSync; dev: number; ino: number }> | undefined {
	const idle = idleOwnerLockConnections.get(lockFile);
	if (idle === undefined) return undefined;
	idleOwnerLockConnections.delete(lockFile);
	try {
		const now = statSync(lockFile);
		if (now.dev === idle.dev && now.ino === idle.ino) return idle;
	} catch {
		/* fall through to close */
	}
	try {
		idle.database.close();
	} catch {
		/* ignore stale close failure */
	}
	return undefined;
}

/**
 * Evicts and closes any pooled idle lock/coordinator/snapshot connections for `roomFilename`.
 */
export function closeNodeRoomPooledConnections(roomFilename: string): void {
	const resolved = resolve(roomFilename);
	for (const owner of NODE_ROOM_LOCK_OWNERS) {
		const lockFile = ownerLockFilename(resolved, owner);
		const idle = idleOwnerLockConnections.get(lockFile);
		if (idle !== undefined) {
			idleOwnerLockConnections.delete(lockFile);
			try {
				idle.database.close();
			} catch {
				/* best effort */
			}
		}
	}
	const idleRead = idleDeferredReadConnections.get(resolved);
	if (idleRead !== undefined) {
		idleDeferredReadConnections.delete(resolved);
		try {
			idleRead.database.close();
		} catch {
			/* best effort */
		}
	}
	const idleCoord = idleCoordinatorWriteConnections.get(resolved);
	if (idleCoord !== undefined) {
		idleCoordinatorWriteConnections.delete(resolved);
		try {
			idleCoord.database.close();
		} catch {
			/* best effort */
		}
	}
}

/**
 * Acquires a synchronous native SQLite `BEGIN EXCLUSIVE` lock on `<room>.<owner>.rsv.lock`
 * (zero disk writes, zero fsyncs; genuine OS `fcntl` lock across processes, G12).
 * Reuses one `(dev, ino)`-verified idle lock connection per lock file to avoid repeated
 * file open/close churn on steady-state writes. Returns an idempotent synchronous release callback.
 */
function acquireNativeOwnerLockSync(lockFile: string, roomFilename: string, nonBlocking = false): () => void {
	const releaseGate = holdNativeWriter(lockFile);
	const reused = takeIdleOwnerLockDatabase(lockFile);
	let db: DatabaseSync;
	let identity: Readonly<{ dev: number; ino: number }> | undefined;
	try {
		if (reused !== undefined) {
			db = reused.database;
			identity = reused;
		} else {
			db = openOwnerLockDatabase(lockFile, nonBlocking);
			try {
				const st = statSync(lockFile);
				identity = { dev: st.dev, ino: st.ino };
			} catch {
				identity = undefined;
			}
		}
	} catch (cause) {
		releaseGate();
		throw cause;
	}
	let active = false;
	try {
		if (nonBlocking) db.exec("PRAGMA busy_timeout=0");
		db.exec("BEGIN EXCLUSIVE");
		active = true;
		if (nonBlocking) db.exec(`PRAGMA busy_timeout=${ROOM_BUSY_TIMEOUT_MS}`);
		if (cachedStatement(db, "SELECT id FROM room_owner_lock").get()?.id !== 1)
			throw new Error("ROOM_OWNER_LOCK_POISONED");
		let released = false;
		return (): void => {
			if (released) return;
			released = true;
			const failures: unknown[] = [];
			if (active) {
				try {
					db.exec("ROLLBACK");
					active = false;
				} catch (cause) {
					failures.push(cause);
				}
			}
			if (
				failures.length === 0 &&
				identity !== undefined &&
				parkIdleOwnerLockConnection(
					lockFile,
					roomFilename,
					Object.freeze({ database: db, dev: identity.dev, ino: identity.ino })
				)
			) {
				// Parked for reuse while room participants are active.
			} else {
				try {
					db.close();
				} catch (cause) {
					failures.push(cause);
				}
			}
			releaseGate();
			if (failures.length === 1) throw failures[0];
			if (failures.length > 1)
				throw new AggregateError(failures, "room owner lock release failed", { cause: failures[0] });
		};
	} catch (cause) {
		try {
			if (active) db.exec("ROLLBACK");
		} catch {
			/* primary error owns outcome */
		}
		try {
			db.close();
		} catch {
			/* primary error owns outcome */
		}
		releaseGate();
		throw cause;
	}
}

/**
 * The files one `owner` write takes, in the order it takes them: the owner's lock file, then the room file. A caller
 * that takes both in one synchronous frame first waits until no in-process connection holds either
 * (`nativeWriterWaits`). One that already holds the owner's lock waits for the room file alone, never for itself.
 */
export function nodeRoomOwnerWriteFiles(roomFilename: string, owner: NodeRoomLockOwner): readonly string[] {
	return Object.freeze([ownerLockFilename(roomFilename, owner), resolve(roomFilename)]);
}

/**
 * Returns true if an in-process connection currently holds `owner`'s lock file or the room DB writer gate.
 * Used by synchronous fences to avoid self-deadlocking the single-threaded JS event loop.
 */
export function isNodeRoomOwnerLockHeldInProcess(roomFilename: string, owner: NodeRoomLockOwner): boolean {
	return nodeRoomOwnerWriteFiles(roomFilename, owner).some(nativeWriterHeld);
}

/**
 * Acquires the native SQLite `BEGIN EXCLUSIVE` lock on `<room>.<owner>.rsv.lock` synchronously. It sleeps the thread
 * while another connection holds that lock, so a caller must first know that none in this process does
 * (`nodeRoomOwnerWriteFiles`); a synchronous `transact()` (`SqliteSigningDatabase`) cannot wait for one.
 */
export function acquireNodeRoomOwnerWriteLockSync(roomFilename: string, owner: NodeRoomLockOwner): () => void {
	return acquireNativeOwnerLockSync(ownerLockFilename(roomFilename, owner), roomFilename);
}

/**
 * Releases an owner's lock after a write whose own outcome must be the one its caller learns (a retirement
 * transition's readback, a reclamation's receipt). A failed release has freed the in-process gate already; if its
 * lock connection survived, later writers of that owner are refused busy.
 * @param release - The lock's release, if it was taken.
 */
export function releaseNodeRoomOwnerWriteLockAfterOutcome(release: (() => void) | undefined): void {
	try {
		release?.();
	} catch {
		// The write's outcome is reported.
	}
}

/**
 * Waits asynchronously if an in-process connection currently holds `owner`'s lock, then
 * acquires the native SQLite `BEGIN EXCLUSIVE` lock on `<room>.<owner>.rsv.lock`.
 */
export async function acquireNodeRoomOwnerWriteLock(
	roomFilename: string,
	owner: NodeRoomLockOwner
): Promise<() => void> {
	const lockFile = ownerLockFilename(roomFilename, owner);
	for (const wait of nativeWriterWaits(lockFile, ROOM_BUSY_TIMEOUT_MS)) await wait;
	return acquireNativeOwnerLockSync(lockFile, roomFilename);
}

/**
 * Acquires native SQLite write locks for a subset of room owners in strict canonical
 * `NODE_ROOM_LOCK_OWNERS` order (`ahe < issuance < journal < signing`) to guarantee
 * deadlock freedom against single-owner writers and Step B retirement (G12).
 */
export async function acquireNodeRoomOwnerLocks(
	roomFilename: string,
	owners: readonly NodeRoomLockOwner[]
): Promise<() => void> {
	const requested = new Set<NodeRoomLockOwner>(owners);
	const ordered = NODE_ROOM_LOCK_OWNERS.filter((owner) => requested.has(owner));
	if (ordered.length <= 1) {
		const single = ordered[0];
		if (single === undefined) return (): void => undefined;
		return acquireNodeRoomOwnerWriteLock(roomFilename, single);
	}
	const deadline = Date.now() + ROOM_BUSY_TIMEOUT_MS;
	for (;;) {
		const releases: (() => void)[] = [];
		let contendedLockFile: string | undefined;
		try {
			for (let index = 0; index < ordered.length; index++) {
				const owner = ordered[index];
				const lockFile = ownerLockFilename(roomFilename, owner);
				if (index === 0) {
					const remaining = deadline - Date.now();
					if (remaining <= 0) throw nativeWriterBusyError();
					for (const wait of nativeWriterWaits(lockFile, remaining)) await wait;
					releases.push(acquireNativeOwnerLockSync(lockFile, roomFilename));
				} else {
					// Never block while holding an earlier owner lock: if a later lock is held
					// (e.g. an out-of-order reader holding journal while awaiting issuance),
					// release earlier locks, await the contended lock, and retry in canonical order.
					if (nativeWriterHeld(lockFile)) {
						contendedLockFile = lockFile;
						break;
					}
					try {
						releases.push(acquireNativeOwnerLockSync(lockFile, roomFilename, true));
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						if (/SQLITE_BUSY|database is locked|NATIVE_WRITER_BUSY/i.test(message) && Date.now() < deadline) {
							contendedLockFile = lockFile;
							break;
						}
						throw error;
					}
				}
			}
			if (contendedLockFile === undefined) {
				let released = false;
				return (): void => {
					if (released) return;
					released = true;
					const failures: unknown[] = [];
					for (const release of releases.reverse()) {
						try {
							release();
						} catch (cause) {
							failures.push(cause);
						}
					}
					if (failures.length === 1) throw failures[0];
					if (failures.length > 1)
						throw new AggregateError(failures, "room owner locks release failed", { cause: failures[0] });
				};
			}
		} catch (cause) {
			for (const release of releases.reverse()) {
				try {
					release();
				} catch {
					/* primary error owns outcome */
				}
			}
			throw cause;
		}
		for (const release of releases.reverse()) {
			try {
				release();
			} catch {
				/* retry release */
			}
		}
		const remaining = deadline - Date.now();
		if (remaining <= 0) throw nativeWriterBusyError();
		if (nativeWriterHeld(contendedLockFile)) {
			for (const wait of nativeWriterWaits(contendedLockFile, remaining)) await wait;
		} else {
			await new Promise((r) => setTimeout(r, Math.min(5, remaining)));
		}
	}
}

/**
 * Acquires native SQLite write locks for ALL room owners in fixed canonical order
 * (`ahe`, `issuance`, `journal`, `signing`) to avoid deadlocks and exclude all concurrent
 * read reservations and owner writes across all processes during Step B retirement (G12).
 */
export async function acquireAllNodeRoomOwnerLocks(roomFilename: string): Promise<() => void> {
	return acquireNodeRoomOwnerLocks(roomFilename, NODE_ROOM_LOCK_OWNERS);
}

/**
 * Per-owner native read reservation owner for a single-DB Node room database.
 * Uses `<room>.<owner>.rsv.lock` (`BEGIN EXCLUSIVE` on a DELETE-mode SQLite lock file),
 * natively excluding foreign writers to `owner` across processes (G12) while NEVER blocking
 * sibling owners in the same room database from committing writes.
 */
export class NodeRoomOwnerReadReservation {
	readonly #lockFile: string;
	#held?: NativeReadReservation;
	#idle?: Readonly<{ database: DatabaseSync; dev: number; ino: number }>;
	#closed = false;
	#close?: Promise<void>;

	constructor(roomFilename: string, owner: NodeRoomLockOwner) {
		this.#lockFile = ownerLockFilename(roomFilename, owner);
	}

	current(): NativeReadReservation | undefined {
		return this.#closed ? undefined : this.#held;
	}

	/** On a shared room DB, sibling writes advance data_version, so never assume DB-wide stillness. */
	heldProof(): object | undefined {
		return undefined;
	}

	async acquire(): Promise<NativeReadReservation> {
		if (this.#closed) throw new Error("STORE_CLOSED");
		if (this.#held !== undefined) throw new Error("NATIVE_READ_RESERVATION_BUSY");
		for (const wait of nativeWriterWaits(this.#lockFile, ROOM_BUSY_TIMEOUT_MS)) {
			await wait;
			if (this.#closed) throw new Error("STORE_CLOSED");
			if (this.#held !== undefined) throw new Error("NATIVE_READ_RESERVATION_BUSY");
		}
		const reused = this.#takeIdle();
		let database: DatabaseSync;
		let identity: Readonly<{ dev: number; ino: number }> | undefined;
		if (reused !== undefined) {
			database = reused.database;
			identity = reused;
		} else {
			database = openOwnerLockDatabase(this.#lockFile);
			try {
				const st = statSync(this.#lockFile);
				identity = { dev: st.dev, ino: st.ino };
			} catch {
				identity = undefined;
			}
		}
		let active = false;
		let released = false;
		let releaseGate: (() => void) | undefined;
		let terminal: Promise<void> | undefined;
		let proven = false;

		const release = (): Promise<void> => {
			released = true;
			return (terminal ??= new Promise<void>((resolveRelease, rejectRelease) => {
				const failures: unknown[] = [];
				const begun = active;
				if (active) {
					try {
						database.exec("ROLLBACK");
						active = false;
					} catch (cause) {
						failures.push(cause);
					}
				}
				if (begun && failures.length === 0 && identity !== undefined && !this.#closed && this.#idle === undefined) {
					this.#idle = Object.freeze({ database, dev: identity.dev, ino: identity.ino });
				} else {
					try {
						database.close();
					} catch (cause) {
						failures.push(cause);
					}
				}
				releaseGate?.();
				if (this.#held === held) this.#held = undefined;
				if (failures.length === 1) rejectRelease(failures[0]);
				else if (failures.length > 1)
					rejectRelease(new AggregateError(failures, "room read reservation release failed", { cause: failures[0] }));
				else resolveRelease();
			}));
		};

		const held: NativeReadReservation = Object.freeze({
			// eslint-disable-next-line @typescript-eslint/require-await
			check: async (): Promise<void> => {
				if (released || this.#closed) throw new Error("NATIVE_READ_RESERVATION_RELEASED");
				if (!active) throw new Error("NATIVE_READ_RESERVATION_LOST");
				const open = nativeTransactionOpen(database);
				if (open === false) throw new Error("NATIVE_READ_RESERVATION_LOST");
				if (proven && open === true) return;
				if (cachedStatement(database, "SELECT id FROM room_owner_lock").get()?.id !== 1)
					throw new Error("NATIVE_READ_RESERVATION_LOST");
				proven = open === true;
			},
			release,
		});

		this.#held = held;
		try {
			releaseGate = holdNativeWriter(this.#lockFile);
			database.exec("BEGIN EXCLUSIVE");
			active = true;
			await held.check();
			if (this.#closed || released) throw new Error("NATIVE_READ_RESERVATION_RELEASED");
			return held;
		} catch (primary) {
			try {
				await release();
			} catch (cleanup) {
				throw new AggregateError([primary, cleanup], "room read reservation acquisition failed", { cause: primary });
			}
			throw primary;
		}
	}

	#takeIdle(): Readonly<{ database: DatabaseSync; dev: number; ino: number }> | undefined {
		const idle = this.#idle;
		if (idle === undefined) return undefined;
		this.#idle = undefined;
		try {
			const now = statSync(this.#lockFile);
			if (now.dev === idle.dev && now.ino === idle.ino) return idle;
		} catch {
			/* fall through to close */
		}
		idle.database.close();
		return undefined;
	}

	revoke(): void {
		this.#closed = true;
	}

	close(): Promise<void> {
		this.revoke();
		return (this.#close ??= (async (): Promise<void> => {
			const idle = this.#idle;
			this.#idle = undefined;
			idle?.database.close();
			await (this.#held?.release() ?? Promise.resolve());
		})());
	}
}

// ============================================================================
// Node Room Retirement Session (14a + 14b SQLite Transaction Executor)
// ============================================================================

export interface NodeRoomTriggerAuthorizer {
	allowSnapshot: boolean;
	allowJournal: boolean;
	allowIssuance: boolean;
}

/**
 * Mechanical SQLite transaction executor over a single-DB Node room database.
 * - `runRead`: executes inside a read-only `BEGIN DEFERRED` snapshot (ends cleanly before Step A).
 * - `runWrite`: lazily acquires all 4 owner locks + `BEGIN IMMEDIATE` (`synchronous=FULL`),
 *   keeping the single SQLite transaction open until `checkpoint()` or `commit()`.
 * - Any failure marks the session failed and rolls back all uncommitted writes atomically (G14/G15).
 */
export interface NodeRoomRetirementSession {
	readonly filename: string;
	readonly database: DatabaseSync;
	readonly authorizer: NodeRoomTriggerAuthorizer;
	runRead<T>(operation: (database: DatabaseSync) => T | Promise<T>): Promise<T>;
	runWrite<T>(operation: (database: DatabaseSync) => T | Promise<T>): Promise<T>;
	checkpoint(): Promise<void>;
	commit(): Promise<void>;
	abort(cause?: unknown): Promise<void>;
}

/**
 * Opens one SQLite retirement session over a ready single-DB Node room database.
 */
export async function openNodeRoomRetirementSession(
	input: Readonly<{ filename: string }>
): Promise<NodeRoomRetirementSession> {
	await Promise.resolve();
	const filename = resolve(input.filename);
	const uri = sqliteFilename(filename, "reopen");
	const database = new DatabaseSync(uri, {
		allowExtension: false,
		enableDoubleQuotedStringLiterals: false,
		enableForeignKeyConstraints: true,
	});
	const authorizer: NodeRoomTriggerAuthorizer = {
		allowSnapshot: false,
		allowJournal: false,
		allowIssuance: false,
	};
	try {
		database.exec(`PRAGMA busy_timeout=${ROOM_BUSY_TIMEOUT_MS}`);
		database.exec("PRAGMA foreign_keys=ON");
		database.exec("PRAGMA synchronous=FULL");
		database.function("snapshot_writer_v4", (_e, _o, _ep, _a, _m, _i) => {
			if (!authorizer.allowSnapshot) throw new Error("SNAPSHOT_TRIGGER_REFUSED");
			return 1;
		});
		database.function("journal_retirement_allows", (_o, _ep, _a) => (authorizer.allowJournal ? 1 : 0));
		database.function("issuance_retirement_connection", (_o) => (authorizer.allowIssuance ? 1 : 0));
		database.function("issuance_retirement_record", (_o, _a, _s, _p, _d) => (authorizer.allowIssuance ? 1 : 0));
		assertNodeRoomDatabaseReady(database);
		registerNodeRoomConnection(database, filename, "all");
	} catch (cause) {
		database.close();
		throw cause;
	}

	let ended = false;
	let failed = false;
	let failure: unknown;
	let writeTxActive = false;
	let releaseOwnerLocks: (() => void) | undefined;
	let releaseDbGate: (() => void) | undefined;

	const assertActive = (): void => {
		if (failed) throw failure;
		if (ended) throw new Error("RETENTION_SESSION_ENDED");
	};

	const releaseLocks = (): void => {
		authorizer.allowSnapshot = false;
		authorizer.allowJournal = false;
		authorizer.allowIssuance = false;
		const dbGate = releaseDbGate;
		releaseDbGate = undefined;
		const ownerLocks = releaseOwnerLocks;
		releaseOwnerLocks = undefined;
		dbGate?.();
		ownerLocks?.();
	};

	const rollbackWriteTx = (): void => {
		if (writeTxActive) {
			writeTxActive = false;
			try {
				database.exec("ROLLBACK");
			} catch {
				/* already rolled back */
			}
		}
		releaseLocks();
	};

	const ensureWriteTx = async (): Promise<void> => {
		assertActive();
		if (writeTxActive) return;
		await flushNodeRoomPublishedMarks(filename);
		releaseOwnerLocks = await acquireAllNodeRoomOwnerLocks(filename);
		try {
			for (const wait of nativeWriterWaits(filename, ROOM_BUSY_TIMEOUT_MS)) await wait;
			releaseDbGate = holdNativeWriter(filename);
			database.exec("BEGIN IMMEDIATE");
			writeTxActive = true;
			assertNodeRoomDatabaseReady(database);
		} catch (cause) {
			rollbackWriteTx();
			throw cause;
		}
	};

	const failSession = (cause: unknown): void => {
		if (!failed) {
			failed = true;
			failure = cause;
		}
		rollbackWriteTx();
	};

	return Object.freeze({
		filename,
		database,
		authorizer,
		runRead: async <T>(operation: (db: DatabaseSync) => T | Promise<T>): Promise<T> => {
			assertActive();
			if (writeTxActive) {
				try {
					return await operation(database);
				} catch (cause) {
					failSession(cause);
					throw cause;
				}
			}
			await flushNodeRoomPublishedMarks(filename);
			database.exec("BEGIN DEFERRED");
			try {
				assertNodeRoomDatabaseReady(database);
				const result = await operation(database);
				database.exec("ROLLBACK");
				return result;
			} catch (cause) {
				try {
					database.exec("ROLLBACK");
				} catch {
					/* primary error owns outcome */
				}
				throw cause;
			}
		},
		runWrite: async <T>(operation: (db: DatabaseSync) => T | Promise<T>): Promise<T> => {
			await ensureWriteTx();
			try {
				return await operation(database);
			} catch (cause) {
				failSession(cause);
				throw cause;
			}
		},
		checkpoint: async (): Promise<void> => {
			await Promise.resolve();
			assertActive();
			if (!writeTxActive) return;
			try {
				assertNodeRoomDatabaseReady(database);
				database.exec("COMMIT");
				writeTxActive = false;
				releaseLocks();
			} catch (cause) {
				failSession(cause);
				throw cause;
			}
		},
		commit: async (): Promise<void> => {
			await Promise.resolve();
			if (ended) {
				if (failed) throw failure;
				return;
			}
			try {
				assertActive();
				if (writeTxActive) {
					assertNodeRoomDatabaseReady(database);
					database.exec("COMMIT");
					writeTxActive = false;
					releaseLocks();
				}
			} catch (cause) {
				failSession(cause);
				throw cause;
			} finally {
				ended = true;
				rollbackWriteTx();
				database.close();
			}
		},
		abort: async (cause?: unknown): Promise<void> => {
			await Promise.resolve();
			if (cause !== undefined && !failed) {
				failed = true;
				failure = cause;
			}
			if (ended) return;
			ended = true;
			rollbackWriteTx();
			database.close();
		},
	});
}

/**
 * Shared context passed to room-mode owners so they open the single SQLite room file,
 * use its disjoint tables, verify its catalog, and use per-owner native exclusion locks.
 */
export interface NodeRoomOwnerContext {
	readonly roomFilename: string;
	readonly namespace: NodeRoomNamespace;
}

const roomConnections = new WeakMap<
	DatabaseSync,
	Readonly<{ roomFilename: string; namespace: NodeRoomNamespace | "all" }>
>();

export function registerNodeRoomConnection(
	database: DatabaseSync,
	roomFilename: string,
	namespace: NodeRoomNamespace | "all"
): void {
	roomConnections.set(database, Object.freeze({ roomFilename: resolve(roomFilename), namespace }));
}

export function isNodeRoomConnection(database: DatabaseSync): boolean {
	return roomConnections.has(database);
}

export function nodeRoomConnectionInfo(
	database: DatabaseSync
): Readonly<{ roomFilename: string; namespace: NodeRoomNamespace | "all" }> | undefined {
	return roomConnections.get(database);
}

export function aheTablesFor(database: DatabaseSync): AheTableNames {
	return roomConnections.has(database) ? NODE_ROOM_TABLES.ahe : LEGACY_AHE_TABLES;
}

export function journalTablesFor(database: DatabaseSync): JournalTableNames {
	return roomConnections.has(database) ? NODE_ROOM_TABLES.journal : LEGACY_JOURNAL_TABLES;
}

export function issuanceTablesFor(database: DatabaseSync): IssuanceTableNames {
	return roomConnections.has(database) ? NODE_ROOM_TABLES.issuance : LEGACY_ISSUANCE_TABLES;
}

/**
 * Opens a new connection to an existing ready single-DB Node room database for a specific owner.
 * Registers the connection in `roomConnections`, sets WAL/FULL/foreign_keys/busy_timeout,
 * installs default fail-closed trigger UDFs (the caller may override its own owner's UDFs),
 * and verifies the exact room catalog and ready layout.
 */
export function openNodeRoomOwnerDatabase(
	roomFilename: string,
	namespace: NodeRoomNamespace,
	configureTriggers?: (database: DatabaseSync) => void
): DatabaseSync {
	const filename = resolve(roomFilename);
	const uri = sqliteFilename(filename, "reopen");
	const database = new DatabaseSync(uri, {
		allowExtension: false,
		enableDoubleQuotedStringLiterals: false,
		enableForeignKeyConstraints: true,
	});
	try {
		database.exec(`PRAGMA busy_timeout=${ROOM_BUSY_TIMEOUT_MS}`);
		database.exec("PRAGMA foreign_keys=ON");
		database.exec("PRAGMA synchronous=FULL");
		installDefaultRoomTriggerFunctions(database);
		configureTriggers?.(database);
		assertNodeRoomDatabaseReady(database);
		registerNodeRoomConnection(database, filename, namespace);
		return database;
	} catch (cause) {
		database.close();
		throw cause;
	}
}

// ============================================================================
// Slice 14b Single-Commit Strict Coordinator & Unified BEGIN DEFERRED Snapshot
// ============================================================================

export const NODE_ROOM_SINGLE_COMMIT_COORDINATOR_SYMBOL = Symbol.for(
	"ts-drp.storage-node.roomSingleCommitCoordinator.v1"
);

export interface NodeRoomSingleCommitIssuanceInput {
	readonly scope: Readonly<{ readonly objectId: string; readonly author: string }>;
	readonly commits: readonly unknown[];
	readonly publishState: "pending" | "published";
	readonly expectedIssuanceImageDigest?: string;
	readonly expectedIssuanceControlBytes?: Uint8Array | null;
	readonly settlementReplacementReserve?: Readonly<{ readonly maxDependencies: number }>;
}

export interface NodeRoomSingleCommitJournalInput {
	readonly scope: Readonly<{ readonly objectId: string; readonly epoch: number; readonly anchorDigest: string }>;
	readonly rows: readonly Readonly<{
		readonly author: string;
		readonly authorSequence: number;
		readonly vertexDigest: string;
	}>[];
	readonly expectedNativeImage?: Readonly<{ readonly imageDigest: string; readonly controlBytes: Uint8Array | null }>;
	readonly enforceBatchRetirementBounds?: boolean;
}

export interface NodeRoomSingleCommitResult {
	readonly commits: readonly unknown[];
	readonly journalRows: readonly Readonly<{
		readonly journalSequence: number;
		readonly vertexDigest: string;
	}>[];
	readonly journalNativeImage?: Readonly<{ readonly imageDigest: string; readonly controlBytes: Uint8Array | null }>;
	readonly flushedPublishedMarks: number;
}

export interface NodeRoomIssuanceCoordinatorParticipant {
	readonly roomFilename: string;
	readonly originalTransactIssue: unknown;
	readonly originalCompareAndMarkOutboxPublished: unknown;
	isClosed(): boolean;
	configureTriggers(database: DatabaseSync): void;
	prepareInTx(database: DatabaseSync, input: NodeRoomSingleCommitIssuanceInput): unknown;
	applyInTx(database: DatabaseSync, prepared: unknown): Readonly<{ flushedPublishedMarks: number }>;
	afterCommit(prepared: unknown): readonly unknown[];
	afterRollback(
		database: DatabaseSync | undefined,
		scope: Readonly<{ readonly objectId: string; readonly author: string }>,
		prepared: unknown
	): void;
	bufferOutboxPublishedMark(input: unknown): void;
	flushPendingPublishedMarks(): Promise<void>;
	flushPendingPublishedMarksSync(): void;
	hasPendingPublishedMarks(): boolean;
	pauseIdlePublishedFlush(): () => void;
	checkSettlementReplacementReserve(
		input: Readonly<{
			readonly scope: Readonly<{ readonly objectId: string; readonly author: string }>;
			readonly exactCanonicalUnsignedVertexBytes: Uint8Array;
			readonly reserve?: Readonly<{ readonly maxDependencies: number }>;
		}>
	): void;
}

export interface NodeRoomJournalCoordinatorParticipant {
	readonly roomFilename: string;
	readonly originalAppendAccepted: unknown;
	readonly originalAppendAcceptedLocalBatch: unknown;
	isClosed(): boolean;
	configureTriggers(database: DatabaseSync): void;
	prepareInTx(database: DatabaseSync, input: NodeRoomSingleCommitJournalInput): unknown;
	applyInTx(database: DatabaseSync, prepared: unknown): unknown;
	afterCommit(
		database: DatabaseSync,
		applied: unknown
	): Readonly<{
		readonly rows: readonly Readonly<{ readonly journalSequence: number; readonly vertexDigest: string }>[];
		readonly nativeImage?: Readonly<{ readonly imageDigest: string; readonly controlBytes: Uint8Array | null }>;
	}>;
	afterRollback(database: DatabaseSync, scope: NodeRoomSingleCommitJournalInput["scope"]): void;
}

export interface NodeRoomMaintenanceSnapshot {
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

export interface NodeRoomSingleCommitCoordinator {
	readonly roomFilename: string;
	commitSingleAtomic(
		input: Readonly<{
			readonly issuance: NodeRoomSingleCommitIssuanceInput;
			readonly journal: NodeRoomSingleCommitJournalInput;
			readonly expectedCreatorRoomCurrencyDigest?: string;
		}>
	): Promise<NodeRoomSingleCommitResult>;
	captureCreatorRoomCurrencyDigest(objectId: string): Promise<string>;
	bufferOutboxPublishedMark(input: unknown): void;
	flushPendingPublishedMarks(): Promise<void>;
	hasPendingPublishedMarks(): boolean;
	pauseIdlePublishedFlush(): () => void;
	checkSettlementReplacementReserve(
		input: Readonly<{
			readonly scope: Readonly<{ readonly objectId: string; readonly author: string }>;
			readonly exactCanonicalUnsignedVertexBytes: Uint8Array;
			readonly reserve?: Readonly<{ readonly maxDependencies: number }>;
		}>
	): void;
}

interface GlobalNodeRoomCoordinatorRegistry {
	readonly issuanceByStore: WeakMap<object, NodeRoomIssuanceCoordinatorParticipant>;
	readonly journalByStore: WeakMap<object, NodeRoomJournalCoordinatorParticipant>;
	readonly issuanceByFilename: Map<string, Set<NodeRoomIssuanceCoordinatorParticipant>>;
	resolveCoordinator(issuanceStore: unknown, liveJournalStore: unknown): NodeRoomSingleCommitCoordinator | undefined;
	flushStorePublishedMarks(issuanceStore: unknown): Promise<void>;
	readMaintenanceSnapshot(
		liveJournalStore: unknown,
		objectId: string
	): Promise<NodeRoomMaintenanceSnapshot | undefined>;
}

const idleDeferredReadConnections = new Map<string, Readonly<{ database: DatabaseSync; dev: number; ino: number }>>();
const idleCoordinatorWriteConnections = new Map<
	string,
	Readonly<{
		database: DatabaseSync;
		dev: number;
		ino: number;
		issuance: NodeRoomIssuanceCoordinatorParticipant;
		journal: NodeRoomJournalCoordinatorParticipant;
	}>
>();

function takeIdleDeferredReadDatabase(
	roomFilename: string
): Readonly<{ database: DatabaseSync; dev: number; ino: number }> | undefined {
	const idle = idleDeferredReadConnections.get(roomFilename);
	if (idle === undefined) return undefined;
	idleDeferredReadConnections.delete(roomFilename);
	try {
		const now = statSync(roomFilename);
		if (now.dev === idle.dev && now.ino === idle.ino) return idle;
	} catch {
		/* fall through to close */
	}
	try {
		idle.database.close();
	} catch {
		/* ignore */
	}
	return undefined;
}

/**
 * Executes a cross-table read across the 5 room owners inside ONE `BEGIN DEFERRED` SQLite
 * read snapshot without blocking writers (zero torn reads, zero write locks).
 */
export async function withNodeRoomDeferredReadSnapshot<T>(
	roomFilename: string,
	operation: (database: DatabaseSync) => T | Promise<T>
): Promise<T> {
	const resolved = resolve(roomFilename);
	const reused = takeIdleDeferredReadDatabase(resolved);
	let database: DatabaseSync;
	let identity: Readonly<{ dev: number; ino: number }> | undefined;
	if (reused !== undefined) {
		database = reused.database;
		identity = reused;
	} else {
		const uri = sqliteFilename(resolved, "reopen");
		database = new DatabaseSync(uri, {
			allowExtension: false,
			enableDoubleQuotedStringLiterals: false,
			enableForeignKeyConstraints: true,
		});
		try {
			database.exec(`PRAGMA busy_timeout=${ROOM_BUSY_TIMEOUT_MS}`);
			database.exec("PRAGMA foreign_keys=ON");
			database.exec("PRAGMA synchronous=FULL");
			installDefaultRoomTriggerFunctions(database);
			assertNodeRoomDatabaseReady(database);
			registerNodeRoomConnection(database, resolved, "all");
			const st = statSync(resolved);
			identity = { dev: st.dev, ino: st.ino };
		} catch (cause) {
			database.close();
			throw cause;
		}
	}
	let active = false;
	let healthy = false;
	try {
		database.exec("BEGIN DEFERRED");
		active = true;
		assertNodeRoomDatabaseReady(database);
		const result = await operation(database);
		database.exec("ROLLBACK");
		active = false;
		healthy = true;
		return result;
	} catch (cause) {
		if (active) {
			try {
				database.exec("ROLLBACK");
			} catch {
				/* preserve primary error */
			}
		}
		throw cause;
	} finally {
		if (
			healthy &&
			identity !== undefined &&
			hasActiveRoomParticipants(resolved) &&
			!idleDeferredReadConnections.has(resolved) &&
			(database as { isTransaction?: boolean }).isTransaction === false
		) {
			while (idleDeferredReadConnections.size >= MAX_IDLE_OWNER_LOCK_CONNECTIONS) {
				const oldest = idleDeferredReadConnections.entries().next();
				if (oldest.done) break;
				idleDeferredReadConnections.delete(oldest.value[0]);
				try {
					oldest.value[1].database.close();
				} catch {
					/* ignore */
				}
			}
			idleDeferredReadConnections.set(resolved, Object.freeze({ database, dev: identity.dev, ino: identity.ino }));
		} else {
			try {
				database.close();
			} catch {
				/* ignore */
			}
		}
	}
}

function computeCreatorRoomCurrencyDigestInTx(database: DatabaseSync, objectId: string): string {
	const hash = createHash("sha256");
	const feed = (tag: string, value: unknown): void => {
		hash.update(tag);
		hash.update("\0");
		if (value instanceof Uint8Array) hash.update(value);
		else if (value !== null && value !== undefined) hash.update(String(value));
		hash.update("\x1e");
	};
	const aheHead = cachedStatement(database, "SELECT head_record FROM ahe_objects WHERE object_id=?").get(objectId) as
		| { head_record?: Uint8Array | null }
		| undefined;
	feed("ahe_head", aheHead?.head_record ?? null);
	for (const row of cachedStatement(
		database,
		"SELECT generation_id, record FROM ahe_generations WHERE object_id=? ORDER BY generation_id"
	).all(objectId) as { generation_id: string; record: Uint8Array }[]) {
		feed("ahe_gen", row.generation_id);
		feed("ahe_gen_rec", row.record);
	}
	for (const row of cachedStatement(
		database,
		"SELECT generation_id, digest FROM ahe_promotions WHERE object_id=? ORDER BY generation_id, digest"
	).all(objectId) as { generation_id: string; digest: string }[]) {
		feed("ahe_promo", `${row.generation_id}:${row.digest}`);
	}
	for (const row of cachedStatement(
		database,
		"SELECT digest, length(bytes) AS len FROM ahe_blobs ORDER BY digest"
	).all() as {
		digest: string;
		len: number;
	}[]) {
		feed("ahe_blob", `${row.digest}:${row.len}`);
	}
	const aheCtrl = cachedStatement(database, "SELECT record FROM ahe_retirement_controls WHERE object_id=?").get(
		objectId
	) as { record?: Uint8Array | null } | undefined;
	feed("ahe_ctrl", aheCtrl?.record ?? null);
	const snapOwner = cachedStatement(
		database,
		"SELECT max_recovery_scopes, max_recovery_content_bytes, recovery_scopes, recovery_content_bytes, legacy_unclassified_scopes, legacy_unclassified_content_bytes, classification_intent FROM snapshot_owner_v2 WHERE id=1"
	).get() as Record<string, unknown> | undefined;
	feed("snap_owner", snapOwner ? JSON.stringify(snapOwner) : null);
	for (const row of cachedStatement(
		database,
		"SELECT epoch, anchor, manifest_digest, exact_manifest_bytes, total_bytes, chunk_count, expires_at, state, retention, incarnation, descriptors, received_certificate_bytes FROM snapshot_scopes_v2 WHERE object_id=? ORDER BY epoch, anchor, manifest_digest"
	).all(objectId) as {
		epoch: number;
		anchor: string;
		manifest_digest: string;
		exact_manifest_bytes: Uint8Array;
		total_bytes: number;
		chunk_count: number;
		expires_at: number;
		state: string;
		retention: string;
		incarnation: string;
		descriptors: string | null;
		received_certificate_bytes: Uint8Array | null;
	}[]) {
		feed(
			"snap_scope",
			`${row.epoch}:${row.anchor}:${row.manifest_digest}:${row.total_bytes}:${row.chunk_count}:${row.expires_at}:${row.state}:${row.retention}:${row.incarnation}:${row.descriptors ?? ""}`
		);
		feed("snap_scope_manifest", row.exact_manifest_bytes);
		feed("snap_scope_cert", row.received_certificate_bytes);
	}
	for (const row of cachedStatement(
		database,
		"SELECT epoch, anchor, manifest_digest, chunk_index, chunk_digest, byte_length FROM snapshot_chunks_v2 WHERE object_id=? ORDER BY epoch, anchor, manifest_digest, chunk_index"
	).all(objectId) as {
		epoch: number;
		anchor: string;
		manifest_digest: string;
		chunk_index: number;
		chunk_digest: string;
		byte_length: number;
	}[]) {
		feed(
			"snap_chunk",
			`${row.epoch}:${row.anchor}:${row.manifest_digest}:${row.chunk_index}:${row.chunk_digest}:${row.byte_length}`
		);
	}
	for (const row of cachedStatement(
		database,
		"SELECT slot, object_id, epoch, anchor, manifest_digest, incarnation FROM snapshot_dependency_slots ORDER BY slot"
	).all() as Record<string, unknown>[]) {
		feed("snap_dep", JSON.stringify(row));
	}
	const snapCtrl = cachedStatement(database, "SELECT record FROM snapshot_retirement_controls WHERE object_id=?").get(
		objectId
	) as { record?: Uint8Array | null } | undefined;
	feed("snap_ctrl", snapCtrl?.record ?? null);
	for (const row of cachedStatement(
		database,
		"SELECT family, epoch, row_key, value FROM signing_rows WHERE object_id=? ORDER BY family, epoch, row_key"
	).all(objectId) as { family: string; epoch: number; row_key: Uint8Array; value: Uint8Array }[]) {
		feed("sig_row", `${row.family}:${row.epoch}`);
		feed("sig_key", row.row_key);
		feed("sig_val", row.value);
	}
	for (const row of cachedStatement(database, "SELECT key, value FROM signing_meta ORDER BY key").all() as {
		key: string;
		value: Uint8Array;
	}[]) {
		feed("sig_meta", row.key);
		feed("sig_meta_val", row.value);
	}
	return hash.digest("hex");
}

function readMaintenanceSnapshotInTx(database: DatabaseSync, objectId: string): NodeRoomMaintenanceSnapshot {
	const genRow = cachedStatement(database, "SELECT count(*) AS n FROM ahe_generations WHERE object_id = ?").get(
		objectId
	) as { n?: unknown } | undefined;
	const aheControlRow = cachedStatement(database, "SELECT record FROM ahe_retirement_controls WHERE object_id = ?").get(
		objectId
	) as { record?: unknown } | undefined;
	const snapRow = cachedStatement(
		database,
		"SELECT max_recovery_scopes, max_recovery_content_bytes, recovery_scopes, recovery_content_bytes, legacy_unclassified_scopes, legacy_unclassified_content_bytes, classification_intent FROM snapshot_owner_v2 WHERE id = 1"
	).get() as
		| {
				max_recovery_scopes?: unknown;
				max_recovery_content_bytes?: unknown;
				recovery_scopes?: unknown;
				recovery_content_bytes?: unknown;
				legacy_unclassified_scopes?: unknown;
				legacy_unclassified_content_bytes?: unknown;
				classification_intent?: unknown;
		  }
		| undefined;
	const journalScopesRow = cachedStatement(
		database,
		"SELECT count(*) AS n FROM journal_scopes WHERE object_id = ?"
	).get(objectId) as { n?: unknown } | undefined;
	const journalControlRow = cachedStatement(
		database,
		"SELECT record FROM journal_retirement_controls WHERE object_id = ?"
	).get(objectId) as { record?: unknown } | undefined;
	const outboxPendingRow = cachedStatement(
		database,
		"SELECT count(*) AS n FROM issuance_outbox WHERE object_id = ? AND publish_state = 'pending'"
	).get(objectId) as { n?: unknown } | undefined;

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

function getOrCreateCoordinatorRegistry(): GlobalNodeRoomCoordinatorRegistry {
	const existing = Reflect.get(globalThis, NODE_ROOM_SINGLE_COMMIT_COORDINATOR_SYMBOL) as
		| GlobalNodeRoomCoordinatorRegistry
		| undefined;
	if (existing !== undefined) return existing;

	const issuanceByStore = new WeakMap<object, NodeRoomIssuanceCoordinatorParticipant>();
	const journalByStore = new WeakMap<object, NodeRoomJournalCoordinatorParticipant>();
	const issuanceByFilename = new Map<string, Set<NodeRoomIssuanceCoordinatorParticipant>>();

	const resolveCoordinator = (
		issuanceStore: unknown,
		liveJournalStore: unknown
	): NodeRoomSingleCommitCoordinator | undefined => {
		if (
			issuanceStore === null ||
			typeof issuanceStore !== "object" ||
			liveJournalStore === null ||
			typeof liveJournalStore !== "object"
		) {
			return undefined;
		}
		const issuance = issuanceByStore.get(issuanceStore);
		const journal = journalByStore.get(liveJournalStore);
		if (issuance === undefined || journal === undefined) return undefined;
		if (issuance.roomFilename !== journal.roomFilename) return undefined;
		if (issuance.isClosed() || journal.isClosed()) return undefined;
		if (
			Reflect.get(issuanceStore, "transactIssue") !== issuance.originalTransactIssue ||
			Reflect.get(issuanceStore, "compareAndMarkOutboxPublished") !== issuance.originalCompareAndMarkOutboxPublished ||
			Reflect.get(liveJournalStore, "appendAccepted") !== journal.originalAppendAccepted ||
			Reflect.get(liveJournalStore, "appendAcceptedLocalBatch") !== journal.originalAppendAcceptedLocalBatch
		) {
			return undefined;
		}
		const roomFilename = issuance.roomFilename;
		return Object.freeze({
			roomFilename,
			commitSingleAtomic: async (
				input: Readonly<{
					readonly issuance: NodeRoomSingleCommitIssuanceInput;
					readonly journal: NodeRoomSingleCommitJournalInput;
					readonly expectedCreatorRoomCurrencyDigest?: string;
				}>
			): Promise<NodeRoomSingleCommitResult> => {
				if (issuance.isClosed() || journal.isClosed()) {
					issuance.afterRollback(undefined, input.issuance.scope, undefined);
					throw new Error("STORE_CLOSED");
				}
				// Canonical NODE_ROOM_LOCK_OWNERS order: issuance (1) -> journal (2).
				let releaseOwnerLocks: (() => void) | undefined;
				let releaseDbGate: (() => void) | undefined;
				let database: DatabaseSync | undefined;
				let identity: Readonly<{ dev: number; ino: number }> | undefined;
				let began = false;
				let preparedIssuance: unknown;
				let healthy = false;
				try {
					releaseOwnerLocks = await acquireNodeRoomOwnerLocks(roomFilename, ["issuance", "journal"]);
					if (issuance.isClosed() || journal.isClosed()) throw new Error("STORE_CLOSED");
					for (const wait of nativeWriterWaits(roomFilename, ROOM_BUSY_TIMEOUT_MS)) await wait;
					releaseDbGate = holdNativeWriter(roomFilename);
					const idle = idleCoordinatorWriteConnections.get(roomFilename);
					if (idle !== undefined && idle.issuance === issuance && idle.journal === journal) {
						idleCoordinatorWriteConnections.delete(roomFilename);
						let sameFile = false;
						try {
							const st = statSync(roomFilename);
							sameFile = st.dev === idle.dev && st.ino === idle.ino;
						} catch {
							sameFile = false;
						}
						if (sameFile) {
							database = idle.database;
							identity = { dev: idle.dev, ino: idle.ino };
						} else {
							try {
								idle.database.close();
							} catch {
								/* ignore */
							}
						}
					}
					if (database === undefined) {
						database = openNodeRoomOwnerDatabase(roomFilename, "issuance", (db) => {
							issuance.configureTriggers(db);
							journal.configureTriggers(db);
						});
						try {
							const st = statSync(roomFilename);
							identity = { dev: st.dev, ino: st.ino };
						} catch {
							identity = undefined;
						}
					}
					// Phase 0: Verify strict 1:1 issuance <-> journal correspondence BEFORE opening a write tx!
					if (
						input.issuance.scope.objectId !== input.journal.scope.objectId ||
						input.issuance.commits.length === 0 ||
						input.issuance.commits.length !== input.journal.rows.length
					) {
						throw new TypeError("single-commit issuance and journal batches do not correspond");
					}
					for (let idx = 0; idx < input.issuance.commits.length; idx += 1) {
						const commit = input.issuance.commits[idx] as
							| Readonly<{
									readonly authorSequence?: unknown;
									readonly envelope?: Readonly<{
										readonly canonicalPreimageBytes?: unknown;
										readonly digest?: unknown;
									}>;
							  }>
							| undefined;
						const jRow = input.journal.rows[idx];
						const digest = commit?.envelope?.digest;
						const preimageBytes = commit?.envelope?.canonicalPreimageBytes;
						if (
							commit === undefined ||
							jRow === undefined ||
							jRow.author !== input.issuance.scope.author ||
							commit.authorSequence !== jRow.authorSequence ||
							!(digest instanceof Uint8Array) ||
							!(preimageBytes instanceof Uint8Array) ||
							Buffer.from(digest).toString("hex").toLowerCase() !== jRow.vertexDigest.toLowerCase()
						) {
							throw new TypeError("single-commit issuance and journal rows do not match");
						}
						let decodedPreimage: unknown;
						try {
							decodedPreimage = decodeCanonical(preimageBytes);
						} catch {
							throw new TypeError("single-commit issuance preimage is malformed");
						}
						if (
							decodedPreimage === null ||
							typeof decodedPreimage !== "object" ||
							Reflect.get(decodedPreimage, "objectId") !== input.journal.scope.objectId ||
							Reflect.get(decodedPreimage, "epoch") !== input.journal.scope.epoch ||
							Reflect.get(decodedPreimage, "anchor") !== input.journal.scope.anchorDigest ||
							Reflect.get(decodedPreimage, "author") !== input.issuance.scope.author ||
							Reflect.get(decodedPreimage, "authorSequence") !== jRow.authorSequence
						) {
							throw new TypeError("single-commit issuance preimage scope does not match journal scope");
						}
					}

					database.exec("BEGIN IMMEDIATE");
					began = true;
					assertNodeRoomDatabaseReady(database);

					if (input.expectedCreatorRoomCurrencyDigest !== undefined) {
						const actualCurrency = computeCreatorRoomCurrencyDigestInTx(database, input.issuance.scope.objectId);
						if (actualCurrency !== input.expectedCreatorRoomCurrencyDigest) {
							throw new Error("creator maintenance room currency changed before commit");
						}
					}

					// Phase 1: Validate BOTH issuance and journal pre-commit invariants BEFORE any mutation!
					preparedIssuance = issuance.prepareInTx(database, input.issuance);
					const preparedJournal = journal.prepareInTx(database, input.journal);

					// Phase 2: Apply BOTH issuance (+ piggybacked markPublished) and journal writes atomically!
					const { flushedPublishedMarks } = issuance.applyInTx(database, preparedIssuance);
					const appliedJournal = journal.applyInTx(database, preparedJournal);

					// Phase 3: ONE atomic synchronous=FULL SQLite COMMIT!
					database.exec("COMMIT");
					began = false;
					healthy = true;

					const committedIssuance = issuance.afterCommit(preparedIssuance);
					const committedJournal = journal.afterCommit(database, appliedJournal);
					return Object.freeze({
						commits: committedIssuance,
						journalRows: committedJournal.rows,
						...(committedJournal.nativeImage === undefined ? {} : { journalNativeImage: committedJournal.nativeImage }),
						flushedPublishedMarks,
					});
				} catch (cause) {
					if (began && database !== undefined) {
						try {
							database.exec("ROLLBACK");
						} catch {
							/* preserve primary error */
						}
						began = false;
					}
					try {
						issuance.afterRollback(database, input.issuance.scope, preparedIssuance);
					} catch {
						/* best effort */
					}
					if (database !== undefined) {
						try {
							journal.afterRollback(database, input.journal.scope);
						} catch {
							/* best effort */
						}
					}
					throw cause;
				} finally {
					if (database !== undefined) {
						if (
							healthy &&
							identity !== undefined &&
							hasActiveRoomParticipants(roomFilename) &&
							!issuance.isClosed() &&
							!journal.isClosed() &&
							!idleCoordinatorWriteConnections.has(roomFilename) &&
							(database as { isTransaction?: boolean }).isTransaction === false
						) {
							while (idleCoordinatorWriteConnections.size >= MAX_IDLE_OWNER_LOCK_CONNECTIONS) {
								const oldest = idleCoordinatorWriteConnections.entries().next();
								if (oldest.done) break;
								idleCoordinatorWriteConnections.delete(oldest.value[0]);
								try {
									oldest.value[1].database.close();
								} catch {
									/* ignore */
								}
							}
							idleCoordinatorWriteConnections.set(
								roomFilename,
								Object.freeze({ database, dev: identity.dev, ino: identity.ino, issuance, journal })
							);
						} else {
							try {
								database.close();
							} catch {
								/* ignore */
							}
						}
					}
					releaseDbGate?.();
					releaseOwnerLocks?.();
				}
			},
			captureCreatorRoomCurrencyDigest: (objectId: string): Promise<string> =>
				withNodeRoomDeferredReadSnapshot(roomFilename, (db) => computeCreatorRoomCurrencyDigestInTx(db, objectId)),
			bufferOutboxPublishedMark: (input: unknown): void => issuance.bufferOutboxPublishedMark(input),
			flushPendingPublishedMarks: (): Promise<void> => issuance.flushPendingPublishedMarks(),
			hasPendingPublishedMarks: (): boolean => issuance.hasPendingPublishedMarks(),
			pauseIdlePublishedFlush: (): (() => void) => issuance.pauseIdlePublishedFlush(),
			checkSettlementReplacementReserve: (
				input: Parameters<NodeRoomIssuanceCoordinatorParticipant["checkSettlementReplacementReserve"]>[0]
			): void => issuance.checkSettlementReplacementReserve(input),
		});
	};

	const flushStorePublishedMarks = async (issuanceStore: unknown): Promise<void> => {
		if (issuanceStore === null || typeof issuanceStore !== "object") return;
		const participant = issuanceByStore.get(issuanceStore);
		if (participant !== undefined && !participant.isClosed() && participant.hasPendingPublishedMarks()) {
			await participant.flushPendingPublishedMarks();
		}
	};

	const readMaintenanceSnapshot = async (
		liveJournalStore: unknown,
		objectId: string
	): Promise<NodeRoomMaintenanceSnapshot | undefined> => {
		if (liveJournalStore === null || typeof liveJournalStore !== "object") return undefined;
		const journal = journalByStore.get(liveJournalStore);
		if (journal === undefined || journal.isClosed()) return undefined;
		return withNodeRoomDeferredReadSnapshot(journal.roomFilename, (db) => readMaintenanceSnapshotInTx(db, objectId));
	};

	const registry: GlobalNodeRoomCoordinatorRegistry = Object.freeze({
		issuanceByStore,
		journalByStore,
		issuanceByFilename,
		resolveCoordinator,
		flushStorePublishedMarks,
		readMaintenanceSnapshot,
	});
	Object.defineProperty(globalThis, NODE_ROOM_SINGLE_COMMIT_COORDINATOR_SYMBOL, {
		configurable: false,
		enumerable: false,
		value: registry,
		writable: false,
	});
	return registry;
}

export function registerNodeRoomIssuanceParticipant(
	store: object,
	participant: NodeRoomIssuanceCoordinatorParticipant
): void {
	const registry = getOrCreateCoordinatorRegistry();
	registry.issuanceByStore.set(store, participant);
	let set = registry.issuanceByFilename.get(participant.roomFilename);
	if (set === undefined) {
		set = new Set();
		registry.issuanceByFilename.set(participant.roomFilename, set);
	}
	set.add(participant);
	retainActiveRoomParticipant(participant.roomFilename);
}

export function unregisterNodeRoomIssuanceParticipant(
	store: object,
	participant: NodeRoomIssuanceCoordinatorParticipant
): void {
	const registry = getOrCreateCoordinatorRegistry();
	registry.issuanceByStore.delete(store);
	const set = registry.issuanceByFilename.get(participant.roomFilename);
	if (set !== undefined) {
		set.delete(participant);
		if (set.size === 0) registry.issuanceByFilename.delete(participant.roomFilename);
	}
	releaseActiveRoomParticipant(participant.roomFilename);
	closeNodeRoomPooledConnections(participant.roomFilename);
}

export function registerNodeRoomJournalParticipant(
	store: object,
	participant: NodeRoomJournalCoordinatorParticipant
): void {
	const registry = getOrCreateCoordinatorRegistry();
	registry.journalByStore.set(store, participant);
	retainActiveRoomParticipant(participant.roomFilename);
}

export function unregisterNodeRoomJournalParticipant(
	store: object,
	participant: NodeRoomJournalCoordinatorParticipant
): void {
	const registry = getOrCreateCoordinatorRegistry();
	registry.journalByStore.delete(store);
	releaseActiveRoomParticipant(participant.roomFilename);
	closeNodeRoomPooledConnections(participant.roomFilename);
}

export function hasOtherNodeRoomPendingPublishedMarks(
	roomFilename: string,
	excludeParticipant?: NodeRoomIssuanceCoordinatorParticipant
): boolean {
	const registry = getOrCreateCoordinatorRegistry();
	const participants = registry.issuanceByFilename.get(resolve(roomFilename));
	if (participants === undefined || participants.size === 0) return false;
	for (const participant of participants) {
		if (participant !== excludeParticipant && !participant.isClosed() && participant.hasPendingPublishedMarks()) {
			return true;
		}
	}
	return false;
}

export async function flushOtherNodeRoomPublishedMarks(
	roomFilename: string,
	excludeParticipant?: NodeRoomIssuanceCoordinatorParticipant
): Promise<void> {
	const registry = getOrCreateCoordinatorRegistry();
	const participants = registry.issuanceByFilename.get(resolve(roomFilename));
	if (participants === undefined || participants.size === 0) return;
	for (const participant of [...participants]) {
		if (participant !== excludeParticipant && !participant.isClosed() && participant.hasPendingPublishedMarks()) {
			await participant.flushPendingPublishedMarks();
		}
	}
}

export async function flushNodeRoomPublishedMarks(roomFilename: string): Promise<void> {
	const registry = getOrCreateCoordinatorRegistry();
	const participants = registry.issuanceByFilename.get(resolve(roomFilename));
	if (participants === undefined || participants.size === 0) return;
	for (const participant of [...participants]) {
		if (!participant.isClosed() && participant.hasPendingPublishedMarks()) {
			await participant.flushPendingPublishedMarks();
		}
	}
}

export function flushNodeRoomPublishedMarksSync(roomFilename: string): void {
	const registry = getOrCreateCoordinatorRegistry();
	const participants = registry.issuanceByFilename.get(resolve(roomFilename));
	if (participants === undefined || participants.size === 0) return;
	for (const participant of [...participants]) {
		if (!participant.isClosed() && participant.hasPendingPublishedMarks()) {
			participant.flushPendingPublishedMarksSync();
		}
	}
}

export function resolveNodeRoomSingleCommitCoordinator(
	issuanceStore: unknown,
	liveJournalStore: unknown
): NodeRoomSingleCommitCoordinator | undefined {
	return getOrCreateCoordinatorRegistry().resolveCoordinator(issuanceStore, liveJournalStore);
}

export function readNodeRoomMaintenanceSnapshot(
	liveJournalStore: unknown,
	objectId: string
): Promise<NodeRoomMaintenanceSnapshot | undefined> {
	return getOrCreateCoordinatorRegistry().readMaintenanceSnapshot(liveJournalStore, objectId);
}
