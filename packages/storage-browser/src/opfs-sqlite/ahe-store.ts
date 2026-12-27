import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { canonicalValuesEqual } from "@ts-drp/canonical/exact";
import {
	type ActiveGenerationSnapshot,
	AHE_BOUNDED_READ_LIMITS,
	AHE_RETIREMENT_CONTROL_LIMITS,
	type AheBoundedReadAcquisition,
	type AheBoundedReadInput,
	type AheBoundedRecoveryRoleRead,
	type AheBoundedRecoveryRoleReadInput,
	type AheDurableStore,
	type AheRetirementAdmissionImage,
	type AheRetirementControl,
	type AheRetirementControlRead,
	aheRetirementGenerationBindingMatches,
	aheRetirementGenerationIdentity,
	aheRetirementNativeCommands,
	type AheRetirementNativeMutation,
	type BlobDigest,
	captureAheRetirementControl,
	captureAheRetirementGenerationSource,
	createAheRetirementControlRead,
	decodeAheRetirementControl,
	decodeGenerationRecordV1,
	decodeHeadRecordV1,
	digestBlob,
	encodeAheRetirementControl,
	encodeGenerationRecordV1,
	type ExpectedHead,
	type GenerationId,
	type GenerationPage,
	type GenerationPageCursor,
	type GenerationRecord,
	parseGenerationId,
	parseStorageObjectId,
	type PresentHead,
	type StorageObjectId,
	type StoreCapabilities,
	type StoreResult,
} from "@ts-drp/storage";
import {
	AHE_LOCAL_CONTROL_CENSUS_LIMITS,
	boundedActiveReadSteps,
	boundedHeadSteps,
	BoundedReadBudgetError,
	type BoundedReadRequest,
	boundedRecoveryRoleReadSteps,
	boundedRetirementAdmissionSteps,
	classifyPersistedState,
	createBoundedReadAcquisition,
	createBoundedRecoveryRoleRead,
	evaluateStorageAdapterCommand,
	isBoundedReadCorruption,
	PersistedStorageError,
	prepareBoundedRead,
	prepareBoundedRecoveryRoleRead,
	type PreparedStorageAdapterCommand,
	prepareStorageAdapterCommand,
	type RetirementAdmission,
	type RetirementAdmissionRequest,
	storageAdapterClosureVerifier,
	type StorageAdapterCommand,
	type StorageAdapterEvaluation,
	type StorageAdapterFact,
	type StorageAdapterWrite,
} from "@ts-drp/storage/adapter";
import {
	AheReclamationError,
	type AheReclamationPromotion,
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
	type RoomRetentionSelection,
} from "@ts-drp/storage/room-head";

import { bytesToHex, OpfsSqliteError, randomHex, type SqliteSyncDb, syncPromise } from "./engine.js";
import {
	acquireOpfsRoomSession,
	OPFS_ROOM_TABLES,
	type OpfsRetirementTransaction,
	type OpfsRoomDatabaseSession,
} from "./room-database.js";
import type { BrowserAheDurableStore } from "../internal/idb-adapter.js";
import {
	chargeRetentionRow,
	RETENTION_ABSENT_BASE,
	retentionStale,
	retentionValueDigest,
	type RoomRetentionDraftDelete,
	type RoomRetentionDraftRewrite,
	type RoomRetentionSectionDraft,
	type RoomRetentionTarget,
} from "../internal/room-retention.js";

type BrowserAheStagedGenerationBatchInput = Readonly<{
	readonly objectId: StorageObjectId;
	readonly generationId: GenerationId;
	readonly baseExpectedHead?: ExpectedHead;
	readonly closure?: readonly Readonly<{ readonly digest: BlobDigest; readonly byteLength: number }>[];
	readonly blobs: readonly Readonly<{ readonly digest: BlobDigest; readonly bytes: Uint8Array }>[];
	readonly promotedDigests: readonly BlobDigest[];
}>;

type BrowserAheStagedGenerationBatchResult =
	| Readonly<{
			readonly ok: true;
			readonly value: Readonly<{
				readonly generation: GenerationRecord;
				readonly stepResults: readonly StoreResult<unknown>[];
			}>;
	  }>
	| Readonly<{
			readonly ok: false;
			readonly reason: Extract<StoreResult<unknown>, { readonly ok: false }>["reason"];
			readonly failedStepKind?: "beginGeneration" | "putCachedBlob" | "promoteReference" | "completeGeneration";
			readonly failedStepIndex?: number;
			readonly cause?: unknown;
	  }>;

const AHE_STAGED_GENERATION_BATCH_SYMBOL = Symbol.for("ts-drp.storage-browser.aheCommitStagedGenerationBatch");
const STRICT_CAPABILITIES: Readonly<StoreCapabilities> = Object.freeze({
	durability: "strict",
	signingEligibility: "backend-capability-required",
});
const RETENTION_SMALL_LIMITS = Object.freeze({ maxBytes: 16_384, maxDepth: 16, maxItems: 256 });
const RETENTION_IMAGE_LIMITS = Object.freeze({
	maxBytes: AHE_LOCAL_CONTROL_CENSUS_LIMITS.maxSqliteLogicalBytes,
	maxDepth: 16,
	maxItems: 65_536,
});
const RETENTION_IMAGE_DOMAIN = "ts-drp-storage/retirement-image/v1";
const RETENTION_INCARNATION_DOMAIN = "ts-drp/closed-snapshot-incarnation/v1";

const aheSessions = new WeakMap<
	object,
	Readonly<{
		session: OpfsRoomDatabaseSession;
		isClosed(): boolean;
		acquireRetirementInTx(
			objectId: StorageObjectId,
			tx: OpfsRetirementTransaction
		): Promise<StoreResult<AheRetirementControlRead>>;
	}>
>();

export function resolveOpfsRoomAheSession(store: unknown, databaseName: string): OpfsRoomDatabaseSession | undefined {
	if (store === null || typeof store !== "object") return undefined;
	const entry = aheSessions.get(store);
	if (entry === undefined || entry.isClosed() || entry.session.databaseName !== databaseName) return undefined;
	return entry.session;
}

export async function acquireOpfsRoomAheRetirement(
	store: unknown,
	databaseName: string,
	objectId: StorageObjectId,
	tx: OpfsRetirementTransaction
): Promise<StoreResult<AheRetirementControlRead>> {
	if (store === null || typeof store !== "object") throw new TypeError("RETENTION_FOREIGN_OWNER");
	const entry = aheSessions.get(store);
	if (entry === undefined || entry.session.databaseName !== databaseName) {
		throw new TypeError("RETENTION_FOREIGN_OWNER");
	}
	if (entry.isClosed()) return { ok: false, reason: "STORE_CLOSED" };
	return entry.acquireRetirementInTx(objectId, tx);
}

function dbBytes(value: unknown): Uint8Array {
	if (!(value instanceof Uint8Array)) throw new PersistedStorageError("NON_CANONICAL_RECORD");
	return new Uint8Array(value);
}

function headFingerprint(head: ExpectedHead): string {
	return head.kind === "none" ? "none" : `${head.generationId}:${head.closureDigest}`;
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
	return left.byteLength === right.byteLength && left.every((b, i) => b === right[i]);
}

function commandWithKind(kind: StorageAdapterCommand["kind"], raw: unknown): unknown {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { kind };
	return { ...(raw as Record<string, unknown>), kind };
}

function isMutation(kind: StorageAdapterCommand["kind"]): boolean {
	return kind !== "readHead" && kind !== "readGenerationPage" && kind !== "getBlob";
}

function cloneAheReadValue<T>(value: T): T {
	if (value === null || typeof value !== "object") return value;
	if (value instanceof Uint8Array) return new Uint8Array(value) as unknown as T;
	if (Array.isArray(value)) {
		return Object.freeze(value.map((item) => cloneAheReadValue(item))) as unknown as T;
	}
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		out[k] = cloneAheReadValue(v);
	}
	return Object.freeze(out) as unknown as T;
}

// ============================================================================
// Bounded Read & Retirement Control SQL Helpers
// ============================================================================

export function loadOpfsBoundedReadRequest(db: SqliteSyncDb, request: RetirementAdmissionRequest): unknown {
	const t = OPFS_ROOM_TABLES.ahe;
	if (request.kind === "blob-preflight" || request.kind === "blob-census-preflight") {
		let total = 0;
		for (const ref of request.references) {
			const row = db
				.prepare(`SELECT typeof(bytes) AS value_type, length(bytes) AS value_bytes FROM ${t.blobs} WHERE digest = ?`)
				.get(ref.digest);
			if (row?.value_type === "blob" && typeof row.value_bytes === "number") {
				if (row.value_bytes > AHE_BOUNDED_READ_LIMITS.maxBlobBytes) return false;
				total += row.value_bytes;
				if (request.kind === "blob-census-preflight" && total > AHE_BOUNDED_READ_LIMITS.maxUnionBytes) {
					return false;
				}
			}
		}
		return true;
	}
	if (request.kind === "keys") {
		const rows = db
			.prepare(
				`SELECT CASE WHEN typeof(generation_id)='text' AND length(CAST(generation_id AS BLOB))=64 THEN generation_id ELSE NULL END AS gated_key FROM ${t.generations} WHERE object_id = ? ORDER BY generation_id LIMIT ?`
			)
			.all(request.objectId, AHE_BOUNDED_READ_LIMITS.maxObjectGenerations + 1);
		return rows.map((row) => row.gated_key);
	}
	if (request.kind === "promotions") {
		const rows = db
			.prepare(
				`SELECT CASE WHEN typeof(generation_id)='text' AND length(CAST(generation_id AS BLOB))=64 THEN generation_id ELSE NULL END AS generationId, CASE WHEN typeof(digest)='text' AND length(CAST(digest AS BLOB))=64 THEN digest ELSE NULL END AS digest FROM ${t.promotions} WHERE object_id = ? ORDER BY generation_id, digest LIMIT ?`
			)
			.all(request.objectId, AHE_LOCAL_CONTROL_CENSUS_LIMITS.maxPromotions + 1);
		return rows.map((row) => ({ generationId: row.generationId, digest: row.digest }));
	}
	if (request.kind === "promotion") {
		return (
			db
				.prepare(`SELECT 1 FROM ${t.promotions} WHERE object_id = ? AND generation_id = ? AND digest = ?`)
				.get(request.objectId, request.generationId, request.digest) !== undefined
		);
	}
	const isBlob = request.kind === "blob";
	const isHead = request.kind === "head";
	const limit = isBlob
		? AHE_BOUNDED_READ_LIMITS.maxBlobBytes
		: isHead
			? AHE_BOUNDED_READ_LIMITS.maxHeadBytes
			: AHE_BOUNDED_READ_LIMITS.maxGenerationBytes;
	const row = isBlob
		? db
				.prepare(
					`SELECT typeof(bytes) AS value_type, length(bytes) AS value_bytes, CASE WHEN typeof(bytes)='blob' AND length(bytes)<=? THEN bytes ELSE NULL END AS bytes FROM ${t.blobs} WHERE digest = ?`
				)
				.get(limit, request.digest)
		: isHead
			? db
					.prepare(
						`SELECT typeof(head_record) AS value_type, length(head_record) AS value_bytes, CASE WHEN typeof(head_record)='blob' AND length(head_record)<=? THEN head_record ELSE NULL END AS head_record FROM ${t.objects} WHERE object_id = ?`
					)
					.get(limit, request.objectId)
			: db
					.prepare(
						`SELECT typeof(record) AS value_type, length(record) AS value_bytes, CASE WHEN typeof(generation_id)='text' AND length(CAST(generation_id AS BLOB))=64 THEN generation_id ELSE NULL END AS gated_key, CASE WHEN typeof(record)='blob' AND length(record)<=? THEN record ELSE NULL END AS record FROM ${t.generations} WHERE object_id = ? AND generation_id = ?`
					)
					.get(limit, request.objectId, request.generationId);
	if (row === undefined || (isHead && row.value_type === "null")) return null;
	if (isHead && row.value_type !== "blob") throw new PersistedStorageError("NON_CANONICAL_RECORD");
	if (row.value_type === "blob" && typeof row.value_bytes === "number" && row.value_bytes > limit) {
		throw new BoundedReadBudgetError();
	}
	if (isBlob) return row.value_type === "blob" ? row.bytes : undefined;
	return isHead
		? { objectId: request.objectId, record: row.head_record }
		: { objectId: request.objectId, generationId: row.gated_key, record: row.record };
}

