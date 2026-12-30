import { CanonicalEncodingError, decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import { canonicalValuesEqual, canonicalWidth, encodeCanonicalSized } from "@ts-drp/canonical/exact";
import {
	applySettlementPlanEffect,
	applySettlementPlanEffects,
	assertDurableIssueBatchEffects,
	assertDurableIssueScope,
	assertSettlementPlanProgressTransition,
	captureDurableIssueBatchInput,
	captureSettlementPlanWriteInput,
	classifyDurableIssuanceTerminalSuppression,
	cloneDurableIssueCommit,
	cloneSettlementPlan,
	compareDurableIssuanceCompoundKeys,
	copyAndValidateDurableIssueBatch,
	copyAndValidateDurableIssueCommit,
	copyDurableIssuanceBytes,
	copyDurableIssueScope,
	copySettlementPlan,
	copySettlementPlanEffect,
	createDurableIssuanceFailure,
	DEFAULT_DURABLE_ISSUANCE_PAGE_LIMIT,
	detachIssuanceVerifiedValue,
	type DurableBuildAndSign,
	type DurableBuildAndSignBatch,
	DurableIssuanceContractError,
	DurableIssuanceInvalidArgumentError,
	type DurableIssuanceNativeOutboxRecord,
	type DurableIssuanceOutboxRecord,
	type DurableIssuanceStore,
	DurableIssuanceUnknownOutcomeError,
	durableIssueBatchFirstSequence,
	type DurableIssueBatchInput,
	durableIssueBatchMatchesIntents,
	type DurableIssueBatchSignContext,
	type DurableIssueCommit,
	type DurableIssuedRecord,
	type DurableIssueScope,
	type DurableLineage,
	durableLineageAfterBatch,
	type DurableOutboxPageInput,
	type DurableOutboxPublicationTransitionInput,
	durablePreimageMatchesScopeAndSequence,
	type DurableUnsignedBatchIntent,
	isClosedDurableIssuanceRecord,
	IssuanceVerifiedOnceBytes,
	IssuanceVerifiedOnceText,
	isValidDurableAuthorSequence,
	isValidDurableScopeField,
	MAXIMUM_DURABLE_ISSUANCE_PAGE_LIMIT,
	settlementEntrySourceRoom,
	type SettlementPlan,
	settlementPlanHasExactEffectLink,
	settlementReplacementLastLogicalTime,
} from "@ts-drp/issuance-store";
import {
	CANONICAL_SETTLEMENT_PLAN_STORAGE_KIND,
	issuanceLegacySettlementPlanEntriesJson,
} from "@ts-drp/issuance-store/maintenance";
import {
	advanceIssuanceRetirementControl,
	assertIssuanceInheritedTargetPruningAllowed,
	assertIssuanceRetirementPlanAllowed,
	assertIssuanceRetirementPreparationRows,
	assertIssuanceRetirementPruningAllowed,
	assertSettlementExpiryPublicationExclusive,
	bindDurableIssuancePruningMaintenance,
	bindDurableIssuanceSequenceBlocks,
	captureDurableIssuancePruningInput,
	captureDurableIssuanceRecoveryCensusInput,
	captureDurableIssuanceRestoredLineageFastForwardInput,
	captureIssuanceNativeSignContext,
	captureIssuanceNativeSignInput,
	captureIssuancePendingUnsignedIntent,
	captureIssuanceRetirementObject,
	captureIssuanceRetirementPreparation,
	captureReserveBlockInput,
	createDurableIssuancePruningReceipt,
	createDurableIssuancePruningState,
	createDurableIssuanceRecordPrunedError,
	createDurableIssuanceRestoredLineageFastForwardReceipt,
	createIssuanceRetirementControlRead,
	decodeDurableIssuancePreimage,
	decodeIssuanceRetirementControl,
	durableIssuanceAddressIsPruned,
	type DurableIssuanceAdoptIssuedInput,
	type DurableIssuanceAdoptIssuedResult,
	type DurableIssuanceFlushIssuedInput,
	type DurableIssuanceGapAndReserveInput,
	type DurableIssuanceGapAndReserveResult,
	type DurableIssuanceGapRange,
	durableIssuanceLineageConsumed,
	durableIssuanceLineagesEqual,
	type DurableIssuancePendingUnsignedIntent,
	type DurableIssuancePruningReceipt,
	type DurableIssuancePruningState,
	DurableIssuanceRecordPrunedError,
	type DurableIssuanceRecoveryCensus,
	type DurableIssuanceRecoveryCensusCarryLimits,
	type DurableIssuanceRecoveryCensusCurrentProbe,
	type DurableIssuanceRecoveryCensusInput,
	type DurableIssuanceRecoveryCensusReader,
	type DurableIssuanceReserveBlockInput,
	type DurableIssuanceReservedBlock,
	type DurableIssuanceRestoredLineageFastForwardReceipt,
	type DurableIssuanceRetirementControl,
	type DurableIssuanceRetirementControlRead,
	type DurableIssuanceRetirementPreparation,
	type DurableIssuanceSequenceBlockCapability,
	type DurableIssuanceSequenceBlockState,
	type DurableIssuanceSignFromBlockInput,
	encodeIssuanceRetirementControl,
	findCoveringGapRange,
	ISSUANCE_RETIREMENT_LIMITS,
	issuancePendingIntents,
	issuanceRetirementAllows,
	issuanceRetirementBytesEqual,
	issuanceRetirementCommitRows,
	issuanceRetirementFloor,
	issuanceRetirementHex,
	issuanceRetirementImage,
	issuanceRetirementImageBound,
	issuanceRetirementPreparationWithPlanRewrite,
	issuanceRetirementRefusal,
	issuanceRetirementRowFact,
	type IssuanceRetirementRowFact,
	issuanceRetirementRowFactsByRow,
	type IssuanceRetirementRows,
	issuanceRetirementTransitionPlanBefore,
	issuanceRetirementTransitionRows,
	issuanceSettlementReplacementReserveCharge,
	issuanceUnsignedBatchPostimageCharge,
	issuanceUnsignedOwnMaterialByteLength,
	issuanceUnsignedPostimageCharge,
	issuanceUnsignedPostimageWidths,
	joinIssuanceNativeSign,
	SEQUENCE_BLOCK_DEFAULT_MAX_ROW_BYTES,
	SEQUENCE_BLOCK_DEFAULT_SIZE,
	SEQUENCE_BLOCK_GAP_ROW_CHARGE_BYTES,
	SEQUENCE_BLOCK_MAX_ROW_BYTES,
	SEQUENCE_BLOCK_MAX_SIZE,
	SEQUENCE_BLOCK_MAX_UNSAVED_ROWS,
	SEQUENCE_BLOCK_MIN_MAX_ROW_BYTES,
	SEQUENCE_BLOCK_ROW_OVERHEAD_BYTES,
	sequenceBlockCapacityChargeBytes,
	settlementEntryIsAuthenticatedExpiry,
	settlementPlanPermitsAuthenticatedPruning,
	withIssuanceRetirementRowFacts,
} from "@ts-drp/issuance-store/maintenance";
import { backgroundCheckpoint } from "@ts-drp/node/cooperative-work";
import {
	digestReceivedVertexPreimage,
	openAuthorGapOperation,
	verifyReceivedVertex,
} from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import {
	roomRetentionControlDigest,
	type RoomRetentionLabels,
	type RoomRetentionProofBook,
	RoomRetentionRefusal,
} from "@ts-drp/storage/room-head";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import type { NodeNativeReadPort } from "../index.js";
import { ownWriteImageDebug } from "./journal-own-append-image.js";
import {
	enforceNativeLocalSessionFile,
	type LocalSessionLifetime,
	nativeLocalSessionSchemaRows,
} from "./local-session-lifetime.js";
import { SqliteNativeReadReservationOwner } from "./native-read-reservation.js";
import { holdNativeWriter, nativeWriterHeld, nativeWriterWaits } from "./native-writer-gate.js";
import {
	acquireNodeRoomOwnerWriteLock,
	acquireNodeRoomOwnerWriteLockSync,
	flushNodeRoomPublishedMarksSync,
	flushOtherNodeRoomPublishedMarks,
	hasOtherNodeRoomPendingPublishedMarks,
	isNodeRoomConnection,
	isNodeRoomOwnerLockHeldInProcess,
	type NodeRoomIssuanceCoordinatorParticipant,
	NodeRoomOwnerReadReservation,
	nodeRoomOwnerWriteFiles,
	type NodeRoomRetirementSession,
	type NodeRoomSingleCommitIssuanceInput,
	openNodeRoomOwnerDatabase,
	registerNodeRoomIssuanceParticipant,
	releaseNodeRoomOwnerWriteLockAfterOutcome,
	unregisterNodeRoomIssuanceParticipant,
	verifyNodeRoomDatabaseCatalog,
} from "./room-database.js";
import {
	chargeRetentionRow,
	type NodeRoomRetentionSection,
	type NodeRoomRetentionSectionDraft,
	type NodeRoomRetentionTarget,
	RETENTION_ABSENT_BASE,
	retentionStale,
	retentionValueDigest,
} from "./room-retention.js";
import { sqliteFilename } from "./sqlite-filename.js";
import { iterateSqliteRows } from "./sqlite-iterator.js";
import {
	beginWriteTransaction,
	connectionRevision,
	HeldRevision,
	RevisionReadMemo,
	sameReadResult,
} from "./sqlite-revision.js";
import {
	configuredStatement as rawConfiguredStatement,
	iterationStatement as rawIterationStatement,
} from "./sqlite-statement-cache.js";
import { enterWalMode } from "./sqlite-wal.js";

function issuanceSql(database: DatabaseSync, sql: string): string {
	if (!isNodeRoomConnection(database)) return sql;
	return sql
		.replace(/\b(FROM|INTO|UPDATE|TABLE|JOIN)\s+(main\.)?lineages\b/gu, "$1 $2issuance_lineages")
		.replace(/\blineages\./gu, "issuance_lineages.")
		.replace(/\bissued_records\b/gu, "issuance_issued_records")
		.replace(/\bsettlement_plans\b/gu, "issuance_settlement_plans")
		.replace(/\bretirement_controls\b/gu, "issuance_retirement_controls")
		.replace(/\bretirement_plan_before\b/gu, "issuance_retirement_plan_before")
		.replace(/\bsequence_block_lineages\b/gu, "issuance_sequence_block_lineages")
		.replace(/\bsequence_block_gaps\b/gu, "issuance_sequence_block_gaps");
}

function configuredStatement(database: DatabaseSync, sql: string): StatementSync {
	return rawConfiguredStatement(database, issuanceSql(database, sql));
}

function iterationStatement(database: DatabaseSync, sql: string): StatementSync {
	return rawIterationStatement(database, issuanceSql(database, sql));
}

const DATABASE_SUFFIX = ".drp-issuance-v1.sqlite";
const SCHEMA_VERSION = 6;
const SEQUENCE_BLOCKS_SCHEMA_VERSION = 7;
const PAGE_SIZE = 4096;
const BUSY_TIMEOUT = 1000;

const LINEAGES_V1_DDL =
	"CREATE TABLE lineages (\n  object_id TEXT NOT NULL,\n  author TEXT NOT NULL,\n  next INTEGER NOT NULL CHECK(next BETWEEN 0 AND 9007199254740991),\n  exhausted INTEGER NOT NULL CHECK(exhausted IN (0,1)),\n  PRIMARY KEY (object_id,author)\n) WITHOUT ROWID";
const LINEAGES_V4_DDL =
	"CREATE TABLE lineages (\n  object_id TEXT NOT NULL,\n  author TEXT NOT NULL,\n  next INTEGER NOT NULL CHECK(next BETWEEN 0 AND 9007199254740991),\n  exhausted INTEGER NOT NULL CHECK(exhausted IN (0,1)),\n  pruned_through_author_sequence INTEGER CHECK(pruned_through_author_sequence IS NULL OR pruned_through_author_sequence BETWEEN 0 AND 9007199254740991),\n  PRIMARY KEY (object_id,author)\n) WITHOUT ROWID";
const LINEAGES_DDL =
	"CREATE TABLE lineages (\n  object_id TEXT NOT NULL,\n  author TEXT NOT NULL,\n  next INTEGER NOT NULL CHECK(next BETWEEN 0 AND 9007199254740991),\n  exhausted INTEGER NOT NULL CHECK(exhausted IN (0,1)),\n  pruned_through_author_sequence INTEGER CHECK(pruned_through_author_sequence IS NULL OR pruned_through_author_sequence BETWEEN 0 AND 9007199254740991),\n  pending_unsigned BLOB CHECK(pending_unsigned IS NULL OR (typeof(pending_unsigned) = 'blob' AND length(pending_unsigned) > 0)),\n  PRIMARY KEY (object_id,author)\n) WITHOUT ROWID";
const ISSUED_RECORDS_DDL =
	"CREATE TABLE issued_records (\n  object_id TEXT NOT NULL,\n  author TEXT NOT NULL,\n  author_sequence INTEGER NOT NULL CHECK(author_sequence BETWEEN 0 AND 9007199254740991),\n  canonical_preimage BLOB NOT NULL CHECK(typeof(canonical_preimage) = 'blob' AND length(canonical_preimage) > 0),\n  digest BLOB NOT NULL CHECK(typeof(digest) = 'blob' AND length(digest) > 0),\n  signature BLOB NOT NULL CHECK(typeof(signature) = 'blob' AND length(signature) > 0),\n  PRIMARY KEY (object_id,author,author_sequence)\n) WITHOUT ROWID";
const ISSUANCE_OUTBOX_DDL =
	"CREATE TABLE issuance_outbox (\n  object_id TEXT NOT NULL,\n  author TEXT NOT NULL,\n  author_sequence INTEGER NOT NULL CHECK(author_sequence BETWEEN 0 AND 9007199254740991),\n  digest BLOB NOT NULL CHECK(typeof(digest) = 'blob' AND length(digest) > 0),\n  publish_state TEXT NOT NULL CHECK(publish_state IN ('pending','published')),\n  PRIMARY KEY (object_id,author,author_sequence)\n) WITHOUT ROWID";
const SETTLEMENT_PLANS_DDL =
	"CREATE TABLE settlement_plans (\n  object_id TEXT NOT NULL,\n  author TEXT NOT NULL,\n  revision INTEGER NOT NULL CHECK(revision BETWEEN 0 AND 9007199254740991),\n  fence_sequence INTEGER CHECK(fence_sequence IS NULL OR fence_sequence BETWEEN 0 AND 9007199254740991),\n  entries_json TEXT NOT NULL CHECK(typeof(entries_json) = 'text' AND length(entries_json) > 0),\n  PRIMARY KEY (object_id,author)\n) WITHOUT ROWID";

const V3_DDL = Object.freeze([LINEAGES_DDL, ISSUED_RECORDS_DDL, ISSUANCE_OUTBOX_DDL, SETTLEMENT_PLANS_DDL] as const);
const V3_EXPECTED_CATALOG = Object.freeze([
	Object.freeze({ name: "issuance_outbox", sql: ISSUANCE_OUTBOX_DDL, type: "table" }),
	Object.freeze({ name: "issued_records", sql: ISSUED_RECORDS_DDL, type: "table" }),
	Object.freeze({ name: "lineages", sql: LINEAGES_V4_DDL, type: "table" }),
	Object.freeze({ name: "settlement_plans", sql: SETTLEMENT_PLANS_DDL, type: "table" }),
] as const);

const RETIREMENT_DDL =
	"CREATE TABLE retirement_controls (object_id TEXT PRIMARY KEY NOT NULL, record BLOB NOT NULL) WITHOUT ROWID";
const RETIREMENT_TRIGGERS = ["lineages", "issued_records", "issuance_outbox", "settlement_plans"]
	.flatMap((table) =>
		["INSERT", "UPDATE", "DELETE"].map((op) => {
			const name = `issuance_retirement_${table}_${op.toLowerCase()}`;
			const row = op === "DELETE" ? "OLD" : "NEW";
			const address =
				table === "issued_records" && op !== "DELETE"
					? ` OR issuance_retirement_record(${row}.object_id,${row}.author,${row}.author_sequence,${row}.canonical_preimage,${row}.digest) != 1`
					: "";
			return {
				name,
				table,
				sql: `CREATE TRIGGER ${name} BEFORE ${op} ON ${table} WHEN issuance_retirement_connection(${row}.object_id) != 1${address} BEGIN SELECT RAISE(ABORT, 'issuance retirement fence'); END`,
			};
		})
	)
	.sort((a, b) => a.name.localeCompare(b.name));
/**
 * Schema 6 (rule A, issuance-image-capacity.qnt): one side row per object holding the exact BEFORE
 * plan images of the completed control-2 preparation (issuanceRetirementPlanBeforeRecord). It sits
 * outside the census and the control and is read only to reconstruct the committed source. Schema 5
 * reopens by adding the empty table; older code refuses schema 6 (ISSUANCE_UNSUPPORTED_SCHEMA).
 */
const PLAN_BEFORE_DDL =
	"CREATE TABLE retirement_plan_before (object_id TEXT PRIMARY KEY NOT NULL, record BLOB NOT NULL) WITHOUT ROWID";
/**
 * Schema 7 (Owner #35, Track 2b SB2): lazy upgrade on first `reserveBlock`.
 * Stores per-scope `issued_through` watermark and G22 capacity pre-charge plus durable gap ranges
 * (`$drp.author-gap.v1`). Non-sequence-block stores remain at schema 6 unchanged; older v6 readers
 * refuse schema 7 fail-closed (ISSUANCE_UNSUPPORTED_SCHEMA, G16/G25).
 */
const SEQUENCE_BLOCK_LINEAGES_DDL =
	"CREATE TABLE sequence_block_lineages (\n  object_id TEXT NOT NULL,\n  author TEXT NOT NULL,\n  issued_through INTEGER NOT NULL CHECK(issued_through BETWEEN 0 AND 9007199254740991),\n  reserved_max_row_bytes INTEGER NOT NULL CHECK(reserved_max_row_bytes BETWEEN 256 AND 16384),\n  reserved_capacity_bytes INTEGER NOT NULL CHECK(reserved_capacity_bytes >= 0),\n  PRIMARY KEY (object_id,author)\n) WITHOUT ROWID";
const SEQUENCE_BLOCK_GAPS_DDL =
	"CREATE TABLE sequence_block_gaps (\n  object_id TEXT NOT NULL,\n  author TEXT NOT NULL,\n  gap_from INTEGER NOT NULL CHECK(gap_from BETWEEN 0 AND 9007199254740991),\n  gap_to INTEGER NOT NULL CHECK(gap_to BETWEEN 1 AND 9007199254740991 AND gap_from < gap_to),\n  gap_sequence INTEGER NOT NULL CHECK(gap_sequence BETWEEN 1 AND 9007199254740991 AND gap_to <= gap_sequence),\n  max_row_bytes INTEGER NOT NULL CHECK(max_row_bytes BETWEEN 256 AND 16384),\n  PRIMARY KEY (object_id,author,gap_from)\n) WITHOUT ROWID";
const V7_RETIREMENT_TRIGGERS = ["sequence_block_gaps", "sequence_block_lineages"]
	.flatMap((table) =>
		["INSERT", "UPDATE", "DELETE"].map((op) => {
			const name = `issuance_retirement_${table}_${op.toLowerCase()}`;
			const row = op === "DELETE" ? "OLD" : "NEW";
			return {
				name,
				table,
				sql: `CREATE TRIGGER ${name} BEFORE ${op} ON ${table} WHEN issuance_retirement_connection(${row}.object_id) != 1 BEGIN SELECT RAISE(ABORT, 'issuance retirement fence'); END`,
			};
		})
	)
	.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
const V7_UPGRADE_DDL = [
	SEQUENCE_BLOCK_LINEAGES_DDL,
	SEQUENCE_BLOCK_GAPS_DDL,
	...V7_RETIREMENT_TRIGGERS.map((t) => t.sql),
] as const;
const DDL = [...V3_DDL, RETIREMENT_DDL, PLAN_BEFORE_DDL, ...RETIREMENT_TRIGGERS.map((t) => t.sql)];
const V5_EXPECTED_CATALOG = [
	...V3_EXPECTED_CATALOG.map((row) => (row.name === "lineages" ? { ...row, sql: LINEAGES_DDL } : row)),
	{ name: "retirement_controls", sql: RETIREMENT_DDL, type: "table" },
]
	.sort((a, b) => a.name.localeCompare(b.name))
	.concat(RETIREMENT_TRIGGERS.map((t) => ({ name: t.name, sql: t.sql, type: "trigger", table: t.table })));
const EXPECTED_CATALOG = [
	...V3_EXPECTED_CATALOG.map((row) => (row.name === "lineages" ? { ...row, sql: LINEAGES_DDL } : row)),
	{ name: "retirement_controls", sql: RETIREMENT_DDL, type: "table" },
	{ name: "retirement_plan_before", sql: PLAN_BEFORE_DDL, type: "table" },
]
	.sort((a, b) => a.name.localeCompare(b.name))
	.concat(RETIREMENT_TRIGGERS.map((t) => ({ name: t.name, sql: t.sql, type: "trigger", table: t.table })));
const V7_EXPECTED_CATALOG = [
	...V3_EXPECTED_CATALOG.map((row) => (row.name === "lineages" ? { ...row, sql: LINEAGES_DDL } : row)),
	{ name: "retirement_controls", sql: RETIREMENT_DDL, type: "table" },
	{ name: "retirement_plan_before", sql: PLAN_BEFORE_DDL, type: "table" },
	{ name: "sequence_block_gaps", sql: SEQUENCE_BLOCK_GAPS_DDL, type: "table" },
	{ name: "sequence_block_lineages", sql: SEQUENCE_BLOCK_LINEAGES_DDL, type: "table" },
]
	.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
	.concat(
		[...RETIREMENT_TRIGGERS, ...V7_RETIREMENT_TRIGGERS]
			.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
			.map((t) => ({ name: t.name, sql: t.sql, type: "trigger", table: t.table }))
	);
const V4_EXPECTED_CATALOG = V5_EXPECTED_CATALOG.map((row) =>
	row.name === "lineages" ? { ...row, sql: LINEAGES_V4_DDL } : row
);

const V2_EXPECTED_CATALOG = Object.freeze([
	Object.freeze({ name: "issuance_outbox", sql: ISSUANCE_OUTBOX_DDL, type: "table" }),
	Object.freeze({ name: "issued_records", sql: ISSUED_RECORDS_DDL, type: "table" }),
	Object.freeze({ name: "lineages", sql: LINEAGES_V4_DDL, type: "table" }),
] as const);
const V1_EXPECTED_CATALOG = Object.freeze([
	Object.freeze({ name: "issuance_outbox", sql: ISSUANCE_OUTBOX_DDL, type: "table" }),
	Object.freeze({ name: "issued_records", sql: ISSUED_RECORDS_DDL, type: "table" }),
	Object.freeze({ name: "lineages", sql: LINEAGES_V1_DDL, type: "table" }),
] as const);

interface NativeLineage extends DurableLineage {
	readonly pendingUnsigned?: DurableIssuancePendingUnsignedIntent;
	readonly present: boolean;
	readonly prunedThroughAuthorSequence: number | null;
}

interface NativeLineageRow extends DurableIssueScope, NativeLineage {}

interface NativeIssuedRow extends DurableIssueScope {
	readonly authorSequence: number;
	readonly canonicalPreimageBytes: Uint8Array;
	readonly digest: Uint8Array;
	readonly signature: Uint8Array;
}

interface NativeOutboxRow extends DurableIssueScope {
	readonly authorSequence: number;
	readonly digest: Uint8Array;
	readonly publishState: "pending" | "published";
}

interface TerminalReadback {
	readonly issuedRecord: DurableIssuedRecord | null;
	readonly lineage: DurableLineage;
	readonly outboxRecord: DurableIssuanceNativeOutboxRecord | null;
	readonly prunedThroughAuthorSequence: number | null;
}

interface StoredSequenceBlockLineage {
	readonly issuedThrough: number;
	readonly reservedCapacityBytes: number;
	readonly reservedMaxRowBytes: number;
	readonly strictOnly: boolean;
}

interface StoredSequenceBlockGap extends DurableIssuanceGapRange {
	readonly maxRowBytes: number;
}

interface ActiveInMemoryBlock {
	cursor: number;
	readonly from: number;
	readonly maxRowBytes: number;
	readonly reservedBytes: number;
	readonly scope: DurableIssueScope;
	readonly to: number;
	readonly unsaved: DurableIssueCommit[];
}

function isV7SequenceBlockStore(database: DatabaseSync): boolean {
	return isNodeRoomConnection(database) || scalar(database, "PRAGMA user_version") === SEQUENCE_BLOCKS_SCHEMA_VERSION;
}

function sequenceBlockScopeKey(scope: DurableIssueScope): string {
	return JSON.stringify([scope.objectId, scope.author]);
}

const strictOnlyColumnCache = new WeakMap<DatabaseSync, boolean>();

function hasSequenceBlockStrictOnlyColumn(database: DatabaseSync): boolean {
	const cached = strictOnlyColumnCache.get(database);
	if (cached !== undefined) return cached;
	if (!isNodeRoomConnection(database)) {
		strictOnlyColumnCache.set(database, false);
		return false;
	}
	const cols = database.prepare("PRAGMA table_info(issuance_sequence_block_lineages)").all() as Array<{
		name?: unknown;
	}>;
	const present = cols.some((col) => col.name === "strict_only");
	strictOnlyColumnCache.set(database, present);
	return present;
}

function readSequenceBlockLineage(database: DatabaseSync, scope: DurableIssueScope): StoredSequenceBlockLineage | null {
	if (!isV7SequenceBlockStore(database)) return null;
	const withStrictOnly = hasSequenceBlockStrictOnlyColumn(database);
	const row = configuredStatement(
		database,
		withStrictOnly
			? "SELECT issued_through,reserved_max_row_bytes,reserved_capacity_bytes,strict_only FROM sequence_block_lineages WHERE object_id=? AND author=?"
			: "SELECT issued_through,reserved_max_row_bytes,reserved_capacity_bytes FROM sequence_block_lineages WHERE object_id=? AND author=?"
	).get(scope.objectId, scope.author) as
		| {
				issued_through?: unknown;
				reserved_max_row_bytes?: unknown;
				reserved_capacity_bytes?: unknown;
				strict_only?: unknown;
		  }
		| undefined;
	if (row === undefined) return null;
	if (
		!isValidDurableAuthorSequence(row.issued_through) ||
		typeof row.reserved_max_row_bytes !== "number" ||
		!Number.isSafeInteger(row.reserved_max_row_bytes) ||
		row.reserved_max_row_bytes < SEQUENCE_BLOCK_MIN_MAX_ROW_BYTES ||
		row.reserved_max_row_bytes > SEQUENCE_BLOCK_MAX_ROW_BYTES ||
		typeof row.reserved_capacity_bytes !== "number" ||
		!Number.isSafeInteger(row.reserved_capacity_bytes) ||
		row.reserved_capacity_bytes < 0 ||
		(withStrictOnly && row.strict_only !== 0 && row.strict_only !== 1)
	) {
		throw failure("ISSUANCE_RECOVERY_CORRUPT", "stored sequence-block lineage is malformed");
	}
	return {
		issuedThrough: row.issued_through,
		reservedCapacityBytes: row.reserved_capacity_bytes,
		reservedMaxRowBytes: row.reserved_max_row_bytes,
		strictOnly: withStrictOnly && row.strict_only === 1,
	};
}

function readSequenceBlockGaps(database: DatabaseSync, scope: DurableIssueScope): readonly StoredSequenceBlockGap[] {
	if (!isV7SequenceBlockStore(database)) return [];
	const rows = configuredStatement(
		database,
		"SELECT gap_from,gap_to,gap_sequence,max_row_bytes FROM sequence_block_gaps WHERE object_id=? AND author=? ORDER BY gap_from"
	).all(scope.objectId, scope.author) as readonly {
		gap_from?: unknown;
		gap_to?: unknown;
		gap_sequence?: unknown;
		max_row_bytes?: unknown;
	}[];
	const result: StoredSequenceBlockGap[] = [];
	for (const row of rows) {
		if (
			!isValidDurableAuthorSequence(row.gap_from) ||
			!isValidDurableAuthorSequence(row.gap_to) ||
			!isValidDurableAuthorSequence(row.gap_sequence) ||
			row.gap_from >= row.gap_to ||
			row.gap_to > row.gap_sequence ||
			typeof row.max_row_bytes !== "number" ||
			!Number.isSafeInteger(row.max_row_bytes) ||
			row.max_row_bytes < SEQUENCE_BLOCK_MIN_MAX_ROW_BYTES ||
			row.max_row_bytes > SEQUENCE_BLOCK_MAX_ROW_BYTES
		) {
			throw failure("ISSUANCE_RECOVERY_CORRUPT", "stored sequence-block gap range is malformed");
		}
		result.push(
			Object.freeze({
				from: row.gap_from,
				gapSequence: row.gap_sequence,
				maxRowBytes: row.max_row_bytes,
				to: row.gap_to,
			})
		);
	}
	return result;
}

function computeSequenceBlockObjectUsage(
	database: DatabaseSync,
	objectId: string,
	excludeOpenTailScope?: DurableIssueScope
): Readonly<{ readonly totalBytes: number; readonly totalRows: number }> {
	const tables = ["lineages", "issued_records", "issuance_outbox", "settlement_plans"] as const;
	let totalRows = 0;
	for (const table of tables) {
		const count = (
			configuredStatement(database, `SELECT count(*) AS n FROM ${table} WHERE object_id=?`).get(objectId) as {
				n?: unknown;
			}
		)?.n;
		if (typeof count !== "number") throw issuanceRetirementRefusal("issuance capacity census unreadable");
		totalRows += count;
	}
	const issuedBytes = Number(
		(
			configuredStatement(
				database,
				"SELECT coalesce(sum(length(canonical_preimage)+length(digest)+length(signature)),0) AS n FROM issued_records WHERE object_id=?"
			).get(objectId) as { n?: unknown }
		)?.n ?? 0
	);
	const planBytes = Number(
		(
			configuredStatement(
				database,
				"SELECT coalesce(sum(length(CAST(entries_json AS BLOB))),0) AS n FROM settlement_plans WHERE object_id=?"
			).get(objectId) as { n?: unknown }
		)?.n ?? 0
	);
	const pendingBytes = Number(
		(
			configuredStatement(
				database,
				"SELECT coalesce(sum(length(pending_unsigned)),0) AS n FROM lineages WHERE object_id=?"
			).get(objectId) as { n?: unknown }
		)?.n ?? 0
	);
	let totalBytes = issuedBytes + planBytes + pendingBytes;
	if (isV7SequenceBlockStore(database)) {
		const openTails = configuredStatement(
			database,
			"SELECT sb.author,sb.issued_through,sb.reserved_capacity_bytes,l.next FROM sequence_block_lineages sb JOIN lineages l ON l.object_id=sb.object_id AND l.author=sb.author WHERE sb.object_id=?"
		).all(objectId) as unknown as readonly {
			author: string;
			issued_through: number;
			next: number;
			reserved_capacity_bytes: number;
		}[];
		for (const tail of openTails) {
			if (
				excludeOpenTailScope !== undefined &&
				excludeOpenTailScope.objectId === objectId &&
				excludeOpenTailScope.author === tail.author
			) {
				continue;
			}
			const rem = Math.max(0, tail.next - tail.issued_through);
			if (rem > 0) {
				totalRows += rem * 2 + 2;
				totalBytes += tail.reserved_capacity_bytes;
			}
		}
		const gapRows = configuredStatement(
			database,
			"SELECT author,gap_from,gap_to,max_row_bytes FROM sequence_block_gaps WHERE object_id=?"
		).all(objectId) as unknown as readonly {
			author: string;
			gap_from: number;
			gap_to: number;
			max_row_bytes: number;
		}[];
		for (const gap of gapRows) {
			const adopted = Number(
				(
					configuredStatement(
						database,
						"SELECT count(*) AS n FROM issued_records WHERE object_id=? AND author=? AND author_sequence >= ? AND author_sequence < ?"
					).get(objectId, gap.author, gap.gap_from, gap.gap_to) as { n?: unknown }
				)?.n ?? 0
			);
			const unadopted = Math.max(0, gap.gap_to - gap.gap_from - adopted);
			totalRows += unadopted * 2;
			totalBytes += unadopted * (gap.max_row_bytes + SEQUENCE_BLOCK_ROW_OVERHEAD_BYTES);
		}
	}
	return { totalBytes, totalRows };
}

function invalid(message: string): DurableIssuanceInvalidArgumentError {
	return new DurableIssuanceInvalidArgumentError(message);
}

function failure(
	code: Exclude<DurableIssuanceContractError["code"], "ISSUANCE_INVALID_ARGUMENT" | "ISSUANCE_OUTCOME_UNKNOWN">,
	message: string
): DurableIssuanceContractError {
	return createDurableIssuanceFailure(code, message);
}

function releaseIssueWriter(
	release: (() => void) | undefined,
	cleanup: unknown,
	failure?: { operation: "issue" | "batch"; cause: unknown }
): void {
	release?.();
	if (cleanup === undefined) return;
	if (failure === undefined) throw cleanup;
	throw new AggregateError([failure.cause, cleanup], `native ${failure.operation} and release failed`, {
		cause: failure.cause,
	});
}

function errorNumber(error: unknown): number | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const value = Reflect.get(error, "errcode");
	return typeof value === "number" ? value : undefined;
}

function errorText(error: unknown): string {
	if (error instanceof Error) return `${error.message} ${String(Reflect.get(error, "errstr") ?? "")}`;
	return String(error);
}

function mapSubstrate(error: unknown, message: string, fallback: "permanent" | "transient" = "transient"): Error {
	if (
		error instanceof DurableIssuanceContractError ||
		error instanceof DurableIssuanceInvalidArgumentError ||
		error instanceof DurableIssuanceRecordPrunedError
	) {
		return error;
	}
	const number = errorNumber(error);
	const text = errorText(error);
	// Diagnostics only: the substrate error stays reachable as `cause` (the message is unchanged).
	const failure = createDurableIssuanceFailure(
		"ISSUANCE_SUBSTRATE_FAILURE",
		message,
		number === 5 || number === 6 || /\b(?:busy|locked)\b/iu.test(text)
			? "transient"
			: number === 7 || number === 13 || /\b(?:full|no memory|out of memory)\b/iu.test(text)
				? "resource-exhausted"
				: fallback
	);
	Object.defineProperty(failure, "cause", { configurable: true, enumerable: false, value: error, writable: true });
	return failure;
}

function capturePrimaryFilename(value: unknown): { primaryFilename: string; initialization: "create" | "reopen" } {
	try {
		if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid("options must be plain");
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) throw invalid("options must be plain");
		const keys = Reflect.ownKeys(value);
		if (
			!keys.includes("primaryFilename") ||
			keys.some((key) => key !== "primaryFilename" && key !== "initialization")
		) {
			throw invalid("options must contain primaryFilename and optional initialization");
		}
		const mode = Object.getOwnPropertyDescriptor(value, "initialization");
		if (
			mode !== undefined &&
			(!("value" in mode) || !mode.enumerable || (mode.value !== "create" && mode.value !== "reopen"))
		)
			throw invalid("initialization must be create or reopen");
		const descriptor = Object.getOwnPropertyDescriptor(value, "primaryFilename");
		if (descriptor === undefined || !("value" in descriptor) || !descriptor.enumerable) {
			throw invalid("primaryFilename must be an enumerable data property");
		}
		if (typeof descriptor.value !== "string" || descriptor.value.length === 0 || descriptor.value.includes("\0")) {
			throw invalid("primaryFilename must be a representable non-empty primitive string");
		}
		return { primaryFilename: descriptor.value, initialization: mode?.value ?? "create" };
	} catch (error) {
		if (error instanceof DurableIssuanceInvalidArgumentError) throw error;
		throw invalid("options could not be inspected as a closed record");
	}
}

/** A readBigInts=false statement for one iterateSqliteRows iteration (exclusively checked out). */
function statement(database: DatabaseSync, sql: string): StatementSync {
	return iterationStatement(database, sql);
}

function scalar(database: DatabaseSync, sql: string): unknown {
	const row = configuredStatement(database, sql).get();
	return row === undefined ? undefined : Object.values(row)[0];
}

function catalog(database: DatabaseSync): readonly Record<string, unknown>[] {
	return nativeLocalSessionSchemaRows(
		database,
		configuredStatement(database, "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all()
	);
}

function catalogMatches(
	rows: readonly Record<string, unknown>[],
	expectedCatalog: readonly Readonly<{ name: string; sql: string; type: string; table?: string }>[] = EXPECTED_CATALOG
): boolean {
	return (
		rows.length === expectedCatalog.length &&
		rows.every((row, index) => {
			const expected = expectedCatalog[index];
			return (
				expected !== undefined &&
				row.type === expected.type &&
				row.name === expected.name &&
				row.tbl_name === (expected.table ?? expected.name) &&
				row.sql === expected.sql
			);
		})
	);
}

function unsupported(message: string): DurableIssuanceContractError {
	return failure("ISSUANCE_UNSUPPORTED_SCHEMA", message);
}

function schemaAuthorityMatches(database: DatabaseSync): boolean {
	if (isNodeRoomConnection(database)) return verifyNodeRoomDatabaseCatalog(database);
	const version = scalar(database, "PRAGMA user_version");
	const rows = catalog(database);
	return (
		(version === SCHEMA_VERSION && catalogMatches(rows, EXPECTED_CATALOG)) ||
		(version === SEQUENCE_BLOCKS_SCHEMA_VERSION && catalogMatches(rows, V7_EXPECTED_CATALOG))
	);
}

function verifyAuthority(database: DatabaseSync): void {
	if (isNodeRoomConnection(database)) {
		if (scalar(database, "PRAGMA busy_timeout") !== BUSY_TIMEOUT || !verifyNodeRoomDatabaseCatalog(database))
			throw unsupported("issuance SQLite authority is unsupported");
		return;
	}
	if (
		scalar(database, "PRAGMA busy_timeout") !== BUSY_TIMEOUT ||
		scalar(database, "PRAGMA synchronous") !== 2 ||
		scalar(database, "PRAGMA page_size") !== PAGE_SIZE ||
		String(scalar(database, "PRAGMA journal_mode")).toLowerCase() !== "wal" ||
		!schemaAuthorityMatches(database)
	) {
		throw unsupported("issuance SQLite authority is unsupported");
	}
}

function migrateUnsignedLineage(database: DatabaseSync): void {
	database.exec("ALTER TABLE lineages RENAME TO lineages_v4");
	database.exec(LINEAGES_DDL);
	database.exec(
		"INSERT INTO lineages (object_id,author,next,exhausted,pruned_through_author_sequence) SELECT object_id,author,next,exhausted,pruned_through_author_sequence FROM lineages_v4"
	);
	database.exec("DROP TABLE lineages_v4");
}

function admit(database: DatabaseSync, initialization: "create" | "reopen" = "create"): void {
	if (scalar(database, "PRAGMA busy_timeout") !== BUSY_TIMEOUT) {
		throw failure("ISSUANCE_DURABILITY_UNAVAILABLE", "SQLite busy timeout could not be established");
	}
	database.exec("PRAGMA synchronous=FULL");
	if (scalar(database, "PRAGMA synchronous") !== 2) {
		throw failure("ISSUANCE_DURABILITY_UNAVAILABLE", "SQLite FULL synchronous mode could not be established");
	}
	if (initialization === "reopen") {
		verifyAuthority(database);
		return;
	}

	const initialCatalog = catalog(database);
	const initialVersion = scalar(database, "PRAGMA user_version");
	const initiallyFresh = initialCatalog.length === 0 && initialVersion === 0;
	if (initiallyFresh) {
		database.exec(`PRAGMA page_size=${PAGE_SIZE}`);
		if (scalar(database, "PRAGMA page_size") !== PAGE_SIZE) {
			throw failure("ISSUANCE_DURABILITY_UNAVAILABLE", "SQLite page size could not be established");
		}
		if (enterWalMode(database, BUSY_TIMEOUT) !== "wal") {
			throw failure("ISSUANCE_DURABILITY_UNAVAILABLE", "SQLite WAL mode could not be established");
		}
	} else if (
		scalar(database, "PRAGMA page_size") !== PAGE_SIZE ||
		String(scalar(database, "PRAGMA journal_mode")).toLowerCase() !== "wal"
	) {
		throw unsupported("existing issuance SQLite authority is unsupported");
	}
	beginWriteTransaction(database);
	try {
		const lockedCatalog = catalog(database);
		const lockedVersion = scalar(database, "PRAGMA user_version");
		if (lockedCatalog.length === 0 && lockedVersion === 0) {
			for (const sql of DDL) database.exec(sql);
			database.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
		} else if (lockedVersion === 1 && catalogMatches(lockedCatalog, V1_EXPECTED_CATALOG)) {
			database.exec("ALTER TABLE lineages RENAME TO lineages_v1");
			database.exec(LINEAGES_DDL);
			database.exec(
				"INSERT INTO lineages (object_id,author,next,exhausted,pruned_through_author_sequence) SELECT object_id,author,next,exhausted,NULL FROM lineages_v1"
			);
			database.exec("DROP TABLE lineages_v1");
			database.exec(SETTLEMENT_PLANS_DDL);
			database.exec(RETIREMENT_DDL);
			database.exec(PLAN_BEFORE_DDL);
			for (const t of RETIREMENT_TRIGGERS) database.exec(t.sql);
			database.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
		} else if (lockedVersion === 2 && catalogMatches(lockedCatalog, V2_EXPECTED_CATALOG)) {
			migrateUnsignedLineage(database);
			database.exec(SETTLEMENT_PLANS_DDL);
			database.exec(RETIREMENT_DDL);
			database.exec(PLAN_BEFORE_DDL);
			for (const t of RETIREMENT_TRIGGERS) database.exec(t.sql);
			database.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
		} else if (lockedVersion === 3 && catalogMatches(lockedCatalog, V3_EXPECTED_CATALOG)) {
			migrateUnsignedLineage(database);
			database.exec(RETIREMENT_DDL);
			database.exec(PLAN_BEFORE_DDL);
			for (const t of RETIREMENT_TRIGGERS) database.exec(t.sql);
			database.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
		} else if (lockedVersion === 4 && catalogMatches(lockedCatalog, V4_EXPECTED_CATALOG)) {
			for (const trigger of RETIREMENT_TRIGGERS) database.exec(`DROP TRIGGER ${trigger.name}`);
			migrateUnsignedLineage(database);
			for (const trigger of RETIREMENT_TRIGGERS) database.exec(trigger.sql);
			database.exec(PLAN_BEFORE_DDL);
			database.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
		} else if (lockedVersion === 5 && catalogMatches(lockedCatalog, V5_EXPECTED_CATALOG)) {
			database.exec(PLAN_BEFORE_DDL);
			database.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
		} else if (lockedVersion === SEQUENCE_BLOCKS_SCHEMA_VERSION && catalogMatches(lockedCatalog, V7_EXPECTED_CATALOG)) {
			// Sequence-block-enabled store stays at schema 7 (never downgrades to 6).
		} else if (lockedVersion !== SCHEMA_VERSION || !catalogMatches(lockedCatalog)) {
			throw unsupported("existing issuance SQLite authority is unsupported");
		}
		if (!schemaAuthorityMatches(database)) {
			throw unsupported("issuance SQLite authority did not match its exact v3 schema");
		}
		database.exec("COMMIT");
	} catch (error) {
		try {
			database.exec("ROLLBACK");
		} catch {
			// Preserve the admission failure.
		}
		throw error;
	}
	verifyAuthority(database);
}

// Fast exact structural equality of a caller-supplied census `left` against our private detached
// `baseline` (`right`). Invokes zero getters on `left`; falls back to canonicalValuesEqual on any
// exotic shape, mismatched key order, or deep nesting.
function samePlainCensusValue(left: unknown, right: unknown, depth = 0): boolean {
	if (depth > 32) return canonicalValuesEqual(left, right);
	if (left === right) {
		if (typeof left === "number")
			return Number.isFinite(left) && (!Number.isInteger(left) || Number.isSafeInteger(left));
		if (left === null || typeof left === "boolean" || typeof left === "string") return true;
		return canonicalValuesEqual(left, right);
	}
	if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
	if (left instanceof Uint8Array || right instanceof Uint8Array) {
		if (
			!(left instanceof Uint8Array) ||
			!(right instanceof Uint8Array) ||
			Object.getPrototypeOf(left) !== Uint8Array.prototype ||
			Object.hasOwn(left, "buffer") ||
			Object.hasOwn(left, "byteLength") ||
			Object.hasOwn(left, "byteOffset") ||
			Object.hasOwn(left, "length")
		) {
			return canonicalValuesEqual(left, right);
		}
		return issuanceRetirementBytesEqual(left, right);
	}
	if (Array.isArray(right)) {
		if (!Array.isArray(left) || Object.getPrototypeOf(left) !== Array.prototype)
			return canonicalValuesEqual(left, right);
		if (left.length !== right.length) return false;
		for (let index = 0; index < left.length; index++) {
			const ld = Reflect.getOwnPropertyDescriptor(left, index);
			if (ld === undefined || !Object.hasOwn(ld, "value")) return canonicalValuesEqual(left, right);
			if (!samePlainCensusValue(ld.value, right[index], depth + 1)) return false;
		}
		return true;
	}
	const leftProto: unknown = Object.getPrototypeOf(left);
	if (leftProto !== Object.prototype && leftProto !== null) return canonicalValuesEqual(left, right);
	const leftKeys = Reflect.ownKeys(left);
	const rightRecord = right as Record<string, unknown>;
	const rightKeys = Object.keys(rightRecord);
	if (leftKeys.length !== rightKeys.length) return canonicalValuesEqual(left, right);
	for (let index = 0; index < leftKeys.length; index++) {
		const key = leftKeys[index];
		if (typeof key !== "string" || key !== rightKeys[index]) return canonicalValuesEqual(left, right);
		const ld = Reflect.getOwnPropertyDescriptor(left, key);
		if (ld === undefined || !ld.enumerable || !Object.hasOwn(ld, "value")) return canonicalValuesEqual(left, right);
		if (!samePlainCensusValue(ld.value, rightRecord[key], depth + 1)) return false;
	}
	return true;
}

// Verify-once memo for stored pending_unsigned lineage blobs, keyed by exact raw bytes
// (formal/issuance-census-bytes-carry.qnt). Verification (decode -> captureIssuancePendingUnsignedIntent
// -> re-encode -> exact compare) is a pure function of (scope, exact rawPending bytes); invalid
// blobs throw a sentinel so refusals are never memoized, and every hit checks scope and returns
// a fresh detached frozen copy.
const INVALID_PENDING_UNSIGNED = Symbol("invalid-pending-unsigned");
const verifiedPendingUnsigned = new IssuanceVerifiedOnceBytes<
	Readonly<{ objectId: string; author: string; intent: DurableIssuancePendingUnsignedIntent }>
>({
	maxEntries: 64,
	maxBytes: 4 * 1024 * 1024,
});

function rawLineage(value: unknown, present: boolean, scope?: DurableIssueScope): NativeLineage | undefined {
	if (!present) return { exhausted: false, next: 0, present: false, prunedThroughAuthorSequence: null };
	if (typeof value !== "object" || value === null) return undefined;
	const next = Reflect.get(value, "next");
	const exhausted = Reflect.get(value, "exhausted");
	const watermark = Reflect.get(value, "pruned_through_author_sequence");
	if (
		!isValidDurableAuthorSequence(next) ||
		(exhausted !== 0 && exhausted !== 1) ||
		(exhausted === 1 && next !== Number.MAX_SAFE_INTEGER) ||
		(watermark !== null && !isValidDurableAuthorSequence(watermark)) ||
		(watermark !== null && !durableIssuanceLineageConsumed({ exhausted: exhausted === 1, next }, watermark))
	) {
		return undefined;
	}
	let pendingUnsigned: DurableIssuancePendingUnsignedIntent | undefined;
	const rawPending = Reflect.get(value, "pending_unsigned");
	if (rawPending !== null && rawPending !== undefined) {
		if (!(rawPending instanceof Uint8Array) || scope === undefined) return undefined;
		try {
			const verified = verifiedPendingUnsigned.verify(rawPending, () => {
				let parsed: DurableIssuancePendingUnsignedIntent;
				try {
					parsed = captureIssuancePendingUnsignedIntent(decodeCanonical(rawPending), scope);
				} catch {
					throw INVALID_PENDING_UNSIGNED;
				}
				if (!issuanceRetirementBytesEqual(encodeCanonical(parsed), rawPending)) throw INVALID_PENDING_UNSIGNED;
				return Object.freeze({ objectId: scope.objectId, author: scope.author, intent: parsed });
			});
			if (verified.objectId !== scope.objectId || verified.author !== scope.author) return undefined;
			pendingUnsigned = Object.freeze(detachIssuanceVerifiedValue(verified.intent));
		} catch {
			return undefined;
		}
		if (pendingUnsigned.authorSequence !== next || exhausted === 1) return undefined;
	}
	return {
		exhausted: exhausted === 1,
		next,
		present: true,
		prunedThroughAuthorSequence: watermark,
		...(pendingUnsigned === undefined ? {} : { pendingUnsigned }),
	};
}

function copyLineageRow(value: unknown): NativeLineageRow | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const objectId = Reflect.get(value, "object_id");
	const author = Reflect.get(value, "author");
	const lineage = rawLineage(value, true, { objectId: objectId as string, author: author as string });
	if (!isValidDurableScopeField(objectId) || !isValidDurableScopeField(author) || lineage === undefined) {
		return undefined;
	}
	return { author, objectId, ...lineage };
}

function readNativeLineage(
	database: DatabaseSync,
	scope: DurableIssueScope,
	authority: "snapshot" | "writer" = "snapshot"
): NativeLineage | undefined {
	const table = authority === "writer" ? "lineages" : "main.lineages";
	const pendingSize = configuredStatement(
		database,
		`SELECT length(pending_unsigned) AS n FROM ${table} WHERE object_id=? AND author=?`
	).get(scope.objectId, scope.author)?.n;
	if (
		pendingSize !== undefined &&
		pendingSize !== null &&
		(typeof pendingSize !== "number" || pendingSize > ISSUANCE_RETIREMENT_LIMITS.maxBytes)
	)
		throw issuanceRetirementRefusal("issuance unsigned metadata exceeds bound");
	const row = configuredStatement(
		database,
		`SELECT next,exhausted,pruned_through_author_sequence,pending_unsigned FROM ${table} WHERE object_id=? AND author=?`
	).get(scope.objectId, scope.author);
	return rawLineage(row, row !== undefined, scope);
}

function copyIssuedRow(value: unknown): NativeIssuedRow | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const objectId = Reflect.get(value, "object_id");
	const author = Reflect.get(value, "author");
	const authorSequence = Reflect.get(value, "author_sequence");
	const canonicalPreimageBytes = copyDurableIssuanceBytes(Reflect.get(value, "canonical_preimage"));
	const digest = copyDurableIssuanceBytes(Reflect.get(value, "digest"));
	const signature = copyDurableIssuanceBytes(Reflect.get(value, "signature"));
	if (
		!isValidDurableScopeField(objectId) ||
		!isValidDurableScopeField(author) ||
		!isValidDurableAuthorSequence(authorSequence) ||
		canonicalPreimageBytes === undefined ||
		digest === undefined ||
		signature === undefined ||
		!durablePreimageMatchesScopeAndSequence(canonicalPreimageBytes, { author, objectId }, authorSequence)
	) {
		return undefined;
	}
	return { author, authorSequence, canonicalPreimageBytes, digest, objectId, signature };
}

function copyOutboxRow(value: unknown): NativeOutboxRow | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const objectId = Reflect.get(value, "object_id");
	const author = Reflect.get(value, "author");
	const authorSequence = Reflect.get(value, "author_sequence");
	const digest = copyDurableIssuanceBytes(Reflect.get(value, "digest"));
	const publishState = Reflect.get(value, "publish_state");
	if (
		!isValidDurableScopeField(objectId) ||
		!isValidDurableScopeField(author) ||
		!isValidDurableAuthorSequence(authorSequence) ||
		digest === undefined ||
		(publishState !== "pending" && publishState !== "published")
	) {
		return undefined;
	}
	return { author, authorSequence, digest, objectId, publishState };
}

function settlementPlanEntriesJson(plan: SettlementPlan): string {
	// A refused replay's hand-back (entry handedBack) has no legacy JSON form: it outlives its records.
	if (
		plan.sourceContexts !== undefined ||
		plan.handBacks !== undefined ||
		plan.memberFrontier !== undefined ||
		plan.completedSourceCustody !== undefined ||
		plan.reissueOrigins !== undefined ||
		plan.sourceAuthorities !== undefined ||
		plan.entries.some((entry) => entry.handedBack !== undefined)
	)
		return JSON.stringify({
			kind: CANONICAL_SETTLEMENT_PLAN_STORAGE_KIND,
			bytes: Buffer.from(
				encodeCanonical(plan, {
					maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes,
					maxDepth: 12,
					maxItems: ISSUANCE_RETIREMENT_LIMITS.maxRows * 32,
				})
			).toString("base64"),
		});
	return issuanceLegacySettlementPlanEntriesJson(plan);
}

// Verify-once memo for stored settlement-plan rows, keyed by every row field the
// verification reads (address, revision, fence and the exact stored entries text).
// A write, rollback, reopen or another connection's write changes that key, so an
// entry is only ever returned for an identical row. Entries never escape.
const verifiedSettlementPlanRows = new IssuanceVerifiedOnceText<SettlementPlan>({
	maxEntries: 64,
	maxChars: 8 * (Math.ceil(ISSUANCE_RETIREMENT_LIMITS.maxBytes / 3) * 4 + 64),
});
let settlementPlanRowCountsBase = { verifications: 0, hits: 0 };
/**
 * Diagnostic work counts for stored settlement-plan row verification.
 * @returns Full verifications and memo hits since the last reset.
 */
export function nodeSettlementPlanRowVerificationCounts(): Readonly<{ verifications: number; hits: number }> {
	const counts = verifiedSettlementPlanRows.counts();
	return {
		verifications: counts.verifications - settlementPlanRowCountsBase.verifications,
		hits: counts.hits - settlementPlanRowCountsBase.hits,
	};
}
/** Resets the diagnostic work counts and keeps every verified result. */
export function resetNodeSettlementPlanRowVerificationCounts(): void {
	settlementPlanRowCountsBase = verifiedSettlementPlanRows.counts();
}
/** Drops every verified result and resets the diagnostic work counts. Never needed for soundness. */
export function clearNodeSettlementPlanRowVerifiedOnce(): void {
	verifiedSettlementPlanRows.clear();
	resetNodeSettlementPlanRowVerificationCounts();
}
const exactRowInteger = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && !Object.is(value, -0);

function copySettlementPlanRow(value: unknown, scope: DurableIssueScope): SettlementPlan | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const objectId = Reflect.get(value, "object_id");
	const author = Reflect.get(value, "author");
	const revision = Reflect.get(value, "revision");
	const fenceSequence = Reflect.get(value, "fence_sequence");
	const entriesJson = Reflect.get(value, "entries_json");
	if (objectId !== scope.objectId || author !== scope.author || typeof entriesJson !== "string") return undefined;
	const row = { object_id: objectId, author, revision, fence_sequence: fenceSequence, entries_json: entriesJson };
	// Only exact scalar rows are memoized; any other shape is verified afresh every time.
	if (!exactRowInteger(revision) || (fenceSequence !== null && !exactRowInteger(fenceSequence)))
		return verifySettlementPlanRow(row, scope);
	// The JSON prefix is self-delimiting, so the key is injective over the read fields.
	const key = JSON.stringify([objectId, author, revision, fenceSequence]) + entriesJson;
	const plan = verifiedSettlementPlanRows.verify(key, () => verifySettlementPlanRow(row, scope));
	return plan === undefined ? undefined : detachIssuanceVerifiedValue(plan);
}

function verifySettlementPlanRow(value: unknown, scope: DurableIssueScope): SettlementPlan | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const objectId = Reflect.get(value, "object_id");
	const author = Reflect.get(value, "author");
	const revision = Reflect.get(value, "revision");
	const fenceSequence = Reflect.get(value, "fence_sequence");
	const entriesJson = Reflect.get(value, "entries_json");
	if (objectId !== scope.objectId || author !== scope.author || typeof entriesJson !== "string") return undefined;
	try {
		const decoded: unknown = JSON.parse(entriesJson);
		if (
			isClosedDurableIssuanceRecord(decoded, ["kind", "bytes"]) &&
			decoded.kind === CANONICAL_SETTLEMENT_PLAN_STORAGE_KIND
		) {
			if (
				typeof decoded.bytes !== "string" ||
				decoded.bytes.length > Math.ceil(ISSUANCE_RETIREMENT_LIMITS.maxBytes / 3) * 4
			)
				return undefined;
			const bytes = Buffer.from(decoded.bytes, "base64");
			if (bytes.toString("base64") !== decoded.bytes || bytes.byteLength > ISSUANCE_RETIREMENT_LIMITS.maxBytes)
				return undefined;
			const plan = copySettlementPlan(decodeCanonical(bytes), scope);
			return plan !== undefined && plan.revision === revision && plan.fenceSequence === fenceSequence
				? plan
				: undefined;
		}
		if (!Array.isArray(decoded)) return undefined;
		const entries = decoded.map((entry) => {
			if (typeof entry !== "object" || entry === null) {
				return entry;
			}
			const sourceDigest = Reflect.get(entry, "sourceDigest");
			if (
				!Array.isArray(sourceDigest) ||
				sourceDigest.length === 0 ||
				sourceDigest.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)
			) {
				return entry;
			}
			const inheritance = Reflect.get(entry, "inheritance");
			let decodedInheritance: unknown;
			if (inheritance !== undefined) {
				if (typeof inheritance !== "object" || inheritance === null) return entry;
				const targetVertexDigest = Reflect.get(inheritance, "targetVertexDigest");
				if (
					!Array.isArray(targetVertexDigest) ||
					targetVertexDigest.length !== 32 ||
					targetVertexDigest.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)
				)
					return entry;
				decodedInheritance = { ...inheritance, targetVertexDigest: Uint8Array.from(targetVertexDigest as number[]) };
			}
			const replacementProgress = Reflect.get(entry, "replacementProgress");
			const transformRefusal = Reflect.get(entry, "transformRefusal");
			let decodedRefusal: unknown;
			if (transformRefusal !== undefined) {
				if (typeof transformRefusal !== "object" || transformRefusal === null) return entry;
				const proposed = Reflect.get(transformRefusal, "proposedIntentDigest");
				if (
					!Array.isArray(proposed) ||
					proposed.length !== 32 ||
					proposed.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)
				)
					return entry;
				decodedRefusal = { ...transformRefusal, proposedIntentDigest: Uint8Array.from(proposed as number[]) };
			}
			if (replacementProgress !== undefined) {
				if (typeof replacementProgress !== "object" || replacementProgress === null) return entry;
				const intentDigest = Reflect.get(replacementProgress, "intentDigest");
				if (
					!Array.isArray(intentDigest) ||
					intentDigest.length !== 32 ||
					intentDigest.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)
				) {
					return entry;
				}
				return {
					...entry,
					...(inheritance === undefined ? {} : { inheritance: decodedInheritance }),
					...(transformRefusal === undefined ? {} : { transformRefusal: decodedRefusal }),
					replacementProgress: {
						...replacementProgress,
						intentDigest: Uint8Array.from(intentDigest as number[]),
					},
					sourceDigest: Uint8Array.from(sourceDigest as number[]),
				};
			}
			return {
				...entry,
				...(inheritance === undefined ? {} : { inheritance: decodedInheritance }),
				...(transformRefusal === undefined ? {} : { transformRefusal: decodedRefusal }),
				sourceDigest: Uint8Array.from(sourceDigest as number[]),
			};
		});
		return copySettlementPlan({ entries, fenceSequence, revision, scope }, scope);
	} catch {
		return undefined;
	}
}

function readSettlementPlanRow(database: DatabaseSync, scope: DurableIssueScope): SettlementPlan | null | undefined {
	const raw = configuredStatement(
		database,
		"SELECT object_id,author,revision,fence_sequence,entries_json FROM settlement_plans WHERE object_id=? AND author=?"
	).get(scope.objectId, scope.author);
	return raw === undefined ? null : copySettlementPlanRow(raw, scope);
}

function issuedCommit(row: NativeIssuedRow): DurableIssueCommit {
	const scope = { author: row.author, objectId: row.objectId };
	const envelope = {
		canonicalPreimageBytes: new Uint8Array(row.canonicalPreimageBytes),
		digest: new Uint8Array(row.digest),
		signature: new Uint8Array(row.signature),
	};
	return cloneDurableIssueCommit({
		authorSequence: row.authorSequence,
		envelope,
		issuedRecord: { authorSequence: row.authorSequence, envelope, scope },
		outboxEntry: { authorSequence: row.authorSequence, envelope, scope },
	});
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameLineage(left: NativeLineage, right: NativeLineage): boolean {
	return left.present === right.present && left.next === right.next && left.exhausted === right.exhausted;
}

function readRetirementControl(database: DatabaseSync, objectId: string): DurableIssuanceRetirementControl | null {
	return readRetirementControlRecord(database, objectId)?.control ?? null;
}
/**
 * Reads the control and its exact stored bytes. Decoding refuses unless
 * `encodeIssuanceRetirementControl(control)` is exactly the stored record, so `bytes`
 * is that encoding without re-encoding the control (and its embedded plans) again.
 */
function readRetirementControlRecord(
	database: DatabaseSync,
	objectId: string
): Readonly<{ control: DurableIssuanceRetirementControl; bytes: Uint8Array }> | null {
	const length = configuredStatement(
		database,
		"SELECT length(record) AS size FROM retirement_controls WHERE object_id=?"
	).get(objectId);
	if (!length) return null;
	if (typeof length.size !== "number" || length.size > ISSUANCE_RETIREMENT_LIMITS.maxBytes)
		throw issuanceRetirementRefusal("issuance retirement control exceeds bound");
	const record = (
		configuredStatement(database, "SELECT record FROM retirement_controls WHERE object_id=?").get(objectId) as {
			record: unknown;
		}
	).record;
	const control = decodeIssuanceRetirementControl(record);
	return { control, bytes: new Uint8Array(record as Uint8Array) };
}
function registerRetirementConnection(database: DatabaseSync): void {
	database.function("issuance_retirement_connection", (objectId) => {
		try {
			if (typeof objectId !== "string") return 0;
			readRetirementControl(database, objectId);
			return 1;
		} catch {
			return 0;
		}
	});
	database.function("issuance_retirement_record", (objectId, author, sequence, preimage, digest) => {
		try {
			return typeof objectId === "string" &&
				typeof author === "string" &&
				typeof sequence === "number" &&
				preimage instanceof Uint8Array &&
				digest instanceof Uint8Array &&
				issuanceRetirementAllows(
					readRetirementControl(database, objectId),
					{ objectId, author },
					sequence,
					preimage,
					digest
				)
				? 1
				: 0;
		} catch {
			return 0;
		}
	});
}
// The census facts each connection took, per object and row key, with the stored column values each was taken from
// (row 242, formal/issuance-row-fact-memo.qnt). A parsed census row, so its fact, is a pure function of its stored
// column values: a later read reuses a fact only when the row's columns (names and values, bytes compared) are all
// equal and the fact is within that read's byte limit (a wider row is measured again, so its refusal stays the
// encoder's own). Each complete read replaces its object's entries (a removed row leaves); a failed read changes
// nothing. TS_DRP_DEBUG_QUOTE_STATE=1 also measures every reused row and refuses a divergence.
// Memory: only a fact WITH its bytes (one an image needs) of a row at most ROW_FACT_MEMO_MAX_ROW_BYTES wide is kept,
// and each kept binary column value is a view into those bytes (a stored BYTES value appears in its row's encoding
// verbatim), so the memo holds about one copy of the rows it keeps. A wider row is measured on every read: its
// encode is dominated by copying its bytes, and keeping a second copy of it would cost more than it saves.
type RowFactMemoEntry = Readonly<{ columns: string; values: readonly unknown[]; fact: IssuanceRetirementRowFact }>;
const rowFactMemo = new WeakMap<DatabaseSync, Map<string, Map<string, RowFactMemoEntry>>>();
/** Objects whose row facts one connection keeps (each at most the census byte bound). */
const ROW_FACT_MEMO_OBJECTS = 4;
/** The widest row whose fact the memo keeps. */
const ROW_FACT_MEMO_MAX_ROW_BYTES = 16 * 1024;

/**
 * @param values - A row's stored column values, as read.
 * @param bytes - The row's exact canonical bytes.
 * @returns The values, each binary value of 32 bytes or more replaced by an equal view into `bytes` (when found).
 */
function rowFactMemoValues(values: readonly unknown[], bytes: Uint8Array): readonly unknown[] {
	let haystack: Buffer | undefined;
	return values.map((value) => {
		if (!(value instanceof Uint8Array) || value.byteLength < 32) return value;
		haystack ??= Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const at = haystack.indexOf(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
		return at < 0 ? value : bytes.subarray(at, at + value.byteLength);
	});
}

/**
 * @param left - Stored column values.
 * @param right - Stored column values.
 * @returns Whether every value is identical (bytes compared).
 */
function sameStoredValues(left: readonly unknown[], right: readonly unknown[]): boolean {
	if (left.length !== right.length) return false;
	for (let index = 0; index < left.length; index++) {
		const a = left[index],
			b = right[index];
		if (Object.is(a, b)) continue;
		if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || !issuanceRetirementBytesEqual(a, b)) return false;
	}
	return true;
}

/**
 * @param left - A remembered fact.
 * @param right - A fresh measurement of the same row.
 * @returns Whether they are the same fact.
 */
function sameRowFact(left: IssuanceRetirementRowFact, right: IssuanceRetirementRowFact): boolean {
	return (
		left.width === right.width &&
		left.deep === right.deep &&
		(right.bytes === undefined || (left.bytes !== undefined && issuanceRetirementBytesEqual(left.bytes, right.bytes)))
	);
}

// Migration-free S6 (formal/issuance-incremental-row-summary.qnt): per-connection revision-bracketed
// incremental summary of (lineages, issued, outbox, plans) plus validated outbox page index.
// Keyed strictly by the owning SQLite connection's exact (total_changes, data_version, schema_version)
// revision. Updated functionally ONLY after own COMMIT succeeds (and handed off synchronously between
// the store's main connection and parked issue writer only when a post-handoff revision check on the
// writer proves zero foreign commits intervened). Any foreign commit, DDL, rollback, unexpected
// total_changes delta, poison, or close drops the summary and falls back to full native SQLite scans.
type ParsedRevision = Readonly<{
	raw: string;
	totalChanges: number;
	dataVersion: number;
	schemaVersion: number;
}>;

type SummaryRowEntry<T> = {
	readonly row: T;
	fact: IssuanceRetirementRowFact;
	readonly nativeBytes: number;
};

/** Packed run-coalesced summary of contiguous author-sequence rows per author (Rank 6 bonus). */
type ObjectRowSummarySeqRun = Readonly<{
	readonly author: string;
	readonly fromSeq: number;
	readonly toSeq: number;
	readonly count: number;
	readonly nativeBytes: number;
	readonly canonicalBytes: number;
	readonly maxRowWidth: number;
}>;

type ObjectRowSummary = Readonly<{
	objectId: string;
	lineages: readonly SummaryRowEntry<IssuanceRetirementRows["lineages"][number]>[];
	issued: readonly SummaryRowEntry<IssuanceRetirementRows["issued"][number]>[];
	outbox: readonly SummaryRowEntry<IssuanceRetirementRows["outbox"][number]>[];
	plans: readonly SummaryRowEntry<SettlementPlan>[];
	issuedRuns: readonly ObjectRowSummarySeqRun[];
	rowCount: number;
	nativeBytes: number;
	canonicalBytes: number;
	maxRowWidth: number;
}>;

type OutboxPageEntry = Readonly<{
	issued: NativeIssuedRow;
	publishState: "pending" | "published";
}>;

type OutboxValidatedIndex = Readonly<{
	records: readonly OutboxPageEntry[];
	bytes: number;
}>;

type ConnectionSummaryState = {
	readonly revision: ParsedRevision;
	readonly objects: Map<string, ObjectRowSummary>;
	readonly outbox?: OutboxValidatedIndex;
};

const incrementalSummaryByConnection = new WeakMap<DatabaseSync, ConnectionSummaryState>();
const cachedImageBySummary = new WeakMap<ObjectRowSummary, ReturnType<typeof issuanceRetirementImage>>();
const INCREMENTAL_SUMMARY_MAX_OBJECTS = 4;
const INCREMENTAL_OUTBOX_MAX_ROWS = ISSUANCE_RETIREMENT_LIMITS.maxRows;
const INCREMENTAL_OUTBOX_MAX_BYTES = ISSUANCE_RETIREMENT_LIMITS.maxBytes;

function parseRevision(raw: string): ParsedRevision | undefined {
	const parts = raw.split(":");
	if (parts.length !== 3) return undefined;
	const totalChanges = Number(parts[0]);
	const dataVersion = Number(parts[1]);
	const schemaVersion = Number(parts[2]);
	if (
		!Number.isSafeInteger(totalChanges) ||
		totalChanges < 0 ||
		!Number.isSafeInteger(dataVersion) ||
		dataVersion < 0 ||
		!Number.isSafeInteger(schemaVersion) ||
		schemaVersion < 0
	)
		return undefined;
	return { raw, totalChanges, dataVersion, schemaVersion };
}

function readParsedRevision(database: DatabaseSync, knownRaw?: string): ParsedRevision {
	const raw = knownRaw ?? connectionRevision(database);
	const parsed = parseRevision(raw);
	if (parsed === undefined) throw new Error("SQLITE_REVISION_UNAVAILABLE");
	return parsed;
}

function dropConnectionSummary(database: DatabaseSync | undefined): void {
	if (database !== undefined) incrementalSummaryByConnection.delete(database);
}

function getValidConnectionSummary(database: DatabaseSync, rev: ParsedRevision): ConnectionSummaryState | undefined {
	const state = incrementalSummaryByConnection.get(database);
	if (state === undefined) return undefined;
	if (state.revision.raw !== rev.raw) {
		incrementalSummaryByConnection.delete(database);
		return undefined;
	}
	return state;
}

function setConnectionSummary(database: DatabaseSync, state: ConnectionSummaryState): void {
	while (state.objects.size > INCREMENTAL_SUMMARY_MAX_OBJECTS) {
		const oldest = state.objects.keys().next().value;
		if (oldest === undefined) break;
		state.objects.delete(oldest);
	}
	incrementalSummaryByConnection.set(database, state);
}

// Exact SQLite BINARY collation order (UTF-8 byte lexicographical order).
function compareSqliteBinaryText(left: string, right: string): number {
	if (left === right) return 0;
	const length = Math.min(left.length, right.length);
	for (let index = 0; index < length; index++) {
		const a = left.charCodeAt(index);
		const b = right.charCodeAt(index);
		if (a !== b) {
			if ((a >= 0xd800 && a <= 0xdfff) || (b >= 0xd800 && b <= 0xdfff)) {
				return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
			}
			return a < b ? -1 : 1;
		}
	}
	return left.length < right.length ? -1 : 1;
}

function cloneLineageSummaryRow(
	row: IssuanceRetirementRows["lineages"][number]
): IssuanceRetirementRows["lineages"][number] {
	return {
		author: row.author,
		objectId: row.objectId,
		next: row.next,
		exhausted: row.exhausted,
		prunedThroughAuthorSequence: row.prunedThroughAuthorSequence,
		...(row.pendingUnsigned === undefined ? {} : { pendingUnsigned: detachIssuanceVerifiedValue(row.pendingUnsigned) }),
		...(row.sequenceBlockIssuedThrough === undefined
			? {}
			: { sequenceBlockIssuedThrough: row.sequenceBlockIssuedThrough }),
		...(row.sequenceBlockGapCount === undefined ? {} : { sequenceBlockGapCount: row.sequenceBlockGapCount }),
	};
}

function cloneIssuedSummaryRow(row: IssuanceRetirementRows["issued"][number]): NativeIssuedRow {
	return {
		author: row.author,
		authorSequence: row.authorSequence,
		canonicalPreimageBytes: new Uint8Array(row.canonicalPreimageBytes),
		digest: new Uint8Array(row.digest),
		objectId: row.objectId,
		signature: new Uint8Array(row.signature),
	};
}

function cloneOutboxSummaryRow(row: IssuanceRetirementRows["outbox"][number]): NativeOutboxRow {
	return {
		author: row.author,
		authorSequence: row.authorSequence,
		digest: new Uint8Array(row.digest),
		objectId: row.objectId,
		publishState: row.publishState,
	};
}

function clonePlanSummaryRow(row: SettlementPlan): SettlementPlan {
	return detachIssuanceVerifiedValue(row);
}

function cloneSummaryRows(summary: ObjectRowSummary): IssuanceRetirementRows {
	return {
		lineages: summary.lineages.map((entry) => cloneLineageSummaryRow(entry.row)),
		issued: summary.issued.map((entry) => cloneIssuedSummaryRow(entry.row)),
		outbox: summary.outbox.map((entry) => cloneOutboxSummaryRow(entry.row)),
		plans: summary.plans.map((entry) => clonePlanSummaryRow(entry.row)),
	};
}

function coalesceIssuedRuns(
	issued: readonly SummaryRowEntry<IssuanceRetirementRows["issued"][number]>[]
): readonly ObjectRowSummarySeqRun[] {
	const runs: Array<{
		author: string;
		fromSeq: number;
		toSeq: number;
		count: number;
		nativeBytes: number;
		canonicalBytes: number;
		maxRowWidth: number;
	}> = [];
	for (const entry of issued) {
		const { author, authorSequence } = entry.row;
		const last = runs[runs.length - 1];
		if (last !== undefined && last.author === author && last.toSeq + 1 === authorSequence) {
			last.toSeq = authorSequence;
			last.count += 1;
			last.nativeBytes += entry.nativeBytes;
			last.canonicalBytes += entry.fact.width;
			if (entry.fact.width > last.maxRowWidth) last.maxRowWidth = entry.fact.width;
		} else {
			runs.push({
				author,
				fromSeq: authorSequence,
				toSeq: authorSequence,
				count: 1,
				nativeBytes: entry.nativeBytes,
				canonicalBytes: entry.fact.width,
				maxRowWidth: entry.fact.width,
			});
		}
	}
	return runs.map((run) => Object.freeze(run));
}

function appendIssuedRunIncremental(
	runs: readonly ObjectRowSummarySeqRun[],
	entry: SummaryRowEntry<IssuanceRetirementRows["issued"][number]>
): readonly ObjectRowSummarySeqRun[] | undefined {
	const { author, authorSequence } = entry.row;
	const last = runs[runs.length - 1];
	if (last === undefined) {
		return [
			Object.freeze({
				author,
				fromSeq: authorSequence,
				toSeq: authorSequence,
				count: 1,
				nativeBytes: entry.nativeBytes,
				canonicalBytes: entry.fact.width,
				maxRowWidth: entry.fact.width,
			}),
		];
	}
	const cmp = compareSqliteBinaryText(last.author, author);
	if (cmp === 0 && last.toSeq + 1 === authorSequence) {
		const next = runs.slice();
		next[next.length - 1] = Object.freeze({
			author,
			fromSeq: last.fromSeq,
			toSeq: authorSequence,
			count: last.count + 1,
			nativeBytes: last.nativeBytes + entry.nativeBytes,
			canonicalBytes: last.canonicalBytes + entry.fact.width,
			maxRowWidth: Math.max(last.maxRowWidth, entry.fact.width),
		});
		return next;
	}
	if (cmp < 0 || (cmp === 0 && last.toSeq < authorSequence)) {
		return [
			...runs,
			Object.freeze({
				author,
				fromSeq: authorSequence,
				toSeq: authorSequence,
				count: 1,
				nativeBytes: entry.nativeBytes,
				canonicalBytes: entry.fact.width,
				maxRowWidth: entry.fact.width,
			}),
		];
	}
	return undefined;
}

function buildObjectRowSummary(
	objectId: string,
	lineages: readonly SummaryRowEntry<IssuanceRetirementRows["lineages"][number]>[],
	issued: readonly SummaryRowEntry<IssuanceRetirementRows["issued"][number]>[],
	outbox: readonly SummaryRowEntry<IssuanceRetirementRows["outbox"][number]>[],
	plans: readonly SummaryRowEntry<SettlementPlan>[],
	existingIssuedRuns?: readonly ObjectRowSummarySeqRun[]
): ObjectRowSummary {
	let nativeBytes = 0;
	let canonicalBytes = 0;
	let maxRowWidth = 0;
	const accumulate = (entries: readonly SummaryRowEntry<unknown>[]): void => {
		for (const entry of entries) {
			nativeBytes += entry.nativeBytes;
			canonicalBytes += entry.fact.width;
			if (entry.fact.width > maxRowWidth) maxRowWidth = entry.fact.width;
		}
	};
	accumulate(lineages);
	const issuedRuns = existingIssuedRuns ?? coalesceIssuedRuns(issued);
	for (const run of issuedRuns) {
		nativeBytes += run.nativeBytes;
		canonicalBytes += run.canonicalBytes;
		if (run.maxRowWidth > maxRowWidth) maxRowWidth = run.maxRowWidth;
	}
	accumulate(outbox);
	accumulate(plans);
	return Object.freeze({
		objectId,
		lineages,
		issued,
		outbox,
		plans,
		issuedRuns,
		rowCount: lineages.length + issued.length + outbox.length + plans.length,
		nativeBytes,
		canonicalBytes,
		maxRowWidth,
	});
}

function upsertSortedByAuthor<T extends { readonly author: string }>(
	entries: readonly SummaryRowEntry<T>[],
	next: SummaryRowEntry<T>
): readonly SummaryRowEntry<T>[] {
	const out: SummaryRowEntry<T>[] = [];
	let placed = false;
	for (const entry of entries) {
		const cmp = compareSqliteBinaryText(entry.row.author, next.row.author);
		if (cmp === 0) {
			out.push(next);
			placed = true;
		} else if (!placed && cmp > 0) {
			out.push(next, entry);
			placed = true;
		} else {
			out.push(entry);
		}
	}
	if (!placed) out.push(next);
	return out;
}

function upsertSortedPlan(
	entries: readonly SummaryRowEntry<SettlementPlan>[],
	next: SummaryRowEntry<SettlementPlan>
): readonly SummaryRowEntry<SettlementPlan>[] {
	const out: SummaryRowEntry<SettlementPlan>[] = [];
	let placed = false;
	for (const entry of entries) {
		const cmp = compareSqliteBinaryText(entry.row.scope.author, next.row.scope.author);
		if (cmp === 0) {
			out.push(next);
			placed = true;
		} else if (!placed && cmp > 0) {
			out.push(next, entry);
			placed = true;
		} else {
			out.push(entry);
		}
	}
	if (!placed) out.push(next);
	return out;
}

function insertSortedByAuthorSeq<T extends { readonly author: string; readonly authorSequence: number }>(
	entries: readonly SummaryRowEntry<T>[],
	next: SummaryRowEntry<T>
): readonly SummaryRowEntry<T>[] {
	let low = 0;
	let high = entries.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		const entry = entries[mid];
		if (entry === undefined) break;
		const cur = entry.row;
		const cmp = compareSqliteBinaryText(cur.author, next.row.author) || cur.authorSequence - next.row.authorSequence;
		if (cmp < 0) low = mid + 1;
		else high = mid;
	}
	const out = entries.slice();
	const atLow = out[low];
	if (atLow !== undefined) {
		const existing = atLow.row;
		if (existing.author === next.row.author && existing.authorSequence === next.row.authorSequence) {
			out[low] = next;
			return out;
		}
	}
	out.splice(low, 0, next);
	return out;
}

function makeSummaryEntry<T>(row: T, nativeBytes: number): SummaryRowEntry<T> | undefined {
	try {
		const fact = issuanceRetirementRowFact(row, ISSUANCE_RETIREMENT_LIMITS.maxBytes, false);
		return { row, fact, nativeBytes };
	} catch {
		return undefined;
	}
}

function summaryUpsertLineage(
	summary: ObjectRowSummary,
	scope: DurableIssueScope,
	lineage: NativeLineage,
	pendingByteLength: number
): ObjectRowSummary | undefined {
	const existing = summary.lineages.find((e) => e.row.author === scope.author)?.row;
	const row = cloneLineageSummaryRow({
		author: scope.author,
		objectId: scope.objectId,
		next: lineage.next,
		exhausted: lineage.exhausted,
		prunedThroughAuthorSequence: lineage.prunedThroughAuthorSequence,
		...(lineage.pendingUnsigned === undefined ? {} : { pendingUnsigned: lineage.pendingUnsigned }),
		...(existing?.sequenceBlockIssuedThrough === undefined
			? {}
			: { sequenceBlockIssuedThrough: existing.sequenceBlockIssuedThrough }),
		...(existing?.sequenceBlockGapCount === undefined ? {} : { sequenceBlockGapCount: existing.sequenceBlockGapCount }),
	});
	const entry = makeSummaryEntry(row, pendingByteLength);
	if (entry === undefined) return undefined;
	return buildObjectRowSummary(
		summary.objectId,
		upsertSortedByAuthor(summary.lineages, entry),
		summary.issued,
		summary.outbox,
		summary.plans,
		summary.issuedRuns
	);
}

function summaryApplyCommit(
	summary: ObjectRowSummary,
	scope: DurableIssueScope,
	nextLineage: NativeLineage,
	commits: readonly DurableIssueCommit[],
	updatedPlan: SettlementPlan | undefined,
	updatedPlanJsonBytes: number,
	sbLineageUpdated = false
): ObjectRowSummary | undefined {
	const existing = summary.lineages.find((e) => e.row.author === scope.author)?.row;
	if (sbLineageUpdated) {
		if (existing?.sequenceBlockIssuedThrough === undefined) return undefined;
	} else if (existing?.sequenceBlockIssuedThrough !== undefined) {
		return undefined;
	}
	const lineageEntry = makeSummaryEntry(
		cloneLineageSummaryRow({
			author: scope.author,
			objectId: scope.objectId,
			next: nextLineage.next,
			exhausted: nextLineage.exhausted,
			prunedThroughAuthorSequence: nextLineage.prunedThroughAuthorSequence,
			...(sbLineageUpdated ? { sequenceBlockIssuedThrough: nextLineage.next } : {}),
			...(sbLineageUpdated && existing?.sequenceBlockGapCount !== undefined
				? { sequenceBlockGapCount: existing.sequenceBlockGapCount }
				: {}),
		}),
		0
	);
	if (lineageEntry === undefined) return undefined;
	let issued = summary.issued;
	let outbox = summary.outbox;
	let issuedRuns: readonly ObjectRowSummarySeqRun[] | undefined = summary.issuedRuns;
	let deltaNativeBytes = 0;
	let deltaCanonicalBytes = 0;
	let maxAddedWidth = 0;
	for (const commit of commits) {
		const issuedRow = cloneIssuedSummaryRow({
			objectId: scope.objectId,
			author: scope.author,
			authorSequence: commit.authorSequence,
			canonicalPreimageBytes: commit.envelope.canonicalPreimageBytes,
			digest: commit.envelope.digest,
			signature: commit.envelope.signature,
		});
		const issuedEntry = makeSummaryEntry(
			issuedRow,
			issuedRow.canonicalPreimageBytes.byteLength + issuedRow.digest.byteLength + issuedRow.signature.byteLength
		);
		if (issuedEntry === undefined) return undefined;
		const outboxRow = cloneOutboxSummaryRow({
			objectId: scope.objectId,
			author: scope.author,
			authorSequence: commit.authorSequence,
			digest: commit.envelope.digest,
			publishState: "pending",
		});
		const outboxEntry = makeSummaryEntry(outboxRow, 0);
		if (outboxEntry === undefined) return undefined;
		const prevIssuedLen = issued.length;
		issued = insertSortedByAuthorSeq(issued, issuedEntry);
		outbox = insertSortedByAuthorSeq(outbox, outboxEntry);
		if (issued.length === prevIssuedLen + 1 && issuedRuns !== undefined) {
			issuedRuns = appendIssuedRunIncremental(issuedRuns, issuedEntry);
		} else {
			issuedRuns = undefined;
		}
		deltaNativeBytes += issuedEntry.nativeBytes;
		deltaCanonicalBytes += issuedEntry.fact.width + outboxEntry.fact.width;
		if (issuedEntry.fact.width > maxAddedWidth) maxAddedWidth = issuedEntry.fact.width;
		if (outboxEntry.fact.width > maxAddedWidth) maxAddedWidth = outboxEntry.fact.width;
	}
	let plans = summary.plans;
	if (updatedPlan !== undefined) {
		const planEntry = makeSummaryEntry(clonePlanSummaryRow(updatedPlan), updatedPlanJsonBytes);
		if (planEntry === undefined) return undefined;
		plans = upsertSortedPlan(plans, planEntry);
	}
	// Fast O(1) incremental path when no plan changed and lineage width did not shrink maxRowWidth.
	const prevLineageEntry = summary.lineages.find((e) => e.row.author === scope.author);
	if (
		updatedPlan === undefined &&
		issuedRuns !== undefined &&
		(prevLineageEntry === undefined ||
			prevLineageEntry.fact.width < summary.maxRowWidth ||
			lineageEntry.fact.width >= prevLineageEntry.fact.width)
	) {
		const nextLineages = upsertSortedByAuthor(summary.lineages, lineageEntry);
		const prevLineageNative = prevLineageEntry?.nativeBytes ?? 0;
		const prevLineageWidth = prevLineageEntry?.fact.width ?? 0;
		return Object.freeze({
			objectId: summary.objectId,
			lineages: nextLineages,
			issued,
			outbox,
			plans,
			issuedRuns,
			rowCount: nextLineages.length + issued.length + outbox.length + plans.length,
			nativeBytes: summary.nativeBytes - prevLineageNative + lineageEntry.nativeBytes + deltaNativeBytes,
			canonicalBytes: summary.canonicalBytes - prevLineageWidth + lineageEntry.fact.width + deltaCanonicalBytes,
			maxRowWidth: Math.max(summary.maxRowWidth, lineageEntry.fact.width, maxAddedWidth),
		});
	}
	return buildObjectRowSummary(
		summary.objectId,
		upsertSortedByAuthor(summary.lineages, lineageEntry),
		issued,
		outbox,
		plans
	);
}

function summaryMarkOutboxPublished(
	summary: ObjectRowSummary,
	author: string,
	authorSequence: number
): ObjectRowSummary | undefined {
	let low = 0;
	let high = summary.outbox.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		const entry = summary.outbox[mid];
		if (entry === undefined) break;
		const cur = entry.row;
		const cmp = compareSqliteBinaryText(cur.author, author) || cur.authorSequence - authorSequence;
		if (cmp < 0) low = mid + 1;
		else high = mid;
	}
	const existing = summary.outbox[low];
	if (existing === undefined || existing.row.author !== author || existing.row.authorSequence !== authorSequence)
		return undefined;
	if (existing.row.publishState === "published") return summary;
	const updatedRow = cloneOutboxSummaryRow({ ...existing.row, publishState: "published" });
	const entry = makeSummaryEntry(updatedRow, 0);
	if (entry === undefined) return undefined;
	const nextOutbox = summary.outbox.slice();
	nextOutbox[low] = entry;
	return buildObjectRowSummary(
		summary.objectId,
		summary.lineages,
		summary.issued,
		nextOutbox,
		summary.plans,
		summary.issuedRuns
	);
}

function summaryUpsertPlan(
	summary: ObjectRowSummary,
	plan: SettlementPlan,
	entriesJsonBytes: number
): ObjectRowSummary | undefined {
	const entry = makeSummaryEntry(clonePlanSummaryRow(plan), entriesJsonBytes);
	if (entry === undefined) return undefined;
	return buildObjectRowSummary(
		summary.objectId,
		summary.lineages,
		summary.issued,
		summary.outbox,
		upsertSortedPlan(summary.plans, entry),
		summary.issuedRuns
	);
}

function summaryPrunePrefix(
	summary: ObjectRowSummary,
	scope: DurableIssueScope,
	lineage: NativeLineage,
	from: number,
	through: number
): ObjectRowSummary | undefined {
	const existing = summary.lineages.find((e) => e.row.author === scope.author)?.row;
	if (existing?.sequenceBlockIssuedThrough !== undefined || existing?.sequenceBlockGapCount !== undefined) {
		return undefined;
	}
	const lineageEntry = makeSummaryEntry(
		cloneLineageSummaryRow({
			author: scope.author,
			objectId: scope.objectId,
			next: lineage.next,
			exhausted: lineage.exhausted,
			prunedThroughAuthorSequence: through,
		}),
		0
	);
	if (lineageEntry === undefined) return undefined;
	const keep = (entry: SummaryRowEntry<{ readonly author: string; readonly authorSequence: number }>): boolean =>
		entry.row.author !== scope.author || entry.row.authorSequence < from || entry.row.authorSequence > through;
	return buildObjectRowSummary(
		summary.objectId,
		upsertSortedByAuthor(summary.lineages, lineageEntry),
		summary.issued.filter(keep),
		summary.outbox.filter(keep),
		summary.plans
	);
}

function outboxEntryBytes(entry: OutboxPageEntry): number {
	return (
		entry.issued.canonicalPreimageBytes.byteLength +
		entry.issued.digest.byteLength +
		entry.issued.signature.byteLength +
		entry.issued.objectId.length * 2 +
		entry.issued.author.length * 2 +
		64
	);
}

function outboxIndexInsertCommits(
	index: OutboxValidatedIndex | undefined,
	scope: DurableIssueScope,
	commits: readonly DurableIssueCommit[]
): OutboxValidatedIndex | undefined {
	if (index === undefined) return undefined;
	const records = index.records.slice();
	let bytes = index.bytes;
	for (const commit of commits) {
		const issued = cloneIssuedSummaryRow({
			objectId: scope.objectId,
			author: scope.author,
			authorSequence: commit.authorSequence,
			canonicalPreimageBytes: commit.envelope.canonicalPreimageBytes,
			digest: commit.envelope.digest,
			signature: commit.envelope.signature,
		});
		const entry: OutboxPageEntry = Object.freeze({ issued, publishState: "pending" });
		const key: readonly [string, string, number] = [issued.objectId, issued.author, issued.authorSequence];
		let low = 0;
		let high = records.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			const curEntry = records[mid];
			if (curEntry === undefined) break;
			const cur = curEntry.issued;
			if (compareDurableIssuanceCompoundKeys([cur.objectId, cur.author, cur.authorSequence], key) < 0) low = mid + 1;
			else high = mid;
		}
		records.splice(low, 0, entry);
		bytes += outboxEntryBytes(entry);
	}
	if (records.length > INCREMENTAL_OUTBOX_MAX_ROWS || bytes > INCREMENTAL_OUTBOX_MAX_BYTES) return undefined;
	return Object.freeze({ records, bytes });
}

function outboxIndexMarkPublished(
	index: OutboxValidatedIndex | undefined,
	scope: DurableIssueScope,
	authorSequence: number
): OutboxValidatedIndex | undefined {
	if (index === undefined) return undefined;
	const key: readonly [string, string, number] = [scope.objectId, scope.author, authorSequence];
	let low = 0;
	let high = index.records.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		const curEntry = index.records[mid];
		if (curEntry === undefined) break;
		const cur = curEntry.issued;
		if (compareDurableIssuanceCompoundKeys([cur.objectId, cur.author, cur.authorSequence], key) < 0) low = mid + 1;
		else high = mid;
	}
	const existing = index.records[low];
	if (
		existing === undefined ||
		existing.issued.objectId !== scope.objectId ||
		existing.issued.author !== scope.author ||
		existing.issued.authorSequence !== authorSequence
	)
		return undefined;
	if (existing.publishState === "published") return index;
	const records = index.records.slice();
	records[low] = Object.freeze({ issued: existing.issued, publishState: "published" });
	return Object.freeze({ records, bytes: index.bytes });
}

function outboxIndexPrunePrefix(
	index: OutboxValidatedIndex | undefined,
	scope: DurableIssueScope,
	from: number,
	through: number
): OutboxValidatedIndex | undefined {
	if (index === undefined) return undefined;
	const records: OutboxPageEntry[] = [];
	let bytes = 0;
	for (const entry of index.records) {
		if (
			entry.issued.objectId === scope.objectId &&
			entry.issued.author === scope.author &&
			entry.issued.authorSequence >= from &&
			entry.issued.authorSequence <= through
		)
			continue;
		records.push(entry);
		bytes += outboxEntryBytes(entry);
	}
	return Object.freeze({ records, bytes });
}

function queryOutboxPageFromIndex(
	index: OutboxValidatedIndex,
	parsed: Readonly<{
		afterKey: readonly [string, string, number] | null;
		limit: number;
		scope?: DurableIssueScope;
	}>
): readonly DurableIssuanceOutboxRecord[] {
	const records = index.records;
	let start = 0;
	if (parsed.afterKey !== null) {
		let low = 0;
		let high = records.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			const curEntry = records[mid];
			if (curEntry === undefined) break;
			const cur = curEntry.issued;
			if (compareDurableIssuanceCompoundKeys([cur.objectId, cur.author, cur.authorSequence], parsed.afterKey) <= 0)
				low = mid + 1;
			else high = mid;
		}
		start = low;
	} else if (parsed.scope !== undefined) {
		const scopeStart: readonly [string, string, number] = [parsed.scope.objectId, parsed.scope.author, 0];
		let low = 0;
		let high = records.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			const curEntry = records[mid];
			if (curEntry === undefined) break;
			const cur = curEntry.issued;
			if (compareDurableIssuanceCompoundKeys([cur.objectId, cur.author, cur.authorSequence], scopeStart) < 0)
				low = mid + 1;
			else high = mid;
		}
		start = low;
	}
	const out: DurableIssuanceOutboxRecord[] = [];
	for (let i = start; i < records.length && out.length < parsed.limit; i++) {
		const entry = records[i];
		if (entry === undefined) break;
		if (parsed.scope !== undefined) {
			if (entry.issued.objectId !== parsed.scope.objectId || entry.issued.author !== parsed.scope.author) {
				if (
					compareDurableIssuanceCompoundKeys(
						[entry.issued.objectId, entry.issued.author, entry.issued.authorSequence],
						[parsed.scope.objectId, parsed.scope.author, Number.MAX_SAFE_INTEGER]
					) > 0
				)
					break;
				continue;
			}
		}
		out.push({
			commit: cloneDurableIssueCommit(issuedCommit(entry.issued)),
			publishState: entry.publishState,
		});
	}
	return out;
}

function updateSummaryObjects(
	objects: Map<string, ObjectRowSummary>,
	objectId: string,
	transform: (summary: ObjectRowSummary) => ObjectRowSummary | undefined
): Map<string, ObjectRowSummary> {
	const next = new Map(objects);
	const current = next.get(objectId);
	if (current === undefined) return next;
	const updated = transform(current);
	if (updated === undefined) next.delete(objectId);
	else {
		next.delete(objectId);
		next.set(objectId, updated);
	}
	return next;
}

function materializeSummaryFacts(
	summary: ObjectRowSummary,
	limits: Readonly<{ maxRows: number; maxBytes: number }>,
	facts: IssuanceRetirementRowFact[]
): void {
	const collect = (entries: readonly SummaryRowEntry<unknown>[]): void => {
		for (const entry of entries) {
			let fact = entry.fact;
			if (fact.bytes === undefined) {
				fact = issuanceRetirementRowFact(entry.row, limits.maxBytes, true);
				if (fact.bytes !== undefined && fact.width <= ROW_FACT_MEMO_MAX_ROW_BYTES) {
					entry.fact = fact;
				}
			}
			facts.push(fact);
		}
	};
	collect(summary.lineages);
	collect(summary.issued);
	collect(summary.outbox);
	collect(summary.plans);
}

function cachedOrComputedRetirementImage(
	database: DatabaseSync,
	objectId: string,
	rows: IssuanceRetirementRows,
	facts: readonly IssuanceRetirementRowFact[],
	knownRevision?: string
): ReturnType<typeof issuanceRetirementImage> {
	const state = incrementalSummaryByConnection.get(database);
	const summary =
		state !== undefined && (knownRevision === undefined || state.revision.raw === knownRevision)
			? state.objects.get(objectId)
			: undefined;
	if (summary !== undefined) {
		const cached = cachedImageBySummary.get(summary);
		if (cached !== undefined) {
			if (ownWriteImageDebug()) {
				const fresh = issuanceRetirementImage(rows, objectId, facts);
				if (!sameReadResult(cached, fresh)) {
					dropConnectionSummary(database);
					throw new Error("ISSUANCE_INCREMENTAL_IMAGE_DIVERGED");
				}
			}
			return { ...cached };
		}
		const computed = issuanceRetirementImage(rows, objectId, facts);
		cachedImageBySummary.set(summary, computed);
		return { ...computed };
	}
	return issuanceRetirementImage(rows, objectId, facts);
}

// Full SQLite table-scan read of one object's native issuance retirement rows (the ground truth
// fallback and debug cross-check reference).
function retirementRowsFull(
	database: DatabaseSync,
	objectId: string,
	limits: Readonly<{ maxRows: number; maxBytes: number }> = ISSUANCE_RETIREMENT_LIMITS,
	facts?: IssuanceRetirementRowFact[],
	summaryCapture?: { summary?: ObjectRowSummary }
): IssuanceRetirementRows {
	const tables = ["lineages", "issued_records", "issuance_outbox", "settlement_plans"];
	let count = 0;
	for (const table of tables) {
		const n = (
			configuredStatement(database, `SELECT count(*) AS n FROM ${table} WHERE object_id=?`).get(objectId) as {
				n: unknown;
			}
		).n;
		if (typeof n !== "number") throw issuanceRetirementRefusal("issuance retirement census unreadable");
		count += n;
	}
	if (count > limits.maxRows) throw issuanceRetirementRefusal("issuance retirement census exceeds bound");
	const issuedBytes = (
		configuredStatement(
			database,
			"SELECT coalesce(sum(length(canonical_preimage)+length(digest)+length(signature)),0) AS n FROM issued_records WHERE object_id=?"
		).get(objectId) as { n: unknown }
	).n;
	const planBytes = (
		configuredStatement(
			database,
			"SELECT coalesce(sum(length(CAST(entries_json AS BLOB))),0) AS n FROM settlement_plans WHERE object_id=?"
		).get(objectId) as { n: unknown }
	).n;
	const pendingBytes = (
		configuredStatement(
			database,
			"SELECT coalesce(sum(length(pending_unsigned)),0) AS n FROM lineages WHERE object_id=?"
		).get(objectId) as { n: unknown }
	).n;
	if (
		typeof issuedBytes !== "number" ||
		typeof planBytes !== "number" ||
		typeof pendingBytes !== "number" ||
		issuedBytes + planBytes + pendingBytes > limits.maxBytes
	)
		throw issuanceRetirementRefusal("issuance retirement native bytes exceed bound");
	let bytes = 0;
	const needBytes = facts !== undefined;
	const remembered = rowFactMemo.get(database)?.get(objectId);
	const seen = new Map<string, RowFactMemoEntry>();
	const debug = ownWriteImageDebug();
	const collect = <T>(
		table: string,
		parse: (r: unknown) => T | undefined,
		cloneRow: (row: T) => T,
		nativeRowBytes: (raw: Record<string, unknown>, parsed: T) => number
	): { rows: T[]; entries: SummaryRowEntry<T>[] } => {
		const query = statement(
			database,
			`SELECT * FROM ${table} WHERE object_id=? ORDER BY author${table === "issued_records" || table === "issuance_outbox" ? ",author_sequence" : ""}`
		);
		const rows: T[] = [];
		const entries: SummaryRowEntry<T>[] = [];
		for (const raw of iterateSqliteRows(query, objectId)) {
			const parsed = parse(raw);
			if (!parsed) throw issuanceRetirementRefusal("issuance retirement native row unclassified");
			// The row limits (maxDepth 16, maxItems maxRows * 32) under the census's byte limit, as before.
			const record = raw as Record<string, unknown>;
			const key = `${table}\0${String(record.author)}\0${String(record.author_sequence ?? "")}`;
			const columns = Object.keys(record).join("\0");
			const values = Object.values(record);
			const skipMemo = table === "lineages" && isV7SequenceBlockStore(database);
			const prior = skipMemo ? undefined : remembered?.get(key);
			let fact =
				prior !== undefined &&
				prior.columns === columns &&
				prior.fact.width <= limits.maxBytes &&
				(!needBytes || prior.fact.bytes !== undefined) &&
				sameStoredValues(prior.values, values)
					? prior.fact
					: undefined;
			if (
				fact !== undefined &&
				debug &&
				!sameRowFact(fact, issuanceRetirementRowFact(parsed, limits.maxBytes, needBytes))
			)
				throw new Error("ISSUANCE_ROW_FACT_MEMO_DIVERGED");
			if (fact !== undefined && prior !== undefined) seen.set(key, prior);
			else {
				fact = issuanceRetirementRowFact(parsed, limits.maxBytes, needBytes);
				if (!skipMemo && fact.bytes !== undefined && fact.width <= ROW_FACT_MEMO_MAX_ROW_BYTES)
					seen.set(key, { columns, values: rowFactMemoValues(values, fact.bytes), fact });
			}
			bytes += fact.width;
			if (bytes > limits.maxBytes) throw issuanceRetirementRefusal("issuance retirement rows exceed bound");
			facts?.push(fact);
			rows.push(parsed);
			if (summaryCapture !== undefined) {
				const keptFact =
					fact.bytes !== undefined && fact.width > ROW_FACT_MEMO_MAX_ROW_BYTES
						? { width: fact.width, deep: fact.deep }
						: fact;
				entries.push({ row: cloneRow(parsed), fact: keptFact, nativeBytes: nativeRowBytes(record, parsed) });
			}
		}
		void query.sourceSQL;
		return { rows, entries };
	};
	const lineages = collect(
		"lineages",
		(raw) => {
			const r = copyLineageRow(raw);
			if (!r) return undefined;
			const scope = { author: r.author, objectId: r.objectId };
			const sbLineage = readSequenceBlockLineage(database, scope);
			if (sbLineage === null) {
				return {
					author: r.author,
					objectId: r.objectId,
					next: r.next,
					exhausted: r.exhausted,
					prunedThroughAuthorSequence: r.prunedThroughAuthorSequence,
					...(r.pendingUnsigned === undefined ? {} : { pendingUnsigned: r.pendingUnsigned }),
				};
			}
			const gaps = readSequenceBlockGaps(database, scope);
			const minSeq = r.prunedThroughAuthorSequence === null ? 0 : r.prunedThroughAuthorSequence + 1;
			let gapCount = 0;
			for (const g of gaps) {
				const lo = Math.max(g.from, minSeq);
				const hi = Math.min(g.to, sbLineage.issuedThrough);
				if (lo < hi) {
					const present = (
						configuredStatement(
							database,
							"SELECT count(*) AS n FROM issued_records WHERE object_id=? AND author=? AND author_sequence >= ? AND author_sequence < ?"
						).get(r.objectId, r.author, lo, hi) as { n: number }
					).n;
					gapCount += hi - lo - present;
				}
			}
			return {
				author: r.author,
				objectId: r.objectId,
				next: r.next,
				exhausted: r.exhausted,
				prunedThroughAuthorSequence: r.prunedThroughAuthorSequence,
				...(r.pendingUnsigned === undefined ? {} : { pendingUnsigned: r.pendingUnsigned }),
				sequenceBlockIssuedThrough: sbLineage.issuedThrough,
				...(gapCount === 0 ? {} : { sequenceBlockGapCount: gapCount }),
			};
		},
		cloneLineageSummaryRow,
		(raw) => (raw.pending_unsigned instanceof Uint8Array ? raw.pending_unsigned.byteLength : 0)
	);
	const issued = collect(
		"issued_records",
		copyIssuedRow,
		cloneIssuedSummaryRow,
		(_raw, parsed) => parsed.canonicalPreimageBytes.byteLength + parsed.digest.byteLength + parsed.signature.byteLength
	);
	const outbox = collect("issuance_outbox", copyOutboxRow, cloneOutboxSummaryRow, () => 0);
	const plans = collect(
		"settlement_plans",
		(raw) => {
			const r = raw as { object_id: string; author: string };
			return copySettlementPlanRow(raw, { objectId: r.object_id, author: r.author });
		},
		clonePlanSummaryRow,
		(raw) => (typeof raw.entries_json === "string" ? Buffer.byteLength(raw.entries_json, "utf8") : 0)
	);
	const rows = {
		lineages: lineages.rows,
		issued: issued.rows,
		outbox: outbox.rows,
		plans: plans.rows,
	};
	if (summaryCapture !== undefined) {
		summaryCapture.summary = buildObjectRowSummary(
			objectId,
			lineages.entries,
			issued.entries,
			outbox.entries,
			plans.entries
		);
	}
	let objects = rowFactMemo.get(database);
	if (objects === undefined) rowFactMemo.set(database, (objects = new Map()));
	objects.delete(objectId);
	objects.set(objectId, seen);
	for (const oldest of objects.keys()) {
		if (objects.size <= ROW_FACT_MEMO_OBJECTS) break;
		objects.delete(oldest);
	}
	return rows;
}

// The complete native issuance image rows of one object, charged row by row under the census limits.
// Answered from this connection's revision-bracketed incremental summary when proven current, falling
// back cleanly to `retirementRowsFull` on any revision mismatch, limit exceeded, or cold start.
function retirementRows(
	database: DatabaseSync,
	objectId: string,
	limits: Readonly<{ maxRows: number; maxBytes: number }> = ISSUANCE_RETIREMENT_LIMITS,
	facts?: IssuanceRetirementRowFact[],
	knownRevision?: string
): IssuanceRetirementRows {
	const inTransaction = (database as { isTransaction?: boolean }).isTransaction !== false;
	const rev = inTransaction ? readParsedRevision(database, knownRevision) : undefined;
	if (rev !== undefined) {
		const state = getValidConnectionSummary(database, rev);
		const summary = state?.objects.get(objectId);
		if (
			summary !== undefined &&
			summary.rowCount <= limits.maxRows &&
			summary.nativeBytes <= limits.maxBytes &&
			summary.canonicalBytes <= limits.maxBytes &&
			summary.maxRowWidth <= limits.maxBytes
		) {
			if (facts !== undefined) materializeSummaryFacts(summary, limits, facts);
			const rows = cloneSummaryRows(summary);
			if (ownWriteImageDebug()) {
				const debugFacts: IssuanceRetirementRowFact[] | undefined = facts !== undefined ? [] : undefined;
				const fresh = retirementRowsFull(database, objectId, limits, debugFacts);
				const factsMatch =
					debugFacts === undefined ||
					(facts !== undefined &&
						facts.length === debugFacts.length &&
						facts.every((item, idx) => {
							const expected = debugFacts[idx];
							return expected !== undefined && sameRowFact(item, expected);
						}));
				if (!sameReadResult(rows, fresh) || !factsMatch) {
					dropConnectionSummary(database);
					throw new Error("ISSUANCE_INCREMENTAL_SUMMARY_DIVERGED");
				}
			}
			return rows;
		}
	}
	const capture: { summary?: ObjectRowSummary } | undefined = rev !== undefined ? {} : undefined;
	const rows = retirementRowsFull(database, objectId, limits, facts, capture);
	if (rev !== undefined && capture?.summary !== undefined) {
		const existing = getValidConnectionSummary(database, rev);
		const objects = new Map(existing?.objects);
		objects.delete(objectId);
		objects.set(objectId, capture.summary);
		setConnectionSummary(database, {
			revision: rev,
			objects,
			...(existing?.outbox === undefined ? {} : { outbox: existing.outbox }),
		});
	}
	return rows;
}
/** One read transaction's retirement view (NodeDurableIssuanceStore #retirementSnapshot). */
type RetirementSnapshot = Readonly<{
	rows: IssuanceRetirementRows;
	image: ReturnType<typeof issuanceRetirementImage>;
	/** The census facts of `rows`, in image order. */
	facts: readonly IssuanceRetirementRowFact[];
	control: DurableIssuanceRetirementControl | null;
	/** The control's stored record (its exact encoding), or null without one. */
	controlBytes: Uint8Array | null;
	/** The connection revision read inside the same read transaction (sqlite-revision.ts). */
	revision: string;
	connection: DatabaseSync;
}>;
function assertRetirementRow(
	database: DatabaseSync,
	scope: DurableIssueScope,
	seq: number,
	preimage: Uint8Array,
	digest: Uint8Array
): void {
	const lineage = readNativeLineage(database, scope, "writer");
	const pending = lineage?.pendingUnsigned;
	if (
		pending !== undefined &&
		seq === pending.authorSequence &&
		(!issuanceRetirementBytesEqual(pending.canonicalPreimageBytes, preimage) ||
			!issuanceRetirementBytesEqual(pending.digest, digest))
	)
		throw issuanceRetirementRefusal("issuance unsigned identity is unresolved");
	if (!issuanceRetirementAllows(readRetirementControl(database, scope.objectId), scope, seq, preimage, digest))
		throw issuanceRetirementRefusal("issued epoch is retired");
}
function reserveUnsignedIntent(
	database: DatabaseSync,
	scope: DurableIssueScope,
	captured: ReturnType<typeof captureIssuanceNativeSignInput>,
	context: Parameters<NonNullable<Parameters<DurableBuildAndSign>[1]>>[2],
	ordinaryRows?: IssuanceRetirementRows,
	provedRows?: IssuanceRetirementRows,
	summaryMeta?: { dmlChanges: number; pendingByteLength: number }
): NativeLineage {
	const current = readNativeLineage(database, scope, "writer");
	if (!current || current.exhausted || current.next !== captured.sequence)
		throw issuanceRetirementRefusal("native unsigned lineage changed");
	if (
		context !== undefined &&
		!isClosedDurableIssuanceRecord(
			context,
			["planEffect", "settlementReplacementReserve"].filter((key) => Object.hasOwn(context, key))
		)
	)
		throw invalid("native unsigned settlement context is malformed");
	const planEffect = context?.planEffect === undefined ? undefined : copySettlementPlanEffect(context.planEffect);
	if (context?.planEffect !== undefined && planEffect === undefined)
		throw invalid("native unsigned settlement effect is malformed");
	const plan = planEffect === undefined ? undefined : readSettlementPlanRow(database, scope);
	if (planEffect !== undefined && !plan)
		throw issuanceRetirementRefusal("native unsigned settlement plan is unavailable");
	const priorControl = readRetirementControl(database, scope.objectId);
	const control: DurableIssuanceRetirementControl = priorControl ?? {
		kind: "v3-issuance-retirement-control-1",
		objectId: scope.objectId,
		incarnation: issuanceRetirementHex(globalThis.crypto.getRandomValues(new Uint8Array(32))),
		revision: 0,
		sequence: 0,
		active: null,
		completed: null,
	};
	const requested = captureIssuancePendingUnsignedIntent(
		{
			kind: "v3-issuance-pending-unsigned-1",
			incarnation: control.incarnation,
			authorSequence: captured.sequence,
			canonicalPreimageBytes: captured.bytes,
			digest: captured.digest,
			phase: "reserved",
			...(planEffect === undefined ? {} : { planEffect, exactCanonicalPlanBytes: encodeCanonical(plan) }),
		},
		scope
	);
	const old = current.pendingUnsigned;
	if (old !== undefined && !canonicalValuesEqual({ ...old, phase: "reserved" }, requested))
		throw issuanceRetirementRefusal("native unsigned identity or context is unresolved");
	const pending = old ?? requested;
	// provedRows: the complete rows this transaction's quote proof read, with no row changed since (the caller's
	// bracket held just before this call).
	const priorRows = ordinaryRows ?? provedRows ?? retirementRows(database, scope.objectId);
	const rows = {
		...priorRows,
		lineages: current.present
			? priorRows.lineages.map((row) =>
					row.author === scope.author
						? {
								...scope,
								next: current.next,
								exhausted: current.exhausted,
								prunedThroughAuthorSequence: current.prunedThroughAuthorSequence,
								pendingUnsigned: pending,
								...(row.sequenceBlockIssuedThrough === undefined
									? {}
									: { sequenceBlockIssuedThrough: row.sequenceBlockIssuedThrough }),
								...(row.sequenceBlockGapCount === undefined
									? {}
									: { sequenceBlockGapCount: row.sequenceBlockGapCount }),
							}
						: row
				)
			: [
					...priorRows.lineages,
					{
						...scope,
						next: current.next,
						exhausted: current.exhausted,
						prunedThroughAuthorSequence: current.prunedThroughAuthorSequence,
						pendingUnsigned: pending,
					},
				],
	};
	if (ordinaryRows === undefined) {
		// Reserved postimage gate, including exact unknown debt bytes; the image itself is not needed.
		issuanceRetirementImageBound(rows, scope.objectId);
		issuanceUnsignedPostimageCharge(rows, scope, pending); // eventual pair + exact prospective plan
	} else {
		// The exact initial native image is still held by this writer. NONE's
		// own pending phase changes only this lineage/control. Size the original
		// complete postimages without constructing/hash-reading new full images.
		if (planEffect !== undefined || ordinaryRows.plans.length !== 0)
			throw issuanceRetirementRefusal("ordinary unsigned source has settlement work");
		issuanceUnsignedPostimageWidths(
			ordinaryRows,
			scope,
			{
				kind: "v3-issuance-pending-unsigned-1",
				authorSequence: captured.sequence,
				canonicalPreimageBytes: captured.bytes,
				digest: captured.digest,
			},
			priorControl
		);
	}
	// A fresh Writer move only: a resumed intent is already durable and is never refused here.
	if (old === undefined && context?.settlementReplacementReserve !== undefined)
		issuanceSettlementReplacementReserveCharge(
			rows,
			scope,
			pending,
			context.settlementReplacementReserve as Readonly<{ maxDependencies: number }>
		);
	assertRetirementRow(database, scope, captured.sequence, captured.bytes, captured.digest);
	let dmlChanges = 0;
	let pendingByteLength = 0;
	if (priorControl === null)
		dmlChanges += Number(
			configuredStatement(database, "INSERT INTO retirement_controls (object_id,record) VALUES(?,?)").run(
				scope.objectId,
				encodeIssuanceRetirementControl(control)
			).changes
		);
	if (old === undefined) {
		const pendingEncoded = encodeCanonical(pending);
		pendingByteLength = pendingEncoded.byteLength;
		if (current.present)
			dmlChanges += Number(
				configuredStatement(database, "UPDATE lineages SET pending_unsigned=? WHERE object_id=? AND author=?").run(
					pendingEncoded,
					scope.objectId,
					scope.author
				).changes
			);
		else
			dmlChanges += Number(
				configuredStatement(
					database,
					"INSERT INTO lineages (object_id,author,next,exhausted,pending_unsigned) VALUES(?,?,?,0,?)"
				).run(scope.objectId, scope.author, current.next, pendingEncoded).changes
			);
		dmlChanges += bumpRetirement(database, scope.objectId);
	} else {
		pendingByteLength = encodeCanonical(old).byteLength;
	}
	if (summaryMeta !== undefined) {
		summaryMeta.dmlChanges = dmlChanges;
		summaryMeta.pendingByteLength = pendingByteLength;
	}
	return { ...current, present: true, pendingUnsigned: pending };
}

/**
 * The issuance retirement rows with this author's lineage replaced by its own phase (delta program Q1, under D-Q;
 * packages/storage-node/formal/issuance-own-phase-rows.qnt). The sign admission's own reserve and entered writes
 * change only that lineage row (its pending marker) and the retirement control, which is not one of these rows.
 * @param rows - Rows proved in the same transaction, or carried from that proof under its bracket.
 * @param scope - The issuing author's scope.
 * @param lineage - The lineage as the own phase wrote it.
 * @returns The rows after the phase, or undefined when the author had no lineage row (the caller then reads in full).
 */
function ownLineageRows(
	rows: IssuanceRetirementRows,
	scope: DurableIssueScope,
	lineage: NativeLineage
): IssuanceRetirementRows | undefined {
	let found = false;
	const lineages = rows.lineages.map((row) => {
		if (row.author !== scope.author || row.objectId !== scope.objectId) return row;
		found = true;
		return {
			author: row.author,
			objectId: row.objectId,
			next: lineage.next,
			exhausted: lineage.exhausted,
			prunedThroughAuthorSequence: lineage.prunedThroughAuthorSequence,
			...(lineage.pendingUnsigned === undefined ? {} : { pendingUnsigned: lineage.pendingUnsigned }),
			...(row.sequenceBlockIssuedThrough === undefined
				? {}
				: { sequenceBlockIssuedThrough: row.sequenceBlockIssuedThrough }),
			...(row.sequenceBlockGapCount === undefined ? {} : { sequenceBlockGapCount: row.sequenceBlockGapCount }),
		};
	});
	return found ? { ...rows, lineages } : undefined;
}

function bumpRetirement(database: DatabaseSync, objectId: string): number {
	const current = readRetirementControl(database, objectId);
	if (!current) return 0;
	return Number(
		configuredStatement(database, "UPDATE retirement_controls SET record=? WHERE object_id=?").run(
			encodeIssuanceRetirementControl(advanceIssuanceRetirementControl(current)),
			objectId
		).changes
	);
}

// Recovery census work counts (diagnostics): every census read, and those that read and classified
// the rows (the others were proven unchanged by the connection's exact revision).
const recoveryCensusCounts = { reads: 0, fullReads: 0 };
/**
 * Reads the recovery census work counts since the process started.
 * @returns A snapshot: census reads, and the full reads among them.
 */
export function nodeRecoveryCensusCounts(): Readonly<{ reads: number; fullReads: number }> {
	return Object.freeze({ ...recoveryCensusCounts });
}
// Issuance read work counts (diagnostics), per read kind: every read, and those that read the rows
// (the others were proven unchanged by the connection's exact revision under a held reservation).
type IssuanceReadKind = "page" | "issued" | "plan" | "lineage";
const issuanceReadCounts: Record<IssuanceReadKind, { reads: number; fullReads: number }> = {
	page: { reads: 0, fullReads: 0 },
	issued: { reads: 0, fullReads: 0 },
	plan: { reads: 0, fullReads: 0 },
	lineage: { reads: 0, fullReads: 0 },
};
/**
 * Reads the issuance read work counts since the process started.
 * @returns A snapshot per read kind: reads, and the full reads among them.
 */
export function nodeIssuanceReadCounts(): Readonly<
	Record<IssuanceReadKind, Readonly<{ reads: number; fullReads: number }>>
> {
	return Object.freeze(
		Object.fromEntries(Object.entries(issuanceReadCounts).map(([kind, row]) => [kind, Object.freeze({ ...row })]))
	) as Readonly<Record<IssuanceReadKind, Readonly<{ reads: number; fullReads: number }>>>;
}
// A census observation (rows, image and control: up to the census byte entitlement) and its exact
// encoding, for one census input, retained as private copies.
const RECOVERY_CENSUS_MEMO_ENTRIES = 1024;
const RECOVERY_CENSUS_MEMO_BYTES = 16 * 1024 * 1024;

class NodeIssuanceImplementation {
	readonly #database: DatabaseSync;
	// The recovery census is a pure read of this connection's database. Inside the census's own read
	// transaction, an equal connection revision (sqlite-revision.ts: total_changes, data_version,
	// schema_version) proves no row and no schema changed since the remembered read, so the remembered
	// rows, image and control are exactly what the full read would return. Any write, by this
	// connection (rolled back too) or another, misses. Every hit is a private deep copy. The memo lives
	// only while one native read reservation is held: acquiring or releasing a reservation clears it,
	// so an ended reservation retains no observation and no encoded image.
	// Delta Q5 (held-exclusion-currency.qnt, store reads): the revision this connection reads once inside a proven,
	// natively open hold answers the census memo and the census probes for the rest of the hold.
	readonly #heldRevision = new HeldRevision(connectionRevision);
	readonly #censusMemo = new RevisionReadMemo(
		RECOVERY_CENSUS_MEMO_ENTRIES,
		RECOVERY_CENSUS_MEMO_BYTES,
		this.#heldRevision
	);
	readonly #filename: string;
	readonly #roomMode: boolean;
	// What a write that takes the issuance lock itself, in one frame with its BEGIN, needs free (#ownerWriterWaits).
	readonly #writeFiles: readonly string[];
	readonly #mainIdentity?: Readonly<{ dev: number; ino: number }>;
	readonly #readReservations: SqliteNativeReadReservationOwner | NodeRoomOwnerReadReservation;
	// Persistent (session-less) stores keep the last issue job's private writer connection for the
	// next job instead of reopening one. Released only after its job ended with no failure and no
	// transaction open, it holds nothing and grants nothing: every job still takes the in-process
	// writer gate and BEGIN IMMEDIATE on it, and re-enforces custody exactly as on open. It is reused
	// only while the path still names the file it opened (dev/ino), so a lost or replaced store
	// reaches the original open and fails exactly as before. Disposable-session stores never park.
	#idleIssueWriter?: Readonly<{ database: DatabaseSync; dev: number; ino: number }>;
	readonly #signOperations = new Set<Promise<unknown>>();
	readonly #signReleases = new Set<() => Promise<void>>();
	#closed = false;
	#closePromise?: Promise<void>;
	#poison?: DurableIssuanceContractError;
	#censusLease?: {
		readonly native: Awaited<ReturnType<SqliteNativeReadReservationOwner["acquire"]>>;
		readonly token: object;
		readonly pending: Set<Promise<boolean>>;
		releasing: boolean;
		release(): Promise<void>;
	};
	#censusEnrollment?: {
		readonly leaseToken: object;
		readonly token: object;
		readonly observations: WeakMap<
			DurableIssuanceRecoveryCensus,
			Readonly<{
				input: DurableIssuanceRecoveryCensusInput;
				baseline: DurableIssuanceRecoveryCensus;
			}>
		>;
	};
	// Carried census baseline and lazily encoded bytes for the currently held lease, cleared on release/close.
	// Escaping probes hold only tokens and never retain these bytes (formal/issuance-census-bytes-carry.qnt).
	#censusCarried?: {
		readonly leaseToken: object;
		readonly imageToken: object;
		readonly revision: string;
		readonly inputKey: string;
		readonly baseline: DurableIssuanceRecoveryCensus;
		readonly encodedByLimitKey: Map<string, Uint8Array | "exceeded">;
	};
	// One exact canonical encoding of the most recent recovery census materialized on THIS connection,
	// valid only while this connection's exact SQLite revision and input/limits match and the new
	// observation equals its private baseline. Cleared on close/poison; never shared across connections.
	#lastCensusBytes?: Readonly<{
		readonly revision: string;
		readonly key: string;
		readonly baseline: DurableIssuanceRecoveryCensus;
		readonly result: Uint8Array | "exceeded";
	}>;
	readonly #activeBlocks = new Map<string, ActiveInMemoryBlock>();
	readonly #pendingPublishedMarks = new Map<
		string,
		Readonly<{
			readonly scope: DurableIssueScope;
			readonly authorSequence: number;
			readonly digest: Uint8Array;
		}>
	>();
	#pendingPublishedTimer?: ReturnType<typeof setTimeout>;
	#pendingPublishedFlushInFlight?: Promise<void>;
	#pendingPublishedFirstBufferedAt = 0;
	#idleFlushPauseDepth = 0;
	#registeredStore?: object;
	#registeredParticipant?: NodeRoomIssuanceCoordinatorParticipant;

	constructor(
		database: DatabaseSync,
		filename: string,
		readonly session?: LocalSessionLifetime
	) {
		this.#database = database;
		this.#filename = filename;
		this.#roomMode = isNodeRoomConnection(database);
		this.#writeFiles = this.#roomMode ? nodeRoomOwnerWriteFiles(filename, "issuance") : [filename];
		if (session === undefined) {
			try {
				const st = statSync(filename);
				this.#mainIdentity = Object.freeze({ dev: st.dev, ino: st.ino });
			} catch {
				// Leave undefined; handoff will simply be skipped.
			}
		}
		// The steady move path and every retained replay turn take this reservation: without a disposable
		// session it reuses one idle private connection (the reuse rule is the owner's; a session keeps the fresh open).
		// The same rule is delta C1 (row 137, formal/native-read-reservation-session-reuse.qnt).
		this.#readReservations = this.#roomMode
			? new NodeRoomOwnerReadReservation(filename, "issuance")
			: new SqliteNativeReadReservationOwner(filename, session, { keepIdle: true });
	}

	#sameMainIdentity(identity: Readonly<{ dev: number; ino: number }> | undefined): boolean {
		return (
			this.#mainIdentity !== undefined &&
			identity !== undefined &&
			this.#mainIdentity.dev === identity.dev &&
			this.#mainIdentity.ino === identity.ino
		);
	}

	/**
	 * Registers this store as a writer whose transaction spans awaits (a signature). A room database's other
	 * owners write the same file, so the room file is registered as well as the issuance lock. Neither this
	 * writer nor any wait inside its transaction looks at the gate again until the release.
	 * @returns Idempotent release, room file first.
	 */
	#acquireWriterLock(): () => void {
		if (!this.#roomMode) return holdNativeWriter(this.#filename);
		const releaseOwner = acquireNodeRoomOwnerWriteLockSync(this.#filename, "issuance");
		const releaseRoom = holdNativeWriter(this.#filename);
		return (): void => {
			releaseRoom();
			releaseOwner();
		};
	}

	/**
	 * Prepares a post-COMMIT incremental summary update inside an open write transaction (BEGIN IMMEDIATE).
	 * Verifies that `database`'s revision moved by exactly `dmlChanges` with unchanged data_version and
	 * schema_version, computes the next immutable summary state without mutating any existing state, and
	 * drops `database`'s prior summary BEFORE `COMMIT`. The returned closure MUST be called ONLY AFTER
	 * `database.exec("COMMIT")` succeeds without throwing, at which point it installs the post-commit
	 * summary and (optionally) executes the verified synchronous handoff (t1 -> t2 -> t3) to `peer`.
	 */
	#prepareSummaryCommit(
		database: DatabaseSync,
		revBefore: ParsedRevision | undefined,
		dmlChanges: number,
		transform: (
			state: ConnectionSummaryState
		) => Readonly<{ objects: Map<string, ObjectRowSummary>; outbox?: OutboxValidatedIndex }> | undefined,
		peer?: Readonly<{ database: DatabaseSync; sameFile: boolean }>
	): () => void {
		const baseState = revBefore === undefined ? undefined : getValidConnectionSummary(database, revBefore);
		let nextState: ConnectionSummaryState | undefined;
		if (
			baseState !== undefined &&
			revBefore !== undefined &&
			Number.isSafeInteger(revBefore.totalChanges + dmlChanges)
		) {
			try {
				const revAfter = readParsedRevision(database);
				if (
					revAfter.dataVersion === revBefore.dataVersion &&
					revAfter.schemaVersion === revBefore.schemaVersion &&
					revAfter.totalChanges === revBefore.totalChanges + dmlChanges
				) {
					const transformed = transform(baseState);
					if (transformed !== undefined && (transformed.objects.size > 0 || transformed.outbox !== undefined)) {
						nextState = {
							revision: revAfter,
							objects: transformed.objects,
							...(transformed.outbox === undefined ? {} : { outbox: transformed.outbox }),
						};
					}
				}
			} catch {
				nextState = undefined;
			}
		}
		// Always drop BEFORE COMMIT so an ambiguous or failed COMMIT can never leave a stale summary.
		dropConnectionSummary(database);
		return () => {
			if (nextState === undefined) {
				if (peer !== undefined) dropConnectionSummary(peer.database);
				return;
			}
			setConnectionSummary(database, nextState);
			if (
				peer === undefined ||
				!peer.sameFile ||
				this.session !== undefined ||
				this.#closed ||
				this.#poison !== undefined ||
				this.#memoReserved() ||
				(peer.database as { isTransaction?: boolean }).isTransaction !== false
			) {
				if (peer !== undefined) dropConnectionSummary(peer.database);
				return;
			}
			// Verified synchronous handoff (t1 -> t2 -> t3): refresh peer's WAL read mark & revision,
			// then confirm src's revision did not move (proving zero foreign commits between COMMIT and t3).
			try {
				const revPeer = readParsedRevision(peer.database);
				const revSrcCheck = readParsedRevision(database);
				if (revSrcCheck.raw === nextState.revision.raw) {
					setConnectionSummary(peer.database, {
						revision: revPeer,
						objects: new Map(nextState.objects),
						...(nextState.outbox === undefined ? {} : { outbox: nextState.outbox }),
					});
				} else {
					dropConnectionSummary(database);
					dropConnectionSummary(peer.database);
				}
			} catch {
				dropConnectionSummary(database);
				dropConnectionSummary(peer.database);
			}
		};
	}

	// True while this store's native read reservation is held: the WAL writer lock excludes every
	// write, and the census memo (with its revision check behind it) may serve exact repeats.
	#memoReserved(): boolean {
		const holder = this.#censusLease;
		return holder !== undefined && !holder.releasing && this.#readReservations.current() === holder.native;
	}
	// One pure read inside the caller's open read transaction: remembered for the connection's exact
	// revision while a reservation is held, read through otherwise. Every hit is a private deep copy.
	// `hold`: the proven hold token taken before the caller's read transaction began (HeldRevision), or undefined.
	#memoLoad<T>(kind: IssuanceReadKind, key: string, read: () => T, hold?: object): T {
		issuanceReadCounts[kind].reads += 1;
		const full = (): T => {
			issuanceReadCounts[kind].fullReads += 1;
			return read();
		};
		if (!this.#memoReserved()) return full();
		const memo = this.#censusMemo;
		memo.begin(this.#database, hold);
		try {
			return memo.load(`${kind}\u0000${key}`, full);
		} finally {
			memo.end();
		}
	}
	// The same, opening its own read transaction (for reads that run as single statements).
	// `read(opened)`: opened is true when this call opened the transaction the read runs in.
	#memoTransaction<T>(kind: IssuanceReadKind, key: string, read: (opened: boolean) => T): T {
		if (!this.#memoReserved() || (this.#database as { isTransaction?: boolean }).isTransaction === true) {
			issuanceReadCounts[kind].reads += 1;
			issuanceReadCounts[kind].fullReads += 1;
			return read(false);
		}
		// Taken before BEGIN (no await between): the read transaction begins inside this proven hold.
		const hold = this.#readReservations.heldProof();
		this.#database.exec("BEGIN");
		try {
			const value = this.#memoLoad(kind, key, () => read(true), hold);
			this.#database.exec("COMMIT");
			return value;
		} catch (error) {
			try {
				this.#database.exec("ROLLBACK");
			} catch {
				/* Preserve the read failure. */
			}
			throw error;
		}
	}

	async acquireNativeReadReservation(
		input: Readonly<{ objectId: string }>
	): ReturnType<SqliteNativeReadReservationOwner["acquire"]> {
		{
			const turn = backgroundCheckpoint();
			if (turn !== undefined) await turn;
		}
		this.#assertAvailable();
		if (
			this.#roomMode &&
			this.#readReservations.current() === undefined &&
			hasOtherNodeRoomPendingPublishedMarks(this.#filename, this.#registeredParticipant)
		) {
			await flushOtherNodeRoomPublishedMarks(this.#filename, this.#registeredParticipant);
			this.#assertAvailable();
		}
		this.#postponePendingPublishedTimer();
		captureIssuanceRetirementObject(input);
		const native = await this.#readReservations.acquire();
		const pending = new Set<Promise<boolean>>(),
			token = Object.freeze({});
		let terminal: Promise<void> | undefined;
		this.#censusMemo.clear();
		const lease = {
			native,
			pending,
			token,
			releasing: false,
			release: (): Promise<void> => {
				// Revoke before the first await. Escaping probes retain tokens only,
				// never an observation, its encoded image, or this native lease.
				lease.releasing = true;
				if (this.#censusEnrollment?.leaseToken === token) this.#censusEnrollment = undefined;
				if (this.#censusCarried?.leaseToken === token) this.#censusCarried = undefined;
				if (this.#censusLease === lease) this.#censusMemo.clear();
				return (terminal ??= Promise.allSettled([...pending]).then(async () => {
					try {
						await native.release();
					} finally {
						if (this.#censusLease === lease) this.#censusLease = undefined;
					}
				}));
			},
		};
		this.#censusLease = lease;
		try {
			this.#assertAvailable();
			return Object.freeze({
				check: () => (lease.releasing ? Promise.reject(new Error("NATIVE_READ_RESERVATION_RELEASED")) : native.check()),
				release: lease.release,
			});
		} catch (primary) {
			try {
				await lease.release();
			} catch (cleanup) {
				throw new AggregateError([primary, cleanup], "native issuance read acquisition cleanup failed", {
					cause: primary,
				});
			}
			throw primary;
		}
	}
	// Native point capture is synchronous; the Promise port retains rejected argument/native failures.
	async readBoundedRecoveryCensus(input: unknown): Promise<DurableIssuanceRecoveryCensus> {
		{
			const turn = backgroundCheckpoint();
			if (turn !== undefined) await turn;
		}
		this.#assertAvailable();
		this.#postponePendingPublishedTimer();
		this.#censusEnrollment = undefined;
		const captured = captureDurableIssuanceRecoveryCensusInput(input);
		let began = false;
		try {
			// Taken before BEGIN (no await between): the read transaction begins inside this proven hold.
			const hold = this.#readReservations.heldProof();
			this.#database.exec("BEGIN");
			began = true;
			recoveryCensusCounts.reads += 1;
			const key = `${captured.objectId}\u0000${String(captured.limits.maxRows)}\u0000${String(captured.limits.maxBytes)}`;
			const memo = this.#censusMemo;
			const holder = this.#censusLease;
			const reserved = holder !== undefined && !holder.releasing && this.#readReservations.current() === holder.native;
			// Outside a held reservation every read is full (the memo is not begun: load reads through).
			if (reserved) memo.begin(this.#database, hold);
			const heldRev = reserved ? this.#heldRevision.read(this.#database, hold) : undefined;
			let observation: DurableIssuanceRecoveryCensus;
			try {
				observation = memo.load(`census\u0000${key}`, () => {
					recoveryCensusCounts.fullReads += 1;
					const facts: IssuanceRetirementRowFact[] = [];
					const rows = retirementRows(this.#database, captured.objectId, captured.limits, facts, heldRev);
					const image = cachedOrComputedRetirementImage(this.#database, captured.objectId, rows, facts, heldRev);
					const control = readRetirementControl(this.#database, captured.objectId);
					return { rows, image, control };
				});
				if (observation.image.logicalBytes > captured.limits.maxBytes)
					throw issuanceRetirementRefusal("issuance recovery census exceeds byte entitlement");
			} finally {
				memo.end();
			}
			this.#database.exec("COMMIT");
			began = false;
			this.#assertAvailable();
			const lease = this.#censusLease;
			if (lease !== undefined && !lease.releasing && this.#readReservations.current() === lease.native) {
				// The original complete native read above has validated every row,
				// preimage, plan and issued/outbox pair. Enrollment is optional DATA
				// correspondence for this exact held writer exclusion, not authority.
				// Enroll a private deep copy without eagerly encoding the whole census
				// (formal/issuance-census-bytes-carry.qnt); exact bytes are materialized
				// lazily if the warm-source charge requests them.
				try {
					const observations = new WeakMap<
						DurableIssuanceRecoveryCensus,
						Readonly<{
							input: DurableIssuanceRecoveryCensusInput;
							baseline: DurableIssuanceRecoveryCensus;
						}>
					>();
					observations.set(observation, {
						input: captured,
						baseline: detachIssuanceVerifiedValue(observation),
					});
					this.#censusEnrollment = { leaseToken: lease.token, token: Object.freeze({}), observations };
				} catch {
					/* Optional capture cannot narrow the original full read. */
				}
			}
			return observation;
		} finally {
			if (began) {
				try {
					this.#database.exec("ROLLBACK");
				} catch {
					/* Preserve source failure. */
				}
			}
		}
	}

	captureRecoveryCensusCurrentProbe(
		input: DurableIssuanceRecoveryCensusInput,
		observation: DurableIssuanceRecoveryCensus
	): DurableIssuanceRecoveryCensusCurrentProbe | undefined {
		this.#assertAvailable();
		const basis = this.#censusEnrollment,
			lease = this.#censusLease;
		if (
			basis === undefined ||
			lease === undefined ||
			lease.releasing ||
			basis.leaseToken !== lease.token ||
			this.#readReservations.current() !== lease.native
		)
			return undefined;
		const enrolled = basis.observations.get(observation);
		if (enrolled === undefined) return undefined;
		let captured: DurableIssuanceRecoveryCensusInput;
		try {
			captured = captureDurableIssuanceRecoveryCensusInput(input);
			if (
				captured.objectId !== enrolled.input.objectId ||
				captured.limits.maxRows !== enrolled.input.limits.maxRows ||
				captured.limits.maxBytes !== enrolled.input.limits.maxBytes ||
				!isClosedDurableIssuanceRecord(observation, ["rows", "image", "control"]) ||
				!samePlainCensusValue(observation, enrolled.baseline) ||
				(ownWriteImageDebug() &&
					!issuanceRetirementBytesEqual(encodeCanonicalSized(observation), encodeCanonicalSized(enrolled.baseline))) ||
				this.#censusEnrollment !== basis ||
				this.#censusLease !== lease ||
				lease.releasing ||
				this.#readReservations.current() !== lease.native
			)
				return undefined;
		} catch {
			return undefined;
		}
		basis.observations.delete(observation);
		const revision = this.#heldRevisionNow();
		const inputKey = `${captured.objectId}\u0000${String(captured.limits.maxRows)}\u0000${String(captured.limits.maxBytes)}`;
		this.#censusCarried = {
			leaseToken: lease.token,
			imageToken: basis.token,
			revision,
			inputKey,
			baseline: enrolled.baseline,
			encodedByLimitKey: new Map(),
		};
		return this.#createCensusCurrentProbe(lease.token, basis.token, revision);
	}

	// The connection's revision now: inside a proven, natively open hold and outside any transaction, the revision
	// proven in that hold (HeldRevision); otherwise one statement.
	#heldRevisionNow(): string {
		const outside = (this.#database as { isTransaction?: boolean }).isTransaction === false;
		return this.#heldRevision.read(this.#database, outside ? this.#readReservations.heldProof() : undefined);
	}

	#createCensusCurrentProbe(
		leaseToken: object,
		imageToken: object,
		revision: string
	): DurableIssuanceRecoveryCensusCurrentProbe {
		const check = (): Promise<boolean> => this.#checkCensusCurrent(leaseToken, imageToken, revision);
		const read = this.#readCarriedCensusBytes.bind(this, leaseToken, imageToken, revision);
		const probe: DurableIssuanceRecoveryCensusCurrentProbe = Object.freeze({
			checkCurrent: function (this: DurableIssuanceRecoveryCensusCurrentProbe): Promise<boolean> {
				if (this !== probe) return Promise.reject(invalid("native census probe is foreign"));
				return check();
			},
			readCarriedExactBytes: function (
				this: DurableIssuanceRecoveryCensusCurrentProbe,
				observation: DurableIssuanceRecoveryCensus,
				limits: DurableIssuanceRecoveryCensusCarryLimits
			): Uint8Array | "exceeded" | undefined {
				if (this !== probe) return undefined;
				return read(observation, limits);
			},
		});
		return probe;
	}

	#readCarriedCensusBytes(
		leaseToken: object,
		imageToken: object,
		revision: string,
		observation: DurableIssuanceRecoveryCensus,
		limits: DurableIssuanceRecoveryCensusCarryLimits
	): Uint8Array | "exceeded" | undefined {
		if (this.#closed || this.#poison !== undefined) return undefined;
		const lease = this.#censusLease;
		const carried = this.#censusCarried;
		if (
			lease === undefined ||
			lease.releasing ||
			lease.token !== leaseToken ||
			this.#readReservations.current() !== lease.native ||
			carried === undefined ||
			carried.leaseToken !== leaseToken ||
			carried.imageToken !== imageToken
		) {
			return undefined;
		}
		if (
			typeof limits !== "object" ||
			limits === null ||
			!Number.isSafeInteger(limits.maxBytes) ||
			limits.maxBytes <= 0 ||
			!Number.isSafeInteger(limits.maxItems) ||
			limits.maxItems <= 0 ||
			!Number.isSafeInteger(limits.maxDepth) ||
			limits.maxDepth <= 0
		) {
			return undefined;
		}
		try {
			this.#assertAvailable();
			if (this.#heldRevisionNow() !== revision || carried.revision !== revision) return undefined;
			if (
				!isClosedDurableIssuanceRecord(observation, ["rows", "image", "control"]) ||
				!samePlainCensusValue(observation, carried.baseline)
			) {
				return undefined;
			}
		} catch {
			return undefined;
		}
		const exactLimits = { maxBytes: limits.maxBytes, maxItems: limits.maxItems, maxDepth: limits.maxDepth };
		const limitKey = `${String(exactLimits.maxBytes)}:${String(exactLimits.maxItems)}:${String(exactLimits.maxDepth)}`;
		const cacheKey = `${carried.inputKey}\u0000${limitKey}`;
		let result = carried.encodedByLimitKey.get(limitKey);
		if (result === undefined) {
			const last = this.#lastCensusBytes;
			if (
				last !== undefined &&
				last.revision === revision &&
				last.key === cacheKey &&
				sameReadResult(carried.baseline, last.baseline)
			) {
				result = last.result;
				carried.encodedByLimitKey.set(limitKey, result);
			}
		}
		if (result === undefined) {
			try {
				result = encodeCanonicalSized(carried.baseline, exactLimits);
			} catch (error) {
				if (
					error instanceof CanonicalEncodingError &&
					(error.message === "canonical value exceeds byte limit" || error.message === "string exceeds byte limit")
				) {
					result = "exceeded";
				} else {
					return undefined;
				}
			}
			carried.encodedByLimitKey.set(limitKey, result);
			this.#lastCensusBytes = {
				revision,
				key: cacheKey,
				baseline: carried.baseline,
				result,
			};
		}
		if (ownWriteImageDebug()) {
			let actual: Uint8Array | "exceeded";
			try {
				actual = encodeCanonicalSized(observation, exactLimits);
			} catch (error) {
				if (
					error instanceof CanonicalEncodingError &&
					(error.message === "canonical value exceeds byte limit" || error.message === "string exceeds byte limit")
				) {
					actual = "exceeded";
				} else {
					throw error;
				}
			}
			const equal =
				result === "exceeded"
					? actual === "exceeded"
					: actual !== "exceeded" && issuanceRetirementBytesEqual(result, actual);
			if (!equal) {
				this.#censusCarried = undefined;
				this.#lastCensusBytes = undefined;
				throw new Error("CENSUS_CARRIED_BYTES_DIVERGED");
			}
		}
		return result === "exceeded" ? "exceeded" : result.slice();
	}

	#checkCensusCurrent(leaseToken: object, imageToken: object, revision: string): Promise<boolean> {
		const lease = this.#censusLease;
		// The probe's image is current while its enrollment is the latest, or, under the same held
		// reservation, while the connection's exact revision is the one it was captured at: an
		// unchanged database gives the same census, so a later census read of the same lease (its
		// enrollment replaced) does not make it stale.
		const currentImage = (): boolean =>
			this.#censusEnrollment?.token === imageToken || this.#heldRevisionNow() === revision;
		const task = Promise.resolve().then(async () => {
			this.#assertAvailable();
			if (
				lease === undefined ||
				lease.releasing ||
				lease.token !== leaseToken ||
				!currentImage() ||
				this.#readReservations.current() !== lease.native
			)
				return false;
			try {
				await lease.native.check();
				this.#assertAvailable();
				return (
					this.#censusLease === lease &&
					!lease.releasing &&
					currentImage() &&
					this.#readReservations.current() === lease.native
				);
			} catch (cause) {
				this.#censusEnrollment = undefined;
				this.#censusCarried = undefined;
				throw cause;
			}
		});
		lease?.pending.add(task);
		this.#signOperations.add(task);
		void task.then(
			() => {
				lease?.pending.delete(task);
				this.#signOperations.delete(task);
			},
			() => {
				lease?.pending.delete(task);
				this.#signOperations.delete(task);
			}
		);
		return task;
	}

	withNativeSignAdmission(input: unknown, sign: () => Promise<Uint8Array>): Promise<Uint8Array> {
		const operation = this.session
			? this.session.run(() => this.#withNativeSignAdmission(input, sign))
			: this.#withNativeSignAdmission(input, sign);
		this.#signOperations.add(operation);
		void operation.then(
			() => this.#signOperations.delete(operation),
			() => this.#signOperations.delete(operation)
		);
		return operation;
	}
	// Promise rejection and synchronous native admission precede callback entry.

	async #withNativeSignAdmission(input: unknown, sign: () => Promise<Uint8Array>): Promise<Uint8Array> {
		this.#assertAvailable();
		const captured = captureIssuanceNativeSignInput(input);
		this.session?.assertOwnedAuthor(captured.scope.author);
		if (typeof sign !== "function") throw invalid("native sign continuation must be a function");
		// WAL readers do not exclude native writers. This real BEGIN IMMEDIATE
		// holds SQLite's writer reservation but changes no row/schema/control.
		const releaseLocal = this.session?.reserveNativeHandle();
		let acquired: DatabaseSync | undefined;
		try {
			acquired = this.#roomMode
				? openNodeRoomOwnerDatabase(this.#filename, "issuance", registerRetirementConnection)
				: new DatabaseSync(this.#filename, {
						allowExtension: false,
						enableDoubleQuotedStringLiterals: false,
						enableForeignKeyConstraints: false,
					});
			if (!this.#roomMode) enforceNativeLocalSessionFile(acquired, this.#filename, this.session, false);
		} catch (primary) {
			try {
				acquired?.close();
			} catch (cleanup) {
				this.session?.fail(cleanup);
				throw new AggregateError([primary, cleanup], "native sign acquisition and native close failed", {
					cause: primary,
				});
			}
			try {
				releaseLocal?.();
			} catch (cleanup) {
				throw new AggregateError([primary, cleanup], "native sign acquisition and local release failed", {
					cause: primary,
				});
			}
			throw primary;
		}
		const database = acquired;
		let released = false,
			began = false;
		let releaseWriter: (() => void) | undefined;
		let releasePromise: Promise<void> | undefined;
		const release = (): Promise<void> =>
			(releasePromise ??= new Promise<void>((resolve, reject) => {
				released = true;
				const failures: unknown[] = [];
				if (began)
					try {
						database.exec("ROLLBACK");
					} catch (error) {
						failures.push(error);
					}
				try {
					database.close();
				} catch (error) {
					failures.push(error);
				}
				releaseWriter?.();
				this.#signReleases.delete(release);
				if (!failures.length)
					try {
						releaseLocal?.();
					} catch (cause) {
						failures.push(cause);
					}
				if (failures.length === 1) reject(failures[0]);
				else if (failures.length)
					reject(new AggregateError(failures, "native sign reservation release failed", { cause: failures[0] }));
				else resolve();
			}));
		this.#signReleases.add(release);
		// Native BEGIN/check happen synchronously before the original crypto task,
		// unless another private writer in this thread holds: then BEGIN waits for it.
		return joinIssuanceNativeSign(
			async () => {
				this.#assertAvailable();
				if (released) throw issuanceRetirementRefusal("native sign reservation released");
				if (!began) {
					for (const wait of this.#ownerWriterWaits("native sign admission failed")) {
						await wait;
						this.#assertAvailable();
						if (released) throw issuanceRetirementRefusal("native sign reservation released");
					}
					database.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT}`);
					if (this.#roomMode) {
						releaseWriter ??= acquireNodeRoomOwnerWriteLockSync(this.#filename, "issuance");
						database.exec("BEGIN");
					} else {
						releaseWriter ??= holdNativeWriter(this.#filename);
						beginWriteTransaction(database);
					}
					began = true;
					if (!schemaAuthorityMatches(database)) throw unsupported("native sign schema changed");
				}
				const lineage = readNativeLineage(database, captured.scope, "writer");
				if (!lineage || lineage.exhausted || lineage.next !== captured.sequence)
					throw issuanceRetirementRefusal("native sign lineage changed");
				assertRetirementRow(database, captured.scope, captured.sequence, captured.bytes, captured.digest);
			},
			release,
			() => (this.session ? this.session.withOwnedOperationSigning(captured.digest, sign) : sign())
		);
	}

	// Async preserves promise rejection for input/native failures.
	async acquireRetirementControl(input: { readonly objectId: string }): Promise<DurableIssuanceRetirementControlRead> {
		{
			const turn = backgroundCheckpoint();
			if (turn !== undefined) await turn;
		}
		this.#assertAvailable();
		const objectId = captureIssuanceRetirementObject(input);
		let snapshot = this.#retirementSnapshot(objectId);
		if (snapshot.control === null) {
			const incarnation = issuanceRetirementHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
			const born: DurableIssuanceRetirementControl = {
				kind: "v3-issuance-retirement-control-1",
				objectId,
				incarnation,
				revision: 0,
				sequence: 0,
				active: null,
				completed: null,
			};
			const bornBytes = encodeIssuanceRetirementControl(born);
			for (const wait of this.#writerWaits("issuance retirement birth failed")) await wait;
			let began = false;
			try {
				beginWriteTransaction(this.#database);
				began = true;
				const currentFacts: IssuanceRetirementRowFact[] = [];
				const currentRows = retirementRows(this.#database, objectId, ISSUANCE_RETIREMENT_LIMITS, currentFacts);
				if (
					readRetirementControl(this.#database, objectId) !== null ||
					issuanceRetirementImage(currentRows, objectId, currentFacts).imageDigest !== snapshot.image.imageDigest
				)
					throw issuanceRetirementRefusal("issuance retirement birth stale");
				configuredStatement(this.#database, "INSERT INTO retirement_controls(object_id,record) VALUES(?,?)").run(
					objectId,
					bornBytes
				);
				dropConnectionSummary(this.#database);
				dropConnectionSummary(this.#idleIssueWriter?.database);
				this.#database.exec("COMMIT");
				began = false;
			} catch (error) {
				if (began) {
					try {
						this.#database.exec("ROLLBACK");
					} catch {
						/* Preserve first error. */
					}
				}
				const observed = this.#retirementSnapshot(objectId);
				if (
					observed.controlBytes === null ||
					!issuanceRetirementBytesEqual(observed.controlBytes, bornBytes) ||
					observed.image.imageDigest !== snapshot.image.imageDigest
				)
					throw error;
			}
			snapshot = this.#retirementSnapshot(objectId);
		}
		const control = snapshot.control as DurableIssuanceRetirementControl;
		const captured = snapshot.image;
		const capturedControlBytes = snapshot.controlBytes as Uint8Array;
		// The snapshot's rows never leave this closure and are never mutated (every transition function is pure), so
		// their census facts stand for them by identity in every image the transition computes.
		const byRow = issuanceRetirementRowFactsByRow(snapshot.rows, snapshot.facts);
		// Native SQLite CAS is synchronous; the capability keeps async delivery.
		return createIssuanceRetirementControlRead(control, captured, async (next, p) => {
			{
				const turn = backgroundCheckpoint();
				if (turn !== undefined) await turn;
			}
			this.#assertAvailable();
			// The expected target is a pure function of the captured snapshot: computed in its own
			// slice, before the writer is taken (the CAS below rechecks the source against it).
			// An unchanged target is the snapshot's own rows, whose image was captured with them.
			const expectedRows = withIssuanceRetirementRowFacts(byRow, () =>
				issuanceRetirementTransitionRows(control, next, snapshot.rows)
			);
			const expectedImage =
				expectedRows === snapshot.rows
					? captured
					: withIssuanceRetirementRowFacts(byRow, () => issuanceRetirementImage(expectedRows, objectId));
			// Encoded once where the original first encoded it (the control write), then reused by the readback.
			let nextBytes: Uint8Array | undefined;
			{
				const turn = backgroundCheckpoint();
				if (turn !== undefined) await turn;
			}
			this.#assertAvailable();
			// The acquisition's lock was released with it: a read reservation may have come since.
			for (const wait of this.#ownerWriterWaits("issuance retirement transition failed")) await wait;
			let releaseOwner: (() => void) | undefined;
			let began = false;
			let primary: unknown;
			try {
				if (this.#roomMode) releaseOwner = acquireNodeRoomOwnerWriteLockSync(this.#filename, "issuance");
				beginWriteTransaction(this.#database);
				began = true;
				const currentRecord = readRetirementControlRecord(this.#database, objectId);
				const current = currentRecord?.control ?? null;
				// The connection revision equal to the snapshot's, on the same connection, proves no row (and no
				// control) changed since: the rows are the snapshot's and the target is the expected one
				// (formal/issuance-retirement-transition-proof.qnt). Otherwise the rows are read again, as before;
				// TS_DRP_DEBUG_QUOTE_STATE=1 always reads them and refuses a proof they contradict.
				const proven =
					snapshot.connection === this.#database && connectionRevision(this.#database) === snapshot.revision;
				const debug = ownWriteImageDebug();
				let rows = snapshot.rows;
				let sourceStale = false;
				if (!proven || debug) {
					const rowFacts: IssuanceRetirementRowFact[] = [];
					rows = retirementRows(this.#database, objectId, ISSUANCE_RETIREMENT_LIMITS, rowFacts);
					issuanceRetirementRowFactsByRow(rows, rowFacts, byRow);
					sourceStale = issuanceRetirementImage(rows, objectId, rowFacts).imageDigest !== captured.imageDigest;
					if (proven && sourceStale) throw new Error("ISSUANCE_RETIREMENT_REVISION_DIVERGED");
				}
				// Decoding refuses unless the stored record is the control's encoding: equal bytes are equal encodings.
				if (!currentRecord || !issuanceRetirementBytesEqual(currentRecord.bytes, capturedControlBytes) || sourceStale)
					throw issuanceRetirementRefusal("issuance retirement source stale");
				const live = current as DurableIssuanceRetirementControl;
				const sourceRows = rows;
				const targetRows = withIssuanceRetirementRowFacts(byRow, () => {
					if (p) assertIssuanceRetirementPreparationRows(live, p, sourceRows);
					return issuanceRetirementTransitionRows(live, next, sourceRows);
				});
				if (
					(!proven || debug) &&
					withIssuanceRetirementRowFacts(byRow, () => issuanceRetirementImage(targetRows, objectId)).imageDigest !==
						expectedImage.imageDigest
				) {
					if (proven) throw new Error("ISSUANCE_RETIREMENT_REVISION_DIVERGED");
					throw issuanceRetirementRefusal("issuance retirement target stale");
				}
				// Rule A: the commit moves the BEFORE images to the one side row (or drops a stale one).
				const planBefore = withIssuanceRetirementRowFacts(byRow, () =>
					issuanceRetirementTransitionPlanBefore(live, next, sourceRows)
				);
				if (planBefore === null)
					configuredStatement(this.#database, "DELETE FROM retirement_plan_before WHERE object_id=?").run(objectId);
				else if (planBefore !== undefined)
					configuredStatement(
						this.#database,
						"INSERT INTO retirement_plan_before(object_id,record) VALUES(?,?) ON CONFLICT(object_id) DO UPDATE SET record=excluded.record"
					).run(objectId, planBefore);
				for (let index = 0; index < rows.plans.length; index++) {
					const before = rows.plans[index],
						after = targetRows.plans[index];
					if (after === before) continue;
					const written = configuredStatement(
						this.#database,
						"UPDATE settlement_plans SET revision=?,fence_sequence=?,entries_json=? WHERE object_id=? AND author=? AND revision=?"
					).run(
						after.revision,
						after.fenceSequence,
						settlementPlanEntriesJson(after),
						after.scope.objectId,
						after.scope.author,
						before.revision
					);
					if (written.changes !== 1) throw issuanceRetirementRefusal("issuance retirement plan CAS stale");
				}
				nextBytes = encodeIssuanceRetirementControl(next);
				configuredStatement(this.#database, "UPDATE retirement_controls SET record=? WHERE object_id=?").run(
					nextBytes,
					objectId
				);
				dropConnectionSummary(this.#database);
				dropConnectionSummary(this.#idleIssueWriter?.database);
				this.#database.exec("COMMIT");
				began = false;
			} catch (error) {
				primary = error;
				if (began) {
					try {
						this.#database.exec("ROLLBACK");
					} catch {
						/* Readback owns ambiguity. */
					}
				}
			} finally {
				releaseNodeRoomOwnerWriteLockAfterOutcome(releaseOwner);
			}
			let observed: RetirementSnapshot;
			try {
				observed = this.#retirementSnapshot(objectId);
			} catch {
				throw new DurableIssuanceContractError("ISSUANCE_OUTCOME_UNKNOWN", "issuance retirement outcome unknown");
			}
			if (
				observed.control &&
				observed.controlBytes !== null &&
				issuanceRetirementBytesEqual(observed.controlBytes, (nextBytes ??= encodeIssuanceRetirementControl(next))) &&
				observed.image.imageDigest === expectedImage.imageDigest
			)
				return observed.control;
			if (
				observed.control &&
				observed.controlBytes !== null &&
				issuanceRetirementBytesEqual(observed.controlBytes, capturedControlBytes) &&
				observed.image.imageDigest === captured.imageDigest
			)
				throw primary === undefined
					? issuanceRetirementRefusal("issuance retirement unchanged")
					: mapSubstrate(primary, "issuance retirement transition failed");
			throw primary instanceof DurableIssuanceContractError || primary instanceof DurableIssuanceInvalidArgumentError
				? primary
				: new DurableIssuanceContractError("ISSUANCE_OUTCOME_UNKNOWN", "issuance retirement readback ambiguous");
		});
	}
	async readRetirementPlanBefore(input: { readonly objectId: string }): Promise<Uint8Array | null> {
		{
			const turn = backgroundCheckpoint();
			if (turn !== undefined) await turn;
		}
		this.#assertAvailable();
		const objectId = captureIssuanceRetirementObject(input);
		const row = configuredStatement(this.#database, "SELECT record FROM retirement_plan_before WHERE object_id=?").get(
			objectId
		) as { record: Uint8Array } | undefined;
		return row === undefined ? null : new Uint8Array(row.record);
	}
	/**
	 * Rows, image and control in one read transaction, with the row facts, the control's stored bytes and the
	 * connection revision read inside it (that same snapshot) on this connection.
	 */
	#retirementSnapshot(objectId: string): RetirementSnapshot {
		this.#assertAvailable();
		let began = false;
		try {
			const connection = this.#database;
			connection.exec("BEGIN");
			began = true;
			const facts: IssuanceRetirementRowFact[] = [];
			const rows = retirementRows(connection, objectId, ISSUANCE_RETIREMENT_LIMITS, facts);
			const image = issuanceRetirementImage(rows, objectId, facts);
			const record = readRetirementControlRecord(connection, objectId);
			const revision = connectionRevision(connection);
			connection.exec("COMMIT");
			began = false;
			return {
				rows,
				image,
				facts,
				control: record?.control ?? null,
				controlBytes: record?.bytes ?? null,
				revision,
				connection,
			};
		} finally {
			if (began) {
				try {
					this.#database.exec("ROLLBACK");
				} catch {
					/* Preserve source failure. */
				}
			}
		}
	}

	/** The parked issue writer, only while the path still names the file it opened; else closed. */
	#takeIdleIssueWriter(): Readonly<{ database: DatabaseSync; dev: number; ino: number }> | undefined {
		const idle = this.#idleIssueWriter;
		this.#idleIssueWriter = undefined;
		if (idle === undefined) return undefined;
		let same = false;
		try {
			const now = statSync(this.#filename);
			same = now.dev === idle.dev && now.ino === idle.ino;
		} catch {
			same = false;
		}
		if (same) return idle;
		dropConnectionSummary(idle.database);
		try {
			idle.database.close();
		} catch {
			/* A stale parked connection holds nothing; the fresh open decides. */
		}
		return undefined;
	}

	bindCoordinatorParticipant(store: object, participant: NodeRoomIssuanceCoordinatorParticipant): void {
		this.#registeredStore = store;
		this.#registeredParticipant = participant;
	}

	isClosed(): boolean {
		return this.#closed || this.#poison !== undefined;
	}

	hasPendingPublishedMarks(): boolean {
		return this.#pendingPublishedMarks.size > 0 || this.#pendingPublishedFlushInFlight !== undefined;
	}

	#clearPendingPublishedTimer(): void {
		if (this.#pendingPublishedTimer !== undefined) {
			clearTimeout(this.#pendingPublishedTimer);
			this.#pendingPublishedTimer = undefined;
		}
	}

	#postponePendingPublishedTimer(): void {
		if (
			this.#pendingPublishedTimer !== undefined &&
			this.#pendingPublishedFirstBufferedAt > 0 &&
			Date.now() - this.#pendingPublishedFirstBufferedAt < 250
		) {
			this.#clearPendingPublishedTimer();
			this.#schedulePendingPublishedFlush();
		}
	}

	pauseIdlePublishedFlush(): () => void {
		this.#idleFlushPauseDepth += 1;
		this.#clearPendingPublishedTimer();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (this.#idleFlushPauseDepth > 0) this.#idleFlushPauseDepth -= 1;
			if (this.#idleFlushPauseDepth === 0) {
				if (
					!this.#closed &&
					this.#poison === undefined &&
					this.#pendingPublishedMarks.size > 0 &&
					this.#pendingPublishedFirstBufferedAt > 0 &&
					Date.now() - this.#pendingPublishedFirstBufferedAt >= 250 &&
					this.#readReservations.current() === undefined
				) {
					void this.flushPendingPublishedMarks().catch(() => {
						if (!this.#closed && this.#poison === undefined && this.#pendingPublishedMarks.size > 0) {
							this.#schedulePendingPublishedFlush(50);
						}
					});
					return;
				}
				this.#schedulePendingPublishedFlush();
			}
		};
	}

	#schedulePendingPublishedFlush(minDelayMs = 0): void {
		if (
			this.#idleFlushPauseDepth > 0 ||
			this.#closed ||
			this.#poison !== undefined ||
			this.#pendingPublishedMarks.size === 0
		) {
			return;
		}
		if (this.#pendingPublishedTimer !== undefined) return;
		const remainingToMaxAge =
			this.#pendingPublishedFirstBufferedAt > 0
				? Math.max(0, 250 - (Date.now() - this.#pendingPublishedFirstBufferedAt))
				: 50;
		const delayMs = Math.max(minDelayMs, Math.min(50, remainingToMaxAge));
		const timer = setTimeout(() => {
			this.#pendingPublishedTimer = undefined;
			if (this.#closed || this.#poison !== undefined || this.#pendingPublishedMarks.size === 0) return;
			// Never queue a background mark flush behind an active in-process read reservation or paused local activity.
			if (this.#idleFlushPauseDepth > 0 || this.#readReservations.current() !== undefined) {
				this.#schedulePendingPublishedFlush(50);
				return;
			}
			void this.flushPendingPublishedMarks().catch(() => {
				if (!this.#closed && this.#poison === undefined && this.#pendingPublishedMarks.size > 0) {
					this.#schedulePendingPublishedFlush(50);
				}
			});
		}, delayMs);
		if (typeof (timer as { unref?(): void }).unref === "function") {
			(timer as { unref(): void }).unref();
		}
		this.#pendingPublishedTimer = timer;
	}

	bufferOutboxPublishedMark(input: DurableOutboxPublicationTransitionInput): void {
		this.#assertAvailable();
		const captured = this.#capturePublicationInput(input);
		const key = `${captured.scope.objectId}\0${captured.scope.author}\0${captured.authorSequence}`;
		if (this.#pendingPublishedMarks.size === 0) {
			this.#pendingPublishedFirstBufferedAt = Date.now();
		}
		this.#pendingPublishedMarks.set(
			key,
			Object.freeze({
				scope: copyDurableIssueScope(captured.scope),
				authorSequence: captured.authorSequence,
				digest: new Uint8Array(captured.digest),
			})
		);
		this.#schedulePendingPublishedFlush();
	}

	#applyBufferedPublishedMarksInTx(
		database: DatabaseSync,
		marks: readonly Readonly<{
			readonly scope: DurableIssueScope;
			readonly authorSequence: number;
			readonly digest: Uint8Array;
		}>[],
		skipBumpObjectId?: string
	): number {
		let applied = 0;
		const touchedObjectIds = new Set<string>();
		for (const mark of marks) {
			const observation = this.#queryTerminal(mark.scope, mark.authorSequence, database);
			const status = this.#publicationStatus(observation, mark);
			if (status === "published" || status === "pruned" || status === "never-issued" || status === "foreign-digest") {
				// Definitively obsolete or non-applicable mark: drop from buffer without blocking
				// other buffered marks or subsequent coordinated commits.
				continue;
			}
			if (status === "corrupt") {
				throw this.#latchCorruption("buffered publication closure is incomplete or malformed");
			}
			const expiryPlan = readSettlementPlanRow(database, mark.scope);
			if (expiryPlan === undefined) throw this.#latchCorruption("stored settlement plan is malformed");
			try {
				if (observation.issuedRecord) {
					assertRetirementRow(
						database,
						mark.scope,
						mark.authorSequence,
						observation.issuedRecord.envelope.canonicalPreimageBytes,
						observation.issuedRecord.envelope.digest
					);
				}
				assertSettlementExpiryPublicationExclusive(expiryPlan, [
					{ authorSequence: mark.authorSequence, publishState: "published" },
				]);
			} catch (refusal) {
				const code = refusal !== null && typeof refusal === "object" ? (refusal as { code?: unknown }).code : undefined;
				if (refusal instanceof RoomRetentionRefusal || code === "ISSUANCE_RETRY_REQUIRED") {
					// Another process durably expired or retired this row after the mark was buffered;
					// drop this superseded mark instead of wedging future commits/flushes.
					continue;
				}
				throw refusal;
			}
			const changes = configuredStatement(
				database,
				"UPDATE issuance_outbox SET publish_state = 'published' WHERE object_id=? AND author=? AND author_sequence=? AND digest=? AND publish_state = 'pending'"
			).run(mark.scope.objectId, mark.scope.author, mark.authorSequence, mark.digest).changes;
			if (changes !== 1) throw this.#latchCorruption("buffered publication update changed an impossible row count");
			applied += 1;
			touchedObjectIds.add(mark.scope.objectId);
		}
		for (const objectId of touchedObjectIds) {
			if (objectId !== skipBumpObjectId) {
				bumpRetirement(database, objectId);
			}
		}
		return applied;
	}

	flushPendingPublishedMarksSync(allowDuringClose = false): void {
		if ((!allowDuringClose && this.#closed) || this.#poison !== undefined || this.#pendingPublishedMarks.size === 0)
			return;
		// Never block the single-threaded JS event loop synchronously waiting on a lock held by an
		// in-process read reservation or async writer/flush; preserve retry scheduling instead.
		if (
			this.#readReservations.current() !== undefined ||
			this.#pendingPublishedFlushInFlight !== undefined ||
			(this.#roomMode && isNodeRoomOwnerLockHeldInProcess(this.#filename, "issuance"))
		) {
			if (!allowDuringClose) this.#schedulePendingPublishedFlush();
			return;
		}
		this.#clearPendingPublishedTimer();
		const entries = Array.from(this.#pendingPublishedMarks.entries());
		if (entries.length === 0) return;
		const marks = entries.map(([, mark]) => mark);
		for (const [key] of entries) this.#pendingPublishedMarks.delete(key);
		if (this.#pendingPublishedMarks.size === 0) this.#pendingPublishedFirstBufferedAt = 0;
		let releaseLock: (() => void) | undefined;
		let began = false;
		try {
			if (this.#roomMode) releaseLock = acquireNodeRoomOwnerWriteLockSync(this.#filename, "issuance");
			beginWriteTransaction(this.#database);
			began = true;
			verifyAuthority(this.#database);
			this.#applyBufferedPublishedMarksInTx(this.#database, marks);
			dropConnectionSummary(this.#database);
			dropConnectionSummary(this.#idleIssueWriter?.database);
			this.#database.exec("COMMIT");
			began = false;
		} catch (error) {
			for (const [key, mark] of entries) {
				if (!this.#pendingPublishedMarks.has(key)) this.#pendingPublishedMarks.set(key, mark);
			}
			if (!allowDuringClose && this.#pendingPublishedMarks.size > 0) {
				this.#schedulePendingPublishedFlush();
			}
			if (began) {
				dropConnectionSummary(this.#database);
				try {
					this.#database.exec("ROLLBACK");
				} catch {
					/* preserve primary error */
				}
			}
			throw this.#mapOperationError(error, "buffered publication flush failed");
		} finally {
			releaseLock?.();
		}
	}

	async flushPendingPublishedMarks(allowDuringClose = false): Promise<void> {
		for (;;) {
			if (this.#pendingPublishedFlushInFlight !== undefined) {
				await this.#pendingPublishedFlushInFlight;
				if (this.#pendingPublishedMarks.size === 0 || (!allowDuringClose && this.#closed) || this.#poison !== undefined)
					return;
				continue;
			}
			this.#clearPendingPublishedTimer();
			if ((!allowDuringClose && this.#closed) || this.#poison !== undefined || this.#pendingPublishedMarks.size === 0)
				return;
			const run = (async (): Promise<void> => {
				let releaseLock: (() => void) | undefined;
				let began = false;
				let entries: Array<
					readonly [
						string,
						Readonly<{
							readonly scope: DurableIssueScope;
							readonly authorSequence: number;
							readonly digest: Uint8Array;
						}>,
					]
				> = [];
				try {
					for (const wait of this.#writerWaits("buffered publication flush failed")) await wait;
					if (this.#poison !== undefined || this.#pendingPublishedMarks.size === 0) return;
					if (this.#roomMode) {
						releaseLock = await acquireNodeRoomOwnerWriteLock(this.#filename, "issuance");
					}
					if (this.#poison !== undefined || this.#pendingPublishedMarks.size === 0) return;
					// Drain buffered marks ONLY after acquiring the write lock so sync fences and close()
					// never observe an artificially empty map while an async flush is waiting for the lock.
					// Note: an already-started flush is allowed to finish during close() because close()
					// awaits inFlightFlush before closing this.#database.
					entries = Array.from(this.#pendingPublishedMarks.entries());
					const marks = entries.map(([, mark]) => mark);
					for (const [key] of entries) this.#pendingPublishedMarks.delete(key);
					if (this.#pendingPublishedMarks.size === 0) this.#pendingPublishedFirstBufferedAt = 0;
					beginWriteTransaction(this.#database);
					began = true;
					verifyAuthority(this.#database);
					this.#applyBufferedPublishedMarksInTx(this.#database, marks);
					dropConnectionSummary(this.#database);
					dropConnectionSummary(this.#idleIssueWriter?.database);
					this.#database.exec("COMMIT");
					began = false;
				} catch (error) {
					for (const [key, mark] of entries) {
						if (!this.#pendingPublishedMarks.has(key)) this.#pendingPublishedMarks.set(key, mark);
					}
					if (!this.#closed && this.#poison === undefined && this.#pendingPublishedMarks.size > 0) {
						this.#schedulePendingPublishedFlush();
					}
					if (began) {
						dropConnectionSummary(this.#database);
						try {
							this.#database.exec("ROLLBACK");
						} catch {
							/* preserve primary error */
						}
					}
					throw this.#mapOperationError(error, "buffered publication flush failed");
				} finally {
					releaseLock?.();
				}
			})();
			this.#pendingPublishedFlushInFlight = run;
			try {
				await run;
			} finally {
				if (this.#pendingPublishedFlushInFlight === run) this.#pendingPublishedFlushInFlight = undefined;
			}
			if (this.#pendingPublishedMarks.size === 0 || (!allowDuringClose && this.#closed) || this.#poison !== undefined)
				return;
		}
	}

	checkSettlementReplacementReserve(
		input: Readonly<{
			readonly scope: DurableIssueScope;
			readonly exactCanonicalUnsignedVertexBytes: Uint8Array;
			readonly reserve?: Readonly<{ readonly maxDependencies: number }>;
		}>
	): void {
		this.#assertAvailable();
		const captured = captureIssuanceNativeSignInput({
			scope: input.scope,
			exactCanonicalUnsignedVertexBytes: input.exactCanonicalUnsignedVertexBytes,
		});
		if (input.reserve === undefined) {
			try {
				assertRetirementRow(this.#database, captured.scope, captured.sequence, captured.bytes, captured.digest);
			} catch (error) {
				throw this.#mapOperationError(error, "issuance retirement admission check failed");
			}
			return;
		}
		const alreadyInTx = (this.#database as { isTransaction?: boolean }).isTransaction === true;
		let began = false;
		try {
			if (!alreadyInTx) {
				this.#database.exec("BEGIN");
				began = true;
			}
			const rows = retirementRows(this.#database, captured.scope.objectId, ISSUANCE_RETIREMENT_LIMITS);
			issuanceSettlementReplacementReserveCharge(
				rows,
				captured.scope,
				{
					authorSequence: captured.sequence,
					canonicalPreimageBytes: captured.bytes,
					digest: captured.digest,
				},
				input.reserve
			);
			assertRetirementRow(this.#database, captured.scope, captured.sequence, captured.bytes, captured.digest);
			if (began) {
				this.#database.exec("COMMIT");
				began = false;
			}
		} catch (error) {
			if (began) {
				try {
					this.#database.exec("ROLLBACK");
				} catch {
					/* preserve primary capacity refusal */
				}
			}
			throw error;
		}
	}

	prepareCoordinatorInTx(
		database: DatabaseSync,
		input: NodeRoomSingleCommitIssuanceInput
	): Readonly<{
		readonly detached: DurableIssueScope;
		readonly key: string;
		readonly active: ActiveInMemoryBlock | undefined;
		readonly current: NativeLineage;
		readonly sbLineage: StoredSequenceBlockLineage;
		readonly validated: readonly DurableIssueCommit[];
		readonly publishState: "pending" | "published";
		readonly drainedMarks: readonly (readonly [
			string,
			Readonly<{ readonly scope: DurableIssueScope; readonly authorSequence: number; readonly digest: Uint8Array }>,
		])[];
	}> {
		this.#assertAvailable();
		assertDurableIssueScope(input.scope);
		const detached = copyDurableIssueScope(input.scope);
		this.session?.assertOwnedAuthor(detached.author);
		const publishState = input.publishState;
		if (publishState !== "pending" && publishState !== "published") {
			throw invalid("publishState must be pending or published");
		}
		if (!Array.isArray(input.commits) || input.commits.length === 0) {
			throw invalid("single-commit coordinator requires at least one commit");
		}
		if (!isV7SequenceBlockStore(database)) {
			throw failure("ISSUANCE_RETRY_REQUIRED", "store has no active sequence block reservation");
		}
		const current = readNativeLineage(database, detached, "writer");
		if (current === undefined) throw this.#latchCorruption("stored lineage is malformed");
		if (current.exhausted) throw failure("ISSUANCE_EXHAUSTED", "author sequence lineage is exhausted");
		const sbLineage = readSequenceBlockLineage(database, detached);
		if (sbLineage === null) {
			throw failure("ISSUANCE_RETRY_REQUIRED", "scope has no active sequence block reservation");
		}
		if (sbLineage.issuedThrough + input.commits.length > current.next) {
			throw failure("ISSUANCE_RETRY_REQUIRED", "single-commit batch exceeds reserved sequence block");
		}
		const validated: DurableIssueCommit[] = [];
		for (let i = 0; i < input.commits.length; i += 1) {
			const seq = sbLineage.issuedThrough + i;
			const commit = copyAndValidateDurableIssueCommit(input.commits[i], detached, seq);
			if (commit.planEffect !== undefined) {
				throw invalid("coordinated single-commit does not support settlement planEffect");
			}
			if (commit.envelope.canonicalPreimageBytes.byteLength > sbLineage.reservedMaxRowBytes) {
				throw invalid("single-commit row exceeds reserved block maxRowBytes");
			}
			validated.push(commit);
		}
		// Verify pre-commit issuance quote currency BEFORE any mutation (including piggybacked marks)!
		if (input.expectedIssuanceImageDigest !== undefined) {
			const facts: IssuanceRetirementRowFact[] = [];
			const rows = retirementRows(database, detached.objectId, ISSUANCE_RETIREMENT_LIMITS, facts);
			const image = issuanceRetirementImage(rows, detached.objectId, facts);
			const control = readRetirementControlRecord(database, detached.objectId);
			const actualControlBytes = control === null ? null : control.bytes;
			const expectedControlBytes = input.expectedIssuanceControlBytes ?? null;
			if (
				image.imageDigest !== input.expectedIssuanceImageDigest ||
				(actualControlBytes === null
					? expectedControlBytes !== null
					: expectedControlBytes === null || !issuanceRetirementBytesEqual(actualControlBytes, expectedControlBytes))
			) {
				throw issuanceRetirementRefusal("native issuance quote currency changed");
			}
		}
		if (input.settlementReplacementReserve !== undefined) {
			const rows = retirementRows(database, detached.objectId, ISSUANCE_RETIREMENT_LIMITS);
			const first = validated[0];
			issuanceSettlementReplacementReserveCharge(
				rows,
				detached,
				{
					authorSequence: first.authorSequence,
					canonicalPreimageBytes: first.envelope.canonicalPreimageBytes,
					digest: first.envelope.digest,
				},
				input.settlementReplacementReserve
			);
		}
		for (const candidate of validated) {
			assertRetirementRow(
				database,
				detached,
				candidate.authorSequence,
				candidate.envelope.canonicalPreimageBytes,
				candidate.envelope.digest
			);
		}
		const key = sequenceBlockScopeKey(detached);
		const active = this.#activeBlocks.get(key);
		this.#clearPendingPublishedTimer();
		const drainedMarks = Array.from(this.#pendingPublishedMarks.entries());
		for (const [markKey] of drainedMarks) this.#pendingPublishedMarks.delete(markKey);
		if (this.#pendingPublishedMarks.size === 0) this.#pendingPublishedFirstBufferedAt = 0;
		return Object.freeze({
			detached,
			key,
			active,
			current,
			sbLineage,
			validated: Object.freeze(validated),
			publishState,
			drainedMarks: Object.freeze(drainedMarks),
		});
	}

	applyCoordinatorInTx(
		database: DatabaseSync,
		prepared: ReturnType<NodeIssuanceImplementation["prepareCoordinatorInTx"]>
	): Readonly<{ flushedPublishedMarks: number }> {
		const { detached, current, sbLineage, validated, publishState, drainedMarks } = prepared;
		let flushedPublishedMarks = 0;
		if (drainedMarks.length > 0) {
			flushedPublishedMarks = this.#applyBufferedPublishedMarksInTx(
				database,
				drainedMarks.map(([, mark]) => mark),
				detached.objectId
			);
		}
		for (const candidate of validated) {
			const issuedChanges = configuredStatement(
				database,
				"INSERT INTO issued_records (object_id,author,author_sequence,canonical_preimage,digest,signature) VALUES(?,?,?,?,?,?)"
			).run(
				detached.objectId,
				detached.author,
				candidate.authorSequence,
				candidate.envelope.canonicalPreimageBytes,
				candidate.envelope.digest,
				candidate.envelope.signature
			).changes;
			if (issuedChanges !== 1) throw this.#latchCorruption("coordinator issued insert changed an impossible row count");
			const outboxChanges = configuredStatement(
				database,
				"INSERT INTO issuance_outbox (object_id,author,author_sequence,digest,publish_state) VALUES(?,?,?,?,?)"
			).run(
				detached.objectId,
				detached.author,
				candidate.authorSequence,
				candidate.envelope.digest,
				publishState
			).changes;
			if (outboxChanges !== 1) throw this.#latchCorruption("coordinator outbox insert changed an impossible row count");
		}
		const newIssuedThrough = sbLineage.issuedThrough + validated.length;
		const remaining = Math.max(0, current.next - newIssuedThrough);
		const newReservedBytes =
			remaining > 0 ? sequenceBlockCapacityChargeBytes(remaining, sbLineage.reservedMaxRowBytes, true) : 0;
		const sbChanges = configuredStatement(
			database,
			"UPDATE sequence_block_lineages SET issued_through=?,reserved_capacity_bytes=? WHERE object_id=? AND author=? AND issued_through=?"
		).run(newIssuedThrough, newReservedBytes, detached.objectId, detached.author, sbLineage.issuedThrough).changes;
		if (sbChanges !== 1)
			throw this.#latchCorruption("coordinator sequence block update changed an impossible row count");
		bumpRetirement(database, detached.objectId);
		dropConnectionSummary(database);
		dropConnectionSummary(this.#database);
		dropConnectionSummary(this.#idleIssueWriter?.database);
		return Object.freeze({ flushedPublishedMarks });
	}

	afterCoordinatorCommit(
		prepared: ReturnType<NodeIssuanceImplementation["prepareCoordinatorInTx"]>
	): readonly DurableIssueCommit[] {
		const { key, active, sbLineage, validated } = prepared;
		const newIssuedThrough = sbLineage.issuedThrough + validated.length;
		if (active !== undefined && this.#activeBlocks.get(key) === active) {
			if (active.cursor < newIssuedThrough) active.cursor = newIssuedThrough;
			while (active.unsaved.length > 0 && active.unsaved[0].authorSequence < newIssuedThrough) {
				active.unsaved.shift();
			}
			if (newIssuedThrough >= active.to) {
				this.#activeBlocks.delete(key);
			}
		}
		return Object.freeze(validated.map((c) => cloneDurableIssueCommit(c)));
	}

	afterCoordinatorRollback(
		database: DatabaseSync | undefined,
		scope: Readonly<{ readonly objectId: string; readonly author: string }>,
		prepared: ReturnType<NodeIssuanceImplementation["prepareCoordinatorInTx"]> | undefined
	): void {
		if (database !== undefined) dropConnectionSummary(database);
		dropConnectionSummary(this.#database);
		dropConnectionSummary(this.#idleIssueWriter?.database);
		// Drop any in-memory sequence-block cursor for this scope so recovery observes the exact
		// durable SQLite block state (abandoned tail) rather than an advanced uncommitted cursor.
		this.#activeBlocks.delete(sequenceBlockScopeKey(scope));
		if (prepared !== undefined && prepared.drainedMarks.length > 0) {
			for (const [markKey, mark] of prepared.drainedMarks) {
				if (!this.#pendingPublishedMarks.has(markKey)) {
					this.#pendingPublishedMarks.set(markKey, mark);
				}
			}
			this.#schedulePendingPublishedFlush();
		}
	}

	close(): Promise<void> {
		if (this.#closePromise !== undefined) return this.#closePromise;
		this.#clearPendingPublishedTimer();
		const inFlightFlush = this.#pendingPublishedFlushInFlight;
		if (inFlightFlush === undefined && this.#pendingPublishedMarks.size > 0 && this.#poison === undefined) {
			try {
				this.flushPendingPublishedMarksSync();
			} catch {
				// Close stays non-rejecting; uncommitted marks remain pending for idempotent recovery.
			}
		}
		this.#closed = true;
		if (this.#registeredStore !== undefined && this.#registeredParticipant !== undefined) {
			unregisterNodeRoomIssuanceParticipant(this.#registeredStore, this.#registeredParticipant);
			this.#registeredStore = undefined;
			this.#registeredParticipant = undefined;
		}
		this.#activeBlocks.clear();
		this.#censusEnrollment = undefined;
		this.#censusCarried = undefined;
		this.#lastCensusBytes = undefined;
		dropConnectionSummary(this.#database);
		dropConnectionSummary(this.#idleIssueWriter?.database);
		this.#readReservations.revoke();
		const finalizeClose = (): void => {
			if (this.#pendingPublishedMarks.size > 0 && this.#poison === undefined) {
				try {
					this.flushPendingPublishedMarksSync(true);
				} catch {
					// Best-effort final drain after in-flight async flush settles.
				}
			}
			try {
				this.#database.close();
			} catch {
				// Close is an idempotent, non-rejecting capability operation.
			}
			try {
				this.#idleIssueWriter?.database.close();
			} catch {
				// Parked connections hold no transaction; close stays non-rejecting.
			}
			this.#idleIssueWriter = undefined;
		};
		const releases = Array.from(this.#signReleases);
		const readJoined =
			this.session || this.#censusLease === undefined
				? this.#readReservations.close()
				: this.#censusLease.release().then(() => this.#readReservations.close());
		const needsAsyncDrain =
			inFlightFlush !== undefined || (this.#pendingPublishedMarks.size > 0 && this.#poison === undefined);
		if (!needsAsyncDrain) {
			finalizeClose();
		}
		// Revoke admission now; exclusion outlives already-entered crypto.
		this.#closePromise = Promise.allSettled([
			...(inFlightFlush === undefined ? [] : [inFlightFlush]),
			...this.#signOperations,
		]).then(async () => {
			const joined = await Promise.allSettled([readJoined, ...releases.map((release) => release())]);
			if (needsAsyncDrain) {
				if (this.#pendingPublishedMarks.size > 0 && this.#poison === undefined) {
					try {
						await this.flushPendingPublishedMarks(true);
					} catch {
						// Best-effort async drain under cross-handle owner-lock contention before closing DB.
					}
				}
				finalizeClose();
			}
			const failures = joined
				.filter((r): r is PromiseRejectedResult => r.status === "rejected")
				.map((r) => r.reason as unknown);
			if (failures.length === 1) throw failures[0];
			if (failures.length) throw new AggregateError(failures, "native sign close failed", { cause: failures[0] });
		});
		return this.#closePromise;
	}

	// Async is intentional: input and availability failures are Promise rejections.
	async compareAndMarkOutboxPublished(input: DurableOutboxPublicationTransitionInput): Promise<void> {
		this.#assertAvailable();
		const captured = this.#capturePublicationInput(input);
		for (const wait of this.#writerWaits("publication write failed")) await wait;
		let began = false;
		let committing = false;
		try {
			beginWriteTransaction(this.#database);
			began = true;
			const revBefore = readParsedRevision(this.#database);
			const observation = this.#queryTerminal(captured.scope, captured.authorSequence);
			const status = this.#publicationStatus(observation, captured);
			if (observation.issuedRecord)
				assertRetirementRow(
					this.#database,
					captured.scope,
					captured.authorSequence,
					observation.issuedRecord.envelope.canonicalPreimageBytes,
					observation.issuedRecord.envelope.digest
				);
			if (status === "never-issued") {
				this.#database.exec("ROLLBACK");
				began = false;
				throw invalid("publication address has never been issued");
			}
			if (status === "pruned") {
				this.#database.exec("ROLLBACK");
				began = false;
				throw createDurableIssuanceRecordPrunedError(captured.scope, captured.authorSequence);
			}
			if (status === "foreign-digest") {
				this.#database.exec("ROLLBACK");
				began = false;
				throw invalid("publication digest does not identify the issued closure");
			}
			if (status === "corrupt") throw this.#latchCorruption("publication closure is incomplete or malformed");
			const expiryPlan = readSettlementPlanRow(this.#database, captured.scope);
			if (expiryPlan === undefined) throw this.#latchCorruption("stored settlement plan is malformed");
			assertSettlementExpiryPublicationExclusive(expiryPlan, [
				{ authorSequence: captured.authorSequence, publishState: "published" },
			]);
			let dmlChanges = 0;
			if (status === "pending") {
				const changes = configuredStatement(
					this.#database,
					"UPDATE issuance_outbox SET publish_state = 'published' WHERE object_id=? AND author=? AND author_sequence=? AND digest=? AND publish_state = 'pending'"
				).run(captured.scope.objectId, captured.scope.author, captured.authorSequence, captured.digest).changes;
				if (changes !== 1) throw this.#latchCorruption("publication update changed an impossible row count");
				dmlChanges += 1;
			}
			dmlChanges += bumpRetirement(this.#database, captured.scope.objectId);
			const idleWriter = this.#idleIssueWriter;
			const commitSummary = this.#prepareSummaryCommit(
				this.#database,
				revBefore,
				dmlChanges,
				(state) => ({
					objects:
						status === "pending"
							? updateSummaryObjects(state.objects, captured.scope.objectId, (summary) =>
									summaryMarkOutboxPublished(summary, captured.scope.author, captured.authorSequence)
								)
							: new Map(state.objects),
					outbox:
						status === "pending"
							? outboxIndexMarkPublished(state.outbox, captured.scope, captured.authorSequence)
							: state.outbox,
				}),
				idleWriter === undefined
					? undefined
					: { database: idleWriter.database, sameFile: this.#sameMainIdentity(idleWriter) }
			);
			committing = true;
			this.#database.exec("COMMIT");
			began = false;
			committing = false;
			commitSummary();
		} catch (error) {
			if (began || committing) {
				dropConnectionSummary(this.#database);
				try {
					this.#database.exec("ROLLBACK");
				} catch {
					// Preserve the publication failure.
				}
			}
			if (committing) return this.#classifyPublicationReadback(captured, "ambiguous");
			if (error === this.#poison) throw error;
			if (error instanceof DurableIssuanceInvalidArgumentError) throw error;
			throw mapSubstrate(error, "publication write failed");
		}
		return this.#classifyPublicationReadback(captured, "success");
	}

	// Async is intentional: all capability failures are Promise rejections.
	// eslint-disable-next-line @typescript-eslint/require-await
	async readLineage(scope: DurableIssueScope): Promise<DurableLineage> {
		this.#assertAvailable();
		assertDurableIssueScope(scope);
		const detached = copyDurableIssueScope(scope);
		try {
			const lineage = this.#memoTransaction("lineage", JSON.stringify([detached.objectId, detached.author]), () =>
				readNativeLineage(this.#database, detached)
			);
			if (lineage === undefined) throw this.#latchCorruption("stored lineage is malformed");
			return { exhausted: lineage.exhausted, next: lineage.next };
		} catch (error) {
			throw this.#mapOperationError(error, "lineage read failed");
		}
	}

	// Async is intentional: all capability failures are Promise rejections.
	// eslint-disable-next-line @typescript-eslint/require-await
	async readIssued(scope: DurableIssueScope, authorSequence: number): Promise<DurableIssueCommit | null> {
		this.#assertAvailable();
		assertDurableIssueScope(scope);
		if (!isValidDurableAuthorSequence(authorSequence)) throw invalid("authorSequence must be a safe ordinal");
		const detached = copyDurableIssueScope(scope);
		let observation: TerminalReadback;
		try {
			observation = this.#memoTransaction(
				"issued",
				JSON.stringify([detached.objectId, detached.author, authorSequence]),
				// Inside the transaction opened here, the same queries #readTerminal runs in its own.
				(opened) =>
					opened
						? this.#queryTerminal(detached, authorSequence, this.#database)
						: this.#readTerminal(detached, authorSequence)
			);
		} catch (error) {
			throw this.#mapOperationError(error, "issued-record read failed");
		}
		if (observation.issuedRecord === null && observation.outboxRecord === null) {
			if (
				durableIssuanceLineageConsumed(observation.lineage, authorSequence) &&
				!durableIssuanceAddressIsPruned(observation.prunedThroughAuthorSequence, authorSequence)
			) {
				if (this.#isExemptFromCorruptionLatch(detached, authorSequence, observation.lineage.next)) {
					return null;
				}
				throw this.#latchCorruption("consumed issued closure is absent above the pruning watermark");
			}
			return null;
		}
		if (
			observation.issuedRecord === null ||
			observation.outboxRecord === null ||
			observation.issuedRecord.authorSequence !== authorSequence ||
			observation.outboxRecord.authorSequence !== authorSequence ||
			!bytesEqual(observation.issuedRecord.envelope.digest, observation.outboxRecord.digest) ||
			!durableIssuanceLineageConsumed(observation.lineage, authorSequence) ||
			durableIssuanceAddressIsPruned(observation.prunedThroughAuthorSequence, authorSequence)
		) {
			throw this.#latchCorruption("stored issued closure is incomplete or malformed");
		}
		return cloneDurableIssueCommit({
			authorSequence,
			envelope: observation.issuedRecord.envelope,
			issuedRecord: observation.issuedRecord,
			outboxEntry: observation.issuedRecord,
		});
	}

	// Async is intentional: all capability failures are Promise rejections.
	// eslint-disable-next-line @typescript-eslint/require-await
	async readSettlementPlan(scope: DurableIssueScope): Promise<SettlementPlan | null> {
		this.#assertAvailable();
		assertDurableIssueScope(scope);
		const detached = copyDurableIssueScope(scope);
		try {
			const plan = this.#memoTransaction("plan", JSON.stringify([detached.objectId, detached.author]), () =>
				readSettlementPlanRow(this.#database, detached)
			);
			if (plan === undefined) throw this.#latchCorruption("stored settlement plan is malformed");
			return plan === null ? null : cloneSettlementPlan(plan);
		} catch (error) {
			throw this.#mapOperationError(error, "settlement plan read failed");
		}
	}

	async transactWriteSettlementPlan(input: unknown): Promise<SettlementPlan> {
		const captured = captureSettlementPlanWriteInput(input);
		this.session?.assertOwnedAuthor(captured.scope.author);
		this.#assertAvailable();
		for (const wait of this.#writerWaits("settlement plan write failed")) await wait;
		let began = false;
		try {
			beginWriteTransaction(this.#database);
			began = true;
			const revBefore = readParsedRevision(this.#database);
			const current = readSettlementPlanRow(this.#database, captured.scope);
			if (current === undefined) throw this.#latchCorruption("stored settlement plan is malformed");
			if ((current?.revision ?? null) !== captured.expectedRevision) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "settlement plan revision changed");
			}
			assertSettlementPlanProgressTransition(current, captured.plan, captured.declineHandBack);
			assertSettlementExpiryPublicationExclusive(
				captured.plan,
				captured.plan.entries
					.filter((entry) => entry.sourceObjectId === undefined && settlementEntryIsAuthenticatedExpiry(entry))
					.flatMap((entry) => {
						const row = configuredStatement(
							this.#database,
							"SELECT publish_state FROM issuance_outbox WHERE object_id=? AND author=? AND author_sequence=?"
						).get(captured.scope.objectId, captured.scope.author, entry.sourceSequence);
						const state = row === undefined ? undefined : Reflect.get(row, "publish_state");
						if (row !== undefined && state !== "pending" && state !== "published")
							throw this.#latchCorruption("stored outbox publication state is malformed");
						return state === undefined
							? []
							: [{ authorSequence: entry.sourceSequence, publishState: state as "pending" | "published" }];
					})
			);
			const retired = readRetirementControl(this.#database, captured.scope.objectId);
			if (retired)
				assertIssuanceRetirementPlanAllowed(
					retired,
					captured.plan,
					retirementRows(this.#database, captured.scope.objectId, ISSUANCE_RETIREMENT_LIMITS, undefined, revBefore.raw)
				);
			const planJson = settlementPlanEntriesJson(captured.plan);
			const planJsonBytes = Buffer.byteLength(planJson, "utf8");
			const changes =
				current === null
					? configuredStatement(
							this.#database,
							"INSERT INTO settlement_plans (object_id,author,revision,fence_sequence,entries_json) VALUES(?,?,?,?,?)"
						).run(
							captured.scope.objectId,
							captured.scope.author,
							captured.plan.revision,
							captured.plan.fenceSequence,
							planJson
						).changes
					: configuredStatement(
							this.#database,
							"UPDATE settlement_plans SET revision=?,fence_sequence=?,entries_json=? WHERE object_id=? AND author=? AND revision=?"
						).run(
							captured.plan.revision,
							captured.plan.fenceSequence,
							planJson,
							captured.scope.objectId,
							captured.scope.author,
							captured.expectedRevision
						).changes;
			if (changes !== 1) throw this.#latchCorruption("settlement plan CAS changed an impossible row count");
			const dmlChanges = 1 + bumpRetirement(this.#database, captured.scope.objectId);
			const idleWriter = this.#idleIssueWriter;
			const commitSummary = this.#prepareSummaryCommit(
				this.#database,
				revBefore,
				dmlChanges,
				(state) => ({
					objects: updateSummaryObjects(state.objects, captured.scope.objectId, (summary) =>
						summaryUpsertPlan(summary, captured.plan, planJsonBytes)
					),
					...(state.outbox === undefined ? {} : { outbox: state.outbox }),
				}),
				idleWriter === undefined
					? undefined
					: { database: idleWriter.database, sameFile: this.#sameMainIdentity(idleWriter) }
			);
			this.#database.exec("COMMIT");
			began = false;
			commitSummary();
			return cloneSettlementPlan(captured.plan);
		} catch (error) {
			if (began) {
				dropConnectionSummary(this.#database);
				try {
					this.#database.exec("ROLLBACK");
				} catch {
					// Preserve the settlement plan failure.
				}
			}
			throw this.#mapOperationError(error, "settlement plan write failed");
		}
	}

	// Async is intentional: all capability failures are Promise rejections.
	async readOutboxPage(input: DurableOutboxPageInput = {}): Promise<readonly DurableIssuanceOutboxRecord[]> {
		this.#assertAvailable();
		if (
			this.#roomMode &&
			this.#readReservations.current() === undefined &&
			hasOtherNodeRoomPendingPublishedMarks(this.#filename, this.#registeredParticipant)
		) {
			await flushOtherNodeRoomPublishedMarks(this.#filename, this.#registeredParticipant);
			this.#assertAvailable();
		}
		this.#postponePendingPublishedTimer();
		const parsed = this.#parsePageInput(input);
		try {
			const hold = this.#readReservations.heldProof();
			this.#database.exec("BEGIN");
			const pageKey = JSON.stringify([parsed.scope ?? null, parsed.afterKey, parsed.limit]);
			const readFullPage = (captureIndex: boolean): readonly DurableIssuanceOutboxRecord[] => {
				const lineageRows = iterateSqliteRows(
					statement(
						this.#database,
						"SELECT object_id,author,next,exhausted,pruned_through_author_sequence FROM lineages"
					)
				);
				// Even unused foreign lineages remain part of global validation.
				for (const raw of lineageRows) {
					const row = copyLineageRow(raw);
					if (row === undefined) throw this.#latchCorruption("stored lineage is malformed");
				}
				const issuedRows = iterateSqliteRows(
					statement(
						this.#database,
						"SELECT i.object_id,i.author,i.author_sequence,i.canonical_preimage,i.digest,i.signature," +
							"o.digest AS outbox_digest,o.publish_state,l.next AS lineage_next,l.exhausted AS lineage_exhausted," +
							"l.pruned_through_author_sequence AS lineage_watermark FROM issued_records AS i " +
							"LEFT JOIN issuance_outbox AS o ON o.object_id=i.object_id AND o.author=i.author AND o.author_sequence=i.author_sequence " +
							"LEFT JOIN lineages AS l ON l.object_id=i.object_id AND l.author=i.author"
					)
				);
				const records: { issued: NativeIssuedRow; publishState: "pending" | "published" }[] = [];
				let allRecords: OutboxPageEntry[] | undefined = captureIndex ? [] : undefined;
				let allBytes = 0;
				for (const raw of issuedRows) {
					const issued = copyIssuedRow(raw);
					if (issued === undefined) throw this.#latchCorruption("stored issued record is malformed");
					const row = copyOutboxRow({
						object_id: raw.object_id,
						author: raw.author,
						author_sequence: raw.author_sequence,
						digest: raw.outbox_digest,
						publish_state: raw.publish_state,
					});
					if (row === undefined) throw this.#latchCorruption("stored outbox row is malformed");
					if (!bytesEqual(issued.digest, row.digest)) {
						throw this.#latchCorruption("outbox has no matching issued record");
					}
					const lineage = copyLineageRow({
						object_id: raw.object_id,
						author: raw.author,
						next: raw.lineage_next,
						exhausted: raw.lineage_exhausted,
						pruned_through_author_sequence: raw.lineage_watermark,
					});
					if (
						lineage === undefined ||
						!durableIssuanceLineageConsumed(lineage, row.authorSequence) ||
						durableIssuanceAddressIsPruned(lineage.prunedThroughAuthorSequence, row.authorSequence)
					) {
						throw this.#latchCorruption("stored outbox closure was not consumed by lineage");
					}
					if (allRecords !== undefined) {
						const entry: OutboxPageEntry = Object.freeze({
							issued: cloneIssuedSummaryRow(issued),
							publishState: row.publishState,
						});
						allBytes += outboxEntryBytes(entry);
						if (allRecords.length + 1 > INCREMENTAL_OUTBOX_MAX_ROWS || allBytes > INCREMENTAL_OUTBOX_MAX_BYTES) {
							allRecords = undefined;
						} else {
							allRecords.push(entry);
						}
					}
					const key = this.#issuedKey(issued);
					if (
						(parsed.scope !== undefined && !this.#sameScope(issued, parsed.scope)) ||
						(parsed.afterKey !== null && compareDurableIssuanceCompoundKeys(key, parsed.afterKey) <= 0)
					)
						continue;
					// SQLite BINARY order is not the shared UTF-16 order. Select the
					// smallest requested page without retaining or sorting all history.
					let low = 0,
						high = records.length;
					while (low < high) {
						const middle = Math.floor((low + high) / 2);
						const prior = records[middle];
						if (prior === undefined) throw new Error("outbox page selection changed");
						if (compareDurableIssuanceCompoundKeys(this.#issuedKey(prior.issued), key) < 0) low = middle + 1;
						else high = middle;
					}
					if (low < parsed.limit) {
						records.splice(low, 0, { issued, publishState: row.publishState });
						if (records.length > parsed.limit) records.pop();
					}
				}
				const orphan = configuredStatement(
					this.#database,
					"SELECT o.object_id FROM issuance_outbox AS o LEFT JOIN issued_records AS i " +
						"ON i.object_id=o.object_id AND i.author=o.author AND i.author_sequence=o.author_sequence " +
						"WHERE i.object_id IS NULL LIMIT 1"
				).get();
				if (orphan !== undefined) throw this.#latchCorruption("outbox has no matching issued record");
				if (allRecords !== undefined) {
					allRecords.sort((a, b) =>
						compareDurableIssuanceCompoundKeys(
							[a.issued.objectId, a.issued.author, a.issued.authorSequence],
							[b.issued.objectId, b.issued.author, b.issued.authorSequence]
						)
					);
					const rev = readParsedRevision(
						this.#database,
						this.#memoReserved() ? this.#heldRevision.read(this.#database, hold) : undefined
					);
					const existing = getValidConnectionSummary(this.#database, rev);
					setConnectionSummary(this.#database, {
						revision: rev,
						objects: new Map(existing?.objects),
						outbox: Object.freeze({ records: allRecords, bytes: allBytes }),
					});
				}
				return records.map(({ issued, publishState }) => ({
					commit: cloneDurableIssueCommit(issuedCommit(issued)),
					publishState,
				}));
			};
			const page = this.#memoLoad(
				"page",
				pageKey,
				() => {
					const knownRev = this.#memoReserved() ? this.#heldRevision.read(this.#database, hold) : undefined;
					const rev = readParsedRevision(this.#database, knownRev);
					const state = getValidConnectionSummary(this.#database, rev);
					if (state?.outbox !== undefined) {
						const indexed = queryOutboxPageFromIndex(state.outbox, parsed);
						if (ownWriteImageDebug()) {
							const fresh = readFullPage(false);
							if (!sameReadResult(indexed, fresh)) {
								dropConnectionSummary(this.#database);
								throw new Error("ISSUANCE_OUTBOX_INDEX_DIVERGED");
							}
						}
						return indexed;
					}
					return readFullPage(true);
				},
				hold
			);
			this.#database.exec("COMMIT");
			return page;
		} catch (error) {
			try {
				this.#database.exec("ROLLBACK");
			} catch {
				// Preserve the read failure.
			}
			throw this.#mapOperationError(error, "outbox read failed");
		}
	}

	transactIssue(scope: DurableIssueScope, buildAndSign: DurableBuildAndSign): Promise<DurableIssueCommit> {
		this.session?.assertCurrent();
		this.session?.assertOwnedAuthor(scope.author);
		// Install the outer job before any native hook can invoke a signer or
		// reenter close. An arbitrary builder that never enters the hook is not
		// admitted native work and retains the original nonjoining contract.
		let resolveJob!: (value: DurableIssueCommit) => void;
		let rejectJob!: (cause: unknown) => void;
		const operation = new Promise<DurableIssueCommit>((resolve, reject) => {
			resolveJob = resolve;
			rejectJob = reject;
		});
		// #transactIssue retains the original synchronous callback entry schedule;
		// the deferred handle already exists if native entry reenters close.
		let finishSession: (() => void) | undefined;
		const running = this.#transactIssue(scope, buildAndSign, () => {
			finishSession ??= this.session?.enter();
			this.#signOperations.add(operation);
		});
		void running.then(
			(value) => {
				finishSession?.();
				resolveJob(value);
			},
			(primary: unknown) => {
				finishSession?.();
				rejectJob(primary);
			}
		);
		void operation.then(
			() => this.#signOperations.delete(operation),
			() => this.#signOperations.delete(operation)
		);
		return operation;
	}

	async #transactIssue(
		scope: DurableIssueScope,
		buildAndSign: DurableBuildAndSign,
		enter: () => void
	): Promise<DurableIssueCommit> {
		this.#assertAvailable();
		assertDurableIssueScope(scope);
		if (typeof buildAndSign !== "function") throw invalid("buildAndSign must be a function");
		const detached = copyDurableIssueScope(scope);
		let prior: NativeLineage;
		try {
			const observed = readNativeLineage(this.#database, detached);
			if (observed === undefined) throw this.#latchCorruption("stored lineage is malformed");
			prior = observed;
		} catch (error) {
			throw this.#mapOperationError(error, "lineage selection failed");
		}
		if (prior.exhausted) throw failure("ISSUANCE_EXHAUSTED", "author sequence is exhausted");
		const activeBlockKey = sequenceBlockScopeKey(detached);
		const activeBlock = this.#activeBlocks.get(activeBlockKey);
		if (activeBlock !== undefined && activeBlock.unsaved.length === 0 && activeBlock.cursor < activeBlock.to) {
			return this.#transactIssueFromActiveBlock(detached, prior, activeBlockKey, activeBlock, buildAndSign, enter);
		}
		let database: DatabaseSync | undefined;
		let issueWriterIdentity: Readonly<{ dev: number; ino: number }> | undefined;
		let releaseWriter: (() => void) | undefined;
		let admitted: ReturnType<typeof captureIssuanceNativeSignInput> | undefined;
		let hookEnded = false;
		let signing: Promise<Uint8Array> | undefined;
		let cryptoEntered = false;
		let inheritedEntered = prior.pendingUnsigned?.phase === "entered";
		let ownedPending: DurableIssuancePendingUnsignedIntent | undefined;
		let primaryFailed = false;
		let primary: unknown;
		try {
			let admissionDeferred = false;
			const admitSign = (
				bytes: Uint8Array,
				sign: () => Promise<Uint8Array>,
				context: Parameters<NonNullable<Parameters<DurableBuildAndSign>[1]>>[2],
				waited: boolean
			): Promise<Uint8Array> => {
				this.#assertAvailable();
				if ((!waited && (hookEnded || admissionDeferred)) || admitted !== undefined)
					throw invalid("native issue sign admission is one-use");
				const captured = captureIssuanceNativeSignInput({ scope: detached, exactCanonicalUnsignedVertexBytes: bytes });
				const capturedContext = captureIssuanceNativeSignContext(context);
				if (captured.sequence !== prior.next || typeof sign !== "function")
					throw invalid("native issue sign input changed");
				if (!waited) {
					// Another private writer in this thread holds across awaits: its BEGIN
					// IMMEDIATE would sleep the thread it needs. Admit once it releases.
					if (this.#writeFiles.some(nativeWriterHeld)) {
						admissionDeferred = true;
						signing = (async (): Promise<Uint8Array> => {
							for (const wait of this.#ownerWriterWaits("issuance write failed")) await wait;
							return admitSign(bytes, sign, context, true);
						})();
						void signing.catch(() => undefined);
						return signing;
					}
				}
				enter();
				admitted = captured;
				const idle = this.#takeIdleIssueWriter();
				if (idle !== undefined) {
					database = idle.database;
					issueWriterIdentity = idle;
					enforceNativeLocalSessionFile(database, this.#filename, this.session, false);
				} else {
					database = this.#roomMode
						? openNodeRoomOwnerDatabase(this.#filename, "issuance", registerRetirementConnection)
						: new DatabaseSync(this.#filename, {
								allowExtension: false,
								enableDoubleQuotedStringLiterals: false,
								enableForeignKeyConstraints: false,
							});
					if (this.session === undefined) {
						const opened = statSync(this.#filename);
						issueWriterIdentity = { dev: opened.dev, ino: opened.ino };
					}
					if (!this.#roomMode) {
						enforceNativeLocalSessionFile(database, this.#filename, this.session, false);
						database.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT}`);
						database.exec("PRAGMA synchronous=FULL");
						registerRetirementConnection(database);
					}
				}
				releaseWriter = this.#acquireWriterLock();
				beginWriteTransaction(database);
				verifyAuthority(database);
				const revReserveBefore = readParsedRevision(database);
				const current = readNativeLineage(database, detached, "writer");
				inheritedEntered ||= current?.pendingUnsigned?.phase === "entered";
				let quoteCurrency =
					capturedContext?.expectedIssuanceImageDigest === undefined
						? undefined
						: {
								imageDigest: capturedContext.expectedIssuanceImageDigest,
								controlBytes: capturedContext.expectedIssuanceControlBytes ?? null,
							};
				let ordinaryRows: IssuanceRetirementRows | undefined;
				// With settlement plans (or a plan effect) the rows the quote proof read, carried across this
				// writer's own phases with only its own lineage applied (issuance-own-phase-rows.qnt).
				let provedRows: IssuanceRetirementRows | undefined;
				let bracketDataVersion: number | undefined;
				let bracketTotalChanges: number | undefined;
				const dataVersion = (): number => {
					const row = configuredStatement(database as DatabaseSync, "PRAGMA main.data_version").get();
					if (typeof row?.data_version !== "number" || !Number.isSafeInteger(row.data_version) || row.data_version < 0)
						throw issuanceRetirementRefusal("native issuance data version is unavailable");
					return row.data_version;
				};
				const totalChanges = (): number => {
					const row = configuredStatement(database as DatabaseSync, "SELECT total_changes() AS changes").get();
					if (typeof row?.changes !== "number" || !Number.isSafeInteger(row.changes) || row.changes < 0)
						throw issuanceRetirementRefusal("native issuance change count is unavailable");
					return row.changes;
				};
				const readQuoteCurrency = (): NonNullable<typeof quoteCurrency> => {
					const facts: IssuanceRetirementRowFact[] = [];
					const knownRev = bracketDataVersion === undefined ? revReserveBefore.raw : undefined;
					const rows = retirementRows(
						database as DatabaseSync,
						detached.objectId,
						ISSUANCE_RETIREMENT_LIMITS,
						facts,
						knownRev
					);
					const image = cachedOrComputedRetirementImage(
						database as DatabaseSync,
						detached.objectId,
						rows,
						facts,
						knownRev
					);
					// The first complete read in this transaction proves the quote. Every later phase is answered by
					// this connection's bracket (data_version, total_changes) plus its own exact changes, settlement
					// plans or not (G11's form plus row 91's own-write delta; golden-path-guarantees.md:90). Only the
					// width sizing below stays on the plan-free ("ordinary") rows.
					if (bracketDataVersion === undefined) {
						if (capturedContext?.planEffect === undefined && rows.plans.length === 0) ordinaryRows = rows;
						else provedRows = rows;
						bracketDataVersion = revReserveBefore.dataVersion;
						bracketTotalChanges = revReserveBefore.totalChanges;
					}
					const control = readRetirementControlRecord(database as DatabaseSync, detached.objectId);
					return {
						imageDigest: image.imageDigest,
						controlBytes: control === null ? null : control.bytes,
					};
				};
				// TS_DRP_DEBUG_QUOTE_STATE=1: every use of the carried rows is also read in full and compared.
				const crossCheckProvedRows = (): void => {
					if (provedRows === undefined || !ownWriteImageDebug()) return;
					const fresh = retirementRowsFull(database as DatabaseSync, detached.objectId);
					if (
						issuanceRetirementImage(fresh, detached.objectId).imageDigest !==
						issuanceRetirementImage(provedRows, detached.objectId).imageDigest
					)
						throw issuanceRetirementRefusal("native issuance carried rows diverged from a full read");
				};
				const checkQuoteCurrency = (): void => {
					if (quoteCurrency === undefined) return;
					// Compare only this writer connection's values. SQLite changes
					// data_version for commits by ANY other connection, not for this
					// connection's own commits. Each point is under BEGIN IMMEDIATE;
					// no callback can mutate this private connection between phases.
					if (bracketDataVersion !== undefined) {
						if (dataVersion() !== bracketDataVersion || totalChanges() !== bracketTotalChanges)
							throw issuanceRetirementRefusal("native issuance quote currency changed");
						const bytes = readRetirementControlRecord(database as DatabaseSync, detached.objectId)?.bytes ?? null;
						if (
							bytes === null
								? quoteCurrency.controlBytes !== null
								: quoteCurrency.controlBytes === null ||
									!issuanceRetirementBytesEqual(bytes, quoteCurrency.controlBytes)
						)
							throw issuanceRetirementRefusal("native issuance quote control changed");
						return;
					}
					const actual = readQuoteCurrency();
					if (
						actual.imageDigest !== quoteCurrency.imageDigest ||
						(actual.controlBytes === null
							? quoteCurrency.controlBytes !== null
							: quoteCurrency.controlBytes === null ||
								!issuanceRetirementBytesEqual(actual.controlBytes, quoteCurrency.controlBytes))
					)
						throw issuanceRetirementRefusal("native issuance quote currency changed");
				};
				const retainOwnQuotePostimage = (ownChanges: number): void => {
					if (quoteCurrency === undefined) {
						// No quote, no currency to keep: an unaccounted change only drops the carried rows (the charge
						// then reads in full).
						if (
							bracketTotalChanges !== undefined &&
							dataVersion() === bracketDataVersion &&
							Number.isSafeInteger(bracketTotalChanges + ownChanges) &&
							totalChanges() === bracketTotalChanges + ownChanges
						)
							bracketTotalChanges += ownChanges;
						else provedRows = undefined;
						return;
					}
					if (bracketDataVersion === undefined) {
						quoteCurrency = readQuoteCurrency();
						return;
					}
					if (
						dataVersion() !== bracketDataVersion ||
						bracketTotalChanges === undefined ||
						!Number.isSafeInteger(bracketTotalChanges + ownChanges) ||
						totalChanges() !== bracketTotalChanges + ownChanges
					)
						throw issuanceRetirementRefusal("native issuance quote currency changed");
					bracketTotalChanges += ownChanges;
					const control = readRetirementControlRecord(database as DatabaseSync, detached.objectId);
					quoteCurrency = { ...quoteCurrency, controlBytes: control === null ? null : control.bytes };
				};
				checkQuoteCurrency();
				if (!current || !sameLineage(current, prior) || current.exhausted)
					throw issuanceRetirementRefusal("native sign lineage changed");
				// Quote currency is checked above, not persisted as unsigned identity.
				const reservedChanges =
					Number(quoteCurrency?.controlBytes === null) + (current.pendingUnsigned === undefined ? 2 : 0);
				if (quoteCurrency === undefined) {
					// Unquoted: the reserve's own complete read starts the bracket (issuance-own-phase-rows.qnt).
					provedRows = retirementRows(
						database,
						detached.objectId,
						ISSUANCE_RETIREMENT_LIMITS,
						undefined,
						revReserveBefore.raw
					);
					bracketDataVersion = revReserveBefore.dataVersion;
					bracketTotalChanges = revReserveBefore.totalChanges;
				}
				crossCheckProvedRows();
				const reserveMeta = { dmlChanges: 0, pendingByteLength: 0 };
				prior = reserveUnsignedIntent(
					database,
					detached,
					captured,
					capturedContext?.planEffect === undefined && capturedContext?.settlementReplacementReserve === undefined
						? undefined
						: {
								...(capturedContext.planEffect === undefined ? {} : { planEffect: capturedContext.planEffect }),
								...(capturedContext.settlementReplacementReserve === undefined
									? {}
									: { settlementReplacementReserve: capturedContext.settlementReplacementReserve }),
							},
					ordinaryRows,
					provedRows,
					reserveMeta
				);
				ownedPending = prior.pendingUnsigned;
				if (provedRows !== undefined) provedRows = ownLineageRows(provedRows, detached, prior);
				// Carry only this writer's exact own postimage across each COMMIT/BEGIN
				// gap. A foreign author/control change cannot inherit the old quote.
				retainOwnQuotePostimage(reservedChanges);
				const commitReserveSummary = this.#prepareSummaryCommit(
					database,
					revReserveBefore,
					reserveMeta.dmlChanges,
					(state) => ({
						objects: updateSummaryObjects(state.objects, detached.objectId, (summary) =>
							summaryUpsertLineage(summary, detached, prior, reserveMeta.pendingByteLength)
						),
						...(state.outbox === undefined ? {} : { outbox: state.outbox }),
					})
				);
				// A provisional ordinal is durable before any crypto. No signature or
				// eligibility is inferred from this mechanical native intent.
				// The gate follows SQLite's reservation: a same-process writer may land in this gap.
				releaseWriter?.();
				database.exec("COMMIT");
				commitReserveSummary();
				releaseWriter = this.#acquireWriterLock();
				beginWriteTransaction(database);
				this.#assertAvailable();
				const revEnterBefore = readParsedRevision(database);
				const reserved = readNativeLineage(database, detached, "writer");
				// A foreign SAME-intent retry may enter crypto (or consume this
				// ordinal) in the prior writer gap. Record that uncertainty before
				// a stale quote can fail; local callback count is not cancellation.
				inheritedEntered ||=
					reserved?.pendingUnsigned?.phase === "entered" ||
					(reserved !== undefined &&
						(reserved.next > captured.sequence || (reserved.exhausted && reserved.next === captured.sequence)));
				checkQuoteCurrency();
				if (
					reserved?.pendingUnsigned === undefined ||
					!ownedPending ||
					!canonicalValuesEqual(reserved.pendingUnsigned, ownedPending)
				)
					throw issuanceRetirementRefusal("native unsigned reservation changed");
				const enteringChanges = ownedPending.phase !== "entered" ? 2 : 0;
				let enterDmlChanges = 0;
				let enteredPendingBytes = 0;
				if (ownedPending.phase !== "entered") {
					ownedPending = { ...ownedPending, phase: "entered" };
					const encodedEntered = encodeCanonical(ownedPending);
					enteredPendingBytes = encodedEntered.byteLength;
					enterDmlChanges += Number(
						configuredStatement(database, "UPDATE lineages SET pending_unsigned=? WHERE object_id=? AND author=?").run(
							encodedEntered,
							detached.objectId,
							detached.author
						).changes
					);
					enterDmlChanges += bumpRetirement(database, detached.objectId);
				} else {
					enteredPendingBytes = canonicalWidth(ownedPending);
				}
				const enteredLineage: NativeLineage = { ...prior, pendingUnsigned: ownedPending };
				if (provedRows !== undefined) provedRows = ownLineageRows(provedRows, detached, enteredLineage);
				retainOwnQuotePostimage(enteringChanges);
				const commitEnterSummary = this.#prepareSummaryCommit(database, revEnterBefore, enterDmlChanges, (state) => ({
					objects: updateSummaryObjects(state.objects, detached.objectId, (summary) =>
						summaryUpsertLineage(summary, detached, enteredLineage, enteredPendingBytes)
					),
					...(state.outbox === undefined ? {} : { outbox: state.outbox }),
				}));
				releaseWriter?.();
				database.exec("COMMIT"); // entered marker survives an escaped signature
				commitEnterSummary();
				releaseWriter = this.#acquireWriterLock();
				beginWriteTransaction(database);
				checkQuoteCurrency();
				const entered = readNativeLineage(database, detached, "writer");
				if (
					entered?.pendingUnsigned === undefined ||
					!canonicalValuesEqual(entered.pendingUnsigned, ownedPending) ||
					readRetirementControl(database, detached.objectId)?.incarnation !== ownedPending.incarnation
				)
					throw issuanceRetirementRefusal("native unsigned entered source changed");
				if (ordinaryRows === undefined) {
					if (
						provedRows !== undefined &&
						(dataVersion() !== bracketDataVersion || totalChanges() !== bracketTotalChanges)
					)
						provedRows = undefined;
					crossCheckProvedRows();
					issuanceUnsignedPostimageCharge(
						provedRows ?? retirementRows(database, detached.objectId),
						detached,
						ownedPending
					);
				}
				// The ordinary bound was proved from the complete entry image before
				// reserve. Fresh version/control and exact own-lineage checks above
				// establish that only the already-sized phases have occurred.
				assertRetirementRow(database, detached, captured.sequence, captured.bytes, captured.digest);
				// Keep this exact writer connection until builder, commit and original
				// terminal observation join; do not roll back merely when crypto returns.
				signing = Promise.resolve()
					.then(() => {
						this.#assertAvailable();
						cryptoEntered = true;
						// This fresh path has the same exact native entered intent and
						// joined writer custody as resume admission above. Enter its
						// exact digest turn before the owned signer checks admission.
						return this.session ? this.session.withOwnedOperationSigning(captured.digest, sign) : sign();
					})
					.then((signature) => {
						this.#assertAvailable();
						if (!(signature instanceof Uint8Array) || signature.byteLength !== 64)
							throw invalid("native registered signature is malformed");
						return signature;
					});
				// The builder may ignore the returned promise. Track and handle the
				// entire admitted chain, including validation/close refusal, while
				// retaining its rejection for the original job's await/finally join.
				void signing.catch(() => undefined);
				return signing;
			};
			const nativeSignAdmission: NonNullable<Parameters<DurableBuildAndSign>[1]> = (bytes, sign, context) =>
				admitSign(bytes, sign, context, false);
			const built = await buildAndSign(prior.next, nativeSignAdmission);
			hookEnded = true;
			if (signing !== undefined) await signing;
			const candidate = copyAndValidateDurableIssueCommit(built, detached, prior.next);
			this.#assertAvailable();
			if (
				admitted !== undefined &&
				(!issuanceRetirementBytesEqual(candidate.envelope.canonicalPreimageBytes, admitted.bytes) ||
					!issuanceRetirementBytesEqual(candidate.envelope.digest, admitted.digest))
			)
				throw invalid("native issue candidate differs from admitted unsigned bytes");
			if (database === undefined) {
				// Main-connection commit: another job's writer reservation may be held.
				for (const wait of this.#ownerWriterWaits("issuance write failed")) await wait;
			}
			return this.#commitCandidate(detached, prior, candidate, database, database !== undefined, issueWriterIdentity);
		} catch (error) {
			primaryFailed = true;
			// A committed/inherited entered marker is uncertainty even when this
			// attempt has not invoked crypto. Preserve its original refusal cause.
			const enteredUncertainty = cryptoEntered || inheritedEntered || ownedPending?.phase === "entered";
			primary =
				enteredUncertainty &&
				!this.#closed &&
				error !== this.#poison &&
				!this.#hasCode(error, "ISSUANCE_OUTCOME_UNKNOWN")
					? new DurableIssuanceUnknownOutcomeError(detached, { cause: error })
					: error;
			throw primary;
		} finally {
			hookEnded = true;
			// Even a builder that throws without awaiting its signer cannot cause
			// close to release native exclusion before entered crypto joins.
			if (signing !== undefined) await signing.catch(() => undefined);
			if (database !== undefined) {
				let cleanup: unknown;
				try {
					const hadOpenTx = (database as { isTransaction?: boolean }).isTransaction === true;
					if (primaryFailed || hadOpenTx) dropConnectionSummary(database);
					if (hadOpenTx) {
						try {
							database.exec("ROLLBACK");
						} catch {
							/* terminal may already have joined */
						}
					}
					// Only this original job's knowledge that crypto NEVER entered can
					// cancel the exact durable intent. Entered OLD remains cold debt.
					// A foreign process may have entered the SAME intent between the
					// marker COMMIT and this writer BEGIN. Local no-entry cannot cancel
					// an entered marker; only the still-reserved intent is definitive.
					if (!cryptoEntered && !inheritedEntered && ownedPending?.phase === "reserved") {
						dropConnectionSummary(database);
						beginWriteTransaction(database);
						const actual = readNativeLineage(database, detached, "writer")?.pendingUnsigned;
						if (actual !== undefined && canonicalValuesEqual(actual, ownedPending)) {
							configuredStatement(
								database,
								"UPDATE lineages SET pending_unsigned=NULL WHERE object_id=? AND author=?"
							).run(detached.objectId, detached.author);
							bumpRetirement(database, detached.objectId);
						}
						database.exec("COMMIT");
					}
				} catch (error) {
					cleanup = error;
				}
				if (
					!primaryFailed &&
					cleanup === undefined &&
					issueWriterIdentity !== undefined &&
					this.session === undefined &&
					!this.#closed &&
					this.#idleIssueWriter === undefined &&
					(database as { isTransaction?: boolean }).isTransaction === false
				)
					this.#idleIssueWriter = Object.freeze({
						database,
						dev: issueWriterIdentity.dev,
						ino: issueWriterIdentity.ino,
					});
				else
					try {
						database.close();
					} catch (error) {
						cleanup =
							cleanup === undefined ? error : new AggregateError([cleanup, error], "native issue release failed");
					}
				releaseIssueWriter(releaseWriter, cleanup, primaryFailed ? { operation: "issue", cause: primary } : undefined);
			}
		}
	}

	async #transactIssueFromActiveBlock(
		detached: DurableIssueScope,
		prior: NativeLineage,
		activeKey: string,
		active: ActiveInMemoryBlock,
		buildAndSign: DurableBuildAndSign,
		enter: () => void
	): Promise<DurableIssueCommit> {
		const targetSequence = active.cursor;
		let database: DatabaseSync | undefined;
		let issueWriterIdentity: Readonly<{ dev: number; ino: number }> | undefined;
		let releaseWriter: (() => void) | undefined;
		let admitted: ReturnType<typeof captureIssuanceNativeSignInput> | undefined;
		let hookEnded = false;
		let signing: Promise<Uint8Array> | undefined;
		let primaryFailed = false;
		try {
			let admissionDeferred = false;
			const admitSign = (
				bytes: Uint8Array,
				sign: () => Promise<Uint8Array>,
				context: Parameters<NonNullable<Parameters<DurableBuildAndSign>[1]>>[2],
				waited: boolean
			): Promise<Uint8Array> => {
				this.#assertAvailable();
				if ((!waited && (hookEnded || admissionDeferred)) || admitted !== undefined)
					throw invalid("native issue sign admission is one-use");
				const captured = captureIssuanceNativeSignInput({ scope: detached, exactCanonicalUnsignedVertexBytes: bytes });
				const capturedContext = captureIssuanceNativeSignContext(context);
				if (captured.sequence !== targetSequence || typeof sign !== "function")
					throw invalid("native issue sign input changed");
				if (!waited) {
					if (this.#writeFiles.some(nativeWriterHeld)) {
						admissionDeferred = true;
						signing = (async (): Promise<Uint8Array> => {
							for (const wait of this.#ownerWriterWaits("issuance write failed")) await wait;
							return admitSign(bytes, sign, context, true);
						})();
						void signing.catch(() => undefined);
						return signing;
					}
				}
				enter();
				admitted = captured;
				const idle = this.#takeIdleIssueWriter();
				if (idle !== undefined) {
					database = idle.database;
					issueWriterIdentity = idle;
					enforceNativeLocalSessionFile(database, this.#filename, this.session, false);
				} else {
					database = this.#roomMode
						? openNodeRoomOwnerDatabase(this.#filename, "issuance", registerRetirementConnection)
						: new DatabaseSync(this.#filename, {
								allowExtension: false,
								enableDoubleQuotedStringLiterals: false,
								enableForeignKeyConstraints: false,
							});
					if (this.session === undefined) {
						const opened = statSync(this.#filename);
						issueWriterIdentity = { dev: opened.dev, ino: opened.ino };
					}
					if (!this.#roomMode) {
						enforceNativeLocalSessionFile(database, this.#filename, this.session, false);
						database.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT}`);
						database.exec("PRAGMA synchronous=FULL");
						registerRetirementConnection(database);
					}
				}
				releaseWriter = this.#acquireWriterLock();
				beginWriteTransaction(database);
				verifyAuthority(database);
				const current = readNativeLineage(database, detached, "writer");
				const sbLineage = readSequenceBlockLineage(database, detached);
				if (
					!current ||
					!sameLineage(current, prior) ||
					current.exhausted ||
					sbLineage === null ||
					sbLineage.issuedThrough !== targetSequence ||
					current.next !== active.to
				) {
					throw issuanceRetirementRefusal("native sign sequence block lineage changed");
				}
				if (capturedContext?.expectedIssuanceImageDigest !== undefined) {
					const facts: IssuanceRetirementRowFact[] = [];
					const rows = retirementRows(database, detached.objectId, ISSUANCE_RETIREMENT_LIMITS, facts);
					const image = issuanceRetirementImage(rows, detached.objectId, facts);
					const control = readRetirementControlRecord(database, detached.objectId);
					const actualControlBytes = control === null ? null : control.bytes;
					const expectedControlBytes = capturedContext.expectedIssuanceControlBytes ?? null;
					if (
						image.imageDigest !== capturedContext.expectedIssuanceImageDigest ||
						(actualControlBytes === null
							? expectedControlBytes !== null
							: expectedControlBytes === null ||
								!issuanceRetirementBytesEqual(actualControlBytes, expectedControlBytes))
					) {
						throw issuanceRetirementRefusal("native issuance quote currency changed");
					}
				}
				if (capturedContext?.settlementReplacementReserve !== undefined) {
					const rows = retirementRows(database, detached.objectId, ISSUANCE_RETIREMENT_LIMITS);
					issuanceSettlementReplacementReserveCharge(
						rows,
						detached,
						{
							authorSequence: captured.sequence,
							canonicalPreimageBytes: captured.bytes,
							digest: captured.digest,
						},
						capturedContext.settlementReplacementReserve as Readonly<{ maxDependencies: number }>
					);
				}
				assertRetirementRow(database, detached, captured.sequence, captured.bytes, captured.digest);
				if (captured.bytes.byteLength > sbLineage.reservedMaxRowBytes) {
					const remainingSlots = Math.max(0, current.next - (targetSequence + 1));
					const remainingReservedBytes =
						remainingSlots > 0
							? sequenceBlockCapacityChargeBytes(remainingSlots, sbLineage.reservedMaxRowBytes, true)
							: 0;
					const usage = computeSequenceBlockObjectUsage(database, detached.objectId);
					if (
						usage.totalBytes -
							sbLineage.reservedCapacityBytes +
							captured.bytes.byteLength +
							captured.digest.byteLength +
							64 +
							remainingReservedBytes >
						ISSUANCE_RETIREMENT_LIMITS.maxBytes
					) {
						throw createDurableIssuanceFailure(
							"ISSUANCE_RETRY_REQUIRED",
							"oversized fallback row exceeds remaining sequence block capacity",
							"resource-exhausted"
						);
					}
				}
				signing = Promise.resolve()
					.then(() => {
						this.#assertAvailable();
						return this.session ? this.session.withOwnedOperationSigning(captured.digest, sign) : sign();
					})
					.then((signature) => {
						this.#assertAvailable();
						if (!(signature instanceof Uint8Array) || signature.byteLength !== 64)
							throw invalid("native registered signature is malformed");
						return signature;
					});
				void signing.catch(() => undefined);
				return signing;
			};
			const nativeSignAdmission: NonNullable<Parameters<DurableBuildAndSign>[1]> = (bytes, sign, context) =>
				admitSign(bytes, sign, context, false);
			const built = await buildAndSign(targetSequence, nativeSignAdmission);
			hookEnded = true;
			if (signing !== undefined) await signing;
			const candidate = copyAndValidateDurableIssueCommit(built, detached, targetSequence);
			this.#assertAvailable();
			if (
				admitted !== undefined &&
				(!issuanceRetirementBytesEqual(candidate.envelope.canonicalPreimageBytes, admitted.bytes) ||
					!issuanceRetirementBytesEqual(candidate.envelope.digest, admitted.digest))
			)
				throw invalid("native issue candidate differs from admitted unsigned bytes");
			if (database === undefined) {
				for (const wait of this.#ownerWriterWaits("issuance write failed")) await wait;
			}
			const commitDb = database ?? this.#database;
			const alreadyBegan = database !== undefined;
			let began = alreadyBegan;
			let expectedPlan: SettlementPlan | undefined;
			let releaseCommitLock: (() => void) | undefined;
			try {
				if (!alreadyBegan) {
					if (this.#roomMode) releaseCommitLock = acquireNodeRoomOwnerWriteLockSync(this.#filename, "issuance");
					beginWriteTransaction(commitDb);
				}
				began = true;
				const current = readNativeLineage(commitDb, detached, "writer");
				const sbLineage = readSequenceBlockLineage(commitDb, detached);
				if (
					current === undefined ||
					sbLineage === null ||
					!sameLineage(current, prior) ||
					current.exhausted ||
					sbLineage.issuedThrough !== targetSequence ||
					current.next !== active.to ||
					this.#activeBlocks.get(activeKey) !== active ||
					active.cursor !== targetSequence ||
					active.unsaved.length !== 0
				) {
					commitDb.exec("ROLLBACK");
					began = false;
					throw failure("ISSUANCE_RETRY_REQUIRED", "sequence block cursor changed while signing");
				}
				assertRetirementRow(
					commitDb,
					detached,
					candidate.authorSequence,
					candidate.envelope.canonicalPreimageBytes,
					candidate.envelope.digest
				);
				if (candidate.planEffect !== undefined) {
					const plan = readSettlementPlanRow(commitDb, detached);
					if (plan === undefined) throw this.#latchCorruption("stored settlement plan is malformed");
					if (plan === null) throw failure("ISSUANCE_RETRY_REQUIRED", "settlement plan is absent");
					const updated = applySettlementPlanEffect(
						plan,
						candidate.planEffect,
						candidate.authorSequence,
						settlementReplacementLastLogicalTime(candidate)
					);
					expectedPlan = updated;
					const planChanges = configuredStatement(
						commitDb,
						"UPDATE settlement_plans SET revision=?,fence_sequence=?,entries_json=? WHERE object_id=? AND author=? AND revision=?"
					).run(
						updated.revision,
						updated.fenceSequence,
						settlementPlanEntriesJson(updated),
						detached.objectId,
						detached.author,
						plan.revision
					).changes;
					if (planChanges !== 1) throw this.#latchCorruption("settlement plan effect changed an impossible row count");
				}
				const newIssuedThrough = targetSequence + 1;
				const remaining = Math.max(0, current.next - newIssuedThrough);
				const remainingBytes =
					remaining > 0 ? sequenceBlockCapacityChargeBytes(remaining, sbLineage.reservedMaxRowBytes, true) : 0;
				const sbChanges = configuredStatement(
					commitDb,
					"UPDATE sequence_block_lineages SET issued_through=?,reserved_capacity_bytes=? WHERE object_id=? AND author=? AND issued_through=?"
				).run(newIssuedThrough, remainingBytes, detached.objectId, detached.author, targetSequence).changes;
				if (sbChanges !== 1) throw this.#latchCorruption("sequence block cursor CAS changed an impossible row count");
				const issuedChanges = configuredStatement(
					commitDb,
					"INSERT INTO issued_records (object_id,author,author_sequence,canonical_preimage,digest,signature) VALUES(?,?,?,?,?,?)"
				).run(
					detached.objectId,
					detached.author,
					candidate.authorSequence,
					candidate.envelope.canonicalPreimageBytes,
					candidate.envelope.digest,
					candidate.envelope.signature
				).changes;
				if (issuedChanges !== 1) throw this.#latchCorruption("issued insert changed an impossible row count");
				const outboxChanges = configuredStatement(
					commitDb,
					"INSERT INTO issuance_outbox (object_id,author,author_sequence,digest,publish_state) VALUES(?,?,?,?,?)"
				).run(
					detached.objectId,
					detached.author,
					candidate.authorSequence,
					candidate.envelope.digest,
					"pending"
				).changes;
				if (outboxChanges !== 1) throw this.#latchCorruption("outbox insert changed an impossible row count");
				if (expectedPlan !== undefined) {
					const retired = readRetirementControl(commitDb, detached.objectId);
					if (retired)
						assertIssuanceRetirementPlanAllowed(retired, expectedPlan, retirementRows(commitDb, detached.objectId));
				}
				bumpRetirement(commitDb, detached.objectId);
				dropConnectionSummary(commitDb);
				dropConnectionSummary(this.#database);
				dropConnectionSummary(this.#idleIssueWriter?.database);
				commitDb.exec("COMMIT");
				began = false;
				active.cursor = newIssuedThrough;
				if (newIssuedThrough >= active.to) {
					this.#activeBlocks.delete(activeKey);
				}
				return cloneDurableIssueCommit(candidate);
			} catch (error) {
				if (began) {
					dropConnectionSummary(commitDb);
					try {
						commitDb.exec("ROLLBACK");
					} catch {
						// Preserve primary failure.
					}
				}
				if (error === this.#poison) throw error;
				if (this.#hasCode(error, "ISSUANCE_RETRY_REQUIRED")) throw error;
				if (this.#isConstraint(error)) throw this.#latchCorruption("issuance child-key collision");
				throw mapSubstrate(error, "issuance write failed");
			} finally {
				releaseCommitLock?.();
			}
		} catch (error) {
			primaryFailed = true;
			throw error;
		} finally {
			hookEnded = true;
			if (signing !== undefined) await signing.catch(() => undefined);
			if (database !== undefined) {
				let cleanup: unknown;
				try {
					try {
						database.exec("ROLLBACK");
					} catch {
						/* already committed or rolled back */
					}
				} catch (error) {
					cleanup = error;
				}
				if (
					!primaryFailed &&
					cleanup === undefined &&
					issueWriterIdentity !== undefined &&
					this.session === undefined &&
					!this.#closed &&
					this.#idleIssueWriter === undefined &&
					(database as { isTransaction?: boolean }).isTransaction === false
				) {
					this.#idleIssueWriter = Object.freeze({
						database,
						dev: issueWriterIdentity.dev,
						ino: issueWriterIdentity.ino,
					});
				} else {
					try {
						database.close();
					} catch (error) {
						cleanup =
							cleanup === undefined ? error : new AggregateError([cleanup, error], "native issue release failed");
					}
				}
				// An active-block issue preserves the original failure when both operations fail.
				releaseIssueWriter(releaseWriter, primaryFailed ? undefined : cleanup);
			}
		}
	}

	/**
	 * One batched issue (transactIssueBatch): ONE writer transaction durably binds every intent of the
	 * batch to its consecutive sequence (the entered marker, before any crypto), the writer is held
	 * through signing, and ONE transaction commits every issued/outbox row, the plan after every effect
	 * and the lineage advance. A crash leaves the whole batch committed, or its entered marker (resumed
	 * whole), or nothing.
	 * @param input - Scope, commit count and the plan revision the caller checked.
	 * @param buildAndSign - Builds the batch's commits; may enter the one batch crypto admission.
	 * @returns The committed batch, in sequence order.
	 */
	transactIssueBatch(
		input: DurableIssueBatchInput,
		buildAndSign: DurableBuildAndSignBatch
	): Promise<readonly DurableIssueCommit[]> {
		let captured: DurableIssueBatchInput;
		try {
			captured = captureDurableIssueBatchInput(input);
		} catch (error) {
			return Promise.reject(error);
		}
		this.session?.assertCurrent();
		this.session?.assertOwnedAuthor(captured.scope.author);
		let resolveJob!: (value: readonly DurableIssueCommit[]) => void;
		let rejectJob!: (cause: unknown) => void;
		const operation = new Promise<readonly DurableIssueCommit[]>((resolve, reject) => {
			resolveJob = resolve;
			rejectJob = reject;
		});
		let finishSession: (() => void) | undefined;
		const running = this.#transactIssueBatch(captured, buildAndSign, () => {
			finishSession ??= this.session?.enter();
			this.#signOperations.add(operation);
		});
		void running.then(
			(value) => {
				finishSession?.();
				resolveJob(value);
			},
			(primary: unknown) => {
				finishSession?.();
				rejectJob(primary);
			}
		);
		void operation.then(
			() => this.#signOperations.delete(operation),
			() => this.#signOperations.delete(operation)
		);
		return operation;
	}

	async #transactIssueBatch(
		input: DurableIssueBatchInput,
		buildAndSign: DurableBuildAndSignBatch,
		enter: () => void
	): Promise<readonly DurableIssueCommit[]> {
		this.#assertAvailable();
		if (typeof buildAndSign !== "function") throw invalid("buildAndSign must be a function");
		const { scope, count, expectedPlanRevision } = input;
		let prior: NativeLineage;
		let first: number;
		try {
			const observed = readNativeLineage(this.#database, scope);
			if (observed === undefined) throw this.#latchCorruption("stored lineage is malformed");
			prior = observed;
			first = durableIssueBatchFirstSequence(prior, count);
			const plan = readSettlementPlanRow(this.#database, scope);
			if (plan === undefined) throw this.#latchCorruption("stored settlement plan is malformed");
			if ((plan?.revision ?? null) !== expectedPlanRevision)
				throw failure("ISSUANCE_RETRY_REQUIRED", "settlement plan revision changed");
		} catch (error) {
			throw this.#mapOperationError(error, "batch lineage selection failed");
		}
		let database: DatabaseSync | undefined;
		let issueWriterIdentity: Readonly<{ dev: number; ino: number }> | undefined;
		let releaseWriter: (() => void) | undefined;
		let marker: DurableIssuancePendingUnsignedIntent | undefined;
		let admissionUsed = false;
		let signing: Promise<readonly Uint8Array[]> | undefined;
		let inheritedEntered = prior.pendingUnsigned?.phase === "entered";
		let markerCommitted = false;
		let primaryFailed = false;
		let primary: unknown;
		try {
			const admit = async (
				intents: readonly DurableUnsignedBatchIntent[],
				sign: (index: number) => Promise<Uint8Array>,
				context: DurableIssueBatchSignContext | undefined,
				proceed: ((index: number) => boolean) | undefined
			): Promise<readonly Uint8Array[]> => {
				this.#assertAvailable();
				if (admissionUsed) throw invalid("native batch sign admission is one-use");
				admissionUsed = true;
				if (
					typeof sign !== "function" ||
					(proceed !== undefined && typeof proceed !== "function") ||
					!Array.isArray(intents) ||
					intents.length !== count
				)
					throw invalid("native batch sign input changed");
				const capturedContext =
					context === undefined
						? undefined
						: captureIssuanceNativeSignContext({
								...(context.expectedIssuanceImageDigest === undefined
									? {}
									: { expectedIssuanceImageDigest: context.expectedIssuanceImageDigest }),
								...(context.expectedIssuanceControlBytes === undefined
									? {}
									: { expectedIssuanceControlBytes: context.expectedIssuanceControlBytes }),
							});
				const capturedIntents = intents.map((intent, index) => {
					if (
						!isClosedDurableIssuanceRecord(intent, [
							"exactCanonicalUnsignedVertexBytes",
							...(Object.hasOwn(intent ?? {}, "planEffect") ? ["planEffect"] : []),
						])
					)
						throw invalid("native batch intent is malformed");
					const bytes = captureIssuanceNativeSignInput({
						scope,
						exactCanonicalUnsignedVertexBytes: intent.exactCanonicalUnsignedVertexBytes,
					});
					if (bytes.sequence !== first + index) throw invalid("native batch intent sequence changed");
					const planEffect = intent.planEffect === undefined ? undefined : copySettlementPlanEffect(intent.planEffect);
					if (intent.planEffect !== undefined && planEffect === undefined)
						throw invalid("native batch intent effect is malformed");
					return {
						authorSequence: bytes.sequence,
						canonicalPreimageBytes: bytes.bytes,
						digest: bytes.digest,
						...(planEffect === undefined ? {} : { planEffect }),
					};
				});
				assertDurableIssueBatchEffects(capturedIntents.map((intent) => intent.planEffect));
				for (const wait of this.#ownerWriterWaits("issuance batch write failed")) await wait;
				enter();
				const idle = this.#takeIdleIssueWriter();
				if (idle !== undefined) {
					database = idle.database;
					issueWriterIdentity = idle;
					enforceNativeLocalSessionFile(database, this.#filename, this.session, false);
				} else {
					database = this.#roomMode
						? openNodeRoomOwnerDatabase(this.#filename, "issuance", registerRetirementConnection)
						: new DatabaseSync(this.#filename, {
								allowExtension: false,
								enableDoubleQuotedStringLiterals: false,
								enableForeignKeyConstraints: false,
							});
					if (this.session === undefined) {
						const opened = statSync(this.#filename);
						issueWriterIdentity = { dev: opened.dev, ino: opened.ino };
					}
					if (!this.#roomMode) {
						enforceNativeLocalSessionFile(database, this.#filename, this.session, false);
						database.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT}`);
						database.exec("PRAGMA synchronous=FULL");
						registerRetirementConnection(database);
					}
				}
				const writer = database;
				releaseWriter = this.#acquireWriterLock();
				beginWriteTransaction(writer);
				verifyAuthority(writer);
				const revBatchBefore = readParsedRevision(writer);
				const current = readNativeLineage(writer, scope, "writer");
				inheritedEntered ||= current?.pendingUnsigned?.phase === "entered";
				if (!current || !sameLineage(current, prior) || current.exhausted)
					throw issuanceRetirementRefusal("native batch lineage changed");
				const rowFacts: IssuanceRetirementRowFact[] = [];
				const rows = retirementRows(writer, scope.objectId, ISSUANCE_RETIREMENT_LIMITS, rowFacts, revBatchBefore.raw);
				const priorControl = readRetirementControl(writer, scope.objectId);
				if (capturedContext?.expectedIssuanceImageDigest !== undefined) {
					const expectedControl = capturedContext.expectedIssuanceControlBytes;
					const actualControl = readRetirementControlRecord(writer, scope.objectId)?.bytes ?? null;
					if (
						cachedOrComputedRetirementImage(writer, scope.objectId, rows, rowFacts, revBatchBefore.raw).imageDigest !==
							capturedContext.expectedIssuanceImageDigest ||
						(expectedControl === null || expectedControl === undefined
							? actualControl !== null
							: actualControl === null || !issuanceRetirementBytesEqual(actualControl, expectedControl))
					)
						throw issuanceRetirementRefusal("native issuance batch quote currency changed");
				}
				const plan = readSettlementPlanRow(writer, scope);
				if (plan === undefined) throw this.#latchCorruption("stored settlement plan is malformed");
				if ((plan?.revision ?? null) !== expectedPlanRevision)
					throw failure("ISSUANCE_RETRY_REQUIRED", "settlement plan revision changed");
				const withEffects = capturedIntents[0].planEffect !== undefined;
				if (withEffects && plan === null)
					throw issuanceRetirementRefusal("native batch settlement plan is unavailable");
				const control: DurableIssuanceRetirementControl = priorControl ?? {
					kind: "v3-issuance-retirement-control-1",
					objectId: scope.objectId,
					incarnation: issuanceRetirementHex(globalThis.crypto.getRandomValues(new Uint8Array(32))),
					revision: 0,
					sequence: 0,
					active: null,
					completed: null,
				};
				const [head, ...following] = capturedIntents;
				const requested = captureIssuancePendingUnsignedIntent(
					{
						kind: "v3-issuance-pending-unsigned-1",
						incarnation: control.incarnation,
						authorSequence: head.authorSequence,
						canonicalPreimageBytes: head.canonicalPreimageBytes,
						digest: head.digest,
						phase: "entered",
						...(withEffects ? { planEffect: head.planEffect, exactCanonicalPlanBytes: encodeCanonical(plan) } : {}),
						...(following.length === 0 ? {} : { followingIntents: following }),
					},
					scope
				);
				const old = current.pendingUnsigned;
				// Only the SAME whole batch may resume an existing marker (a crash after it): exact bytes,
				// effects, plan and incarnation. Anything else is another intent's ordinal.
				if (old !== undefined && !canonicalValuesEqual({ ...old, phase: "entered" }, requested))
					throw issuanceRetirementRefusal("native unsigned identity or context is unresolved");
				if (old === undefined && following.length === 0 && count !== 1) throw invalid("native batch count changed");
				const markedRows = {
					...rows,
					lineages: current.present
						? rows.lineages.map((row) =>
								row.author === scope.author
									? {
											...scope,
											next: current.next,
											exhausted: current.exhausted,
											prunedThroughAuthorSequence: current.prunedThroughAuthorSequence,
											pendingUnsigned: requested,
											...(row.sequenceBlockIssuedThrough === undefined
												? {}
												: { sequenceBlockIssuedThrough: row.sequenceBlockIssuedThrough }),
											...(row.sequenceBlockGapCount === undefined
												? {}
												: { sequenceBlockGapCount: row.sequenceBlockGapCount }),
										}
									: row
							)
						: [
								...rows.lineages,
								{
									...scope,
									next: current.next,
									exhausted: current.exhausted,
									prunedThroughAuthorSequence: current.prunedThroughAuthorSequence,
									pendingUnsigned: requested,
								},
							],
				};
				// The whole batch is charged once, before its marker: the marker postimage itself and every
				// eventual pair plus the plan after every effect. A refusal writes nothing and signs nothing.
				issuanceRetirementImageBound(markedRows, scope.objectId);
				issuanceUnsignedBatchPostimageCharge(markedRows, scope, requested);
				for (const intent of capturedIntents)
					if (
						!issuanceRetirementAllows(
							priorControl,
							scope,
							intent.authorSequence,
							intent.canonicalPreimageBytes,
							intent.digest
						)
					)
						throw issuanceRetirementRefusal("issued epoch is retired");
				let batchMarkerDmlChanges = 0;
				const encodedRequested = encodeCanonical(requested);
				if (old === undefined || old.phase !== "entered") {
					if (priorControl === null)
						batchMarkerDmlChanges += Number(
							configuredStatement(writer, "INSERT INTO retirement_controls (object_id,record) VALUES(?,?)").run(
								scope.objectId,
								encodeIssuanceRetirementControl(control)
							).changes
						);
					if (current.present)
						batchMarkerDmlChanges += Number(
							configuredStatement(writer, "UPDATE lineages SET pending_unsigned=? WHERE object_id=? AND author=?").run(
								encodedRequested,
								scope.objectId,
								scope.author
							).changes
						);
					else
						batchMarkerDmlChanges += Number(
							configuredStatement(
								writer,
								"INSERT INTO lineages (object_id,author,next,exhausted,pending_unsigned) VALUES(?,?,?,?,?)"
							).run(scope.objectId, scope.author, current.next, current.exhausted ? 1 : 0, encodedRequested).changes
						);
					batchMarkerDmlChanges += bumpRetirement(writer, scope.objectId);
				}
				const batchMarkedLineage: NativeLineage = { ...current, present: true, pendingUnsigned: requested };
				const commitBatchMarkerSummary = this.#prepareSummaryCommit(
					writer,
					revBatchBefore,
					batchMarkerDmlChanges,
					(state) => ({
						objects: updateSummaryObjects(state.objects, scope.objectId, (summary) =>
							summaryUpsertLineage(summary, scope, batchMarkedLineage, encodedRequested.byteLength)
						),
						...(state.outbox === undefined ? {} : { outbox: state.outbox }),
					})
				);
				marker = requested;
				releaseWriter?.();
				writer.exec("COMMIT"); // the batch's entered marker survives an escaped signature
				commitBatchMarkerSummary();
				markerCommitted = true;
				releaseWriter = this.#acquireWriterLock();
				beginWriteTransaction(writer);
				this.#assertAvailable();
				const entered = readNativeLineage(writer, scope, "writer");
				if (
					entered?.pendingUnsigned === undefined ||
					!canonicalValuesEqual(entered.pendingUnsigned, requested) ||
					readRetirementControl(writer, scope.objectId)?.incarnation !== requested.incarnation
				)
					throw issuanceRetirementRefusal("native batch entered source changed");
				prior = { ...prior, pendingUnsigned: requested, present: true };
				// Keep this exact writer through every signature and the commit.
				signing = (async (): Promise<readonly Uint8Array[]> => {
					const signatures: Uint8Array[] = [];
					for (let index = 0; index < capturedIntents.length; index += 1) {
						this.#assertAvailable();
						// The caller may stop the batch before a later signature: the signed prefix commits alone.
						if (index > 0 && proceed !== undefined && proceed(index) !== true) break;
						const digest = capturedIntents[index].digest;
						const signature = await (this.session
							? this.session.withOwnedOperationSigning(digest, () => sign(index))
							: sign(index));
						this.#assertAvailable();
						if (!(signature instanceof Uint8Array) || signature.byteLength !== 64)
							throw invalid("native registered signature is malformed");
						signatures.push(new Uint8Array(signature));
					}
					return Object.freeze(signatures);
				})();
				void signing.catch(() => undefined);
				return signing;
			};
			const built = await buildAndSign(first, (intents, sign, context, proceed) =>
				admit(intents, sign, context, proceed)
			);
			// A stopped batch commits exactly the prefix it signed, matching the marker's first intents.
			const signed = signing === undefined ? undefined : await signing;
			const committed = signed === undefined ? count : signed.length;
			const candidates = copyAndValidateDurableIssueBatch(built, scope, first, committed);
			this.#assertAvailable();
			if (
				marker !== undefined &&
				!durableIssueBatchMatchesIntents(issuancePendingIntents(marker).slice(0, committed), candidates)
			)
				throw invalid("native batch candidates differ from admitted unsigned bytes");
			if (database === undefined) {
				for (const wait of this.#ownerWriterWaits("issuance batch write failed")) await wait;
			}
			return this.#commitBatch(
				scope,
				prior,
				first,
				candidates,
				marker,
				expectedPlanRevision,
				database,
				database !== undefined,
				issueWriterIdentity
			);
		} catch (error) {
			primaryFailed = true;
			const enteredUncertainty = markerCommitted || inheritedEntered;
			primary =
				enteredUncertainty &&
				!this.#closed &&
				error !== this.#poison &&
				!this.#hasCode(error, "ISSUANCE_OUTCOME_UNKNOWN")
					? new DurableIssuanceUnknownOutcomeError(scope, { cause: error })
					: error;
			throw primary;
		} finally {
			if (signing !== undefined) await signing.catch(() => undefined);
			if (database !== undefined) {
				let cleanup: unknown;
				try {
					const hadOpenTx = (database as { isTransaction?: boolean }).isTransaction === true;
					if (primaryFailed || hadOpenTx) dropConnectionSummary(database);
					if (hadOpenTx) {
						try {
							database.exec("ROLLBACK");
						} catch {
							/* terminal may already have joined */
						}
					}
				} catch (error) {
					cleanup = error;
				}
				if (
					!primaryFailed &&
					issueWriterIdentity !== undefined &&
					this.session === undefined &&
					!this.#closed &&
					this.#idleIssueWriter === undefined &&
					(database as { isTransaction?: boolean }).isTransaction === false
				)
					this.#idleIssueWriter = Object.freeze({
						database,
						dev: issueWriterIdentity.dev,
						ino: issueWriterIdentity.ino,
					});
				else
					try {
						database.close();
					} catch (error) {
						cleanup =
							cleanup === undefined ? error : new AggregateError([cleanup, error], "native batch release failed");
					}
				releaseIssueWriter(releaseWriter, cleanup, primaryFailed ? { operation: "batch", cause: primary } : undefined);
			}
		}
	}

	#commitBatch(
		scope: DurableIssueScope,
		prior: NativeLineage,
		first: number,
		candidates: readonly DurableIssueCommit[],
		marker: DurableIssuancePendingUnsignedIntent | undefined,
		expectedPlanRevision: number | null,
		database = this.#database,
		alreadyBegan = false,
		writerIdentity?: Readonly<{ dev: number; ino: number }>
	): readonly DurableIssueCommit[] {
		let began = alreadyBegan;
		let committing = false;
		let expectedPlan: SettlementPlan | null = null;
		let expectedPlanJsonBytes = 0;
		let releaseCommitLock: (() => void) | undefined;
		try {
			if (!alreadyBegan) {
				if (this.#roomMode) releaseCommitLock = acquireNodeRoomOwnerWriteLockSync(this.#filename, "issuance");
				beginWriteTransaction(database);
			}
			began = true;
			const revBefore = readParsedRevision(database);
			const current = readNativeLineage(database, scope, "writer");
			if (current === undefined) throw this.#latchCorruption("stored lineage is malformed");
			if (marker === undefined) {
				// A raw builder (no crypto admission): no marker may stand at these ordinals.
				if (current.pendingUnsigned !== undefined)
					throw issuanceRetirementRefusal("issuance unsigned identity is unresolved");
			} else if (
				current.pendingUnsigned === undefined ||
				!canonicalValuesEqual(current.pendingUnsigned, marker) ||
				marker.incarnation !== readRetirementControl(database, scope.objectId)?.incarnation
			)
				throw issuanceRetirementRefusal("issuance unsigned batch or incarnation changed");
			if (!sameLineage(current, prior) || current.exhausted || current.next !== first) {
				database.exec("ROLLBACK");
				began = false;
				throw failure("ISSUANCE_RETRY_REQUIRED", "author sequence changed while signing");
			}
			const control = readRetirementControl(database, scope.objectId);
			for (const candidate of candidates)
				if (
					!issuanceRetirementAllows(
						control,
						scope,
						candidate.authorSequence,
						candidate.envelope.canonicalPreimageBytes,
						candidate.envelope.digest
					)
				)
					throw issuanceRetirementRefusal("issued epoch is retired");
			const plan = readSettlementPlanRow(database, scope);
			if (plan === undefined) throw this.#latchCorruption("stored settlement plan is malformed");
			if ((plan?.revision ?? null) !== expectedPlanRevision)
				throw failure("ISSUANCE_RETRY_REQUIRED", "settlement plan revision changed");
			let dmlChanges = 0;
			if (candidates[0].planEffect !== undefined) {
				if (plan === null) throw failure("ISSUANCE_RETRY_REQUIRED", "settlement plan is absent");
				if (
					marker !== undefined &&
					(marker.exactCanonicalPlanBytes === undefined ||
						!issuanceRetirementBytesEqual(encodeCanonical(plan), marker.exactCanonicalPlanBytes))
				)
					throw issuanceRetirementRefusal("issuance unsigned settlement source changed");
				expectedPlan = applySettlementPlanEffects(plan, candidates);
				if (expectedPlan === undefined || expectedPlan === null)
					throw this.#latchCorruption("settlement plan effect is absent");
				const planJson = settlementPlanEntriesJson(expectedPlan);
				expectedPlanJsonBytes = Buffer.byteLength(planJson, "utf8");
				const planChanges = configuredStatement(
					database,
					"UPDATE settlement_plans SET revision=?,fence_sequence=?,entries_json=? WHERE object_id=? AND author=? AND revision=?"
				).run(
					expectedPlan.revision,
					expectedPlan.fenceSequence,
					planJson,
					scope.objectId,
					scope.author,
					plan.revision
				).changes;
				if (planChanges !== 1) throw this.#latchCorruption("settlement plan effect changed an impossible row count");
				dmlChanges += 1;
			}
			const after = durableLineageAfterBatch(first, candidates.length);
			const lineageChanges = prior.present
				? configuredStatement(
						database,
						"UPDATE lineages SET next=?,exhausted=?,pending_unsigned=NULL WHERE object_id=? AND author=? AND next=? AND exhausted=?"
					).run(after.next, after.exhausted ? 1 : 0, scope.objectId, scope.author, prior.next, prior.exhausted ? 1 : 0)
						.changes
				: configuredStatement(database, "INSERT INTO lineages (object_id,author,next,exhausted) VALUES(?,?,?,?)").run(
						scope.objectId,
						scope.author,
						after.next,
						after.exhausted ? 1 : 0
					).changes;
			if (lineageChanges !== 1) throw this.#latchCorruption("lineage CAS changed an impossible row count");
			dmlChanges += 1;
			let sbLineageUpdated = false;
			if (isV7SequenceBlockStore(database)) {
				const sbLineage = readSequenceBlockLineage(database, scope);
				if (sbLineage !== null) {
					if (sbLineage.issuedThrough < prior.next) {
						database.exec("ROLLBACK");
						began = false;
						throw failure(
							"ISSUANCE_RETRY_REQUIRED",
							"abandoned or open sequence block tail must be closed before batch transactIssue"
						);
					}
					const sbChanges = configuredStatement(
						database,
						"UPDATE sequence_block_lineages SET issued_through=?,reserved_capacity_bytes=0 WHERE object_id=? AND author=?"
					).run(after.next, scope.objectId, scope.author).changes;
					dmlChanges += Number(sbChanges);
					sbLineageUpdated = true;
				}
			}
			for (const candidate of candidates) {
				const issuedChanges = configuredStatement(
					database,
					"INSERT INTO issued_records (object_id,author,author_sequence,canonical_preimage,digest,signature) VALUES(?,?,?,?,?,?)"
				).run(
					scope.objectId,
					scope.author,
					candidate.authorSequence,
					candidate.envelope.canonicalPreimageBytes,
					candidate.envelope.digest,
					candidate.envelope.signature
				).changes;
				if (issuedChanges !== 1) throw this.#latchCorruption("issued insert changed an impossible row count");
				const outboxChanges = configuredStatement(
					database,
					"INSERT INTO issuance_outbox (object_id,author,author_sequence,digest,publish_state) VALUES(?,?,?,?,?)"
				).run(scope.objectId, scope.author, candidate.authorSequence, candidate.envelope.digest, "pending").changes;
				if (outboxChanges !== 1) throw this.#latchCorruption("outbox insert changed an impossible row count");
				dmlChanges += 2;
			}
			if (expectedPlan !== null && control)
				assertIssuanceRetirementPlanAllowed(control, expectedPlan, retirementRowsFull(database, scope.objectId));
			dmlChanges += bumpRetirement(database, scope.objectId);
			const nextLineage: NativeLineage = {
				exhausted: after.exhausted,
				next: after.next,
				present: true,
				prunedThroughAuthorSequence: current.prunedThroughAuthorSequence,
			};
			const idleWriter = this.#idleIssueWriter;
			const peer =
				database !== this.#database
					? { database: this.#database, sameFile: this.#sameMainIdentity(writerIdentity) }
					: idleWriter === undefined
						? undefined
						: { database: idleWriter.database, sameFile: this.#sameMainIdentity(idleWriter) };
			const commitSummary = this.#prepareSummaryCommit(
				database,
				revBefore,
				dmlChanges,
				(state) => ({
					objects: updateSummaryObjects(state.objects, scope.objectId, (summary) =>
						summaryApplyCommit(
							summary,
							scope,
							nextLineage,
							candidates,
							expectedPlan ?? undefined,
							expectedPlanJsonBytes,
							sbLineageUpdated
						)
					),
					outbox: outboxIndexInsertCommits(state.outbox, scope, candidates),
				}),
				peer
			);
			committing = true;
			database.exec("COMMIT");
			began = false;
			committing = false;
			commitSummary();
		} catch (error) {
			if (began || committing) {
				dropConnectionSummary(database);
				try {
					database.exec("ROLLBACK");
				} catch {
					// Preserve the mutation failure.
				}
			}
			if (committing) return this.#classifyBatchAfterCommit(scope, candidates, expectedPlan, database);
			if (error === this.#poison) throw error;
			if (this.#hasCode(error, "ISSUANCE_RETRY_REQUIRED")) throw error;
			if (this.#isConstraint(error)) throw this.#latchCorruption("issuance child-key collision");
			throw mapSubstrate(error, "issuance batch write failed");
		} finally {
			releaseCommitLock?.();
		}
		return this.#classifyBatchAfterCommit(scope, candidates, expectedPlan, database);
	}

	/**
	 * The committed postimage of a batch, read back after its COMMIT (or an ambiguous COMMIT failure):
	 * every row present with its exact digest and the plan after every effect, or none of them. A
	 * partial batch is corruption.
	 */
	#classifyBatchAfterCommit(
		scope: DurableIssueScope,
		candidates: readonly DurableIssueCommit[],
		expectedPlan: SettlementPlan | null,
		database: DatabaseSync
	): readonly DurableIssueCommit[] {
		let present = 0;
		let plan: SettlementPlan | null | undefined;
		try {
			database.exec("BEGIN");
			try {
				for (const candidate of candidates) {
					const row = configuredStatement(
						database,
						"SELECT digest FROM issued_records WHERE object_id=? AND author=? AND author_sequence=?"
					).get(scope.objectId, scope.author, candidate.authorSequence) as { digest?: unknown } | undefined;
					if (row === undefined) continue;
					const digest = copyDurableIssuanceBytes(row.digest);
					if (digest === undefined || !issuanceRetirementBytesEqual(digest, candidate.envelope.digest))
						throw this.#latchCorruption("batch issued row differs from its candidate");
					present += 1;
				}
				plan = readSettlementPlanRow(database, scope);
			} finally {
				database.exec("COMMIT");
			}
		} catch (error) {
			if (error === this.#poison) throw error;
			throw new DurableIssuanceUnknownOutcomeError(scope, { cause: error });
		}
		if (present === 0) throw new DurableIssuanceUnknownOutcomeError(scope);
		if (present !== candidates.length) throw this.#latchCorruption("batch committed partially");
		if (expectedPlan !== null && (plan === undefined || plan === null || !canonicalValuesEqual(plan, expectedPlan)))
			throw this.#latchCorruption("settlement plan differs from the committed batch effects");
		return Object.freeze(candidates.map((candidate) => cloneDurableIssueCommit(candidate)));
	}

	async inspectPruningState(scope: DurableIssueScope): Promise<DurableIssuancePruningState> {
		await Promise.resolve();
		{
			const turn = backgroundCheckpoint();
			if (turn !== undefined) await turn;
		}
		this.#assertAvailable();
		assertDurableIssueScope(scope);
		const detached = copyDurableIssueScope(scope);
		try {
			this.#database.exec("BEGIN");
			const lineage = readNativeLineage(this.#database, detached, "writer");
			if (lineage === undefined) throw this.#latchCorruption("stored lineage is malformed");
			this.#database.exec("COMMIT");
			return createDurableIssuancePruningState(
				detached,
				{ exhausted: lineage.exhausted, next: lineage.next },
				lineage.prunedThroughAuthorSequence
			);
		} catch (error) {
			try {
				this.#database.exec("ROLLBACK");
			} catch {
				// Preserve the inspection failure.
			}
			throw this.#mapOperationError(error, "pruning-state inspection failed");
		}
	}

	pruneAuthenticatedSettledPrefix(input: unknown): Promise<DurableIssuancePruningReceipt> {
		return this.#prunePrefix(input, true);
	}

	prunePublishedPrefix(input: unknown): Promise<DurableIssuancePruningReceipt> {
		return this.#prunePrefix(input, false);
	}

	async fastForwardRestoredLineage(input: unknown): Promise<DurableIssuanceRestoredLineageFastForwardReceipt> {
		const captured = captureDurableIssuanceRestoredLineageFastForwardInput(input);
		this.#assertAvailable();
		this.session?.assertOwnedAuthor(captured.scope.author);
		for (const wait of this.#writerWaits("restored-lineage fast-forward failed")) await wait;
		let began = false;
		try {
			beginWriteTransaction(this.#database);
			began = true;
			verifyAuthority(this.#database);
			const current = readNativeLineage(this.#database, captured.scope, "writer");
			if (current === undefined) throw this.#latchCorruption("stored lineage is malformed");
			const lineage = { exhausted: current.exhausted, next: current.next };
			if (
				current.prunedThroughAuthorSequence !== captured.expectedPrunedThroughAuthorSequence ||
				!durableIssuanceLineagesEqual(lineage, captured.expectedLineage)
			) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "restored-lineage fast-forward state changed");
			}
			if (current.exhausted) {
				throw failure("ISSUANCE_EXHAUSTED", "author sequence lineage is exhausted");
			}
			const existingSb = readSequenceBlockLineage(this.#database, captured.scope);
			const effectiveNext = existingSb !== null ? existingSb.issuedThrough : current.next;
			if (effectiveNext > captured.admittedAuthorSequence) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "local lineage is already above the admitted frontier");
			}
			if (
				current.pendingUnsigned !== undefined &&
				current.pendingUnsigned.authorSequence > captured.admittedAuthorSequence
			) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "unresolved pending unsigned intent above admitted frontier");
			}
			const targetNext = captured.admittedAuthorSequence + 1;
			let nextWatermark = current.prunedThroughAuthorSequence;
			if (effectiveNext === 0) {
				nextWatermark = captured.admittedAuthorSequence;
				const changes = current.present
					? configuredStatement(
							this.#database,
							"UPDATE lineages SET next=?,exhausted=0,pruned_through_author_sequence=?,pending_unsigned=NULL WHERE object_id=? AND author=? AND next=? AND exhausted=0"
						).run(targetNext, nextWatermark, captured.scope.objectId, captured.scope.author, current.next).changes
					: configuredStatement(
							this.#database,
							"INSERT INTO lineages (object_id,author,next,exhausted,pruned_through_author_sequence,pending_unsigned) VALUES(?,?,?,0,?,NULL)"
						).run(captured.scope.objectId, captured.scope.author, targetNext, nextWatermark).changes;
				if (changes !== 1) throw this.#latchCorruption("restored-lineage fast-forward changed an impossible row count");
			} else {
				if (!isV7SequenceBlockStore(this.#database)) {
					for (const sql of V7_UPGRADE_DDL) this.#database.exec(sql);
					this.#database.exec(`PRAGMA user_version=${SEQUENCE_BLOCKS_SCHEMA_VERSION}`);
					if (!schemaAuthorityMatches(this.#database)) {
						throw unsupported("sequence block v7 schema upgrade failed verification");
					}
				}
				const changes = configuredStatement(
					this.#database,
					"UPDATE lineages SET next=?,exhausted=0,pending_unsigned=NULL WHERE object_id=? AND author=? AND next=? AND exhausted=0"
				).run(targetNext, captured.scope.objectId, captured.scope.author, current.next).changes;
				if (changes !== 1) throw this.#latchCorruption("restored-lineage fast-forward changed an impossible row count");
				if (hasSequenceBlockStrictOnlyColumn(this.#database)) {
					configuredStatement(
						this.#database,
						"INSERT INTO sequence_block_lineages (object_id,author,issued_through,reserved_max_row_bytes,reserved_capacity_bytes,strict_only) VALUES(?,?,?,?,?,?) ON CONFLICT(object_id,author) DO UPDATE SET issued_through=excluded.issued_through,reserved_max_row_bytes=excluded.reserved_max_row_bytes,reserved_capacity_bytes=excluded.reserved_capacity_bytes,strict_only=excluded.strict_only"
					).run(captured.scope.objectId, captured.scope.author, targetNext, SEQUENCE_BLOCK_DEFAULT_MAX_ROW_BYTES, 0, 1);
				} else {
					configuredStatement(
						this.#database,
						"INSERT INTO sequence_block_lineages (object_id,author,issued_through,reserved_max_row_bytes,reserved_capacity_bytes) VALUES(?,?,?,?,?) ON CONFLICT(object_id,author) DO UPDATE SET issued_through=excluded.issued_through,reserved_max_row_bytes=excluded.reserved_max_row_bytes,reserved_capacity_bytes=excluded.reserved_capacity_bytes"
					).run(captured.scope.objectId, captured.scope.author, targetNext, SEQUENCE_BLOCK_DEFAULT_MAX_ROW_BYTES, 0);
				}
				configuredStatement(
					this.#database,
					"INSERT INTO sequence_block_gaps (object_id,author,gap_from,gap_to,gap_sequence,max_row_bytes) VALUES(?,?,?,?,?,?)"
				).run(
					captured.scope.objectId,
					captured.scope.author,
					effectiveNext,
					targetNext,
					targetNext,
					SEQUENCE_BLOCK_DEFAULT_MAX_ROW_BYTES
				);
			}
			configuredStatement(this.#database, "DELETE FROM settlement_plans WHERE object_id=? AND author=?").run(
				captured.scope.objectId,
				captured.scope.author
			);
			bumpRetirement(this.#database, captured.scope.objectId);
			dropConnectionSummary(this.#database);
			dropConnectionSummary(this.#idleIssueWriter?.database);
			this.#database.exec("COMMIT");
			began = false;
			this.#activeBlocks.delete(sequenceBlockScopeKey(captured.scope));
			return createDurableIssuanceRestoredLineageFastForwardReceipt(captured, effectiveNext, nextWatermark);
		} catch (error) {
			if (began) {
				dropConnectionSummary(this.#database);
				try {
					this.#database.exec("ROLLBACK");
				} catch {
					// Preserve primary failure.
				}
			}
			throw this.#mapOperationError(error, "restored-lineage fast-forward failed");
		}
	}

	async #prunePrefix(input: unknown, authenticatedSettled: boolean): Promise<DurableIssuancePruningReceipt> {
		const captured = captureDurableIssuancePruningInput(input);
		{
			const turn = backgroundCheckpoint();
			if (turn !== undefined) await turn;
		}
		this.#assertAvailable();
		for (const wait of this.#writerWaits("issuance pruning failed")) await wait;
		let began = false;
		try {
			beginWriteTransaction(this.#database);
			began = true;
			const revBefore = readParsedRevision(this.#database);
			const current = readNativeLineage(this.#database, captured.scope, "writer");
			if (current?.pendingUnsigned !== undefined)
				throw issuanceRetirementRefusal("issuance pruning has unresolved unsigned intent");
			if (current === undefined) throw this.#latchCorruption("stored lineage is malformed");
			const lineage = { exhausted: current.exhausted, next: current.next };
			let plan: SettlementPlan | null | undefined;
			if (authenticatedSettled) {
				plan = readSettlementPlanRow(this.#database, captured.scope);
				if (plan === undefined) throw this.#latchCorruption("stored settlement plan is malformed");
				if (!settlementPlanPermitsAuthenticatedPruning(plan)) {
					throw failure("ISSUANCE_RETRY_REQUIRED", "settlement plan is incomplete");
				}
			}
			if (
				captured.expectedPrunedThroughAuthorSequence !== null &&
				(captured.expectedPrunedThroughAuthorSequence > captured.throughAuthorSequence ||
					!durableIssuanceLineageConsumed(captured.expectedLineage, captured.expectedPrunedThroughAuthorSequence))
			) {
				throw invalid("expected pruning state is internally impossible");
			}
			if (
				current.prunedThroughAuthorSequence === captured.throughAuthorSequence &&
				durableIssuanceLineagesEqual(lineage, captured.expectedLineage)
			) {
				this.#database.exec("COMMIT");
				began = false;
				return createDurableIssuancePruningReceipt(captured, lineage, null);
			}
			if (
				current.prunedThroughAuthorSequence !== captured.expectedPrunedThroughAuthorSequence ||
				!durableIssuanceLineagesEqual(lineage, captured.expectedLineage)
			) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "issuance pruning state changed");
			}
			if (
				(current.prunedThroughAuthorSequence !== null &&
					captured.throughAuthorSequence <= current.prunedThroughAuthorSequence) ||
				!durableIssuanceLineageConsumed(lineage, captured.throughAuthorSequence)
			) {
				throw invalid("selected pruning boundary is invalid");
			}
			const from = current.prunedThroughAuthorSequence === null ? 0 : current.prunedThroughAuthorSequence + 1;
			assertIssuanceRetirementPruningAllowed(
				readRetirementControl(this.#database, captured.scope.objectId),
				captured.scope,
				from,
				captured.throughAuthorSequence
			);
			if (!authenticatedSettled) {
				plan = readSettlementPlanRow(this.#database, captured.scope);
				if (plan === undefined) throw this.#latchCorruption("stored settlement plan is malformed");
			}
			if (
				!authenticatedSettled &&
				plan?.entries.some(
					(entry) =>
						// An own row only: an external or inherited entry's ordinal is a row of another
						// room, never of this prefix (decision row 119).
						settlementEntrySourceRoom(entry) === undefined &&
						entry.replacementSequence === null &&
						entry.sourceSequence >= from &&
						entry.sourceSequence <= captured.throughAuthorSequence
				)
			) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "settlement plan still references the selected prefix");
			}
			const sbLineage = readSequenceBlockLineage(this.#database, captured.scope);
			if (sbLineage !== null && captured.throughAuthorSequence >= sbLineage.issuedThrough) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "cannot prune at or above sequence-block issuedThrough watermark");
			}
			const sbGaps = sbLineage === null ? [] : readSequenceBlockGaps(this.#database, captured.scope);
			let expectedDeletions = 0;
			for (let pageFrom = from; pageFrom <= captured.throughAuthorSequence; pageFrom += 64) {
				const pageThrough = Math.min(captured.throughAuthorSequence, pageFrom + 63);
				const issuedRows = configuredStatement(
					this.#database,
					"SELECT object_id,author,author_sequence,canonical_preimage,digest,signature FROM issued_records WHERE object_id=? AND author=? AND author_sequence BETWEEN ? AND ? ORDER BY author_sequence"
				).all(captured.scope.objectId, captured.scope.author, pageFrom, pageThrough);
				const outboxRows = configuredStatement(
					this.#database,
					"SELECT object_id,author,author_sequence,digest,publish_state FROM issuance_outbox WHERE object_id=? AND author=? AND author_sequence BETWEEN ? AND ? ORDER BY author_sequence"
				).all(captured.scope.objectId, captured.scope.author, pageFrom, pageThrough);
				const expectedCount = pageThrough - pageFrom + 1;
				if (sbLineage === null) {
					if (issuedRows.length !== expectedCount || outboxRows.length !== expectedCount) {
						throw this.#latchCorruption("selected issuance prefix is incomplete");
					}
					for (let index = 0; index < expectedCount; index += 1) {
						const authorSequence = pageFrom + index;
						const issued = copyIssuedRow(issuedRows[index]);
						const outbox = copyOutboxRow(outboxRows[index]);
						if (
							issued === undefined ||
							outbox === undefined ||
							issued.authorSequence !== authorSequence ||
							outbox.authorSequence !== authorSequence ||
							!bytesEqual(issued.digest, outbox.digest)
						) {
							throw this.#latchCorruption("selected issuance prefix is malformed");
						}
						const decoded = decodeDurableIssuancePreimage(
							issued.canonicalPreimageBytes,
							captured.scope,
							authorSequence
						);
						if (decoded === undefined) throw this.#latchCorruption("selected issuance preimage is malformed");
						if (
							(authenticatedSettled && decoded.epoch > captured.closedEpoch) ||
							(!authenticatedSettled && decoded.epoch !== captured.closedEpoch)
						) {
							throw invalid("selected issuance row belongs to another epoch");
						}
						if (!authenticatedSettled && outbox.publishState === "pending") {
							throw failure("ISSUANCE_RETRY_REQUIRED", "selected issuance prefix is not published");
						}
						expectedDeletions += 1;
					}
				} else {
					const issuedBySeq = new Map<number, NativeIssuedRow>();
					const outboxBySeq = new Map<number, NativeOutboxRow>();
					for (const raw of issuedRows) {
						const issued = copyIssuedRow(raw);
						if (issued === undefined) throw this.#latchCorruption("selected issuance prefix is malformed");
						issuedBySeq.set(issued.authorSequence, issued);
					}
					for (const raw of outboxRows) {
						const outbox = copyOutboxRow(raw);
						if (outbox === undefined) throw this.#latchCorruption("selected issuance prefix is malformed");
						outboxBySeq.set(outbox.authorSequence, outbox);
					}
					for (let authorSequence = pageFrom; authorSequence <= pageThrough; authorSequence += 1) {
						const issued = issuedBySeq.get(authorSequence);
						const outbox = outboxBySeq.get(authorSequence);
						if (issued === undefined && outbox === undefined) {
							if (findCoveringGapRange(sbGaps, authorSequence) === undefined) {
								throw this.#latchCorruption("selected issuance prefix is incomplete");
							}
							continue;
						}
						if (issued === undefined || outbox === undefined || !bytesEqual(issued.digest, outbox.digest)) {
							throw this.#latchCorruption("selected issuance prefix is malformed");
						}
						const decoded = decodeDurableIssuancePreimage(
							issued.canonicalPreimageBytes,
							captured.scope,
							authorSequence
						);
						if (decoded === undefined) throw this.#latchCorruption("selected issuance preimage is malformed");
						if (
							(authenticatedSettled && decoded.epoch > captured.closedEpoch) ||
							(!authenticatedSettled && decoded.epoch !== captured.closedEpoch)
						) {
							throw invalid("selected issuance row belongs to another epoch");
						}
						if (!authenticatedSettled && outbox.publishState === "pending") {
							throw failure("ISSUANCE_RETRY_REQUIRED", "selected issuance prefix is not published");
						}
						expectedDeletions += 1;
					}
				}
			}
			// Its whole-object census refuses any unclassified row as retryable, so it runs only
			// after the selected prefix has latched its own corruption; still before any write.
			assertIssuanceInheritedTargetPruningAllowed(
				retirementRows(this.#database, captured.scope.objectId, ISSUANCE_RETIREMENT_LIMITS, undefined, revBefore.raw)
					.plans,
				captured.scope,
				from,
				captured.throughAuthorSequence
			);
			const issuedChanges = configuredStatement(
				this.#database,
				"DELETE FROM issued_records WHERE object_id=? AND author=? AND author_sequence BETWEEN ? AND ?"
			).run(captured.scope.objectId, captured.scope.author, from, captured.throughAuthorSequence).changes;
			if (issuedChanges !== expectedDeletions) {
				throw this.#latchCorruption("issued deletion changed an impossible row count");
			}
			const outboxChanges = configuredStatement(
				this.#database,
				"DELETE FROM issuance_outbox WHERE object_id=? AND author=? AND author_sequence BETWEEN ? AND ?"
			).run(captured.scope.objectId, captured.scope.author, from, captured.throughAuthorSequence).changes;
			if (outboxChanges !== expectedDeletions) {
				throw this.#latchCorruption("outbox deletion changed an impossible row count");
			}
			let gapChanges = 0;
			if (sbLineage !== null) {
				gapChanges = Number(
					configuredStatement(
						this.#database,
						"DELETE FROM sequence_block_gaps WHERE object_id=? AND author=? AND gap_to <= ?"
					).run(captured.scope.objectId, captured.scope.author, captured.throughAuthorSequence + 1).changes
				);
			}
			const watermarkChanges = configuredStatement(
				this.#database,
				"UPDATE lineages SET pruned_through_author_sequence=? WHERE object_id=? AND author=? AND next=? AND exhausted=? AND ((pruned_through_author_sequence IS NULL AND ? IS NULL) OR pruned_through_author_sequence=?)"
			).run(
				captured.throughAuthorSequence,
				captured.scope.objectId,
				captured.scope.author,
				lineage.next,
				lineage.exhausted ? 1 : 0,
				current.prunedThroughAuthorSequence,
				current.prunedThroughAuthorSequence
			).changes;
			if (watermarkChanges !== 1) {
				throw this.#latchCorruption("watermark update changed an impossible row count");
			}
			const dmlChanges =
				Number(issuedChanges) +
				Number(outboxChanges) +
				gapChanges +
				1 +
				bumpRetirement(this.#database, captured.scope.objectId);
			const idleWriter = this.#idleIssueWriter;
			const commitSummary = this.#prepareSummaryCommit(
				this.#database,
				revBefore,
				dmlChanges,
				(state) => ({
					objects: updateSummaryObjects(state.objects, captured.scope.objectId, (summary) =>
						summaryPrunePrefix(summary, captured.scope, current, from, captured.throughAuthorSequence)
					),
					outbox: outboxIndexPrunePrefix(state.outbox, captured.scope, from, captured.throughAuthorSequence),
				}),
				idleWriter === undefined
					? undefined
					: { database: idleWriter.database, sameFile: this.#sameMainIdentity(idleWriter) }
			);
			this.#database.exec("COMMIT");
			began = false;
			commitSummary();
			return createDurableIssuancePruningReceipt(captured, lineage, from);
		} catch (error) {
			if (began) {
				dropConnectionSummary(this.#database);
				try {
					this.#database.exec("ROLLBACK");
				} catch {
					// Preserve the pruning failure.
				}
			}
			throw this.#mapOperationError(error, "issuance pruning failed");
		}
	}

	#isExemptFromCorruptionLatch(scope: DurableIssueScope, authorSequence: number, lineageNext: number): boolean {
		if (!isV7SequenceBlockStore(this.#database)) return false;
		const sbLineage = readSequenceBlockLineage(this.#database, scope);
		if (sbLineage !== null && authorSequence >= sbLineage.issuedThrough && authorSequence < lineageNext) {
			return true;
		}
		const gaps = readSequenceBlockGaps(this.#database, scope);
		return findCoveringGapRange(gaps, authorSequence) !== undefined;
	}

	// Async preserves promise rejection for validation/availability failures.
	// eslint-disable-next-line @typescript-eslint/require-await
	async inspectSequenceBlockState(scope: DurableIssueScope): Promise<DurableIssuanceSequenceBlockState> {
		this.#assertAvailable();
		assertDurableIssueScope(scope);
		const detached = copyDurableIssueScope(scope);
		const lineage = readNativeLineage(this.#database, detached);
		if (lineage === undefined) throw this.#latchCorruption("stored lineage is malformed");
		const formatVersion = Number(scalar(this.#database, "PRAGMA user_version"));
		const sbLineage = readSequenceBlockLineage(this.#database, detached);
		const gaps = readSequenceBlockGaps(this.#database, detached);
		const issuedThrough = sbLineage?.issuedThrough ?? lineage.next;
		const active = this.#activeBlocks.get(sequenceBlockScopeKey(detached));
		const owedRange =
			active === undefined && issuedThrough < lineage.next
				? Object.freeze({ from: issuedThrough, to: lineage.next })
				: null;
		return Object.freeze({
			abandonedRanges: Object.freeze(
				gaps.map((g) => Object.freeze({ from: g.from, gapSequence: g.gapSequence, to: g.to }))
			),
			activeReservation:
				active === undefined
					? null
					: Object.freeze({
							cursor: active.cursor,
							from: active.from,
							maxRowBytes: active.maxRowBytes,
							reservedBytes: active.reservedBytes,
							to: active.to,
						}),
			formatVersion,
			issuedThrough,
			lineage: Object.freeze({ exhausted: lineage.exhausted, next: lineage.next }),
			owedRange,
			scope: Object.freeze(detached),
			strictOnly: sbLineage?.strictOnly === true,
		});
	}

	async reserveBlock(input: DurableIssuanceReserveBlockInput): Promise<DurableIssuanceReservedBlock> {
		this.#assertAvailable();
		const captured = captureReserveBlockInput(input);
		this.session?.assertOwnedAuthor(captured.scope.author);
		const key = sequenceBlockScopeKey(captured.scope);
		const existingActive = this.#activeBlocks.get(key);
		if (
			existingActive !== undefined &&
			(existingActive.cursor < existingActive.to || existingActive.unsaved.length > 0)
		) {
			throw failure("ISSUANCE_RETRY_REQUIRED", "active sequence block still has unconsumed or unflushed rows");
		}
		for (const wait of this.#writerWaits("sequence block reservation failed")) await wait;
		let began = false;
		try {
			beginWriteTransaction(this.#database);
			began = true;
			verifyAuthority(this.#database);
			const current = readNativeLineage(this.#database, captured.scope, "writer");
			if (current === undefined) throw this.#latchCorruption("stored lineage is malformed");
			if (current.exhausted || current.next + captured.blockSize > Number.MAX_SAFE_INTEGER) {
				throw failure("ISSUANCE_EXHAUSTED", "author sequence lineage cannot reserve block");
			}
			if (current.pendingUnsigned !== undefined) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "unresolved pending unsigned intent blocks sequence reservation");
			}
			const existingSb = readSequenceBlockLineage(this.#database, captured.scope);
			if (existingSb !== null && existingSb.issuedThrough < current.next) {
				throw failure(
					"ISSUANCE_RETRY_REQUIRED",
					"abandoned sequence block range must be closed with a gap record first"
				);
			}
			if (captured.strictOnly && !hasSequenceBlockStrictOnlyColumn(this.#database)) {
				throw createDurableIssuanceFailure(
					"ISSUANCE_RETRY_REQUIRED",
					"legacy sequence-block schema cannot persist strictOnly reservation provenance",
					"resource-exhausted"
				);
			}
			const prechargeBytes = sequenceBlockCapacityChargeBytes(captured.blockSize, captured.maxRowBytes, true);
			const usage = computeSequenceBlockObjectUsage(this.#database, captured.scope.objectId);
			if (
				usage.totalRows + captured.blockSize * 2 + 2 > ISSUANCE_RETIREMENT_LIMITS.maxRows ||
				usage.totalBytes + prechargeBytes > ISSUANCE_RETIREMENT_LIMITS.maxBytes
			) {
				throw createDurableIssuanceFailure(
					"ISSUANCE_RETRY_REQUIRED",
					"sequence block capacity pre-charge exceeds issuance store limits",
					"resource-exhausted"
				);
			}
			// Lazy schema 6 -> 7 upgrade inside this SAME atomic synchronous=FULL transaction.
			if (!isV7SequenceBlockStore(this.#database)) {
				for (const sql of V7_UPGRADE_DDL) this.#database.exec(sql);
				this.#database.exec(`PRAGMA user_version=${SEQUENCE_BLOCKS_SCHEMA_VERSION}`);
				if (!schemaAuthorityMatches(this.#database)) {
					throw unsupported("sequence block v7 schema upgrade failed verification");
				}
			}
			const from = current.next;
			const to = from + captured.blockSize;
			const lineageChanges = current.present
				? configuredStatement(
						this.#database,
						"UPDATE lineages SET next=? WHERE object_id=? AND author=? AND next=? AND exhausted=0 AND pending_unsigned IS NULL"
					).run(to, captured.scope.objectId, captured.scope.author, current.next).changes
				: configuredStatement(
						this.#database,
						"INSERT INTO lineages (object_id,author,next,exhausted) VALUES(?,?,?,0)"
					).run(captured.scope.objectId, captured.scope.author, to).changes;
			if (lineageChanges !== 1)
				throw this.#latchCorruption("sequence block lineage update changed an impossible row count");
			if (hasSequenceBlockStrictOnlyColumn(this.#database)) {
				configuredStatement(
					this.#database,
					"INSERT INTO sequence_block_lineages (object_id,author,issued_through,reserved_max_row_bytes,reserved_capacity_bytes,strict_only) VALUES(?,?,?,?,?,?) ON CONFLICT(object_id,author) DO UPDATE SET issued_through=excluded.issued_through,reserved_max_row_bytes=excluded.reserved_max_row_bytes,reserved_capacity_bytes=excluded.reserved_capacity_bytes,strict_only=excluded.strict_only"
				).run(
					captured.scope.objectId,
					captured.scope.author,
					from,
					captured.maxRowBytes,
					prechargeBytes,
					captured.strictOnly ? 1 : 0
				);
			} else {
				configuredStatement(
					this.#database,
					"INSERT INTO sequence_block_lineages (object_id,author,issued_through,reserved_max_row_bytes,reserved_capacity_bytes) VALUES(?,?,?,?,?) ON CONFLICT(object_id,author) DO UPDATE SET issued_through=excluded.issued_through,reserved_max_row_bytes=excluded.reserved_max_row_bytes,reserved_capacity_bytes=excluded.reserved_capacity_bytes"
				).run(captured.scope.objectId, captured.scope.author, from, captured.maxRowBytes, prechargeBytes);
			}
			bumpRetirement(this.#database, captured.scope.objectId);
			dropConnectionSummary(this.#database);
			dropConnectionSummary(this.#idleIssueWriter?.database);
			this.#database.exec("COMMIT");
			began = false;
			this.#activeBlocks.set(key, {
				cursor: from,
				from,
				maxRowBytes: captured.maxRowBytes,
				reservedBytes: prechargeBytes,
				scope: captured.scope,
				to,
				unsaved: [],
			});
			return Object.freeze({
				from,
				issuedThrough: from,
				maxRowBytes: captured.maxRowBytes,
				reservedBytes: prechargeBytes,
				scope: Object.freeze(copyDurableIssueScope(captured.scope)),
				to,
			});
		} catch (error) {
			if (began) {
				dropConnectionSummary(this.#database);
				try {
					this.#database.exec("ROLLBACK");
				} catch {
					// Preserve primary failure.
				}
			}
			throw this.#mapOperationError(error, "sequence block reservation failed");
		}
	}

	async signFromBlock(input: DurableIssuanceSignFromBlockInput): Promise<DurableIssueCommit> {
		this.#assertAvailable();
		if (typeof input !== "object" || input === null || typeof input.buildAndSign !== "function") {
			throw invalid("signFromBlock input is malformed");
		}
		assertDurableIssueScope(input.scope);
		const detached = copyDurableIssueScope(input.scope);
		this.session?.assertOwnedAuthor(detached.author);
		const active = this.#activeBlocks.get(sequenceBlockScopeKey(detached));
		if (active === undefined || active.cursor >= active.to) {
			throw failure("ISSUANCE_RETRY_REQUIRED", "no active sequence block capacity available; reserveBlock first");
		}
		if (active.unsaved.length >= SEQUENCE_BLOCK_MAX_UNSAVED_ROWS) {
			throw failure("ISSUANCE_RETRY_REQUIRED", "unsaved write-behind buffer reached K bound; flushIssued first");
		}
		const authorSequence = active.cursor;
		const built = await input.buildAndSign(authorSequence);
		this.#assertAvailable();
		// Re-check cursor currency in case another caller closed or rotated the block while awaiting buildAndSign.
		if (this.#activeBlocks.get(sequenceBlockScopeKey(detached)) !== active || active.cursor !== authorSequence) {
			throw failure("ISSUANCE_RETRY_REQUIRED", "active sequence block changed during signing");
		}
		const candidate = copyAndValidateDurableIssueCommit(built, detached, authorSequence);
		if (candidate.envelope.canonicalPreimageBytes.byteLength > active.maxRowBytes) {
			throw invalid("signed row exceeds reserved sequence block maxRowBytes");
		}
		active.cursor += 1;
		active.unsaved.push(candidate);
		return cloneDurableIssueCommit(candidate);
	}

	abandonReservedBlock(scope: DurableIssueScope): void {
		this.#activeBlocks.delete(sequenceBlockScopeKey(scope));
	}

	async flushIssued(input: DurableIssuanceFlushIssuedInput): Promise<readonly DurableIssueCommit[]> {
		this.#assertAvailable();
		if (typeof input !== "object" || input === null) throw invalid("flushIssued input is malformed");
		assertDurableIssueScope(input.scope);
		const detached = copyDurableIssueScope(input.scope);
		this.session?.assertOwnedAuthor(detached.author);
		const publishState: "pending" | "published" = input.publishState ?? "published";
		if (publishState !== "pending" && publishState !== "published") {
			throw invalid("publishState must be pending or published");
		}
		const key = sequenceBlockScopeKey(detached);
		const active = this.#activeBlocks.get(key);
		const rawCommits = input.commits ?? active?.unsaved ?? [];
		if (rawCommits.length === 0) return Object.freeze([]);
		for (const wait of this.#writerWaits("sequence block flush failed")) await wait;
		let began = false;
		try {
			beginWriteTransaction(this.#database);
			began = true;
			verifyAuthority(this.#database);
			if (!isV7SequenceBlockStore(this.#database)) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "store has no active sequence block reservation");
			}
			const current = readNativeLineage(this.#database, detached, "writer");
			if (current === undefined) throw this.#latchCorruption("stored lineage is malformed");
			const sbLineage = readSequenceBlockLineage(this.#database, detached);
			if (sbLineage === null) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "scope has no active sequence block reservation");
			}
			const first = Math.min(Number(rawCommits[0]?.authorSequence), sbLineage.issuedThrough);
			if (first + rawCommits.length > current.next) {
				throw invalid("flushIssued batch exceeds reserved sequence block");
			}
			const validated: DurableIssueCommit[] = [];
			for (let i = 0; i < rawCommits.length; i += 1) {
				const seq = first + i;
				const commit = copyAndValidateDurableIssueCommit(rawCommits[i], detached, seq);
				if (seq < sbLineage.issuedThrough) {
					const saved = configuredStatement(
						this.#database,
						"SELECT canonical_preimage,digest,signature FROM issued_records WHERE object_id=? AND author=? AND author_sequence=?"
					).get(detached.objectId, detached.author, seq) as
						| Readonly<{ canonical_preimage: Uint8Array; digest: Uint8Array; signature: Uint8Array }>
						| undefined;
					if (
						saved === undefined ||
						!bytesEqual(saved.canonical_preimage, commit.envelope.canonicalPreimageBytes) ||
						!bytesEqual(saved.digest, commit.envelope.digest) ||
						!bytesEqual(saved.signature, commit.envelope.signature)
					)
						throw invalid("flushed row differs from the saved row");
					continue;
				}
				if (commit.envelope.canonicalPreimageBytes.byteLength > sbLineage.reservedMaxRowBytes) {
					throw invalid("flushed row exceeds reserved block maxRowBytes");
				}
				validated.push(commit);
			}
			for (const candidate of validated) {
				const issuedChanges = configuredStatement(
					this.#database,
					"INSERT INTO issued_records (object_id,author,author_sequence,canonical_preimage,digest,signature) VALUES(?,?,?,?,?,?)"
				).run(
					detached.objectId,
					detached.author,
					candidate.authorSequence,
					candidate.envelope.canonicalPreimageBytes,
					candidate.envelope.digest,
					candidate.envelope.signature
				).changes;
				if (issuedChanges !== 1) throw this.#latchCorruption("flush issued insert changed an impossible row count");
				const outboxChanges = configuredStatement(
					this.#database,
					"INSERT INTO issuance_outbox (object_id,author,author_sequence,digest,publish_state) VALUES(?,?,?,?,?)"
				).run(
					detached.objectId,
					detached.author,
					candidate.authorSequence,
					candidate.envelope.digest,
					publishState
				).changes;
				if (outboxChanges !== 1) throw this.#latchCorruption("flush outbox insert changed an impossible row count");
			}
			const newIssuedThrough = sbLineage.issuedThrough + validated.length;
			const remaining = current.next - newIssuedThrough;
			const newReservedBytes =
				remaining > 0 ? sequenceBlockCapacityChargeBytes(remaining, sbLineage.reservedMaxRowBytes, true) : 0;
			configuredStatement(
				this.#database,
				"UPDATE sequence_block_lineages SET issued_through=?,reserved_capacity_bytes=? WHERE object_id=? AND author=? AND issued_through=?"
			).run(newIssuedThrough, newReservedBytes, detached.objectId, detached.author, sbLineage.issuedThrough);
			bumpRetirement(this.#database, detached.objectId);
			dropConnectionSummary(this.#database);
			dropConnectionSummary(this.#idleIssueWriter?.database);
			this.#database.exec("COMMIT");
			began = false;
			if (active !== undefined) {
				if (input.commits === undefined) {
					active.unsaved.splice(0, validated.length);
				} else {
					while (active.unsaved.length > 0 && active.unsaved[0].authorSequence < newIssuedThrough) {
						active.unsaved.shift();
					}
				}
				if (newIssuedThrough >= active.to) {
					this.#activeBlocks.delete(key);
				}
			}
			return Object.freeze(validated.map((c) => cloneDurableIssueCommit(c)));
		} catch (error) {
			if (began) {
				dropConnectionSummary(this.#database);
				try {
					this.#database.exec("ROLLBACK");
				} catch {
					// Preserve primary failure.
				}
			}
			throw this.#mapOperationError(error, "sequence block flush failed");
		}
	}

	async issueGapAndReserve(input: DurableIssuanceGapAndReserveInput): Promise<DurableIssuanceGapAndReserveResult> {
		this.#assertAvailable();
		if (typeof input !== "object" || input === null || typeof input.buildAndSignGap !== "function") {
			throw invalid("issueGapAndReserve input is malformed");
		}
		assertDurableIssueScope(input.scope);
		const detached = copyDurableIssueScope(input.scope);
		this.session?.assertOwnedAuthor(detached.author);
		const requestedNextBlockSize =
			input.nextBlockSize === undefined ? SEQUENCE_BLOCK_DEFAULT_SIZE : input.nextBlockSize;
		if (
			typeof requestedNextBlockSize !== "number" ||
			!Number.isSafeInteger(requestedNextBlockSize) ||
			requestedNextBlockSize < 0 ||
			requestedNextBlockSize > SEQUENCE_BLOCK_MAX_SIZE
		) {
			throw invalid(`nextBlockSize must be a safe integer in [0, ${SEQUENCE_BLOCK_MAX_SIZE}]`);
		}
		const strictOnly = input.strictOnly === true;
		// Legacy databases without `strict_only` cannot persist strict reservation provenance;
		// close the abandoned gap cleanly without opening a new strict-only sequence block.
		const nextBlockSize = strictOnly && !hasSequenceBlockStrictOnlyColumn(this.#database) ? 0 : requestedNextBlockSize;
		const maxRowBytes = input.maxRowBytes === undefined ? SEQUENCE_BLOCK_DEFAULT_MAX_ROW_BYTES : input.maxRowBytes;
		if (
			typeof maxRowBytes !== "number" ||
			!Number.isSafeInteger(maxRowBytes) ||
			maxRowBytes < SEQUENCE_BLOCK_MIN_MAX_ROW_BYTES ||
			maxRowBytes > SEQUENCE_BLOCK_MAX_ROW_BYTES
		) {
			throw invalid(
				`maxRowBytes must be a safe integer in [${SEQUENCE_BLOCK_MIN_MAX_ROW_BYTES}, ${SEQUENCE_BLOCK_MAX_ROW_BYTES}]`
			);
		}
		if (!isV7SequenceBlockStore(this.#database)) {
			throw invalid("scope has no abandoned sequence block range to close");
		}
		const initialLineage = readNativeLineage(this.#database, detached);
		const initialSb = readSequenceBlockLineage(this.#database, detached);
		if (initialLineage === undefined) throw this.#latchCorruption("stored lineage is malformed");
		if (initialSb === null || initialSb.issuedThrough >= initialLineage.next) {
			throw invalid("scope has no abandoned sequence block range to close");
		}
		const from = initialSb.issuedThrough;
		const to = initialLineage.next;
		const gapSequence = to;
		const builtGap = await input.buildAndSignGap({ authorSequence: gapSequence, from, to });
		this.#assertAvailable();
		const gapCommit = copyAndValidateDurableIssueCommit(builtGap, detached, gapSequence);
		// Verify preimage carries exact `$drp.author-gap.v1 { action, from, to, version: 1 }`.
		let decodedPreimage: unknown;
		try {
			decodedPreimage = decodeCanonical(gapCommit.envelope.canonicalPreimageBytes);
		} catch {
			throw invalid("gap commit canonical preimage could not be decoded");
		}
		const op =
			typeof decodedPreimage === "object" && decodedPreimage !== null
				? Reflect.get(decodedPreimage, "operation")
				: undefined;
		const openedGap = openAuthorGapOperation({ authorSequence: gapSequence, operation: op });
		if (!openedGap.ok || openedGap.operation.from !== from || openedGap.operation.to !== to) {
			throw invalid("gap commit must carry exact $drp.author-gap.v1 covering [issuedThrough, next)");
		}

		for (const wait of this.#writerWaits("sequence block gap commit failed")) await wait;
		if (this.#pendingPublishedMarks.size > 0) {
			await this.flushPendingPublishedMarks();
		}
		let began = false;
		let releaseGapLock: (() => void) | undefined;
		try {
			if (this.#roomMode) {
				releaseGapLock = await acquireNodeRoomOwnerWriteLock(this.#filename, "issuance");
				this.#assertAvailable();
			}
			beginWriteTransaction(this.#database);
			began = true;
			verifyAuthority(this.#database);
			const current = readNativeLineage(this.#database, detached, "writer");
			const currentSb = readSequenceBlockLineage(this.#database, detached);
			if (current === undefined) throw this.#latchCorruption("stored lineage is malformed");
			if (currentSb === null || currentSb.issuedThrough !== from || current.next !== to) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "sequence block state changed while signing gap record");
			}
			if (current.exhausted || gapSequence + 1 + nextBlockSize > Number.MAX_SAFE_INTEGER) {
				throw failure("ISSUANCE_EXHAUSTED", "author sequence lineage cannot advance past gap");
			}
			const nextPrecharge = nextBlockSize > 0 ? sequenceBlockCapacityChargeBytes(nextBlockSize, maxRowBytes, true) : 0;
			const abandonedSlackBytes = (to - from) * (currentSb.reservedMaxRowBytes + SEQUENCE_BLOCK_ROW_OVERHEAD_BYTES);
			const abandonedSlackRows = (to - from) * 2;
			const usage = computeSequenceBlockObjectUsage(this.#database, detached.objectId, detached);
			if (
				usage.totalRows + 2 + abandonedSlackRows + (nextBlockSize > 0 ? nextBlockSize * 2 + 2 : 0) >
					ISSUANCE_RETIREMENT_LIMITS.maxRows ||
				usage.totalBytes + SEQUENCE_BLOCK_GAP_ROW_CHARGE_BYTES + abandonedSlackBytes + nextPrecharge >
					ISSUANCE_RETIREMENT_LIMITS.maxBytes
			) {
				throw createDurableIssuanceFailure(
					"ISSUANCE_RETRY_REQUIRED",
					"gap and next sequence block reservation exceeds issuance store limits",
					"resource-exhausted"
				);
			}
			const newIssuedThrough = gapSequence + 1;
			const newNext = newIssuedThrough + nextBlockSize;
			const lineageChanges = configuredStatement(
				this.#database,
				"UPDATE lineages SET next=? WHERE object_id=? AND author=? AND next=? AND exhausted=0"
			).run(newNext, detached.objectId, detached.author, to).changes;
			if (lineageChanges !== 1) throw this.#latchCorruption("gap lineage CAS changed an impossible row count");
			configuredStatement(
				this.#database,
				"INSERT INTO issued_records (object_id,author,author_sequence,canonical_preimage,digest,signature) VALUES(?,?,?,?,?,?)"
			).run(
				detached.objectId,
				detached.author,
				gapCommit.authorSequence,
				gapCommit.envelope.canonicalPreimageBytes,
				gapCommit.envelope.digest,
				gapCommit.envelope.signature
			);
			configuredStatement(
				this.#database,
				"INSERT INTO issuance_outbox (object_id,author,author_sequence,digest,publish_state) VALUES(?,?,?,?,?)"
			).run(detached.objectId, detached.author, gapCommit.authorSequence, gapCommit.envelope.digest, "pending");
			configuredStatement(
				this.#database,
				"INSERT INTO sequence_block_gaps (object_id,author,gap_from,gap_to,gap_sequence,max_row_bytes) VALUES(?,?,?,?,?,?)"
			).run(detached.objectId, detached.author, from, to, gapSequence, currentSb.reservedMaxRowBytes);
			if (hasSequenceBlockStrictOnlyColumn(this.#database)) {
				configuredStatement(
					this.#database,
					"UPDATE sequence_block_lineages SET issued_through=?,reserved_max_row_bytes=?,reserved_capacity_bytes=?,strict_only=? WHERE object_id=? AND author=? AND issued_through=?"
				).run(
					newIssuedThrough,
					maxRowBytes,
					nextPrecharge,
					nextBlockSize > 0 && strictOnly ? 1 : 0,
					detached.objectId,
					detached.author,
					from
				);
			} else {
				configuredStatement(
					this.#database,
					"UPDATE sequence_block_lineages SET issued_through=?,reserved_max_row_bytes=?,reserved_capacity_bytes=? WHERE object_id=? AND author=? AND issued_through=?"
				).run(newIssuedThrough, maxRowBytes, nextPrecharge, detached.objectId, detached.author, from);
			}
			bumpRetirement(this.#database, detached.objectId);
			dropConnectionSummary(this.#database);
			dropConnectionSummary(this.#idleIssueWriter?.database);
			this.#database.exec("COMMIT");
			began = false;
			const key = sequenceBlockScopeKey(detached);
			let reservedBlock: DurableIssuanceReservedBlock | null = null;
			if (nextBlockSize > 0) {
				this.#activeBlocks.set(key, {
					cursor: newIssuedThrough,
					from: newIssuedThrough,
					maxRowBytes,
					reservedBytes: nextPrecharge,
					scope: detached,
					to: newNext,
					unsaved: [],
				});
				reservedBlock = Object.freeze({
					from: newIssuedThrough,
					issuedThrough: newIssuedThrough,
					maxRowBytes,
					reservedBytes: nextPrecharge,
					scope: Object.freeze(copyDurableIssueScope(detached)),
					to: newNext,
				});
			} else {
				this.#activeBlocks.delete(key);
			}
			return Object.freeze({
				gapCommit: cloneDurableIssueCommit(gapCommit),
				gapRange: Object.freeze({ from, gapSequence, to }),
				reservedBlock,
			});
		} catch (error) {
			if (began) {
				dropConnectionSummary(this.#database);
				try {
					this.#database.exec("ROLLBACK");
				} catch {
					// Preserve primary failure.
				}
			}
			throw this.#mapOperationError(error, "sequence block gap and reserve failed");
		} finally {
			releaseGapLock?.();
		}
	}

	async adoptIssued(input: DurableIssuanceAdoptIssuedInput): Promise<DurableIssuanceAdoptIssuedResult> {
		this.#assertAvailable();
		if (typeof input !== "object" || input === null) throw invalid("adoptIssued input is malformed");
		assertDurableIssueScope(input.scope);
		if (!isValidDurableAuthorSequence(input.authorSequence)) {
			throw invalid("adoptIssued authorSequence must be a safe ordinal");
		}
		if (!(input.authorPublicKey instanceof Uint8Array) || input.authorPublicKey.byteLength !== 32) {
			throw invalid("adoptIssued authorPublicKey must be a 32-byte raw Ed25519 key");
		}
		if (typeof input.expectedAnchor !== "string" || !/^[0-9a-f]{64}$/u.test(input.expectedAnchor)) {
			throw invalid("adoptIssued expectedAnchor must be a 64-char hex digest");
		}
		const detached = copyDurableIssueScope(input.scope);
		const publicKeyCopy = new Uint8Array(input.authorPublicKey);
		const candidate = copyAndValidateDurableIssueCommit(
			{
				authorSequence: input.authorSequence,
				envelope: input.envelope,
				issuedRecord: { authorSequence: input.authorSequence, envelope: input.envelope, scope: detached },
				outboxEntry: { authorSequence: input.authorSequence, envelope: input.envelope, scope: detached },
			},
			detached,
			input.authorSequence
		);
		// G5: verify canonical preimage, lineage identity, exact digest, and Ed25519 signature BEFORE writing.
		const expectedDigest = digestReceivedVertexPreimage(candidate.envelope.canonicalPreimageBytes);
		if (!bytesEqual(expectedDigest, candidate.envelope.digest)) {
			throw invalid("adoptIssued digest does not match canonical preimage bytes");
		}
		const verified = verifyReceivedVertex({
			domain: "ts-drp/vertex/v3",
			expectedAnchor: input.expectedAnchor,
			receivedCanonicalPreimageBytes: candidate.envelope.canonicalPreimageBytes,
			resolveAuthorPublicKey: (id) => (id === detached.author ? { bytes: publicKeyCopy, format: "raw" } : undefined),
			signature: candidate.envelope.signature,
			suiteId: "ed25519-sha256-v3",
		});
		if (!verified.accepted) {
			throw invalid("adoptIssued signature or canonical vertex preimage failed verification");
		}

		for (const wait of this.#writerWaits("sequence block adopt failed")) await wait;
		let began = false;
		try {
			beginWriteTransaction(this.#database);
			began = true;
			verifyAuthority(this.#database);
			if (!isV7SequenceBlockStore(this.#database)) {
				throw invalid("adoptIssued sequence is not in an abandoned range");
			}
			const current = readNativeLineage(this.#database, detached, "writer");
			if (current === undefined) throw this.#latchCorruption("stored lineage is malformed");
			if (durableIssuanceAddressIsPruned(current.prunedThroughAuthorSequence, input.authorSequence)) {
				throw createDurableIssuanceRecordPrunedError(detached, input.authorSequence);
			}
			const gaps = readSequenceBlockGaps(this.#database, detached);
			const covering = findCoveringGapRange(gaps, input.authorSequence) as StoredSequenceBlockGap | undefined;
			const active = this.#activeBlocks.get(sequenceBlockScopeKey(detached));
			const sbLineage = covering === undefined ? readSequenceBlockLineage(this.#database, detached) : null;
			const inOwedRange =
				active === undefined &&
				sbLineage !== null &&
				sbLineage.issuedThrough < current.next &&
				input.authorSequence >= sbLineage.issuedThrough &&
				input.authorSequence < current.next;
			const allowedMaxRowBytes =
				covering !== undefined
					? covering.maxRowBytes
					: inOwedRange && sbLineage !== null
						? sbLineage.reservedMaxRowBytes
						: undefined;
			if (allowedMaxRowBytes === undefined) {
				throw invalid("adoptIssued sequence is outside any durable abandoned range");
			}
			if (candidate.envelope.canonicalPreimageBytes.byteLength > allowedMaxRowBytes) {
				throw invalid("adoptIssued row exceeds abandoned block maxRowBytes");
			}
			const existing = this.#queryTerminal(detached, input.authorSequence, this.#database);
			if (existing.issuedRecord !== null || existing.outboxRecord !== null) {
				if (
					existing.issuedRecord === null ||
					existing.outboxRecord === null ||
					!bytesEqual(existing.issuedRecord.envelope.digest, candidate.envelope.digest) ||
					!bytesEqual(existing.outboxRecord.digest, candidate.envelope.digest)
				) {
					throw this.#latchCorruption("existing row at abandoned sequence conflicts with adopted digest");
				}
				this.#database.exec("COMMIT");
				began = false;
				return Object.freeze({
					adopted: false,
					alreadyPresent: true,
					commit: cloneDurableIssueCommit(candidate),
				});
			}
			configuredStatement(
				this.#database,
				"INSERT INTO issued_records (object_id,author,author_sequence,canonical_preimage,digest,signature) VALUES(?,?,?,?,?,?)"
			).run(
				detached.objectId,
				detached.author,
				candidate.authorSequence,
				candidate.envelope.canonicalPreimageBytes,
				candidate.envelope.digest,
				candidate.envelope.signature
			);
			configuredStatement(
				this.#database,
				"INSERT INTO issuance_outbox (object_id,author,author_sequence,digest,publish_state) VALUES(?,?,?,?,?)"
			).run(detached.objectId, detached.author, candidate.authorSequence, candidate.envelope.digest, "published");
			bumpRetirement(this.#database, detached.objectId);
			dropConnectionSummary(this.#database);
			dropConnectionSummary(this.#idleIssueWriter?.database);
			this.#database.exec("COMMIT");
			began = false;
			return Object.freeze({
				adopted: true,
				alreadyPresent: false,
				commit: cloneDurableIssueCommit(candidate),
			});
		} catch (error) {
			if (began) {
				dropConnectionSummary(this.#database);
				try {
					this.#database.exec("ROLLBACK");
				} catch {
					// Preserve primary failure.
				}
			}
			throw this.#mapOperationError(error, "sequence block adopt failed");
		}
	}

	#commitCandidate(
		scope: DurableIssueScope,
		prior: NativeLineage,
		candidate: DurableIssueCommit,
		database = this.#database,
		alreadyBegan = false,
		writerIdentity?: Readonly<{ dev: number; ino: number }>
	): DurableIssueCommit {
		let began = alreadyBegan;
		let committing = false;
		let expectedPlan: SettlementPlan | undefined;
		let expectedPlanJsonBytes = 0;
		let releaseCommitLock: (() => void) | undefined;
		try {
			if (!alreadyBegan) {
				if (this.#roomMode) releaseCommitLock = acquireNodeRoomOwnerWriteLockSync(this.#filename, "issuance");
				beginWriteTransaction(database);
			}
			began = true;
			const revBefore = readParsedRevision(database);
			const current = readNativeLineage(database, scope, "writer");
			assertRetirementRow(
				database,
				scope,
				candidate.authorSequence,
				candidate.envelope.canonicalPreimageBytes,
				candidate.envelope.digest
			);
			if (current?.pendingUnsigned !== undefined) {
				const pending = current.pendingUnsigned;
				if (
					pending.incarnation !== readRetirementControl(database, scope.objectId)?.incarnation ||
					!canonicalValuesEqual(pending.planEffect ?? null, candidate.planEffect ?? null)
				)
					throw issuanceRetirementRefusal("issuance unsigned settlement or incarnation changed");
				if (
					pending.planEffect !== undefined &&
					(pending.exactCanonicalPlanBytes === undefined ||
						!issuanceRetirementBytesEqual(
							encodeCanonical(readSettlementPlanRow(database, scope)),
							pending.exactCanonicalPlanBytes
						))
				)
					throw issuanceRetirementRefusal("issuance unsigned settlement source changed");
			}
			if (current === undefined) throw this.#latchCorruption("stored lineage is malformed");
			if (!sameLineage(current, prior) || current.exhausted || candidate.authorSequence !== current.next) {
				database.exec("ROLLBACK");
				began = false;
				throw failure("ISSUANCE_RETRY_REQUIRED", "author sequence changed while signing");
			}
			let dmlChanges = 0;
			if (candidate.planEffect !== undefined) {
				const plan = readSettlementPlanRow(database, scope);
				if (plan === undefined) throw this.#latchCorruption("stored settlement plan is malformed");
				if (plan === null) throw failure("ISSUANCE_RETRY_REQUIRED", "settlement plan is absent");
				const updated = applySettlementPlanEffect(
					plan,
					candidate.planEffect,
					candidate.authorSequence,
					settlementReplacementLastLogicalTime(candidate)
				);
				expectedPlan = updated;
				const planJson = settlementPlanEntriesJson(updated);
				expectedPlanJsonBytes = Buffer.byteLength(planJson, "utf8");
				const planChanges = configuredStatement(
					database,
					"UPDATE settlement_plans SET revision=?,fence_sequence=?,entries_json=? WHERE object_id=? AND author=? AND revision=?"
				).run(updated.revision, updated.fenceSequence, planJson, scope.objectId, scope.author, plan.revision).changes;
				if (planChanges !== 1) throw this.#latchCorruption("settlement plan effect changed an impossible row count");
				dmlChanges += 1;
			}
			const exhausted = prior.next === Number.MAX_SAFE_INTEGER;
			const next = exhausted ? prior.next : prior.next + 1;
			let lineageChanges: number | bigint;
			if (!prior.present) {
				lineageChanges = configuredStatement(
					database,
					"INSERT INTO lineages (object_id,author,next,exhausted) VALUES(?,?,?,?)"
				).run(scope.objectId, scope.author, next, exhausted ? 1 : 0).changes;
			} else {
				lineageChanges = configuredStatement(
					database,
					"UPDATE lineages SET next=?,exhausted=?,pending_unsigned=NULL WHERE object_id=? AND author=? AND next=? AND exhausted=?"
				).run(next, exhausted ? 1 : 0, scope.objectId, scope.author, prior.next, prior.exhausted ? 1 : 0).changes;
			}
			if (lineageChanges !== 1) throw this.#latchCorruption("lineage CAS changed an impossible row count");
			dmlChanges += 1;
			let sbLineageUpdated = false;
			if (isV7SequenceBlockStore(database)) {
				const sbLineage = readSequenceBlockLineage(database, scope);
				if (sbLineage !== null) {
					if (sbLineage.issuedThrough < prior.next) {
						database.exec("ROLLBACK");
						began = false;
						throw failure(
							"ISSUANCE_RETRY_REQUIRED",
							"abandoned or open sequence block tail must be closed before single transactIssue"
						);
					}
					const sbChanges = configuredStatement(
						database,
						"UPDATE sequence_block_lineages SET issued_through=?,reserved_capacity_bytes=0 WHERE object_id=? AND author=?"
					).run(next, scope.objectId, scope.author).changes;
					dmlChanges += Number(sbChanges);
					sbLineageUpdated = true;
				}
			}
			const issuedChanges = configuredStatement(
				database,
				"INSERT INTO issued_records (object_id,author,author_sequence,canonical_preimage,digest,signature) VALUES(?,?,?,?,?,?)"
			).run(
				scope.objectId,
				scope.author,
				candidate.authorSequence,
				candidate.envelope.canonicalPreimageBytes,
				candidate.envelope.digest,
				candidate.envelope.signature
			).changes;
			if (issuedChanges !== 1) throw this.#latchCorruption("issued insert changed an impossible row count");
			dmlChanges += 1;
			const outboxChanges = configuredStatement(
				database,
				"INSERT INTO issuance_outbox (object_id,author,author_sequence,digest,publish_state) VALUES(?,?,?,?,?)"
			).run(scope.objectId, scope.author, candidate.authorSequence, candidate.envelope.digest, "pending").changes;
			if (outboxChanges !== 1) throw this.#latchCorruption("outbox insert changed an impossible row count");
			dmlChanges += 1;
			if (expectedPlan !== undefined) {
				const retired = readRetirementControl(database, scope.objectId);
				if (retired)
					assertIssuanceRetirementPlanAllowed(retired, expectedPlan, retirementRowsFull(database, scope.objectId));
			}
			dmlChanges += bumpRetirement(database, scope.objectId);
			const nextLineage: NativeLineage = {
				exhausted,
				next,
				present: true,
				prunedThroughAuthorSequence: current.prunedThroughAuthorSequence,
			};
			const idleWriter = this.#idleIssueWriter;
			const peer =
				database !== this.#database
					? { database: this.#database, sameFile: this.#sameMainIdentity(writerIdentity) }
					: idleWriter === undefined
						? undefined
						: { database: idleWriter.database, sameFile: this.#sameMainIdentity(idleWriter) };
			const commitSummary = this.#prepareSummaryCommit(
				database,
				revBefore,
				dmlChanges,
				(state) => ({
					objects: updateSummaryObjects(state.objects, scope.objectId, (summary) =>
						summaryApplyCommit(
							summary,
							scope,
							nextLineage,
							[candidate],
							expectedPlan,
							expectedPlanJsonBytes,
							sbLineageUpdated
						)
					),
					outbox: outboxIndexInsertCommits(state.outbox, scope, [candidate]),
				}),
				peer
			);
			committing = true;
			database.exec("COMMIT");
			began = false;
			committing = false;
			commitSummary();
		} catch (error) {
			if (began || committing) {
				dropConnectionSummary(database);
				try {
					database.exec("ROLLBACK");
				} catch {
					// Preserve the mutation failure.
				}
			}
			if (committing) return this.#classifyAfterTerminalSuppression(scope, prior, candidate, expectedPlan, database);
			if (error === this.#poison) throw error;
			if (this.#hasCode(error, "ISSUANCE_RETRY_REQUIRED")) throw error;
			if (this.#isConstraint(error)) throw this.#latchCorruption("issuance child-key collision");
			throw mapSubstrate(error, "issuance write failed");
		} finally {
			releaseCommitLock?.();
		}
		return this.#classifyAfterTerminalSuppression(scope, prior, candidate, expectedPlan, database);
	}

	#classifyAfterTerminalSuppression(
		scope: DurableIssueScope,
		prior: NativeLineage,
		candidate: DurableIssueCommit,
		expectedPlan?: SettlementPlan,
		database = this.#database
	): DurableIssueCommit {
		const priorLineage = { exhausted: prior.exhausted, next: prior.next };
		let observation: TerminalReadback;
		try {
			observation = this.#readTerminal(scope, candidate.authorSequence, candidate, expectedPlan, database);
		} catch (error) {
			if (error === this.#poison) throw error;
			const committed = classifyDurableIssuanceTerminalSuppression({
				candidate,
				observation: { unreadable: true },
				priorLineage,
				scope,
			});
			return committed;
		}
		try {
			const committed = classifyDurableIssuanceTerminalSuppression({
				candidate,
				observation,
				priorLineage,
				scope,
			});
			return committed;
		} catch (error) {
			if (this.#hasCode(error, "ISSUANCE_RECOVERY_CORRUPT")) {
				throw this.#latchCorruption("terminal issuance readback is corrupt");
			}
			throw error;
		}
	}

	#assertPlanEffectReadback(
		plan: SettlementPlan | null,
		observation: TerminalReadback,
		candidate: DurableIssueCommit,
		expectedPlan?: SettlementPlan
	): void {
		const effect = candidate.planEffect;
		if (effect === undefined) return;
		const linked = settlementPlanHasExactEffectLink(plan, effect, candidate.authorSequence);
		if ((observation.issuedRecord !== null) !== linked) {
			throw this.#latchCorruption("issued row and settlement plan link are inconsistent");
		}
		if (
			linked &&
			(plan === null ||
				expectedPlan === undefined ||
				JSON.stringify(cloneSettlementPlan(plan)) !== JSON.stringify(cloneSettlementPlan(expectedPlan)))
		) {
			throw this.#latchCorruption("settlement plan differs from the committed revision and exact effect");
		}
	}

	#readTerminal(
		scope: DurableIssueScope,
		authorSequence: number,
		candidate?: DurableIssueCommit,
		expectedPlan?: SettlementPlan,
		database = this.#database
	): TerminalReadback {
		database.exec("BEGIN");
		try {
			const observation = this.#queryTerminal(scope, authorSequence, database);
			if (candidate?.planEffect !== undefined) {
				const plan = readSettlementPlanRow(database, scope);
				if (plan === undefined) throw this.#latchCorruption("stored settlement plan is malformed");
				this.#assertPlanEffectReadback(plan, observation, candidate, expectedPlan);
			}
			database.exec("COMMIT");
			return observation;
		} catch (error) {
			try {
				database.exec("ROLLBACK");
			} catch {
				// Preserve the snapshot failure.
			}
			throw error;
		}
	}

	#queryTerminal(scope: DurableIssueScope, authorSequence: number, database = this.#database): TerminalReadback {
		const lineage = readNativeLineage(database, scope, "writer");
		const issuedRaw = configuredStatement(
			database,
			"SELECT object_id,author,author_sequence,canonical_preimage,digest,signature FROM issued_records WHERE object_id=? AND author=? AND author_sequence=?"
		).get(scope.objectId, scope.author, authorSequence);
		const outboxRaw = configuredStatement(
			database,
			"SELECT object_id,author,author_sequence,digest,publish_state FROM issuance_outbox WHERE object_id=? AND author=? AND author_sequence=?"
		).get(scope.objectId, scope.author, authorSequence);
		const issued = issuedRaw === undefined ? null : copyIssuedRow(issuedRaw);
		const outbox = outboxRaw === undefined ? null : copyOutboxRow(outboxRaw);
		if (lineage === undefined || issued === undefined || outbox === undefined) {
			throw this.#latchCorruption("terminal readback contains a malformed row");
		}
		return {
			issuedRecord:
				issued === null
					? null
					: {
							authorSequence: issued.authorSequence,
							envelope: {
								canonicalPreimageBytes: issued.canonicalPreimageBytes,
								digest: issued.digest,
								signature: issued.signature,
							},
							scope: { author: issued.author, objectId: issued.objectId },
						},
			lineage: { exhausted: lineage.exhausted, next: lineage.next },
			outboxRecord:
				outbox === null
					? null
					: {
							authorSequence: outbox.authorSequence,
							digest: outbox.digest,
							publishState: outbox.publishState,
							scope: { author: outbox.author, objectId: outbox.objectId },
						},
			prunedThroughAuthorSequence: lineage.prunedThroughAuthorSequence,
		};
	}

	#capturePublicationInput(input: DurableOutboxPublicationTransitionInput): DurableOutboxPublicationTransitionInput {
		try {
			if (!isClosedDurableIssuanceRecord(input, ["authorSequence", "digest", "scope"])) {
				throw invalid("publication input must be an exact own-data record");
			}
			assertDurableIssueScope(input.scope);
			const scope = copyDurableIssueScope(input.scope);
			if (!isValidDurableAuthorSequence(input.authorSequence)) {
				throw invalid("publication input contains an invalid ordinal");
			}
			const digest = copyDurableIssuanceBytes(input.digest);
			if (digest === undefined) throw invalid("publication input contains an invalid digest");
			return { authorSequence: input.authorSequence, digest, scope };
		} catch (error) {
			if (error instanceof DurableIssuanceInvalidArgumentError) throw error;
			throw invalid("publication input could not be inspected as a closed record");
		}
	}

	#publicationStatus(
		observation: TerminalReadback,
		input: DurableOutboxPublicationTransitionInput
	): "corrupt" | "foreign-digest" | "never-issued" | "pending" | "pruned" | "published" {
		const { issuedRecord, lineage, outboxRecord, prunedThroughAuthorSequence } = observation;
		const consumed = durableIssuanceLineageConsumed(lineage, input.authorSequence);
		if (issuedRecord === null && outboxRecord === null && !consumed) return "never-issued";
		if (
			issuedRecord === null &&
			outboxRecord === null &&
			consumed &&
			durableIssuanceAddressIsPruned(prunedThroughAuthorSequence, input.authorSequence)
		) {
			return "pruned";
		}
		if (issuedRecord === null || outboxRecord === null || !consumed) return "corrupt";
		if (durableIssuanceAddressIsPruned(prunedThroughAuthorSequence, input.authorSequence)) return "corrupt";
		if (
			issuedRecord.authorSequence !== input.authorSequence ||
			outboxRecord.authorSequence !== input.authorSequence ||
			!this.#sameScope(issuedRecord.scope, input.scope) ||
			!this.#sameScope(outboxRecord.scope, input.scope) ||
			!bytesEqual(issuedRecord.envelope.digest, outboxRecord.digest) ||
			!durablePreimageMatchesScopeAndSequence(
				issuedRecord.envelope.canonicalPreimageBytes,
				input.scope,
				input.authorSequence
			)
		) {
			return "corrupt";
		}
		if (!bytesEqual(issuedRecord.envelope.digest, input.digest)) return "foreign-digest";
		return outboxRecord.publishState;
	}

	#classifyPublicationReadback(input: DurableOutboxPublicationTransitionInput, commit: "ambiguous" | "success"): void {
		this.#assertAvailable();
		let observation: TerminalReadback;
		try {
			observation = this.#readTerminal(input.scope, input.authorSequence);
		} catch (error) {
			if (error === this.#poison || error instanceof DurableIssuanceContractError) throw error;
			throw new DurableIssuanceUnknownOutcomeError(input.scope);
		}
		this.#assertAvailable();
		const status = this.#publicationStatus(observation, input);
		if (status === "published") return;
		if (status === "pruned") throw createDurableIssuanceRecordPrunedError(input.scope, input.authorSequence);
		if (status === "pending" && commit === "ambiguous") {
			throw createDurableIssuanceFailure(
				"ISSUANCE_SUBSTRATE_FAILURE",
				"publication commit did not become durable",
				"transient"
			);
		}
		throw this.#latchCorruption("publication terminal readback is incomplete or malformed");
	}

	#assertAvailable(): void {
		this.session?.assertCurrent();
		if (this.#poison !== undefined) throw this.#poison;
		if (this.#closed) throw failure("ISSUANCE_STORE_CLOSED", "durable issuance store is closed");
	}

	#latchCorruption(message: string): DurableIssuanceContractError {
		this.#censusEnrollment = undefined;
		this.#censusCarried = undefined;
		this.#lastCensusBytes = undefined;
		dropConnectionSummary(this.#database);
		dropConnectionSummary(this.#idleIssueWriter?.database);
		this.#poison ??= Object.freeze(failure("ISSUANCE_RECOVERY_CORRUPT", message));
		return this.#poison;
	}

	/**
	 * A write must not busy-wait on this file's in-process writer reservations (see
	 * native-writer-gate.ts): it would sleep the thread their release needs and always
	 * fail after busy_timeout. The caller loops `for (const wait of ...) await wait;` and
	 * begins its write before any further await. Uncontended, the loop is empty and the
	 * write proceeds synchronously. Contended, it waits within the same busy budget in
	 * total, then throws the transient busy failure the synchronous wait would have
	 * produced, without freezing the event loop. A store closed or poisoned meanwhile
	 * refuses at the next wake.
	 *
	 * In a room database this waits for the room file only: its callers already hold the issuance
	 * lock (`wrapWrite`), or wait for it next. See #ownerWriterWaits for the others.
	 * @param message - The write's substrate failure message.
	 * @param files - The files the write takes.
	 * @yields A wait to await before the next one.
	 */
	*#writerWaits(
		message: string,
		files: string | readonly string[] = this.#filename
	): Generator<Promise<void>, void, undefined> {
		const expired = (): Error => createDurableIssuanceFailure("ISSUANCE_SUBSTRATE_FAILURE", message, "transient");
		for (const wait of nativeWriterWaits(files, BUSY_TIMEOUT, expired)) {
			yield wait;
			this.#assertAvailable();
		}
	}

	/**
	 * #writerWaits for a write that takes the issuance lock itself, synchronously, in one frame with
	 * its BEGIN (#acquireWriterLock): in a room database it waits for that lock's in-process holder too
	 * (a read reservation or a sign admission holds it across awaits, and not the room file; another
	 * issue holds both). A caller that already holds the lock would wait for itself.
	 * @param message - The write's substrate failure message.
	 * @returns The waits.
	 */
	#ownerWriterWaits(message: string): Generator<Promise<void>, void, undefined> {
		return this.#writerWaits(message, this.#writeFiles);
	}

	#mapOperationError(error: unknown, message: string): Error {
		if (error === this.#poison && this.#poison !== undefined) return this.#poison;
		if (error instanceof DurableIssuanceInvalidArgumentError) return error;
		if (error instanceof DurableIssuanceRecordPrunedError) return error;
		if (error instanceof DurableIssuanceContractError) return error;
		return mapSubstrate(error, message);
	}

	#isConstraint(error: unknown): boolean {
		return errorNumber(error) === 19 || /\bconstraint\b/iu.test(errorText(error));
	}

	#hasCode(error: unknown, code: string): boolean {
		return typeof error === "object" && error !== null && Reflect.get(error, "code") === code;
	}

	#parsePageInput(input: DurableOutboxPageInput): {
		afterKey: readonly [string, string, number] | null;
		limit: number;
		scope?: DurableIssueScope;
	} {
		if (!this.#closedPageInput(input)) throw invalid("page input must be a closed record");
		if (input.scope !== undefined) assertDurableIssueScope(input.scope);
		const limit = input.limit === undefined ? DEFAULT_DURABLE_ISSUANCE_PAGE_LIMIT : input.limit;
		if (!Number.isInteger(limit) || limit < 1 || limit > MAXIMUM_DURABLE_ISSUANCE_PAGE_LIMIT) {
			throw invalid("page limit is outside the closed range");
		}
		const afterKey = input.afterKey ?? null;
		if (
			afterKey !== null &&
			(!Array.isArray(afterKey) ||
				afterKey.length !== 3 ||
				!isValidDurableScopeField(afterKey[0]) ||
				!isValidDurableScopeField(afterKey[1]) ||
				!isValidDurableAuthorSequence(afterKey[2]))
		) {
			throw invalid("afterKey must be a valid compound key");
		}
		return {
			afterKey: afterKey as readonly [string, string, number] | null,
			limit,
			...(input.scope === undefined ? {} : { scope: copyDurableIssueScope(input.scope) }),
		};
	}

	#closedPageInput(value: unknown): value is DurableOutboxPageInput {
		if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) return false;
		const allowed = ["afterKey", "limit", "scope"];
		return Reflect.ownKeys(value).every((key) => {
			if (typeof key !== "string" || !allowed.includes(key)) return false;
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			return descriptor !== undefined && "value" in descriptor && descriptor.enumerable;
		});
	}

	#issuedKey(issued: NativeIssuedRow): readonly [string, string, number] {
		return [issued.objectId, issued.author, issued.authorSequence];
	}

	#sameScope(left: DurableIssueScope, right: DurableIssueScope): boolean {
		return left.author === right.author && left.objectId === right.objectId;
	}
}

const maintenanceByStore = new WeakMap<
	DurableIssuanceStore,
	Readonly<{
		readonly readBoundedRecoveryCensus: DurableIssuanceRecoveryCensusReader;
		inspectPruningState(scope: DurableIssueScope): Promise<DurableIssuancePruningState>;
		pruneAuthenticatedSettledPrefix(input: unknown): Promise<DurableIssuancePruningReceipt>;
		prunePublishedPrefix(input: unknown): Promise<DurableIssuancePruningReceipt>;
	}>
>();

/**
 * Creates one exact Node SQLite issuance capability.
 * @param options - Untrusted exact Node factory options.
 * @returns A frozen plain eight-method facade.
 */
export function createNodeDurableIssuanceStoreImplementation(
	options: unknown,
	session?: LocalSessionLifetime,
	roomMode = false
): DurableIssuanceStore & NodeNativeReadPort {
	const { primaryFilename, initialization } = capturePrimaryFilename(options);
	session?.assertCurrent();
	const physicalFilename = roomMode ? resolve(primaryFilename) : `${primaryFilename}${DATABASE_SUFFIX}`;
	let database: DatabaseSync;
	try {
		database = roomMode
			? openNodeRoomOwnerDatabase(physicalFilename, "issuance", registerRetirementConnection)
			: new DatabaseSync(sqliteFilename(physicalFilename, initialization), {
					allowExtension: false,
					enableDoubleQuotedStringLiterals: false,
					enableForeignKeyConstraints: false,
					readOnly: false,
				});
	} catch (error) {
		throw mapSubstrate(error, "issuance SQLite authority could not be opened", "permanent");
	}
	try {
		if (!roomMode) {
			// Before the first statement that reads the file: another process may be opening it for the first time.
			database.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT}`);
			enforceNativeLocalSessionFile(database, physicalFilename, session, initialization !== "reopen");
			registerRetirementConnection(database);
			admit(database, initialization);
		}
		const implementation = new NodeIssuanceImplementation(database, physicalFilename, session);
		let registeredParticipant: NodeRoomIssuanceCoordinatorParticipant | undefined;
		const wrapWrite = <Args extends readonly unknown[], Result>(
			fn: (...args: Args) => Promise<Result>
		): ((...args: Args) => Promise<Result>) =>
			!roomMode
				? fn
				: async (...args: Args): Promise<Result> => {
						if (implementation.hasPendingPublishedMarks()) {
							await implementation.flushPendingPublishedMarks();
						}
						if (hasOtherNodeRoomPendingPublishedMarks(physicalFilename, registeredParticipant)) {
							await flushOtherNodeRoomPublishedMarks(physicalFilename, registeredParticipant);
						}
						const release = await acquireNodeRoomOwnerWriteLock(physicalFilename, "issuance");
						try {
							return await fn(...args);
						} finally {
							release();
						}
					};
		let closePromise: Promise<void> | undefined;
		const store = Object.freeze({
			acquireNativeReadReservation: (input: Readonly<{ objectId: string }>) =>
				implementation.acquireNativeReadReservation(input),
			close: (): Promise<void> => (closePromise ??= implementation.close().then(() => session?.closedOwner(store))),
			compareAndMarkOutboxPublished: wrapWrite((input: DurableOutboxPublicationTransitionInput) =>
				implementation.compareAndMarkOutboxPublished(input)
			),
			readIssued: (scope: DurableIssueScope, authorSequence: number) =>
				implementation.readIssued(scope, authorSequence),
			readLineage: (scope: DurableIssueScope) => implementation.readLineage(scope),
			readOutboxPage: (input?: DurableOutboxPageInput) => implementation.readOutboxPage(input),
			readSettlementPlan: (scope: DurableIssueScope) => implementation.readSettlementPlan(scope),
			transactIssue: (scope: DurableIssueScope, buildAndSign: DurableBuildAndSign) =>
				implementation.transactIssue(scope, buildAndSign),
			transactIssueBatch: (input: DurableIssueBatchInput, buildAndSign: DurableBuildAndSignBatch) =>
				implementation.transactIssueBatch(input, buildAndSign),
			transactWriteSettlementPlan: wrapWrite((input: unknown) => implementation.transactWriteSettlementPlan(input)),
		});
		const readBoundedRecoveryCensus: DurableIssuanceRecoveryCensusReader = (input) =>
			implementation.readBoundedRecoveryCensus(input);
		Object.defineProperty(readBoundedRecoveryCensus, "captureCurrentProbe", {
			value: function (
				this: DurableIssuanceRecoveryCensusReader,
				input: DurableIssuanceRecoveryCensusInput,
				observation: DurableIssuanceRecoveryCensus
			) {
				return this === readBoundedRecoveryCensus
					? implementation.captureRecoveryCensusCurrentProbe(input, observation)
					: undefined;
			},
		});
		Object.freeze(readBoundedRecoveryCensus);
		const maintenance = Object.freeze({
			readBoundedRecoveryCensus,
			readOrdinarySignMaterialByteLength: issuanceUnsignedOwnMaterialByteLength,
			withNativeSignAdmission: (input: unknown, sign: () => Promise<Uint8Array>) =>
				implementation.withNativeSignAdmission(input, sign),
			acquireRetirementControl: wrapWrite((input: { readonly objectId: string }) =>
				implementation.acquireRetirementControl(input)
			),
			readRetirementPlanBefore: (input: { readonly objectId: string }) =>
				implementation.readRetirementPlanBefore(input),
			fastForwardRestoredLineage: wrapWrite((input: unknown) => implementation.fastForwardRestoredLineage(input)),
			inspectPruningState: (scope: DurableIssueScope) => implementation.inspectPruningState(scope),
			pruneAuthenticatedSettledPrefix: wrapWrite((input: unknown) =>
				implementation.pruneAuthenticatedSettledPrefix(input)
			),
			prunePublishedPrefix: wrapWrite((input: unknown) => implementation.prunePublishedPrefix(input)),
		});
		maintenanceByStore.set(store, maintenance);
		if (!bindDurableIssuancePruningMaintenance(store, maintenance)) {
			throw new TypeError("node issuance maintenance was already bound");
		}
		const sequenceBlocks: DurableIssuanceSequenceBlockCapability = Object.freeze({
			adoptIssued: wrapWrite((input: DurableIssuanceAdoptIssuedInput) => implementation.adoptIssued(input)),
			abandonReservedBlock: (scope: DurableIssueScope): void => implementation.abandonReservedBlock(scope),
			flushIssued: wrapWrite((input: DurableIssuanceFlushIssuedInput) => implementation.flushIssued(input)),
			inspectSequenceBlockState: (scope: DurableIssueScope) => implementation.inspectSequenceBlockState(scope),
			issueGapAndReserve: (input: DurableIssuanceGapAndReserveInput) => implementation.issueGapAndReserve(input),
			reserveBlock: wrapWrite((input: DurableIssuanceReserveBlockInput) => implementation.reserveBlock(input)),
			signFromBlock: (input: DurableIssuanceSignFromBlockInput) => implementation.signFromBlock(input),
		});
		if (!bindDurableIssuanceSequenceBlocks(store, sequenceBlocks)) {
			throw new TypeError("node issuance sequence blocks were already bound");
		}
		if (roomMode) {
			const entry = Object.freeze({ roomFilename: physicalFilename });
			roomIssuanceStores.set(store, entry);
			roomIssuanceStores.set(maintenance, entry);
			const participant: NodeRoomIssuanceCoordinatorParticipant = Object.freeze({
				roomFilename: physicalFilename,
				originalTransactIssue: store.transactIssue,
				originalCompareAndMarkOutboxPublished: store.compareAndMarkOutboxPublished,
				isClosed: () => implementation.isClosed(),
				configureTriggers: (db: DatabaseSync) => registerRetirementConnection(db),
				prepareInTx: (db: DatabaseSync, input: NodeRoomSingleCommitIssuanceInput) =>
					implementation.prepareCoordinatorInTx(db, input),
				applyInTx: (db: DatabaseSync, prepared: unknown) =>
					implementation.applyCoordinatorInTx(
						db,
						prepared as ReturnType<NodeIssuanceImplementation["prepareCoordinatorInTx"]>
					),
				afterCommit: (prepared: unknown) =>
					implementation.afterCoordinatorCommit(
						prepared as ReturnType<NodeIssuanceImplementation["prepareCoordinatorInTx"]>
					),
				afterRollback: (
					db: DatabaseSync | undefined,
					scope: Readonly<{ readonly objectId: string; readonly author: string }>,
					prepared: unknown
				) =>
					implementation.afterCoordinatorRollback(
						db,
						scope,
						prepared as ReturnType<NodeIssuanceImplementation["prepareCoordinatorInTx"]> | undefined
					),
				bufferOutboxPublishedMark: (input: unknown) =>
					implementation.bufferOutboxPublishedMark(input as DurableOutboxPublicationTransitionInput),
				flushPendingPublishedMarks: () => implementation.flushPendingPublishedMarks(),
				flushPendingPublishedMarksSync: () => implementation.flushPendingPublishedMarksSync(),
				hasPendingPublishedMarks: () => implementation.hasPendingPublishedMarks(),
				pauseIdlePublishedFlush: () => implementation.pauseIdlePublishedFlush(),
				checkSettlementReplacementReserve: (
					input: Parameters<NodeIssuanceImplementation["checkSettlementReplacementReserve"]>[0]
				) => implementation.checkSettlementReplacementReserve(input),
			});
			registeredParticipant = participant;
			implementation.bindCoordinatorParticipant(store, participant);
			registerNodeRoomIssuanceParticipant(store, participant);
		}
		return store;
	} catch (error) {
		try {
			database.exec("ROLLBACK");
		} catch {
			// Admission may not have an active transaction.
		}
		try {
			database.close();
		} catch {
			// Preserve the admission failure.
		}
		if (error instanceof DurableIssuanceContractError) throw error;
		throw mapSubstrate(error, "issuance SQLite admission failed", "permanent");
	}
}

/**
 * Resolves the private pruning implementation for one exact Node facade.
 * @param store - Candidate ordinary issuance facade.
 * @returns Its private maintenance capability, when identity matches.
 */
export function nodeIssuancePruningMaintenanceForStore(store: DurableIssuanceStore):
	| Readonly<{
			readonly readBoundedRecoveryCensus: DurableIssuanceRecoveryCensusReader;
			inspectPruningState(scope: DurableIssueScope): Promise<DurableIssuancePruningState>;
			pruneAuthenticatedSettledPrefix(input: unknown): Promise<DurableIssuancePruningReceipt>;
			prunePublishedPrefix(input: unknown): Promise<DurableIssuancePruningReceipt>;
	  }>
	| undefined {
	return maintenanceByStore.get(store);
}

// ============================================================================
// Single-DB Node Room Issuance + Slice 14a/14b Session & Retention Section
// ============================================================================

const roomIssuanceStores = new WeakMap<object, Readonly<{ roomFilename: string }>>();

export function createNodeRoomDurableIssuanceStore(
	options: Readonly<{ filename: string }>
): DurableIssuanceStore & NodeNativeReadPort {
	flushNodeRoomPublishedMarksSync(options.filename);
	return createNodeDurableIssuanceStoreImplementation(
		{ primaryFilename: options.filename, initialization: "reopen" },
		undefined,
		true
	);
}

function issuanceControlBirth(objectId: string): DurableIssuanceRetirementControl {
	return {
		kind: "v3-issuance-retirement-control-1",
		objectId,
		incarnation: issuanceRetirementHex(globalThis.crypto.getRandomValues(new Uint8Array(32))),
		revision: 0,
		sequence: 0,
		active: null,
		completed: null,
	};
}

export async function acquireNodeRoomIssuanceRetirement(
	session: NodeRoomRetirementSession,
	input: Readonly<{ objectId: string }>
): Promise<DurableIssuanceRetirementControlRead> {
	const objectId = captureIssuanceRetirementObject(input);
	return session.runWrite((database) => {
		let control = readRetirementControl(database, objectId);
		const rows = retirementRowsFull(database, objectId, ISSUANCE_RETIREMENT_LIMITS);
		const image = issuanceRetirementImage(rows, objectId);
		if (control === null) {
			control = issuanceControlBirth(objectId);
			configuredStatement(database, "INSERT INTO retirement_controls(object_id,record) VALUES(?,?)").run(
				objectId,
				encodeIssuanceRetirementControl(control)
			);
		}
		const expected = encodeIssuanceRetirementControl(control);
		return createIssuanceRetirementControlRead(control, image, (next) =>
			session.runWrite((writer) => {
				const live = readRetirementControl(writer, objectId);
				const liveRows = retirementRowsFull(writer, objectId, ISSUANCE_RETIREMENT_LIMITS);
				if (
					live === null ||
					!issuanceRetirementBytesEqual(encodeIssuanceRetirementControl(live), expected) ||
					issuanceRetirementImage(liveRows, objectId).imageDigest !== image.imageDigest
				)
					throw issuanceRetirementRefusal("issuance retirement image stale");
				const targetRows = issuanceRetirementTransitionRows(live, next, liveRows);
				const planBefore = issuanceRetirementTransitionPlanBefore(live, next, liveRows);
				session.authorizer.allowIssuance = true;
				try {
					if (planBefore === null)
						configuredStatement(writer, "DELETE FROM retirement_plan_before WHERE object_id=?").run(objectId);
					else if (planBefore !== undefined)
						configuredStatement(
							writer,
							"INSERT INTO retirement_plan_before(object_id,record) VALUES(?,?) ON CONFLICT(object_id) DO UPDATE SET record=excluded.record"
						).run(objectId, planBefore);
					for (let index = 0; index < liveRows.plans.length; index++) {
						const before = liveRows.plans[index];
						const after = targetRows.plans[index];
						if (after === before) continue;
						const written = configuredStatement(
							writer,
							"UPDATE settlement_plans SET revision=?,fence_sequence=?,entries_json=? WHERE object_id=? AND author=? AND revision=?"
						).run(
							after.revision,
							after.fenceSequence,
							settlementPlanEntriesJson(after),
							after.scope.objectId,
							after.scope.author,
							before.revision
						);
						if (Number(written.changes) !== 1) throw issuanceRetirementRefusal("issuance retirement plan CAS stale");
					}
					configuredStatement(writer, "UPDATE retirement_controls SET record=? WHERE object_id=?").run(
						encodeIssuanceRetirementControl(next),
						objectId
					);
				} finally {
					session.authorizer.allowIssuance = false;
				}
				return next;
			})
		);
	});
}

export async function acquireNodeRoomIssuanceStoreRetirement(
	store: unknown,
	roomFilename: string,
	session: NodeRoomRetirementSession,
	input: Readonly<{ objectId: string }>
): Promise<DurableIssuanceRetirementControlRead> {
	const entry = typeof store === "object" && store !== null ? roomIssuanceStores.get(store) : undefined;
	if (entry === undefined || entry.roomFilename !== resolve(roomFilename))
		throw new TypeError("RETENTION_FOREIGN_OWNER");
	return acquireNodeRoomIssuanceRetirement(session, input);
}

export function nodeRoomIssuanceRetentionSection(roomFilename: string, store?: unknown): NodeRoomRetentionSection {
	if (store !== undefined) {
		const entry = typeof store === "object" && store !== null ? roomIssuanceStores.get(store) : undefined;
		if (entry === undefined || entry.roomFilename !== resolve(roomFilename))
			throw new TypeError("RETENTION_FOREIGN_OWNER");
	}
	return Object.freeze<NodeRoomRetentionSection>({
		owner: "issuance" as const,
		prepare: async ({ session, selection, book }) => {
			await Promise.resolve();
			const database = session.database;
			const objectId = selection.objectId;
			const through = selection.throughEpoch;
			const chosen = selection.issuance;

			const rawControlRow = configuredStatement(
				database,
				"SELECT record FROM retirement_controls WHERE object_id=?"
			).get(objectId) as Record<string, unknown> | undefined;
			const birth = rawControlRow === undefined;
			if (!birth) {
				chargeRetentionRow(book, "issuance", "retirementControls", objectId, {
					objectId,
					record:
						rawControlRow.record instanceof Uint8Array ? new Uint8Array(rawControlRow.record) : rawControlRow.record,
				});
			}

			let control: DurableIssuanceRetirementControl | null;
			let rows: IssuanceRetirementRows;
			let image: ReturnType<typeof issuanceRetirementImage>;
			try {
				control = birth ? issuanceControlBirth(objectId) : readRetirementControl(database, objectId);
				rows = retirementRowsFull(database, objectId, ISSUANCE_RETIREMENT_LIMITS);
				image = issuanceRetirementImage(rows, objectId);
			} catch (cause) {
				const message = cause instanceof Error ? cause.message : "";
				if (message.includes("exceeds bound") || message.includes("budget"))
					throw new RoomRetentionRefusal("RETENTION_CAPACITY", "issuance:census");
				throw new RoomRetentionRefusal("RETENTION_CORRUPT", "issuance:census");
			}
			if (control === null) return retentionStale("issuance:control-absent");
			if (control.active !== null) retentionStale("issuance:active");

			for (const row of [...rows.lineages, ...rows.issued, ...rows.outbox, ...rows.plans]) {
				book.charge(
					"issuance",
					canonicalWidth(row, {
						maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes,
						maxDepth: 16,
						maxItems: ISSUANCE_RETIREMENT_LIMITS.maxRows * 32,
					})
				);
			}

			const protectedRecords = chosen.protectedRecords.map((record) => ({ ...record }));
			const floorEpoch = chosen.floorEpoch;
			const preparation = (
				labels: Readonly<{ decisionDigest: string; sourceProofDigest: string }>
			): DurableIssuanceRetirementPreparation =>
				issuanceRetirementPreparationWithPlanRewrite(
					control,
					captureIssuanceRetirementPreparation({
						decisionDigest: labels.decisionDigest,
						sourceProofDigest: labels.sourceProofDigest,
						throughEpoch: through,
						...(floorEpoch === undefined ? {} : { floorEpoch }),
						protectedRecords,
					}),
					rows
				);

			const current = control;
			const probe = preparation({ decisionDigest: "0".repeat(64), sourceProofDigest: "0".repeat(64) });
			try {
				if (
					current.completed !== null &&
					(probe.throughEpoch < current.completed.throughEpoch ||
						issuanceRetirementFloor(probe) < issuanceRetirementFloor(current.completed))
				)
					return retentionStale("issuance:advance");
				assertIssuanceRetirementPreparationRows(current, probe, rows);
			} catch (cause) {
				if (cause instanceof RoomRetentionRefusal) throw cause;
				return retentionStale(`issuance:rows:${cause instanceof Error ? cause.message : ""}`);
			}

			const targetRows = issuanceRetirementCommitRows(current, probe, rows);
			book.charge("issuance", canonicalWidth(probe));

			const planValue = (
				plan: SettlementPlan
			): { objectId: string; author: string; revision: number; fenceSequence: number | null; entriesJson: string } => ({
				objectId: plan.scope.objectId,
				author: plan.scope.author,
				revision: plan.revision,
				fenceSequence: plan.fenceSequence,
				entriesJson: settlementPlanEntriesJson(plan),
			});
			const rewrites = Object.freeze(
				rows.plans.flatMap((before, index) => {
					const after = targetRows.plans[index];
					if (after === before) return [];
					const key = [objectId, after.scope.author];
					const value = planValue(after);
					chargeRetentionRow(book, "issuance", "settlementPlans", key, value);
					return [
						Object.freeze({
							store: "settlementPlans",
							key,
							before: retentionValueDigest("settlementPlans", key, planValue(before)),
							after: retentionValueDigest("settlementPlans", key, value),
							value: Object.freeze({ beforeRevision: before.revision, after }),
						}),
					];
				})
			);

			const { revision: _revision, ...state } = current;
			let planBefore: Uint8Array | null | undefined;
			const section: NodeRoomRetentionSectionDraft = Object.freeze({
				owner: "issuance" as const,
				base: birth ? RETENTION_ABSENT_BASE : retentionValueDigest("retirementControls", objectId, state),
				control: roomRetentionControlDigest(birth ? null : encodeIssuanceRetirementControl(current)),
				through,
				deletes: Object.freeze([]),
				rewrites,
				compose: async (labels: RoomRetentionLabels) => {
					let committed: DurableIssuanceRetirementControl;
					try {
						const prepared = await createIssuanceRetirementControlRead(current, image, (next) =>
							Promise.resolve(next)
						).prepareFence(preparation(labels));
						committed = await createIssuanceRetirementControlRead(prepared, image, (next) =>
							Promise.resolve(next)
						).commitPrepared();
						planBefore = issuanceRetirementTransitionPlanBefore(prepared, committed, rows);
					} catch {
						return retentionStale("issuance:transition");
					}
					const value = { objectId, record: encodeIssuanceRetirementControl(committed) };
					chargeRetentionRow(book, "issuance", "retirementControls", objectId, value);
					return Object.freeze({
						value,
						digest: retentionValueDigest("retirementControls", objectId, value),
						control: roomRetentionControlDigest(value.record),
					});
				},
				write: async (target: NodeRoomRetentionTarget, writeBook: RoomRetentionProofBook) => {
					await Promise.resolve();
					session.authorizer.allowIssuance = true;
					try {
						for (const row of rewrites) {
							writeBook.write({ kind: "rewrite", owner: "issuance", store: "settlementPlans" });
							const { beforeRevision, after } = row.value as Readonly<{
								beforeRevision: number;
								after: SettlementPlan;
							}>;
							const written = configuredStatement(
								database,
								"UPDATE settlement_plans SET revision=?,fence_sequence=?,entries_json=? WHERE object_id=? AND author=? AND revision=?"
							).run(
								after.revision,
								after.fenceSequence,
								settlementPlanEntriesJson(after),
								after.scope.objectId,
								after.scope.author,
								beforeRevision
							);
							if (Number(written.changes) !== 1) return retentionStale("issuance:plan-cas");
						}
						writeBook.write({ kind: "control", owner: "issuance" });
						if (planBefore === null)
							configuredStatement(database, "DELETE FROM retirement_plan_before WHERE object_id=?").run(objectId);
						else if (planBefore !== undefined)
							configuredStatement(
								database,
								"INSERT INTO retirement_plan_before(object_id,record) VALUES(?,?) ON CONFLICT(object_id) DO UPDATE SET record=excluded.record"
							).run(objectId, planBefore);
						const controlRow = target.value as Readonly<{ objectId: string; record: Uint8Array }>;
						if (birth) {
							configuredStatement(database, "INSERT INTO retirement_controls(object_id,record) VALUES(?,?)").run(
								objectId,
								controlRow.record
							);
						} else {
							configuredStatement(database, "UPDATE retirement_controls SET record=? WHERE object_id=?").run(
								controlRow.record,
								objectId
							);
						}
					} finally {
						session.authorizer.allowIssuance = false;
					}
				},
			});
			return section;
		},
	});
}