export function readOpfsAheRetirementControlRecord(
	db: SqliteSyncDb,
	objectId: StorageObjectId
): Readonly<{ control: AheRetirementControl; bytes: Uint8Array }> | null {
	const t = OPFS_ROOM_TABLES.ahe;
	const row = db
		.prepare(
			`SELECT CASE WHEN typeof(record)='blob' AND length(record)<=? THEN record ELSE NULL END AS record FROM ${t.retirementControls} WHERE object_id = ?`
		)
		.get(AHE_RETIREMENT_CONTROL_LIMITS.maxBytes, objectId);
	if (row === undefined) return null;
	if (!(row.record instanceof Uint8Array)) throw new PersistedStorageError("NON_CANONICAL_RECORD");
	const bytes = new Uint8Array(row.record);
	const decoded = decodeAheRetirementControl(bytes);
	if (!decoded.ok || decoded.value.objectId !== objectId) {
		throw new PersistedStorageError("NON_CANONICAL_RECORD");
	}
	return Object.freeze({ control: decoded.value, bytes });
}

export function admitOpfsAheRetirementControl(
	db: SqliteSyncDb,
	objectId: StorageObjectId,
	bytes: Uint8Array | null
): StoreResult<RetirementAdmission> {
	const steps = boundedRetirementAdmissionSteps(objectId, bytes?.byteLength ?? null, false);
	try {
		let step = steps.next();
		while (!step.done) step = steps.next(loadOpfsBoundedReadRequest(db, step.value));
		return step.value;
	} catch (cause) {
		if (cause instanceof BoundedReadBudgetError) return { ok: false, reason: "READ_BUDGET_EXCEEDED" };
		throw cause;
	}
}

export function advanceOpfsAheRetirementControl(
	db: SqliteSyncDb,
	control: AheRetirementControl | null
): StoreResult<void> {
	if (control === null) return { ok: true, value: undefined };
	if (control.revision === Number.MAX_SAFE_INTEGER) return { ok: false, reason: "REVISION_EXHAUSTED" };
	const bytes = encodeAheRetirementControl({ ...control, revision: control.revision + 1 });
	const admitted = admitOpfsAheRetirementControl(db, control.objectId, bytes);
	if (!admitted.ok) return admitted;
	const res = db
		.prepare(`UPDATE ${OPFS_ROOM_TABLES.ahe.retirementControls} SET record = ? WHERE object_id = ?`)
		.run(bytes, control.objectId);
	if (res.changes !== 1) throw new PersistedStorageError("NON_CANONICAL_RECORD");
	return { ok: true, value: undefined };
}

function applyAheWrite(db: SqliteSyncDb, write: StorageAdapterWrite): void {
	const t = OPFS_ROOM_TABLES.ahe;
	switch (write.kind) {
		case "insert-blob": {
			db.prepare(`INSERT OR IGNORE INTO ${t.blobs} (digest, bytes) VALUES (?, ?)`).run(write.digest, write.bytes);
			return;
		}
		case "insert-promotion": {
			db.prepare(`INSERT OR IGNORE INTO ${t.promotions} (object_id, generation_id, digest) VALUES (?, ?, ?)`).run(
				write.objectId,
				write.generationId,
				write.digest
			);
			return;
		}
		case "replace-generation": {
			db.prepare(`INSERT OR IGNORE INTO ${t.objects} (object_id, head_record) VALUES (?, NULL)`).run(write.objectId);
			db.prepare(
				`INSERT INTO ${t.generations} (object_id, generation_id, record) VALUES (?, ?, ?) ON CONFLICT(object_id, generation_id) DO UPDATE SET record = excluded.record`
			).run(write.objectId, write.generationId, write.record);
			return;
		}
		case "replace-head": {
			db.prepare(
				`INSERT INTO ${t.objects} (object_id, head_record) VALUES (?, ?) ON CONFLICT(object_id) DO UPDATE SET head_record = excluded.head_record`
			).run(write.objectId, write.record);
			return;
		}
	}
}

type StagedGenerationFacts = {
	head?: Extract<StorageAdapterFact, { kind: "head" }>;
	generation?: Extract<StorageAdapterFact, { kind: "generation" }>;
};

function loadAheFacts(
	db: SqliteSyncDb,
	prepared: PreparedStorageAdapterCommand,
	staged?: StagedGenerationFacts
): readonly StorageAdapterFact[] {
	const t = OPFS_ROOM_TABLES.ahe;
	const facts: StorageAdapterFact[] = [];
	const loadedBlobs = new Set<BlobDigest>();
	const loadedPromotions = new Set<string>();

	const loadGeneration = (objectId: StorageObjectId, generationId: GenerationId): void => {
		if (staged?.generation?.objectId === objectId && staged.generation.generationId === generationId) {
			facts.push(staged.generation);
			return;
		}
		const row = db
			.prepare(`SELECT record FROM ${t.generations} WHERE object_id = ? AND generation_id = ?`)
			.get(objectId, generationId);
		if (row === undefined) {
			facts.push({ kind: "generation", objectId, generationId, generationRecord: null });
			return;
		}
		const classified = classifyPersistedState({
			kind: "generation",
			objectId,
			row: { objectId, generationId, record: row.record },
		});
		if (!classified.ok) throw new PersistedStorageError(classified.reason);
		if (classified.value.kind !== "generation") throw new PersistedStorageError("NON_CANONICAL_RECORD");
		const fact = { kind: "generation" as const, objectId, generationId, generationRecord: classified.value.record };
		if (staged !== undefined) staged.generation = fact;
		facts.push(fact);
	};

	for (const req of prepared.requirements) {
		switch (req.kind) {
			case "head": {
				if (staged?.head?.objectId === req.objectId) {
					facts.push(staged.head);
					break;
				}
				const row = db.prepare(`SELECT head_record FROM ${t.objects} WHERE object_id = ?`).get(req.objectId);
				const classified = classifyPersistedState({
					kind: "head",
					objectId: req.objectId,
					row:
						row === undefined || row.head_record === null ? null : { objectId: req.objectId, record: row.head_record },
				});
				if (!classified.ok) throw new PersistedStorageError(classified.reason);
				if (classified.value.kind !== "head") throw new PersistedStorageError("NON_CANONICAL_RECORD");
				const fact = { kind: "head" as const, objectId: req.objectId, headRecord: classified.value.record };
				if (staged !== undefined) staged.head = fact;
				facts.push(fact);
				break;
			}
			case "generation-page": {
				const rows =
					req.afterGenerationId === null
						? db
								.prepare(
									`SELECT generation_id, record FROM ${t.generations} WHERE object_id = ? ORDER BY generation_id LIMIT ?`
								)
								.all(req.objectId, req.limitPlusOne)
						: db
								.prepare(
									`SELECT generation_id, record FROM ${t.generations} WHERE object_id = ? AND generation_id > ? ORDER BY generation_id LIMIT ?`
								)
								.all(req.objectId, req.afterGenerationId, req.limitPlusOne);
				const generationRecords: Uint8Array[] = [];
				for (const row of rows) {
					const classified = classifyPersistedState({
						kind: "generation",
						objectId: req.objectId,
						row: { objectId: req.objectId, generationId: row.generation_id, record: row.record },
					});
					if (!classified.ok) throw new PersistedStorageError(classified.reason);
					if (classified.value.kind !== "generation") throw new PersistedStorageError("NON_CANONICAL_RECORD");
					generationRecords.push(classified.value.record);
				}
				facts.push({
					kind: "generation-page",
					objectId: req.objectId,
					afterGenerationId: req.afterGenerationId,
					generationRecords,
				});
				break;
			}
			case "generation":
				loadGeneration(req.objectId, req.generationId);
				break;
			case "blob": {
				if (!loadedBlobs.has(req.digest)) {
					const row = db.prepare(`SELECT bytes FROM ${t.blobs} WHERE digest = ?`).get(req.digest);
					facts.push({
						kind: "blob",
						digest: req.digest,
						bytes: row === undefined ? null : dbBytes(row.bytes),
					});
					loadedBlobs.add(req.digest);
				}
				break;
			}
			case "promotion": {
				const key = `${req.objectId}\0${req.generationId}\0${req.digest}`;
				if (!loadedPromotions.has(key)) {
					const row = db
						.prepare(`SELECT 1 FROM ${t.promotions} WHERE object_id = ? AND generation_id = ? AND digest = ?`)
						.get(req.objectId, req.generationId, req.digest);
					if (row !== undefined) {
						facts.push({
							kind: "promotion",
							objectId: req.objectId,
							generationId: req.generationId,
							digest: req.digest,
						});
					}
					loadedPromotions.add(key);
				}
				break;
			}
		}
	}

	if (prepared.command.kind === "swapHead") {
		const headFact = facts.find((fact): fact is Extract<StorageAdapterFact, { kind: "head" }> => fact.kind === "head");
		const decoded =
			headFact?.headRecord === null || headFact === undefined ? undefined : decodeHeadRecordV1(headFact.headRecord);
		if (
			decoded?.ok === true &&
			decoded.value.kind === "present" &&
			decoded.value.generationId !== prepared.command.generationId
		) {
			loadGeneration(prepared.command.objectId, decoded.value.generationId);
		}
	}
	return facts;
}

function verifyAheClosure(
	db: SqliteSyncDb,
	objectId: StorageObjectId,
	generation: GenerationRecord,
	mode: "adopted" | "candidate"
): StoreResult<unknown> {
	const t = OPFS_ROOM_TABLES.ahe;
	const session = storageAdapterClosureVerifier.start(generation, mode);
	// One indexed lookup per reference. An absent promotion returns no row, while
	// a dangling promotion returns a row with NULL bytes (distinct verifier failures).
	for (
		let req = storageAdapterClosureVerifier.next(session);
		req !== null;
		req = storageAdapterClosureVerifier.next(session)
	) {
		if (req.kind !== "promotion") {
			throw new OpfsSqliteError(
				"UNEXPECTED_CLOSURE_VERIFIER_REQUEST",
				`Unexpected closure verification request kind: ${req.kind}`
			);
		}
		const row = db
			.prepare(
				`SELECT b.bytes FROM ${t.promotions} p LEFT JOIN ${t.blobs} b ON b.digest = p.digest
				 WHERE p.object_id = ? AND p.generation_id = ? AND p.digest = ?`
			)
			.get(objectId, generation.generationId, req.reference.digest);
		storageAdapterClosureVerifier.acceptPromotion(session, row !== undefined);
		if (row !== undefined) storageAdapterClosureVerifier.acceptBlob(session, row.bytes);
	}
	return storageAdapterClosureVerifier.finish(session);
}

function readHeadInTx(db: SqliteSyncDb, objectId: StorageObjectId): StoreResult<ExpectedHead> {
	const row = db.prepare(`SELECT head_record FROM ${OPFS_ROOM_TABLES.ahe.objects} WHERE object_id = ?`).get(objectId);
	const classified = classifyPersistedState({
		kind: "head",
		objectId,
		row: row === undefined ? null : { objectId, record: row.head_record },
	});
	return classified.ok && classified.value.kind === "head"
		? { ok: true, value: classified.value.head }
		: (classified as StoreResult<ExpectedHead>);
}

function recoverAheInTx(db: SqliteSyncDb, objectId: StorageObjectId): StoreResult<ActiveGenerationSnapshot> {
	const t = OPFS_ROOM_TABLES.ahe;
	const headResult = readHeadInTx(db, objectId);
	if (!headResult.ok) return headResult;
	let after: string | null = null;
	let adopted: GenerationRecord | null = null;
	let adoptedCount = 0;
	let failure: "NON_CANONICAL_RECORD" | "UNSUPPORTED_STORAGE_SCHEMA" | undefined;
	for (;;) {
		const rows =
			after === null
				? db
						.prepare(
							`SELECT generation_id, record FROM ${t.generations} WHERE object_id = ? ORDER BY generation_id LIMIT ?`
						)
						.all(objectId, 129)
				: db
						.prepare(
							`SELECT generation_id, record FROM ${t.generations} WHERE object_id = ? AND generation_id > ? ORDER BY generation_id LIMIT ?`
						)
						.all(objectId, after, 129);
		for (const row of rows) {
			const classified = classifyPersistedState({
				kind: "generation",
				objectId,
				row: { objectId, generationId: row.generation_id, record: row.record },
			});
			if (!classified.ok) {
				failure =
					failure === "UNSUPPORTED_STORAGE_SCHEMA" || classified.reason === "UNSUPPORTED_STORAGE_SCHEMA"
						? "UNSUPPORTED_STORAGE_SCHEMA"
						: "NON_CANONICAL_RECORD";
			} else if (classified.value.kind === "generation" && classified.value.generation.state === "Adopted") {
				adoptedCount++;
				adopted ??= classified.value.generation;
			}
		}
		if (rows.length < 129) break;
		const cursor = rows.at(-1)?.generation_id;
		if (typeof cursor !== "string") return { ok: false, reason: "NON_CANONICAL_RECORD" };
		const parsedCursor = parseGenerationId(cursor);
		if (!parsedCursor.ok) return { ok: false, reason: "NON_CANONICAL_RECORD" };
		after = parsedCursor.value;
	}
	if (failure !== undefined) return { ok: false, reason: failure };
	const head = headResult.value;
	if (head.kind === "none") {
		return adoptedCount === 0
			? {
					ok: true,
					value: Object.freeze({
						kind: "empty" as const,
						head: Object.freeze({ ...head }),
						adoptedGeneration: null,
						recomputedClosureDigest: null,
						references: Object.freeze([] as const),
					}),
				}
			: { ok: false, reason: "NON_CANONICAL_RECORD" };
	}
	if (
		adoptedCount !== 1 ||
		adopted === null ||
		adopted.generationId !== head.generationId ||
		adopted.closureDigest !== head.closureDigest
	) {
		return { ok: false, reason: "NON_CANONICAL_RECORD" };
	}
	const verified = verifyAheClosure(db, objectId, adopted, "adopted");
	if (!verified.ok) return verified;
	return {
		ok: true,
		value: Object.freeze({
			kind: "active" as const,
			head: Object.freeze({ ...head }),
			adoptedGeneration: Object.freeze({
				...adopted,
				baseExpectedHead: Object.freeze({ ...adopted.baseExpectedHead }),
				closure: Object.freeze(adopted.closure.map((r) => Object.freeze({ ...r }))),
			}),
			recomputedClosureDigest: adopted.closureDigest,
			references: Object.freeze(adopted.closure.map((r) => Object.freeze({ ...r }))),
		}),
	};
}

// ============================================================================
// AHE Reclamation (for per-owner maintenance & room retention)
// ============================================================================

function loadAheReclamationSnapshot(db: SqliteSyncDb, objectId: string, bounded = false): AheReclamationSnapshot {
	const t = OPFS_ROOM_TABLES.ahe;
	const parsedObjectId = parseStorageObjectId(objectId);
	if (!parsedObjectId.ok) throw createAheReclamationError("AHE_RECLAMATION_INVALID_ARGUMENT", "object ID invalid");
	const objectRow = db.prepare(`SELECT head_record FROM ${t.objects} WHERE object_id = ?`).get(objectId);
	let head: ExpectedHead = { kind: "none", objectId: parsedObjectId.value };
	if (objectRow !== undefined && objectRow.head_record !== null) {
		const decoded = decodeHeadRecordV1(dbBytes(objectRow.head_record));
		if (!decoded.ok || decoded.value.objectId !== objectId) {
			throw createAheReclamationError("AHE_RECLAMATION_CORRUPT", "head row malformed");
		}
		head = decoded.value;
	}
	const generations: GenerationRecord[] = [];
	for (const row of db
		.prepare(`SELECT object_id, generation_id, record FROM ${t.generations} ORDER BY object_id, generation_id`)
		.all()) {
		const decoded = decodeGenerationRecordV1(dbBytes(row.record));
		if (!decoded.ok || decoded.value.objectId !== row.object_id || decoded.value.generationId !== row.generation_id) {
			throw createAheReclamationError("AHE_RECLAMATION_CORRUPT", "generation row malformed");
		}
		if (
			bounded &&
			decoded.value.objectId === objectId &&
			decoded.value.closure.length > AHE_BOUNDED_READ_LIMITS.maxClosureReferences
		) {
			throw createAheReclamationError("AHE_RECLAMATION_RETRY_REQUIRED", "generation census exceeds bound");
		}
		generations.push(decoded.value);
	}
	const promotions: AheReclamationPromotion[] = [];
	for (const row of db
		.prepare(`SELECT object_id, generation_id, digest FROM ${t.promotions} ORDER BY object_id, generation_id, digest`)
		.all()) {
		if (typeof row.object_id !== "string" || typeof row.generation_id !== "string" || typeof row.digest !== "string") {
			throw createAheReclamationError("AHE_RECLAMATION_CORRUPT", "promotion row malformed");
		}
		promotions.push(
			Object.freeze({
				objectId: row.object_id as StorageObjectId,
				generationId: row.generation_id as GenerationId,
				digest: row.digest as BlobDigest,
			})
		);
	}
	const blobs: Array<{ readonly digest: BlobDigest; readonly bytes: Uint8Array }> = [];
	for (const row of db.prepare(`SELECT digest, bytes FROM ${t.blobs} ORDER BY digest`).all()) {
		if (typeof row.digest !== "string") {
			throw createAheReclamationError("AHE_RECLAMATION_CORRUPT", "blob row malformed");
		}
		blobs.push({ digest: row.digest as BlobDigest, bytes: dbBytes(row.bytes) });
	}
	return { head, generations, promotions, blobs } as unknown as AheReclamationSnapshot;
}

function applyAheReclamationInTx(
	db: SqliteSyncDb,
	rawInput: unknown,
	bounded: boolean
): ReturnType<typeof createAheReclamationReceipt> {
	const input = captureAheReclamationInput(rawInput);
	const snapshot = loadAheReclamationSnapshot(db, input.objectId, bounded);
	const decision = classifyAheReclamation(input, snapshot);
	const t = OPFS_ROOM_TABLES.ahe;
	for (const source of decision.independentSourceFloors ?? []) {
		if (source.normalizedThisCall) {
			const encoded = encodeGenerationRecordV1(source.rewrittenGeneration);
			db.prepare(`UPDATE ${t.generations} SET record = ? WHERE object_id = ? AND generation_id = ?`).run(
				encoded,
				source.rewrittenGeneration.objectId,
				source.rewrittenGeneration.generationId
			);
		}
	}
	if (decision.floor.normalizedThisCall) {
		const encoded = encodeGenerationRecordV1(decision.floor.rewrittenGeneration);
		db.prepare(`UPDATE ${t.generations} SET record = ? WHERE object_id = ? AND generation_id = ?`).run(
			encoded,
			decision.floor.rewrittenGeneration.objectId,
			decision.floor.rewrittenGeneration.generationId
		);
	}
	for (const p of decision.deletePromotions) {
		db.prepare(`DELETE FROM ${t.promotions} WHERE object_id = ? AND generation_id = ? AND digest = ?`).run(
			p.objectId,
			p.generationId,
			p.digest
		);
	}
	for (const genId of decision.deleteGenerationIds) {
		db.prepare(`DELETE FROM ${t.generations} WHERE object_id = ? AND generation_id = ?`).run(input.objectId, genId);
	}
	for (const digest of decision.deleteBlobDigests) {
		db.prepare(`DELETE FROM ${t.blobs} WHERE digest = ?`).run(digest);
	}
	return createAheReclamationReceipt(decision);
}

// ============================================================================
// Room Retention Section for OPFS SQLite AHE
// ============================================================================

function aheRecordBytes(record: GenerationRecord): Uint8Array {
	try {
		return encodeGenerationRecordV1(record);
	} catch {
		throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:record-encode");
	}
}

function aheRecordDigest(record: GenerationRecord): string {
	const d = digestBlob(aheRecordBytes(record));
	if (!d.ok) throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:record-digest");
	return d.value;
}

interface OpfsAheRetentionState {
	readonly head: ExpectedHead;
	readonly headRecordBytes: Uint8Array | null;
	readonly generations: Map<
		string,
		Readonly<{
			record: GenerationRecord;
			raw: { objectId: string; generationId: string; record: Uint8Array };
			key: readonly [string, string];
		}>
	>;
	readonly promotions: Map<
		string,
		Readonly<{
			promotion: AheReclamationPromotion;
			raw: { objectId: string; generationId: string; digest: string };
			key: readonly [string, string, string];
		}>
	>;
	readonly blobs: Map<string, Readonly<{ bytes: Uint8Array; raw: { digest: string; bytes: Uint8Array } }>>;
}

function loadOpfsAheRetentionState(
	db: SqliteSyncDb,
	objectId: string,
	book: RoomRetentionProofBook
): OpfsAheRetentionState {
	const t = OPFS_ROOM_TABLES.ahe;
	const parsed = parseStorageObjectId(objectId);
	if (!parsed.ok) throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:object");
	const objRow = db.prepare(`SELECT head_record FROM ${t.objects} WHERE object_id = ?`).get(objectId);
	let head: ExpectedHead = { kind: "none", objectId: parsed.value };
	let headRecordBytes: Uint8Array | null = null;
	if (objRow !== undefined && objRow.head_record !== null) {
		headRecordBytes = dbBytes(objRow.head_record);
		chargeRetentionRow(book, "ahe", "objects", objectId, { objectId, headRecord: headRecordBytes });
		const decoded = decodeHeadRecordV1(headRecordBytes);
		if (!decoded.ok || decoded.value.objectId !== objectId) {
			throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:head");
		}
		head = decoded.value;
	}
	const generations: OpfsAheRetentionState["generations"] = new Map();
	for (const row of db
		.prepare(`SELECT object_id, generation_id, record FROM ${t.generations} ORDER BY object_id, generation_id`)
		.all()) {
		if (typeof row.object_id !== "string" || typeof row.generation_id !== "string") {
			throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:gen-key");
		}
		const recBytes = dbBytes(row.record);
		const decoded = decodeGenerationRecordV1(recBytes);
		if (!decoded.ok || decoded.value.objectId !== row.object_id || decoded.value.generationId !== row.generation_id) {
			throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:gen-record");
		}
		const key = Object.freeze([row.object_id, row.generation_id] as const);
		const raw = { objectId: row.object_id, generationId: row.generation_id, record: recBytes };
		if (row.object_id === objectId) {
			chargeRetentionRow(book, "ahe", "generations", key, raw);
		}
		generations.set(`${row.object_id}\0${row.generation_id}`, Object.freeze({ record: decoded.value, raw, key }));
	}
	const promotions: OpfsAheRetentionState["promotions"] = new Map();
	for (const row of db
		.prepare(`SELECT object_id, generation_id, digest FROM ${t.promotions} ORDER BY object_id, generation_id, digest`)
		.all()) {
		if (typeof row.object_id !== "string" || typeof row.generation_id !== "string" || typeof row.digest !== "string") {
			throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:promo-key");
		}
		const key = Object.freeze([row.object_id, row.generation_id, row.digest] as const);
		const raw = { objectId: row.object_id, generationId: row.generation_id, digest: row.digest };
		if (row.object_id === objectId) {
			chargeRetentionRow(book, "ahe", "promotions", key, raw);
		}
		const id = JSON.stringify([row.object_id, row.generation_id, row.digest]);
		promotions.set(
			id,
			Object.freeze({
				promotion: Object.freeze({
					objectId: row.object_id as StorageObjectId,
					generationId: row.generation_id as GenerationId,
					digest: row.digest as BlobDigest,
				}),
				raw,
				key,
			})
		);
	}
	const blobs: OpfsAheRetentionState["blobs"] = new Map();
	const referencedByObject = new Set<string>();
	for (const g of generations.values()) {
		if (g.record.objectId === objectId) {
			for (const ref of g.record.closure) referencedByObject.add(ref.digest);
		}
	}
	for (const row of db.prepare(`SELECT digest, bytes FROM ${t.blobs} ORDER BY digest`).all()) {
		if (typeof row.digest !== "string") throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:blob-key");
		const bytes = dbBytes(row.bytes);
		const raw = { digest: row.digest, bytes };
		if (referencedByObject.has(row.digest)) {
			chargeRetentionRow(book, "ahe", "blobs", row.digest, raw);
		}
		blobs.set(row.digest, Object.freeze({ bytes, raw }));
	}
	return { head, headRecordBytes, generations, promotions, blobs };
}

function retentionObjectRows(state: OpfsAheRetentionState, objectId: string): GenerationRecord[] {
	return [...state.generations.values()]
		.filter((r) => r.record.objectId === objectId)
		.map((r) => r.record)
		.sort((a, b) => (a.generationId < b.generationId ? -1 : a.generationId > b.generationId ? 1 : 0));
}

function retentionCensus(
	state: OpfsAheRetentionState,
	objectId: string
): {
	recordDigests: string[];
	identities: { generationId: GenerationId; identityDigest: ReturnType<typeof aheRetirementGenerationIdentity> }[];
} {
	const rows = retentionObjectRows(state, objectId);
	return {
		recordDigests: rows.map(aheRecordDigest),
		identities: rows.map((row) => ({
			generationId: row.generationId,
			identityDigest: aheRetirementGenerationIdentity(row),
		})),
	};
}

function retentionImageDigest(state: OpfsAheRetentionState, objectId: string): string {
	const rows = retentionObjectRows(state, objectId);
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
			generations: rows.map(aheRecordBytes),
			promotions: promoted,
			presentBlobs: present,
		},
		RETENTION_IMAGE_LIMITS
	);
	return bytesToHex(hashDomain(RETENTION_IMAGE_DOMAIN, imageBytes));
}

function retentionSnapshot(state: OpfsAheRetentionState): AheReclamationSnapshot {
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

export function prepareOpfsAheRetentionSection(
	input: Readonly<{
		db: SqliteSyncDb;
		selection: RoomRetentionSelection;
		book: RoomRetentionProofBook;
		snapshotSurvivors?: readonly Readonly<{
			scope: Readonly<{ objectId: string; epoch: number; anchor: string; manifestDigest: string }>;
			incarnation: string;
		}>[];
	}>
): Promise<RoomRetentionSectionDraft> {
	return syncPromise(() => {
		const { db, selection, book, snapshotSurvivors } = input;
		const t = OPFS_ROOM_TABLES.ahe;
		const objectId = selection.objectId;
		const through = selection.throughEpoch;
		const parsed = parseStorageObjectId(objectId);
		if (!parsed.ok) throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:object");

		const rawControlRow = db.prepare(`SELECT record FROM ${t.retirementControls} WHERE object_id = ?`).get(objectId);
		const birth = rawControlRow === undefined;
		const base = birth
			? RETENTION_ABSENT_BASE
			: chargeRetentionRow(book, "ahe", "retirement_controls", objectId, {
					objectId,
					record:
						rawControlRow.record instanceof Uint8Array ? new Uint8Array(rawControlRow.record) : rawControlRow.record,
				});

		let control: AheRetirementControl;
		let admitted: StoreResult<RetirementAdmission>;
		try {
			if (birth) {
				control = {
					kind: "ahe-retirement-control-2",
					objectId: parsed.value,
					incarnation: randomHex(32),
					revision: 0,
					sequence: 0,
					active: null,
					completed: null,
				};
			} else {
				const rec = readOpfsAheRetirementControlRecord(db, parsed.value);
				if (rec === null) throw retentionStale("ahe:control-absent");
				control = rec.control;
			}
			admitted = admitOpfsAheRetirementControl(db, parsed.value, encodeAheRetirementControl(control));
		} catch (cause) {
			if (cause instanceof BoundedReadBudgetError) throw new RoomRetentionRefusal("RETENTION_CAPACITY", "ahe:census");
			if (cause instanceof PersistedStorageError) throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:control");
			throw cause;
		}
		if (!admitted.ok) {
			throw admitted.reason === "READ_BUDGET_EXCEEDED"
				? new RoomRetentionRefusal("RETENTION_CAPACITY", "ahe:census")
				: new RoomRetentionRefusal("RETENTION_CORRUPT", `ahe:census:${admitted.reason}`);
		}

		if (
			control.active !== null ||
			control.nominee ||
			control.binding ||
			control.completed?.generationDrain?.phase === "pending" ||
			(control.completed !== null && control.kind !== "ahe-retirement-control-3")
		) {
			retentionStale("ahe:fenced");
		}
		if (control.revision >= Number.MAX_SAFE_INTEGER - 1 || control.sequence === Number.MAX_SAFE_INTEGER) {
			retentionStale("ahe:revision");
		}
		if (!aheRetirementGenerationBindingMatches(control, admitted.value.generations)) {
			retentionStale("ahe:binding");
		}

		const state = loadOpfsAheRetentionState(db, objectId, book);
		if (retentionImageDigest(state, objectId) !== admitted.value.imageDigest) {
			throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:image-census");
		}
		if (retentionImageDigest(state, objectId) !== selection.survivors.aheImage) {
			retentionStale("ahe:survivors");
		}

		const deletes: RoomRetentionDraftDelete[] = [];
		const rewritten = new Map<string, RoomRetentionDraftRewrite>();
		const original = new Map(state.generations);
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
				throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:unit");
			}
			const census = retentionCensus(state, objectId);
			if (
				unit.reclamation.objectId !== objectId ||
				unit.reclamation.closedEpoch !== through ||
				!equalBytes(encodeCanonical(unit.reclamation.expectedHead, RETENTION_SMALL_LIMITS), headBytes) ||
				JSON.stringify(unit.generations.recordDigests) !== JSON.stringify(census.recordDigests) ||
				JSON.stringify(unit.generations.identities) !== JSON.stringify(census.identities) ||
				unit.sourceImageDigest !== retentionImageDigest(state, objectId)
			) {
				retentionStale("ahe:unit-source");
			}

			let decision: ReturnType<typeof classifyAheReclamation>;
			try {
				decision = classifyAheReclamation(unit.reclamation, retentionSnapshot(state));
			} catch (cause) {
				if (cause instanceof RoomRetentionRefusal) throw cause;
				if (cause instanceof AheReclamationError && cause.code === "AHE_RECLAMATION_CORRUPT") {
					throw new RoomRetentionRefusal("RETENTION_CORRUPT", `ahe:reclamation:${cause.message}`);
				}
				if (cause instanceof AheReclamationError) retentionStale(`ahe:reclamation:${cause.message}`);
				throw cause;
			}
			if (
				decision.deleteGenerationIds.length > 1 ||
				decision.deleteGenerationIds.length + decision.deletePromotions.length + decision.deleteBlobDigests.length > 16
			) {
				throw new RoomRetentionRefusal("RETENTION_CAPACITY", "ahe:unit");
			}

			const rewrite = (record: GenerationRecord): void => {
				const mapKey = `${record.objectId}\0${record.generationId}`;
				const prior = original.get(mapKey);
				if (prior === undefined || !state.generations.has(mapKey)) {
					throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:rewrite");
				}
				const nextValue = {
					generationId: record.generationId,
					objectId: record.objectId,
					record: aheRecordBytes(record),
				};
				rewritten.set(
					mapKey,
					Object.freeze({
						store: "generations",
						key: prior.key,
						before: chargeRetentionRow(book, "ahe", "generations", prior.key, prior.raw, false),
						after: retentionValueDigest("generations", prior.key, nextValue),
						value: nextValue,
					})
				);
				state.generations.set(mapKey, Object.freeze({ record, raw: nextValue, key: prior.key }));
			};
			for (const source of decision.independentSourceFloors ?? []) {
				if (source.normalizedThisCall) rewrite(source.rewrittenGeneration);
			}
			if (decision.floor.normalizedThisCall) rewrite(decision.floor.rewrittenGeneration);
			for (const promotion of decision.deletePromotions) {
				const id = JSON.stringify([promotion.objectId, promotion.generationId, promotion.digest]);
				if (!state.promotions.has(id) || !originalPromotions.has(id)) {
					throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:promotion");
				}
				state.promotions.delete(id);
				promotionDeletes.push(id);
			}
			for (const generationId of decision.deleteGenerationIds) {
				const mapKey = `${objectId}\0${generationId}`;
				if (!state.generations.has(mapKey) || !original.has(mapKey)) {
					throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:generation");
				}
				state.generations.delete(mapKey);
				rewritten.delete(mapKey);
				generationDeletes.push(mapKey);
			}
			for (const digest of decision.deleteBlobDigests) {
				if (!state.blobs.has(digest) || !originalBlobs.has(digest)) {
					throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:blob");
				}
				state.blobs.delete(digest);
				blobDeletes.push(digest);
			}

			const after = retentionCensus(state, objectId);
			if (
				JSON.stringify(unit.postGenerations.recordDigests) !== JSON.stringify(after.recordDigests) ||
				JSON.stringify(unit.postGenerations.identities) !== JSON.stringify(after.identities) ||
				unit.postImageDigest !== retentionImageDigest(state, objectId)
			) {
				retentionStale("ahe:unit-post");
			}
		}

		for (const id of promotionDeletes) {
			const row = originalPromotions.get(id);
			if (row === undefined) throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:promotion");
			deletes.push(
				Object.freeze({
					store: "promotions",
					key: row.key,
					digest: chargeRetentionRow(book, "ahe", "promotions", row.key, row.raw, false),
				})
			);
		}
		for (const mapKey of generationDeletes) {
			const row = original.get(mapKey);
			if (row === undefined) throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:generation");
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
			if (row === undefined) throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:blob");
			deletes.push(
				Object.freeze({
					store: "blobs",
					key: digest,
					digest: chargeRetentionRow(book, "ahe", "blobs", digest, row.raw, false),
				})
			);
		}

		const rewrites = [...rewritten.values()];
		if (snapshotSurvivors === undefined) throw retentionStale("ahe:snapshot-order");
		const snapshotHoles = snapshotSurvivors
			.filter((row) => row.scope.epoch <= through)
			.map((row) =>
				Object.freeze({
					epoch: row.scope.epoch,
					anchor: row.scope.anchor,
					manifestDigest: row.scope.manifestDigest,
					incarnationDigest: bytesToHex(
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
		) {
			retentionStale("ahe:monotone");
		}

		const post = retentionCensus(state, objectId);
		const current = control;
		let composed:
			| Readonly<{ value: { objectId: string; record: Uint8Array }; control: AheRetirementControl }>
			| undefined;

		return Object.freeze({
			owner: "ahe" as const,
			base,
			control: roomRetentionControlDigest(birth ? null : encodeAheRetirementControl(current)),
			through,
			census: admitted.value.imageDigest,
			deletes: Object.freeze(deletes),
			rewrites: Object.freeze(rewrites),
			compose: (labels: RoomRetentionLabels): Promise<RoomRetentionTarget> =>
				syncPromise(() => {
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
						throw retentionStale("ahe:transition");
					}
					const encoded = encodeAheRetirementControl(next);
					const value = { objectId, record: encoded };
					composed = Object.freeze({ value, control: next });
					return Object.freeze({
						value,
						digest: retentionValueDigest("retirement_controls", objectId, value),
						control: roomRetentionControlDigest(encoded),
					});
				}),
			write: (target: RoomRetentionTarget, writeBook: RoomRetentionProofBook): Promise<void> =>
				syncPromise(() => {
					if (composed === undefined || composed.value !== target.value) {
						throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:target");
					}
					const updateGen = db.prepare(
						`UPDATE ${t.generations} SET record = ? WHERE object_id = ? AND generation_id = ?`
					);
					for (const row of rewrites) {
						writeBook.write({ kind: "rewrite", owner: "ahe", store: row.store });
						const v = row.value as { objectId: string; generationId: string; record: Uint8Array };
						if (updateGen.run(v.record, v.objectId, v.generationId).changes !== 1) {
							throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:rewrite-count");
						}
					}
					const delPromo = db.prepare(
						`DELETE FROM ${t.promotions} WHERE object_id = ? AND generation_id = ? AND digest = ?`
					);
					const delGen = db.prepare(`DELETE FROM ${t.generations} WHERE object_id = ? AND generation_id = ?`);
					const delBlob = db.prepare(`DELETE FROM ${t.blobs} WHERE digest = ?`);
					for (const row of deletes) {
						writeBook.write({ kind: "delete", owner: "ahe", store: row.store });
						if (row.store === "promotions") {
							const k = row.key as readonly [string, string, string];
							if (delPromo.run(k[0], k[1], k[2]).changes !== 1) {
								throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:promotion-count");
							}
						} else if (row.store === "generations") {
							const k = row.key as readonly [string, string];
							if (delGen.run(k[0], k[1]).changes !== 1) {
								throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:generation-count");
							}
						} else if (row.store === "blobs") {
							if (delBlob.run(row.key as string).changes !== 1) {
								throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:blob-count");
							}
						}
					}
					writeBook.write({ kind: "control", owner: "ahe" });
					const postAdmit = admitOpfsAheRetirementControl(db, parsed.value, composed.value.record);
					if (!postAdmit.ok) throw new RoomRetentionRefusal("RETENTION_CAPACITY", "ahe:post-admit");
					if (birth) {
						if (
							db
								.prepare(`INSERT INTO ${t.retirementControls} (object_id, record) VALUES (?, ?)`)
								.run(objectId, composed.value.record).changes !== 1
						) {
							throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:control-insert");
						}
					} else {
						if (
							db
								.prepare(`UPDATE ${t.retirementControls} SET record = ? WHERE object_id = ?`)
								.run(composed.value.record, objectId).changes !== 1
						) {
							throw new RoomRetentionRefusal("RETENTION_CORRUPT", "ahe:control-update");
						}
					}
				}),
		});
	});
}

// ============================================================================
// OPFS SQLite AHE Store Facade
// ============================================================================

export async function createOpfsBrowserRoomAheDurableStore(
	options: Readonly<{ databaseName: string }>
): Promise<BrowserAheDurableStore> {
	const session = await acquireOpfsRoomSession(options.databaseName);
	let closed = false;
	let poisoned = false;
	const recoveryCertificates = new Map<StorageObjectId, string>();
	const readReservations = session.createFacadeReadReservationTracker("ahe");

	const ensureCertificateInTx = (
		db: SqliteSyncDb,
		objectId: StorageObjectId,
		required: boolean
	): StoreResult<undefined> => {
		const head = readHeadForRetirementInTx(db, objectId);
		if (recoveryCertificates.get(objectId) === headFingerprint(head)) return { ok: true, value: undefined };
		if (!required && !recoveryCertificates.has(objectId)) return { ok: true, value: undefined };
		const recovered = recoverAheInTx(db, objectId);
		if (!recovered.ok) return recovered;
		recoveryCertificates.set(objectId, headFingerprint(recovered.value.head));
		return { ok: true, value: undefined };
	};

	let readCommandCacheRev = -1;
	let readCommandCacheBytes = 0;
	const AHE_CACHE_MAX_ENTRY_BYTES = 262_144;
	const AHE_CACHE_MAX_TOTAL_BYTES = 1_048_576;
	const readCommandCache = new Map<string, StoreResult<unknown>>();
	const estimateAheValueBytes = (value: unknown): number => {
		if (value === null || value === undefined) return 32;
		if (value instanceof Uint8Array) return value.byteLength + 64;
		if (typeof value === "string") return value.length * 2 + 32;
		if (Array.isArray(value)) {
			let sum = 64;
			for (const item of value) sum += estimateAheValueBytes(item);
			return sum;
		}
		if (typeof value === "object") {
			let sum = 64;
			for (const v of Object.values(value as Record<string, unknown>)) {
				sum += estimateAheValueBytes(v);
			}
			return sum;
		}
		return 16;
	};

	const runCommand = async (raw: unknown): Promise<StoreResult<unknown>> => {
		const prepared = prepareStorageAdapterCommand(raw);
		if (!prepared.ok) return prepared;
		if (closed || session.closed) {
			return evaluateStorageAdapterCommand(prepared.value, [{ kind: "store-closed" }]).result;
		}
		if (poisoned) return { ok: false, reason: "STORE_POISONED" };
		const cmd = prepared.value;
		const mutation = isMutation(cmd.command.kind);

		const executeInTx = (db: SqliteSyncDb): StoreResult<unknown> => {
			if (mutation && "objectId" in cmd.command) {
				const control = readOpfsAheRetirementControlRecord(db, cmd.command.objectId)?.control ?? null;
				if (control !== null && (control.active !== null || control.completed !== null)) {
					return { ok: false, reason: "RETIREMENT_FENCED" };
				}
				if (control?.revision === Number.MAX_SAFE_INTEGER) {
					return { ok: false, reason: "REVISION_EXHAUSTED" };
				}
				const cert = ensureCertificateInTx(db, cmd.command.objectId, true);
				if (!cert.ok) {
					poisoned = true;
					return cert;
				}
			} else if (!mutation && "objectId" in cmd.command) {
				const cert = ensureCertificateInTx(db, cmd.command.objectId, false);
				if (!cert.ok) {
					poisoned = true;
					return cert;
				}
			}
			const facts = loadAheFacts(db, cmd);
			let evaluation: StorageAdapterEvaluation = evaluateStorageAdapterCommand(cmd, facts);
			if (cmd.command.kind === "completeGeneration" || cmd.command.kind === "swapHead") {
				const targetCmd = cmd.command;
				if (!evaluation.result.ok && evaluation.result.reason !== "INVALID_ARGUMENT") {
					return evaluation.result;
				}
				const genFact = facts.find(
					(f): f is Extract<StorageAdapterFact, { kind: "generation" }> =>
						f.kind === "generation" && f.objectId === targetCmd.objectId && f.generationId === targetCmd.generationId
				);
				if (genFact?.generationRecord === null || genFact === undefined) {
					return evaluation.result;
				}
				const decoded = decodeGenerationRecordV1(genFact.generationRecord);
				if (!decoded.ok) return { ok: false, reason: "NON_CANONICAL_RECORD" };
				const auth = verifyAheClosure(db, targetCmd.objectId, decoded.value, "candidate");
				if (!auth.ok) return auth;
				evaluation = evaluateStorageAdapterCommand(cmd, facts, auth.value);
			}
			if (!evaluation.result.ok) return evaluation.result;
			if (mutation) {
				for (const write of evaluation.writes) applyAheWrite(db, write);
				if ("objectId" in cmd.command) {
					const control = readOpfsAheRetirementControlRecord(db, cmd.command.objectId)?.control ?? null;
					const advanced = advanceOpfsAheRetirementControl(db, control);
					if (!advanced.ok) return advanced;
				}
				if (cmd.command.kind === "swapHead") {
					const swap = evaluation.result.value as Readonly<{ head: PresentHead }>;
					recoveryCertificates.set(cmd.command.objectId, headFingerprint(swap.head));
				}
			}
			return evaluation.result;
		};

		try {
			if (mutation) {
				return await session.runWrite(["ahe"], (db) => {
					const res = executeInTx(db);
					if (!res.ok) throw { __aheRefusal: res };
					return res;
				});
			}
			const canCacheRead = !session.inTransaction;
			const rev = session.ownerRevision("ahe");
			let cacheKey: string | undefined;
			if (canCacheRead) {
				if (readCommandCacheRev !== rev) {
					readCommandCache.clear();
					readCommandCacheBytes = 0;
					readCommandCacheRev = rev;
				}
				if (cmd.command.kind === "readHead") {
					cacheKey = JSON.stringify(["rh", cmd.command.objectId]);
				} else if (cmd.command.kind === "getBlob") {
					cacheKey = JSON.stringify(["gb", cmd.command.digest]);
				} else if (cmd.command.kind === "readGenerationPage") {
					cacheKey = JSON.stringify(["rgp", cmd.command.objectId, cmd.command.cursor ?? null, cmd.command.limit]);
				}
				if (cacheKey !== undefined) {
					const cached = readCommandCache.get(cacheKey);
					if (cached !== undefined) {
						return cloneAheReadValue(cached);
					}
				}
			}
			const res = session.runReadSync(executeInTx);
			if (
				canCacheRead &&
				cacheKey !== undefined &&
				res.ok &&
				session.ownerRevision("ahe") === rev &&
				readCommandCache.size < 512
			) {
				const entryBytes = estimateAheValueBytes(res.value);
				if (
					entryBytes <= AHE_CACHE_MAX_ENTRY_BYTES &&
					readCommandCacheBytes + entryBytes <= AHE_CACHE_MAX_TOTAL_BYTES
				) {
					readCommandCache.set(cacheKey, cloneAheReadValue(res));
					readCommandCacheBytes += entryBytes;
				}
			}
			return await session.finishStep(res);
		} catch (cause) {
			if (cause !== null && typeof cause === "object" && "__aheRefusal" in cause) {
				return (cause as { __aheRefusal: StoreResult<unknown> }).__aheRefusal;
			}
			if (cause instanceof BoundedReadBudgetError) return { ok: false, reason: "READ_BUDGET_EXCEEDED" };
			if (cause instanceof PersistedStorageError) {
				poisoned = true;
				return { ok: false, reason: cause.reason };
			}
			if (closed || session.closed) return { ok: false, reason: "STORE_CLOSED" };
			return { ok: false, reason: "SUBSTRATE_FAILURE", cause };
		}
	};

	const commitStagedGenerationBatch = async (
		input: BrowserAheStagedGenerationBatchInput
	): Promise<BrowserAheStagedGenerationBatchResult> => {
		const steps: Array<{
			readonly kind: "beginGeneration" | "putCachedBlob" | "promoteReference" | "completeGeneration";
			readonly stepIndex: number;
			readonly prepared: PreparedStorageAdapterCommand;
		}> = [];
		const pushStep = (
			kind: "beginGeneration" | "putCachedBlob" | "promoteReference" | "completeGeneration",
			stepIndex: number,
			raw: unknown
		): BrowserAheStagedGenerationBatchResult | undefined => {
			const prepared = prepareStorageAdapterCommand(commandWithKind(kind, raw));
			if (!prepared.ok) return { ...prepared, failedStepKind: kind, failedStepIndex: stepIndex };
			steps.push({ kind, stepIndex, prepared: prepared.value });
			return undefined;
		};
		if (input.baseExpectedHead !== undefined || input.closure !== undefined) {
			const failed = pushStep("beginGeneration", 0, {
				objectId: input.objectId,
				generationId: input.generationId,
				baseExpectedHead: input.baseExpectedHead,
				closure: input.closure,
			});
			if (failed !== undefined) return failed;
		}
		for (const [i, blob] of input.blobs.entries()) {
			const failed = pushStep("putCachedBlob", i, {
				objectId: input.objectId,
				generationId: input.generationId,
				digest: blob.digest,
				bytes: blob.bytes,
			});
			if (failed !== undefined) return failed;
		}
		for (const [i, digest] of input.promotedDigests.entries()) {
			const failed = pushStep("promoteReference", i, {
				objectId: input.objectId,
				generationId: input.generationId,
				digest,
			});
			if (failed !== undefined) return failed;
		}
		{
			const failed = pushStep("completeGeneration", 0, {
				objectId: input.objectId,
				generationId: input.generationId,
			});
			if (failed !== undefined) return failed;
		}
		if (closed || session.closed) {
			const firstStep = steps[0];
			return {
				ok: false,
				reason: "STORE_CLOSED",
				...(firstStep === undefined ? {} : { failedStepKind: firstStep.kind, failedStepIndex: firstStep.stepIndex }),
			};
		}
		if (poisoned) return { ok: false, reason: "STORE_POISONED" };

		try {
			return await session.runWrite(["ahe"], (db) => {
				const control = readOpfsAheRetirementControlRecord(db, input.objectId)?.control ?? null;
				if (control !== null && (control.active !== null || control.completed !== null)) {
					throw { __batchRefusal: { ok: false, reason: "RETIREMENT_FENCED" } };
				}
				if (control?.revision === Number.MAX_SAFE_INTEGER) {
					throw { __batchRefusal: { ok: false, reason: "REVISION_EXHAUSTED" } };
				}
				if (control !== null) {
					const admitted = admitOpfsAheRetirementControl(db, control.objectId, encodeAheRetirementControl(control));
					if (!admitted.ok) throw { __batchRefusal: admitted };
				}
				const cert = ensureCertificateInTx(db, input.objectId, true);
				if (!cert.ok) {
					poisoned = true;
					throw { __batchRefusal: cert };
				}
				const stepResults: StoreResult<unknown>[] = [];
				let completedGeneration: GenerationRecord | undefined;
				// After beginGeneration, only blobs and promotions can change until the
				// final completeGeneration. Reuse classified metadata in this synchronous
				// transaction only, never blob bytes or promotion evidence.
				const staged: StagedGenerationFacts = {};
				for (const step of steps) {
					const facts = loadAheFacts(db, step.prepared, step.kind === "beginGeneration" ? undefined : staged);
					let evaluation = evaluateStorageAdapterCommand(step.prepared, facts);
					if (step.kind === "completeGeneration") {
						if (!evaluation.result.ok && evaluation.result.reason !== "INVALID_ARGUMENT") {
							throw {
								__batchRefusal: {
									...evaluation.result,
									failedStepKind: step.kind,
									failedStepIndex: step.stepIndex,
								},
							};
						}
						const genFact = facts.find(
							(f): f is Extract<StorageAdapterFact, { kind: "generation" }> =>
								f.kind === "generation" && f.objectId === input.objectId && f.generationId === input.generationId
						);
						const decoded = genFact?.generationRecord ? decodeGenerationRecordV1(genFact.generationRecord) : undefined;
						if (decoded === undefined || !decoded.ok) {
							throw {
								__batchRefusal: {
									ok: false,
									reason: "NON_CANONICAL_RECORD",
									failedStepKind: step.kind,
									failedStepIndex: step.stepIndex,
								},
							};
						}
						const auth = verifyAheClosure(db, input.objectId, decoded.value, "candidate");
						if (!auth.ok) {
							throw {
								__batchRefusal: { ...auth, failedStepKind: step.kind, failedStepIndex: step.stepIndex },
							};
						}
						evaluation = evaluateStorageAdapterCommand(step.prepared, facts, auth.value);
					}
					if (!evaluation.result.ok) {
						throw {
							__batchRefusal: {
								...evaluation.result,
								failedStepKind: step.kind,
								failedStepIndex: step.stepIndex,
							},
						};
					}
					for (const write of evaluation.writes) applyAheWrite(db, write);
					stepResults.push(evaluation.result);
					if (step.kind === "completeGeneration") {
						completedGeneration = evaluation.result.value as GenerationRecord;
					}
				}
				const advanced = advanceOpfsAheRetirementControl(db, control);
				if (!advanced.ok) throw { __batchRefusal: advanced };
				if (completedGeneration === undefined) {
					throw {
						__batchRefusal: {
							ok: false,
							reason: "INVALID_ARGUMENT",
							failedStepKind: "completeGeneration",
							failedStepIndex: 0,
						},
					};
				}
				return {
					ok: true as const,
					value: Object.freeze({
						generation: completedGeneration,
						stepResults: Object.freeze(stepResults),
					}),
				};
			});
		} catch (cause) {
			if (cause !== null && typeof cause === "object" && "__batchRefusal" in cause) {
				return (cause as { __batchRefusal: BrowserAheStagedGenerationBatchResult }).__batchRefusal;
			}
			if (cause instanceof BoundedReadBudgetError) return { ok: false, reason: "READ_BUDGET_EXCEEDED" };
			if (cause instanceof PersistedStorageError) {
				poisoned = true;
				return { ok: false, reason: cause.reason };
			}
			return { ok: false, reason: "SUBSTRATE_FAILURE", cause };
		}
	};

	let aheRetirementImageCacheRev = -1;
	const aheRetirementImageCache = new Map<
		string,
		Readonly<{
			revision: number;
			control: AheRetirementControl | null;
			head: ExpectedHead;
			imageDigest: string;
			metadataBytes: number;
		}>
	>();

	const readHeadForRetirementInTx = (db: SqliteSyncDb, objectId: StorageObjectId): ExpectedHead => {
		const row = db.prepare(`SELECT head_record FROM ${OPFS_ROOM_TABLES.ahe.objects} WHERE object_id = ?`).get(objectId);
		if (row === undefined || row.head_record === null) return { kind: "none", objectId };
		const decoded = decodeHeadRecordV1(dbBytes(row.head_record));
		if (!decoded.ok || decoded.value.objectId !== objectId) throw new PersistedStorageError("NON_CANONICAL_RECORD");
		return decoded.value;
	};

	const commitRetirementControlMutation = async (
		objectId: StorageObjectId,
		expectedBytes: Uint8Array,
		expectedHeadFp: string,
		expectedImageDigest: string,
		next: AheRetirementControl,
		mutation?: AheRetirementNativeMutation,
		tx?: OpfsRetirementTransaction,
		pinnedEpoch?: number
	): Promise<StoreResult<AheRetirementControl>> => {
		if (closed || session.closed) return { ok: false, reason: "STORE_CLOSED" };
		if (poisoned) return { ok: false, reason: "STORE_POISONED" };
		if (tx !== undefined && (pinnedEpoch === undefined || !tx.isTxEpochCurrent(pinnedEpoch))) {
			return { ok: false, reason: "READ_STALE_ROLE_VIEW" };
		}
		const refusalSentinel = Symbol("opfs-ahe-retirement-refusal");
		const runWrite = <T>(fn: (db: SqliteSyncDb) => T): Promise<T> =>
			tx !== undefined ? tx.runWrite(["ahe"], fn) : session.runWrite(["ahe"], fn);
		try {
			return await runWrite((db): StoreResult<AheRetirementControl> => {
				const rec = readOpfsAheRetirementControlRecord(db, objectId);
				const head = readHeadForRetirementInTx(db, objectId);
				if (
					rec === null ||
					rec.bytes.length !== expectedBytes.length ||
					!rec.bytes.every((b, i) => b === expectedBytes[i]) ||
					headFingerprint(head) !== expectedHeadFp
				) {
					return { ok: false, reason: "READ_STALE_ROLE_VIEW" };
				}
				const abortError = (refusal: StoreResult<AheRetirementControl>): Error => {
					const err = new Error("OPFS AHE retirement mutation refused");
					Reflect.set(err, refusalSentinel, refusal);
					return err;
				};
				const cachedImage = tx === undefined ? aheRetirementImageCache.get(objectId) : undefined;
				const currentImageDigest =
					cachedImage !== undefined && cachedImage.revision === session.ownerRevision("ahe")
						? cachedImage.imageDigest
						: ((): string => {
								const admitted = admitOpfsAheRetirementControl(db, objectId, rec.bytes);
								if (!admitted.ok) throw abortError(admitted);
								return admitted.value.imageDigest;
							})();
				if (currentImageDigest !== expectedImageDigest) {
					return { ok: false, reason: "READ_STALE_ROLE_VIEW" };
				}
				if (mutation !== undefined) {
					if (mutation.kind === "reclaim") {
						applyAheReclamationInTx(db, mutation.source.reclamation, true);
					} else {
						// The generation may be written already: nominated before a crash that came ahead of its publication, or
						// Complete since an earlier close. It is checked, not written again; only the control changes.
						const nominee = mutation.kind === "stage" ? rec.control.nominee : undefined;
						const writtenDigest =
							nominee?.recordDigest ??
							(mutation.kind === "stage" ? mutation.material.existingGenerationRecordDigest : undefined);
						if (writtenDigest !== undefined) {
							const row = db
								.prepare(
									`SELECT record FROM ${OPFS_ROOM_TABLES.ahe.generations} WHERE object_id = ? AND generation_id = ?`
								)
								.get(objectId, mutation.material.generationId);
							const record = row === undefined ? undefined : dbBytes(row.record);
							const recordDigest = record === undefined ? undefined : digestBlob(record);
							if (
								record === undefined ||
								recordDigest?.ok !== true ||
								recordDigest.value !== writtenDigest ||
								next.nominee?.recordDigest !== writtenDigest ||
								(nominee != null && !canonicalValuesEqual(nominee, next.nominee))
							)
								throw abortError({ ok: false, reason: "RETIREMENT_FENCED" });
							const written = decodeGenerationRecordV1(record);
							if (!written.ok) throw abortError({ ok: false, reason: "NON_CANONICAL_RECORD" });
							const closure = verifyAheClosure(db, objectId, written.value, "candidate");
							if (!closure.ok) throw abortError(closure);
						}
						const cmds = writtenDigest === undefined ? aheRetirementNativeCommands(mutation) : [];
						for (const rawCmd of cmds) {
							const prepared = prepareStorageAdapterCommand(rawCmd);
							if (!prepared.ok) throw abortError(prepared);
							const facts = loadAheFacts(db, prepared.value);
							let evaluation = evaluateStorageAdapterCommand(prepared.value, facts);
							if (prepared.value.command.kind === "completeGeneration" || prepared.value.command.kind === "swapHead") {
								const targetCmd = prepared.value.command;
								const genFact = facts.find(
									(f): f is Extract<StorageAdapterFact, { kind: "generation" }> =>
										f.kind === "generation" &&
										f.objectId === targetCmd.objectId &&
										f.generationId === targetCmd.generationId
								);
								const decoded = genFact?.generationRecord
									? decodeGenerationRecordV1(genFact.generationRecord)
									: undefined;
								if (decoded === undefined || !decoded.ok)
									throw abortError({ ok: false, reason: "NON_CANONICAL_RECORD" });
								const auth = verifyAheClosure(db, targetCmd.objectId, decoded.value, "candidate");
								if (!auth.ok) throw abortError(auth);
								evaluation = evaluateStorageAdapterCommand(prepared.value, facts, auth.value);
							}
							if (!evaluation.result.ok) throw abortError(evaluation.result);
							for (const write of evaluation.writes) applyAheWrite(db, write);
						}
					}
				}
				const encoded = encodeAheRetirementControl(next);
				const postAdmit = admitOpfsAheRetirementControl(db, objectId, encoded);
				if (!postAdmit.ok) throw abortError(postAdmit);
				db.prepare(`UPDATE ${OPFS_ROOM_TABLES.ahe.retirementControls} SET record = ? WHERE object_id = ?`).run(
					encoded,
					objectId
				);
				return { ok: true, value: next };
			});
		} catch (cause) {
			if (cause instanceof Error && Reflect.has(cause, refusalSentinel)) {
				return Reflect.get(cause, refusalSentinel) as StoreResult<AheRetirementControl>;
			}
			if (cause instanceof BoundedReadBudgetError) return { ok: false, reason: "READ_BUDGET_EXCEEDED" };
			if (cause instanceof PersistedStorageError) {
				poisoned = true;
				return { ok: false, reason: cause.reason };
			}
			return { ok: false, reason: "SUBSTRATE_FAILURE", cause };
		}
	};

	const cloneExpectedHead = (head: ExpectedHead): ExpectedHead => Object.freeze({ ...head });

	const setCachedAheRetirementImage = (
		objectId: StorageObjectId,
		entry: Readonly<{
			revision: number;
			control: AheRetirementControl | null;
			head: ExpectedHead;
			imageDigest: string;
			metadataBytes: number;
		}>
	): void => {
		if (entry.revision !== aheRetirementImageCacheRev) {
			aheRetirementImageCache.clear();
			aheRetirementImageCacheRev = entry.revision;
		}
		if (aheRetirementImageCache.size >= 64) {
			aheRetirementImageCache.clear();
		}
		aheRetirementImageCache.set(
			objectId,
			Object.freeze({
				...entry,
				head: cloneExpectedHead(entry.head),
			})
		);
	};

	const acquireRetirementControlWithTx = async (
		objectId: StorageObjectId,
		tx?: OpfsRetirementTransaction
	): Promise<StoreResult<AheRetirementControlRead>> => {
		const parsed = parseStorageObjectId(objectId);
		if (!parsed.ok) return { ok: false, reason: "INVALID_ARGUMENT" };
		if (closed || session.closed) return { ok: false, reason: "STORE_CLOSED" };
		if (poisoned) return { ok: false, reason: "STORE_POISONED" };
		const runRead = <T>(fn: (db: SqliteSyncDb) => T): Promise<T> =>
			tx !== undefined ? tx.runRead(fn) : session.runRead(fn);
		const runWrite = <T>(fn: (db: SqliteSyncDb) => T): Promise<T> =>
			tx !== undefined ? tx.runWrite(["ahe"], fn) : session.runWrite(["ahe"], fn);
		try {
			// Read-first fast path: once the retirement control record has been born, acquiring
			// a control read requires zero SQLite writes / fsyncs.
			const existingLoaded = await runRead((db) => {
				const rec = readOpfsAheRetirementControlRecord(db, parsed.value);
				if (rec === null) return undefined;
				const cached =
					tx === undefined && !session.inTransaction ? aheRetirementImageCache.get(parsed.value) : undefined;
				if (cached !== undefined && cached.revision === session.ownerRevision("ahe")) {
					return {
						control: rec.control,
						bytes: rec.bytes,
						head: cloneExpectedHead(cached.head),
						imageDigest: cached.imageDigest,
					};
				}
				const head = cloneExpectedHead(readHeadForRetirementInTx(db, parsed.value));
				const admitted = admitOpfsAheRetirementControl(db, parsed.value, rec.bytes);
				if (!admitted.ok) throw { __retRefusal: admitted };
				if (tx === undefined && !session.inTransaction) {
					setCachedAheRetirementImage(
						parsed.value,
						Object.freeze({
							revision: session.ownerRevision("ahe"),
							control: rec.control,
							head,
							imageDigest: admitted.value.imageDigest,
							metadataBytes: rec.bytes.byteLength,
						})
					);
				}
				return {
					control: rec.control,
					bytes: rec.bytes,
					head: cloneExpectedHead(head),
					imageDigest: admitted.value.imageDigest,
				};
			});
			const loaded =
				existingLoaded ??
				(await runWrite((db) => {
					let rec = readOpfsAheRetirementControlRecord(db, parsed.value);
					let birth = false;
					if (rec === null) {
						birth = true;
						const created: AheRetirementControl = {
							kind: "ahe-retirement-control-2",
							objectId: parsed.value,
							incarnation: randomHex(32),
							revision: 0,
							sequence: 0,
							active: null,
							completed: null,
						};
						const bytes = encodeAheRetirementControl(created);
						rec = Object.freeze({ control: created, bytes });
					}
					const head = readHeadForRetirementInTx(db, parsed.value);
					const admitted = admitOpfsAheRetirementControl(db, parsed.value, rec.bytes);
					if (!admitted.ok) throw { __retRefusal: admitted };
					if (birth) {
						db.prepare(`INSERT INTO ${OPFS_ROOM_TABLES.ahe.retirementControls} (object_id, record) VALUES (?, ?)`).run(
							parsed.value,
							rec.bytes
						);
					}
					return { control: rec.control, bytes: rec.bytes, head, imageDigest: admitted.value.imageDigest };
				}));
			const pinnedEpoch = tx?.captureTxEpoch();
			return {
				ok: true,
				value: createAheRetirementControlRead(
					loaded.control,
					loaded.head,
					loaded.imageDigest,
					(next, mutation) =>
						commitRetirementControlMutation(
							parsed.value,
							loaded.bytes,
							headFingerprint(loaded.head),
							loaded.imageDigest,
							next,
							mutation,
							tx,
							pinnedEpoch
						),
					storeObj
				),
			};
		} catch (cause) {
			if (cause !== null && typeof cause === "object" && "__retRefusal" in cause) {
				return (cause as { __retRefusal: StoreResult<AheRetirementControlRead> }).__retRefusal;
			}
			if (cause instanceof BoundedReadBudgetError) return { ok: false, reason: "READ_BUDGET_EXCEEDED" };
			if (cause instanceof PersistedStorageError) {
				poisoned = true;
				return { ok: false, reason: cause.reason };
			}
			return { ok: false, reason: "SUBSTRATE_FAILURE", cause };
		}
	};
	const acquireRetirementControl = (objectId: StorageObjectId): Promise<StoreResult<AheRetirementControlRead>> =>
		acquireRetirementControlWithTx(objectId);

	const readCachedAheRetirementImage = (
		objectId: StorageObjectId
	): StoreResult<
		Readonly<{
			control: AheRetirementControl | null;
			head: ExpectedHead;
			imageDigest: string;
			metadataBytes: number;
		}>
	> => {
		const currentRev = session.ownerRevision("ahe");
		if (currentRev !== aheRetirementImageCacheRev) {
			aheRetirementImageCache.clear();
			aheRetirementImageCacheRev = currentRev;
		}
		const cached = !session.inTransaction ? aheRetirementImageCache.get(objectId) : undefined;
		if (cached !== undefined && cached.revision === currentRev) {
			return {
				ok: true as const,
				value: Object.freeze({
					control: cached.control,
					head: cloneExpectedHead(cached.head),
					imageDigest: cached.imageDigest,
					metadataBytes: cached.metadataBytes,
				}),
			};
		}
		const computed = session.runReadSync((db) => {
			const rec = readOpfsAheRetirementControlRecord(db, objectId);
			const head = cloneExpectedHead(readHeadForRetirementInTx(db, objectId));
			const admitted = admitOpfsAheRetirementControl(db, objectId, rec?.bytes ?? null);
			if (!admitted.ok) return admitted;
			return {
				ok: true as const,
				value: Object.freeze({
					revision: currentRev,
					control: rec?.control ?? null,
					head,
					imageDigest: admitted.value.imageDigest,
					metadataBytes: rec?.bytes.byteLength ?? 0,
				}),
			};
		});
		if (!computed.ok) return computed;
		if (!session.inTransaction && session.ownerRevision("ahe") === currentRev) {
			setCachedAheRetirementImage(objectId, computed.value);
		}
		return {
			ok: true as const,
			value: Object.freeze({
				control: computed.value.control,
				head: cloneExpectedHead(computed.value.head),
				imageDigest: computed.value.imageDigest,
				metadataBytes: computed.value.metadataBytes,
			}),
		};
	};

	let boundedReadCacheRev = -1;
	let boundedReadCacheBytes = 0;
	const boundedReadCache = new Map<string, unknown>();

	const loadBoundedReadCached = (db: SqliteSyncDb, request: BoundedReadRequest): unknown => {
		if (session.inTransaction) {
			return loadOpfsBoundedReadRequest(db, request);
		}
		const rev = session.ownerRevision("ahe");
		if (rev !== boundedReadCacheRev) {
			boundedReadCache.clear();
			boundedReadCacheBytes = 0;
			boundedReadCacheRev = rev;
		}
		let cacheKey: string | undefined;
		if (request.kind === "head") {
			cacheKey = JSON.stringify(["h", request.objectId]);
		} else if (request.kind === "keys") {
			cacheKey = JSON.stringify(["k", request.objectId]);
		} else if (request.kind === "generation") {
			cacheKey = JSON.stringify(["g", request.objectId, request.generationId]);
		} else if (request.kind === "blob") {
			cacheKey = JSON.stringify(["b", request.digest]);
		} else if (request.kind === "promotion") {
			cacheKey = JSON.stringify(["p", request.objectId, request.generationId, request.digest]);
		}
		if (cacheKey !== undefined && boundedReadCache.has(cacheKey)) {
			const cached = boundedReadCache.get(cacheKey);
			if (request.kind === "blob") {
				return cached instanceof Uint8Array ? new Uint8Array(cached) : cached;
			}
			if (request.kind === "keys" && Array.isArray(cached)) {
				return cached.slice();
			}
			if ((request.kind === "head" || request.kind === "generation") && cached !== null && typeof cached === "object") {
				const rec = cached as { record?: unknown };
				return {
					...rec,
					record: rec.record instanceof Uint8Array ? new Uint8Array(rec.record) : rec.record,
				};
			}
			return cached;
		}
		const loaded = loadOpfsBoundedReadRequest(db, request);
		if (cacheKey !== undefined && boundedReadCache.size < 512) {
			const entryBytes = estimateAheValueBytes(loaded);
			if (entryBytes <= AHE_CACHE_MAX_ENTRY_BYTES && boundedReadCacheBytes + entryBytes <= AHE_CACHE_MAX_TOTAL_BYTES) {
				if (request.kind === "blob" && loaded instanceof Uint8Array) {
					boundedReadCache.set(cacheKey, new Uint8Array(loaded));
				} else if (request.kind === "keys" && Array.isArray(loaded)) {
					boundedReadCache.set(cacheKey, loaded.slice());
				} else if (
					(request.kind === "head" || request.kind === "generation") &&
					loaded !== null &&
					typeof loaded === "object"
				) {
					const rec = loaded as { record?: unknown };
					boundedReadCache.set(cacheKey, {
						...rec,
						record: rec.record instanceof Uint8Array ? new Uint8Array(rec.record) : rec.record,
					});
				} else {
					boundedReadCache.set(cacheKey, loaded);
				}
				boundedReadCacheBytes += entryBytes;
			}
		}
		return loaded;
	};

	const storeObj: BrowserAheDurableStore = {
		capabilities: STRICT_CAPABILITIES,
		readHead: (objectId: StorageObjectId) =>
			runCommand({ kind: "readHead", objectId }) as Promise<StoreResult<ExpectedHead>>,
		readGenerationPage: (input: {
			readonly objectId: StorageObjectId;
			readonly cursor?: GenerationPageCursor;
			readonly limit: number;
		}) => runCommand(commandWithKind("readGenerationPage", input)) as Promise<StoreResult<GenerationPage>>,
		recoverActiveGeneration: (objectId: StorageObjectId): Promise<StoreResult<ActiveGenerationSnapshot>> =>
			syncPromise(() => {
				const parsed = parseStorageObjectId(objectId);
				if (!parsed.ok) return { ok: false, reason: "INVALID_ARGUMENT" };
				if (closed || session.closed) return { ok: false, reason: "STORE_CLOSED" };
				if (poisoned) return { ok: false, reason: "STORE_POISONED" };
				try {
					const res = session.runReadSync((db) => recoverAheInTx(db, parsed.value));
					if (res.ok) {
						recoveryCertificates.set(parsed.value, headFingerprint(res.value.head));
					} else {
						poisoned = true;
					}
					return session.finishStep(res);
				} catch (cause) {
					return { ok: false, reason: "SUBSTRATE_FAILURE", cause };
				}
			}),
		getBlob: (digest: BlobDigest) => runCommand({ kind: "getBlob", digest }) as Promise<StoreResult<Uint8Array | null>>,
		probeBlobPresence: (digests: readonly BlobDigest[]): Promise<StoreResult<readonly boolean[]>> =>
			syncPromise(() => {
				if (!Array.isArray(digests)) return { ok: false, reason: "INVALID_ARGUMENT" };
				if (closed || session.closed) return { ok: false, reason: "STORE_CLOSED" };
				if (poisoned) return { ok: false, reason: "STORE_POISONED" };
				try {
					return session.readStep((db) => {
						const stmt = db.prepare(`SELECT 1 FROM ${OPFS_ROOM_TABLES.ahe.blobs} WHERE digest = ?`);
						const out: boolean[] = [];
						for (const digest of digests) {
							if (typeof digest !== "string") return { ok: false as const, reason: "INVALID_ARGUMENT" as const };
							out.push(stmt.get(digest) !== undefined);
						}
						return { ok: true as const, value: Object.freeze(out) };
					});
				} catch (cause) {
					return { ok: false, reason: "SUBSTRATE_FAILURE", cause };
				}
			}),
		beginGeneration: (input) =>
			runCommand(commandWithKind("beginGeneration", input)) as Promise<StoreResult<GenerationRecord>>,
		putCachedBlob: (input) =>
			runCommand(commandWithKind("putCachedBlob", input)) as Promise<StoreResult<{ readonly inserted: boolean }>>,
		promoteReference: (input) =>
			runCommand(commandWithKind("promoteReference", input)) as Promise<StoreResult<undefined>>,
		completeGeneration: (input) =>
			runCommand(commandWithKind("completeGeneration", input)) as Promise<StoreResult<GenerationRecord>>,
		swapHead: (input) =>
			runCommand(commandWithKind("swapHead", input)) as Promise<
				StoreResult<{ readonly head: PresentHead; readonly supersededGenerationId: GenerationId | null }>
			>,
		discardGeneration: (input) =>
			runCommand(commandWithKind("discardGeneration", input)) as Promise<StoreResult<GenerationRecord>>,
		acquireBoundedActiveRead: (input: AheBoundedReadInput): Promise<StoreResult<AheBoundedReadAcquisition>> =>
			syncPromise(() => {
				const prepared = prepareBoundedRead(input);
				if (!prepared.ok) return prepared;
				if (closed || session.closed) return { ok: false, reason: "STORE_CLOSED" };
				if (poisoned) return { ok: false, reason: "STORE_POISONED" };
				try {
					const res = session.runReadSync((db) => {
						const steps = boundedActiveReadSteps(prepared.value);
						let step = steps.next();
						while (!step.done) step = steps.next(loadBoundedReadCached(db, step.value as BoundedReadRequest));
						return step.value;
					});
					if (!res.ok) {
						if (isBoundedReadCorruption(res)) poisoned = true;
						return res;
					}
					return {
						ok: true,
						value: createBoundedReadAcquisition(
							res.value,
							(head, released): Promise<StoreResult<ExpectedHead>> =>
								syncPromise(() => {
									if (released()) return { ok: false, reason: "READ_RELEASED" };
									if (closed || session.closed) return { ok: false, reason: "STORE_CLOSED" };
									if (poisoned) return { ok: false, reason: "STORE_POISONED" };
									try {
										return session.readStep((db) => {
											const steps = boundedHeadSteps(head.objectId);
											let step = steps.next();
											while (!step.done) step = steps.next(loadBoundedReadCached(db, step.value as BoundedReadRequest));
											return step.value;
										});
									} catch (cause) {
										if (cause instanceof BoundedReadBudgetError) return { ok: false, reason: "READ_BUDGET_EXCEEDED" };
										if (cause instanceof PersistedStorageError) {
											poisoned = true;
											return { ok: false, reason: cause.reason };
										}
										return { ok: false, reason: "SUBSTRATE_FAILURE", cause };
									}
								})
						),
					};
				} catch (cause) {
					if (cause instanceof BoundedReadBudgetError) return { ok: false, reason: "READ_BUDGET_EXCEEDED" };
					if (cause instanceof PersistedStorageError) {
						poisoned = true;
						return { ok: false, reason: cause.reason };
					}
					return { ok: false, reason: "SUBSTRATE_FAILURE", cause };
				}
			}),
		acquireBoundedRecoveryRoleRead: (
			input: AheBoundedRecoveryRoleReadInput
		): Promise<StoreResult<AheBoundedRecoveryRoleRead>> =>
			syncPromise(() => {
				const prepared = prepareBoundedRecoveryRoleRead(input);
				if (!prepared.ok) return prepared;
				if (closed || session.closed) return { ok: false, reason: "STORE_CLOSED" };
				if (poisoned) return { ok: false, reason: "STORE_POISONED" };
				try {
					const res = session.runReadSync((db) => {
						const steps = boundedRecoveryRoleReadSteps(prepared.value);
						let step = steps.next();
						while (!step.done) step = steps.next(loadBoundedReadCached(db, step.value as BoundedReadRequest));
						return step.value;
					});
					if (!res.ok) {
						if (isBoundedReadCorruption(res)) poisoned = true;
						return res;
					}
					return {
						ok: true,
						value: createBoundedRecoveryRoleRead(res.value, (steps, released) =>
							syncPromise(() => {
								if (released()) return { ok: false, reason: "READ_RELEASED" };
								if (closed || session.closed) return { ok: false, reason: "STORE_CLOSED" };
								if (poisoned) return { ok: false, reason: "STORE_POISONED" };
								try {
									return session.readStep((db) => {
										let step = steps.next();
										while (!step.done) step = steps.next(loadBoundedReadCached(db, step.value as BoundedReadRequest));
										return step.value;
									});
								} catch (cause) {
									if (cause instanceof BoundedReadBudgetError) return { ok: false, reason: "READ_BUDGET_EXCEEDED" };
									if (cause instanceof PersistedStorageError) {
										poisoned = true;
										return { ok: false, reason: cause.reason };
									}
									return { ok: false, reason: "SUBSTRATE_FAILURE", cause };
								}
							})
						),
					};
				} catch (cause) {
					if (cause instanceof BoundedReadBudgetError) return { ok: false, reason: "READ_BUDGET_EXCEEDED" };
					if (cause instanceof PersistedStorageError) {
						poisoned = true;
						return { ok: false, reason: cause.reason };
					}
					return { ok: false, reason: "SUBSTRATE_FAILURE", cause };
				}
			}),
		acquireRetirementControl,
		readRetirementControl: (objectId: StorageObjectId): Promise<StoreResult<AheRetirementControl | null>> =>
			syncPromise(() => {
				const parsed = parseStorageObjectId(objectId);
				if (!parsed.ok) return { ok: false, reason: "INVALID_ARGUMENT" };
				if (closed || session.closed) return { ok: false, reason: "STORE_CLOSED" };
				if (poisoned) return { ok: false, reason: "STORE_POISONED" };
				try {
					const rec = session.runReadSync((db) => readOpfsAheRetirementControlRecord(db, parsed.value));
					return { ok: true, value: rec?.control ?? null };
				} catch (cause) {
					if (cause instanceof PersistedStorageError) {
						poisoned = true;
						return { ok: false, reason: cause.reason };
					}
					return { ok: false, reason: "SUBSTRATE_FAILURE", cause };
				}
			}),
		readRetirementImage: (objectId: StorageObjectId) =>
			syncPromise(() => {
				const parsed = parseStorageObjectId(objectId);
				if (!parsed.ok) return { ok: false, reason: "INVALID_ARGUMENT" };
				if (closed || session.closed) return { ok: false, reason: "STORE_CLOSED" };
				if (poisoned) return { ok: false, reason: "STORE_POISONED" };
				try {
					const res = readCachedAheRetirementImage(parsed.value);
					if (!res.ok) return res;
					if (res.value.control === null) return { ok: false as const, reason: "INVALID_ARGUMENT" as const };
					return {
						ok: true as const,
						value: Object.freeze({
							control: res.value.control,
							head: res.value.head,
							imageDigest: res.value.imageDigest,
							metadataBytes: res.value.metadataBytes,
						}),
					};
				} catch (cause) {
					if (cause instanceof BoundedReadBudgetError) return { ok: false, reason: "READ_BUDGET_EXCEEDED" };
					if (cause instanceof PersistedStorageError) {
						poisoned = true;
						return { ok: false, reason: cause.reason };
					}
					return { ok: false, reason: "SUBSTRATE_FAILURE", cause };
				}
			}),
		readRetirementAdmissionImage: (objectId: StorageObjectId): Promise<StoreResult<AheRetirementAdmissionImage>> =>
			syncPromise(() => {
				const parsed = parseStorageObjectId(objectId);
				if (!parsed.ok) return { ok: false, reason: "INVALID_ARGUMENT" };
				if (closed || session.closed) return { ok: false, reason: "STORE_CLOSED" };
				if (poisoned) return { ok: false, reason: "STORE_POISONED" };
				try {
					return readCachedAheRetirementImage(parsed.value);
				} catch (cause) {
					if (cause instanceof BoundedReadBudgetError) return { ok: false, reason: "READ_BUDGET_EXCEEDED" };
					if (cause instanceof PersistedStorageError) {
						poisoned = true;
						return { ok: false, reason: cause.reason };
					}
					return { ok: false, reason: "SUBSTRATE_FAILURE", cause };
				}
			}),
		acquireNativeReadReservation: (input) => readReservations.acquire(input),
		close: async (): Promise<void> => {
			if (closed) return;
			closed = true;
			await readReservations.releaseAll();
			recoveryCertificates.clear();
			aheRetirementImageCache.clear();
			boundedReadCache.clear();
			boundedReadCacheBytes = 0;
			readCommandCache.clear();
			readCommandCacheBytes = 0;
			session.releaseRef();
		},
	};

	Object.defineProperty(storeObj, AHE_STAGED_GENERATION_BATCH_SYMBOL, {
		configurable: false,
		enumerable: false,
		value: commitStagedGenerationBatch,
		writable: false,
	});

	bindAheReclamationMaintenance(storeObj as AheDurableStore, {
		reclaimClosedEpoch: async (rawInput) => {
			if (closed || session.closed) throw createAheReclamationError("AHE_RECLAMATION_STORE_CLOSED", "store closed");
			if (poisoned) throw createAheReclamationError("AHE_RECLAMATION_STORE_POISONED", "store poisoned");
			return session.runWrite(["ahe"], (db) => applyAheReclamationInTx(db, rawInput, false));
		},
	});

	aheSessions.set(
		storeObj,
		Object.freeze({
			session,
			isClosed: () => closed,
			acquireRetirementInTx: (objectId, tx) => acquireRetirementControlWithTx(objectId, tx),
		})
	);
	return storeObj;
}
