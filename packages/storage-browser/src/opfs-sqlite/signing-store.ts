import { compareBytes, decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { canonicalWidth } from "@ts-drp/canonical/exact";
import {
	copyCreatorCloseEvidenceRecord,
	type CreatorCloseEvidencePhase,
	type CreatorCloseEvidenceRecord,
	type CreatorCloseEvidenceStore,
	mintCreatorCloseEvidenceStore,
} from "@ts-drp/seal/internal/creator-close-intent";
import {
	captureSigningRetirementDataImage,
	consumeSealDetailRetirementIntent,
	consumeSealRoundChangeIntent,
	consumeSealSoloBatchIntent,
	consumeSealVoteIntent,
	copyStoredSealCarrier as copiedCarrier,
	copyStoredPendingVoteRow as copiedPendingRow,
	copyStoredCreatorCloseEvidenceRecord,
	copyStoredPeerSealEvidence,
	createSigningStorageCodec,
	evidenceSafeRevision,
	storedSealExactBytes as exactBytes,
	mintSealStorePort,
	type PeerSealEvidence,
	type PendingVoteRow,
	storedSealPlainRecord as plainRecord,
	releaseCapturedSigningRetirementDataImage,
	resolveSealVoterEnrollment,
	storedSealSafeNonnegative as safeNonnegative,
	sameStoredCreatorCloseEvidenceRecord,
	sameStoredPeerSealEvidence,
	type SealDetailRetirementResult,
	type SealStorePort,
	SIGNING_DETAIL_RETIREMENT_BATCH_ROWS,
	type SigningDependencyObservation,
	type SigningEvidenceRetirementPlan,
	type SigningNativeRead,
	type SigningRetirementControl,
	signingRetirementDrainFields,
	signingRetirementFrameDigest,
	signingRetirementMetadataFields,
	type SigningRetirementObservation,
	type SigningRetirementPreparation,
	type SigningRetirementResult,
	signingRetirementStorageMetaRow,
	type SigningSummaryRetirementPlan,
	storedCreatorEvidenceQcRound,
	storedPeerSealEvidenceFromRow,
	storedPeerSealIdentity,
	storedSealQcContainsVote,
	storedSealVoteKey as voteKey,
} from "@ts-drp/seal/internal/storage-port";
import { AHE_BOUNDED_READ_LIMITS as LIMITS } from "@ts-drp/storage";
import {
	roomRetentionControlDigest,
	type RoomRetentionLabels,
	type RoomRetentionProofBook,
	RoomRetentionRefusal,
	roomRetentionRowDigest,
	type RoomRetentionSelection,
} from "@ts-drp/storage/room-head";

import { bytesToHex, OpfsSqliteError, type SqliteSyncDb } from "./engine.js";
import {
	acquireOpfsRoomSession,
	OPFS_ROOM_TABLES,
	type OpfsRetirementTransaction,
	type OpfsRoomDatabaseSession,
} from "./room-database.js";
import {
	retentionStale,
	retentionValueDigest,
	type RoomRetentionDraftDelete,
	type RoomRetentionSectionDraft,
	type RoomRetentionTarget,
} from "../internal/room-retention.js";
import type { SoloSealBatchInput, SoloSealBatchResult } from "../internal/seal-vote-store.js";

export type OpfsSigningTable = "signerState" | "sealEvidence" | "voteSlots" | "voteOutbox";
export type OpfsSigningKey = readonly [string, number, string] | readonly [string, number, number, string, string];

const TABLES: readonly OpfsSigningTable[] = ["signerState", "sealEvidence", "voteSlots", "voteOutbox"];
const codec = createSigningStorageCodec(LIMITS);
const IMAGE_LIMITS = Object.freeze({ maxBytes: LIMITS.maxUnionBytes, maxDepth: 128, maxItems: 65_536 });
const DIGEST_HEX = /^[0-9a-f]{64}$/u;

const signingSessions = new WeakMap<
	object,
	Readonly<{ session: OpfsRoomDatabaseSession; incarnation: string; isClosed(): boolean }>
>();

/**
 * @param store - Signing capability to resolve.
 * @param databaseName - Expected room database name.
 * @returns The matching live session and incarnation, if available.
 */
export function resolveOpfsRoomSigningSession(
	store: unknown,
	databaseName: string
): Readonly<{ session: OpfsRoomDatabaseSession; incarnation: string }> | undefined {
	if (store === null || typeof store !== "object") return undefined;
	const entry = signingSessions.get(store);
	if (entry === undefined || entry.isClosed() || entry.session.databaseName !== databaseName) return undefined;
	return { session: entry.session, incarnation: entry.incarnation };
}

function compareKeys(a: OpfsSigningKey, b: OpfsSigningKey): number {
	for (let i = 0; i < a.length; i++) {
		const left = a[i];
		const right = b[i];
		if (left === right) continue;
		return left < right ? -1 : 1;
	}
	return 0;
}

function getSigningRow(db: SqliteSyncDb, table: OpfsSigningTable, key: OpfsSigningKey): unknown {
	const keyBytes = encodeCanonical(key, IMAGE_LIMITS);
	const row = db
		.prepare(`SELECT value FROM ${OPFS_ROOM_TABLES.signing.rows} WHERE family = ? AND row_key = ?`)
		.get(table, keyBytes);
	if (row === undefined) return undefined;
	if (!(row.value instanceof Uint8Array)) throw new OpfsSqliteError("STORAGE_CORRUPT", "signing row corrupt");
	return decodeCanonical(row.value, IMAGE_LIMITS);
}

function putSigningRow(
	db: SqliteSyncDb,
	table: OpfsSigningTable,
	key: OpfsSigningKey,
	value: unknown,
	addOnly = false
): void {
	const keyBytes = encodeCanonical(key, IMAGE_LIMITS);
	const valBytes = encodeCanonical(value, IMAGE_LIMITS);
	const sql = addOnly
		? `INSERT INTO ${OPFS_ROOM_TABLES.signing.rows} (family, object_id, epoch, row_key, value) VALUES (?, ?, ?, ?, ?)`
		: `INSERT INTO ${OPFS_ROOM_TABLES.signing.rows} (family, object_id, epoch, row_key, value) VALUES (?, ?, ?, ?, ?) ON CONFLICT(family, row_key) DO UPDATE SET object_id=excluded.object_id, epoch=excluded.epoch, value=excluded.value`;
	db.prepare(sql).run(table, key[0], key[1], keyBytes, valBytes);
}

function deleteSigningRow(db: SqliteSyncDb, table: OpfsSigningTable, key: OpfsSigningKey): number {
	const keyBytes = encodeCanonical(key, IMAGE_LIMITS);
	return db
		.prepare(`DELETE FROM ${OPFS_ROOM_TABLES.signing.rows} WHERE family = ? AND row_key = ?`)
		.run(table, keyBytes).changes;
}

function listSigningRows(
	db: SqliteSyncDb,
	table: OpfsSigningTable,
	objectId?: string
): Array<Readonly<{ key: OpfsSigningKey; value: unknown }>> {
	const rows =
		objectId === undefined
			? db.prepare(`SELECT row_key, value FROM ${OPFS_ROOM_TABLES.signing.rows} WHERE family = ?`).all(table)
			: db
					.prepare(`SELECT row_key, value FROM ${OPFS_ROOM_TABLES.signing.rows} WHERE family = ? AND object_id = ?`)
					.all(table, objectId);
	const decoded = rows.map((r) => {
		if (!(r.row_key instanceof Uint8Array) || !(r.value instanceof Uint8Array)) {
			throw new OpfsSqliteError("STORAGE_CORRUPT", "signing row bytes invalid");
		}
		return Object.freeze({
			key: decodeCanonical(r.row_key, IMAGE_LIMITS) as OpfsSigningKey,
			value: decodeCanonical(r.value, IMAGE_LIMITS),
		});
	});
	decoded.sort((a, b) => compareKeys(a.key, b.key));
	return decoded;
}

function getSigningMeta(db: SqliteSyncDb, key: string): unknown {
	const row = db.prepare(`SELECT value FROM ${OPFS_ROOM_TABLES.signing.meta} WHERE key = ?`).get(key);
	if (row === undefined) return undefined;
	if (!(row.value instanceof Uint8Array)) throw new OpfsSqliteError("STORAGE_CORRUPT", "signing_meta corrupt");
	return decodeCanonical(row.value, IMAGE_LIMITS);
}

function putSigningMeta(db: SqliteSyncDb, key: string, value: unknown): void {
	db.prepare(
		`INSERT INTO ${OPFS_ROOM_TABLES.signing.meta} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`
	).run(key, encodeCanonical(value, IMAGE_LIMITS));
}

function readSigningControl(db: SqliteSyncDb, objectId: string, incarnation: string): SigningRetirementControl {
	const key = codec.keyFor(objectId);
	const raw = getSigningMeta(db, key);
	if (raw === undefined) return codec.idle(objectId, incarnation);
	const row = codec.record(raw, ["key", "value"]);
	if (row.key !== key) throw new Error("INVALID_SIGNING_CONTROL");
	return codec.control(row.value, objectId, incarnation);
}

function signingMutationRefusal(
	db: SqliteSyncDb,
	objectId: string,
	epoch: number,
	incarnation: string
): string | undefined {
	const current = readSigningControl(db, objectId, incarnation);
	if (
		codec.summaryMaintenancePending(current) ||
		(current.drain != null && current.drain.cursor < current.drain.plan.entries.length)
	) {
		return "SIGNING_MAINTENANCE_DEBT";
	}
	if (codec.retired(current.completed, epoch)) return "SIGNING_RETIRED";
	if (codec.retired(current.active?.preparation ?? null, epoch)) return "RETIREMENT_FENCED";
	return undefined;
}

function readSigningFrontier(
	db: SqliteSyncDb,
	scope: Readonly<{ objectId: string; epoch: number; signerId: string }>
): number {
	const state = getSigningRow(db, "signerState", [scope.objectId, scope.epoch, scope.signerId]);
	if (state === undefined) return 0;
	if (
		!codec.plainRecord(state) ||
		state.objectId !== scope.objectId ||
		state.epoch !== scope.epoch ||
		state.signerId !== scope.signerId ||
		!codec.safe(state.enteredRound) ||
		!codec.safe(state.revision)
	) {
		throw new Error("INVALID_SIGNING_FRONTIER");
	}
	const floor = state.retiredBeforeRound === undefined ? 0 : state.retiredBeforeRound;
	if (!codec.safe(floor) || floor > state.enteredRound) throw new Error("INVALID_SIGNING_FRONTIER");
	return floor;
}

export interface OpfsSigningImage {
	readonly data: ReturnType<typeof captureSigningRetirementDataImage>;
	readonly frames: readonly Uint8Array[];
	readonly control: SigningRetirementControl;
	readonly digest: string;
	readonly dataDigest: string;
	readonly logicalBytes: number;
	readonly controlBytes: number;
	readonly pendingEpochs: readonly number[];
}

/**
 * @param db - Open SQLite database.
 * @param objectId - Object whose signing history is read.
 * @param incarnation - Expected storage incarnation.
 * @param allowAbsent - Whether the signing state may be absent.
 * @returns The current signing image for the object.
 */
export function loadOpfsSigningImage(
	db: SqliteSyncDb,
	objectId: string,
	incarnation: string,
	allowAbsent = false
): OpfsSigningImage {
	const control = readSigningControl(db, objectId, incarnation);
	const frames: Uint8Array[] = [];
	const pendingEpochs: number[] = [];
	let logicalBytes = 0;
	let controlBytes = 0;
	let count = 0;
	let present = false;

	const add = (table: string, key: unknown, value: unknown): void => {
		if (++count > 65_536) throw new Error("SIGNING_IMAGE_COUNT_FULL");
		const bytes = encodeCanonical([table, key, value], {
			...IMAGE_LIMITS,
			maxBytes: LIMITS.maxUnionBytes - logicalBytes,
		});
		logicalBytes += bytes.byteLength;
		frames.push(bytes);
		if (table === "storageMeta" && key === codec.keyFor(objectId)) controlBytes = bytes.byteLength;
	};

	for (const key of ["incarnation", `ahe-retirement:${objectId}`, codec.keyFor(objectId)]) {
		add("storageMeta", key, getSigningMeta(db, key) ?? null);
	}
	for (const table of TABLES) {
		for (const { key, value } of listSigningRows(db, table, objectId)) {
			if (
				!codec.plainRecord(value) ||
				value.objectId !== objectId ||
				value.epoch !== key[1] ||
				value.signerId !== key[key.length - 1]
			) {
				throw new Error("INVALID_SIGNING_ADDRESS");
			}
			add(table, key, value);
			present = true;
			if (table === "voteOutbox" && value.dispatched !== true) pendingEpochs.push(key[1]);
		}
	}
	if (!present && !allowAbsent) throw new Error("SIGNING_ADDRESS_ABSENT");
	const digest = bytesToHex(hashDomain("ts-drp/signing-native-image/v1", ...frames));
	const data = captureSigningRetirementDataImage(frames, objectId);
	return Object.freeze({
		control,
		get frames() {
			return data.readExactCanonicalRows();
		},
		logicalBytes,
		controlBytes,
		pendingEpochs: Object.freeze(pendingEpochs),
		digest,
		dataDigest: data.digest(),
		data,
	});
}

// ============================================================================
// Signing Room Retention Section
// ============================================================================

/**
 * @param input - Database and retention selection.
 * @returns The signing portion of the retention plan.
 */
export async function prepareOpfsSigningRetentionSection(
	input: Readonly<{
		db: SqliteSyncDb;
		incarnation: string;
		selection: RoomRetentionSelection;
		book: RoomRetentionProofBook;
	}>
): Promise<RoomRetentionSectionDraft> {
	const { db, incarnation, selection, book } = input;
	const objectId = selection.objectId;
	const through = selection.throughEpoch;
	const chosen = selection.signing;

	let section: RoomRetentionSectionDraft;
	let actual: OpfsSigningImage;
	try {
		actual = loadOpfsSigningImage(db, objectId, incarnation, true);
	} catch (cause) {
		const message = cause instanceof Error ? cause.message : "";
		if (message.includes("FULL")) throw new RoomRetentionRefusal("RETENTION_CAPACITY", "signing:image");
		throw new RoomRetentionRefusal("RETENTION_CORRUPT", "signing:image");
	}
	try {
		book.charge("signing", actual.logicalBytes);
		const old = actual.control;
		if (old.active !== null) retentionStale("signing:active");
		if (codec.summaryMaintenancePending(old)) retentionStale("signing:summary-debt");
		if (old.drain != null && old.drain.cursor < old.drain.plan.entries.length) retentionStale("signing:drain");

		const bytes = actual.data.readExactCanonicalRows();
		const selections = actual.data.frames;
		const controlKey = codec.keyFor(objectId);
		let base: string | undefined;
		let controlFrame: Uint8Array | undefined;
		const byAddress = new Map<string, number>();
		for (const frame of selections) {
			if (frame.addressKey !== undefined) {
				byAddress.set(frame.addressKey, frame.index);
				continue;
			}
			const decoded = decodeCanonical(bytes[frame.index], IMAGE_LIMITS) as unknown[];
			if (decoded[1] === controlKey) {
				base = roomRetentionRowDigest(bytes[frame.index]);
				controlFrame = bytes[frame.index];
			}
		}
		if (base === undefined || controlFrame === undefined) {
			throw new RoomRetentionRefusal("RETENTION_CORRUPT", "signing:control-frame");
		}
		const address = (storeName: string, key: readonly (string | number)[]): string =>
			Array.from(encodeCanonical([storeName, key], IMAGE_LIMITS)).join(",");
		const deletes: RoomRetentionDraftDelete[] = [];
		const named = new Set<string>();
		const removed = new Set<number>();

		const verify = (
			storeName: string,
			key: readonly (string | number)[],
			frameDigest: string
		): Readonly<Record<string, unknown>> => {
			const id = address(storeName, key);
			if (named.has(id)) retentionStale("signing:duplicate");
			named.add(id);
			const index = byAddress.get(id);
			if (index === undefined) retentionStale("signing:row-missing");
			const frame = bytes[index];
			if (signingRetirementFrameDigest(frame) !== frameDigest) retentionStale("signing:row-changed");
			const row = (decodeCanonical(frame, IMAGE_LIMITS) as unknown[])[2];
			if (!codec.plainRecord(row) || row.objectId !== objectId || row.epoch !== key[1]) {
				throw new RoomRetentionRefusal("RETENTION_CORRUPT", "signing:row");
			}
			removed.add(index);
			deletes.push(
				Object.freeze({ store: storeName, key: Object.freeze([...key]), digest: roomRetentionRowDigest(frame) })
			);
			return row;
		};

		const evidenceEpochs = new Set<number>();
		for (const entry of chosen.evidence) {
			const key = entry.key;
			if (!Array.isArray(key) || key.length !== 3 || key[0] !== objectId || !codec.safe(key[1]) || key[1] > through) {
				retentionStale("signing:evidence-key");
			}
			const row = verify("sealEvidence", key, entry.frameDigest);
			if (
				row.signerId !== key[2] ||
				row.phase !== "finalized" ||
				row.peerEvidence !== undefined ||
				row.storageIncarnation !== incarnation ||
				row.revision !== entry.revision
			) {
				retentionStale("signing:evidence-row");
			}
			evidenceEpochs.add(key[1]);
		}

		const summaryEpochs = new Set<number>();
		for (const entry of chosen.summaries) {
			const key = entry.key;
			const short = entry.store === "signerState";
			if (
				!["signerState", "voteSlots", "voteOutbox"].includes(entry.store) ||
				!Array.isArray(key) ||
				key.length !== (short ? 3 : 5) ||
				key[0] !== objectId ||
				!codec.safe(key[1]) ||
				key[1] > through ||
				!(evidenceEpochs.has(key[1]) || codec.retired(old.completed, key[1]))
			) {
				retentionStale("signing:summary-key");
			}
			const row = verify(entry.store, key, entry.frameDigest);
			if (
				row.signerId !== key[short ? 2 : 4] ||
				(short && (row.highestPrepareQC == null || row.finalizedCommitQC == null))
			) {
				retentionStale("signing:summary-row");
			}
			summaryEpochs.add(key[1] as number);
		}

		for (const frame of selections) {
			if (frame.addressKey === undefined || frame.epoch === undefined || frame.store === "storageMeta") continue;
			if (evidenceEpochs.has(frame.epoch) && frame.store === "sealEvidence" && !removed.has(frame.index)) {
				retentionStale("signing:evidence-census");
			}
			if (summaryEpochs.has(frame.epoch) && !removed.has(frame.index)) retentionStale("signing:summary-census");
		}

		const prior = old.completed;
		const protectedEpochs = [
			...new Set(
				selections.flatMap((frame) =>
					frame.addressKey !== undefined &&
					frame.store !== "storageMeta" &&
					frame.epoch !== undefined &&
					frame.epoch <= through &&
					!evidenceEpochs.has(frame.epoch) &&
					(prior === null || frame.epoch > prior.throughEpoch || prior.protectedEpochs.includes(frame.epoch))
						? [frame.epoch]
						: []
				)
			),
		].sort((a, b) => a - b);

		const retires = (epoch: number): boolean => epoch <= through && !protectedEpochs.includes(epoch);
		if (actual.pendingEpochs.some(retires)) retentionStale("signing:dispatch-debt");

		let removedBytes = 0;
		for (const frame of selections) if (removed.has(frame.index)) removedBytes += frame.byteLength;
		const imageDigest = actual.digest;
		const logicalBytes = actual.logicalBytes;
		const controlBytes = actual.controlBytes;

		section = Object.freeze({
			owner: "signing" as const,
			base,
			control: roomRetentionControlDigest(controlFrame),
			through,
			deletes: Object.freeze(deletes),
			rewrites: Object.freeze([]),
			compose: async (labels: RoomRetentionLabels): Promise<RoomRetentionTarget> => {
				let row: Readonly<{ key: string; value: SigningRetirementControl }>;
				try {
					const proposed = codec.preparation(
						{
							throughEpoch: through,
							protectedEpochs,
							decisionDigest: labels.decisionDigest,
							sourceProofDigest: labels.sourceProofDigest,
						},
						objectId
					);
					if (!codec.monotone(old.completed, proposed)) retentionStale("signing:monotone");
					if (old.revision >= Number.MAX_SAFE_INTEGER - 1 || old.sequence === Number.MAX_SAFE_INTEGER) {
						retentionStale("signing:revision");
					}
					const prepared = codec.control(
						signingRetirementMetadataFields(old, "prepare", proposed, imageDigest),
						objectId,
						incarnation
					);
					const committed = codec.control(
						signingRetirementMetadataFields(prepared, "commit", undefined, imageDigest),
						objectId,
						incarnation
					);
					row = signingRetirementStorageMetaRow(objectId, committed);
				} catch (cause) {
					if (cause instanceof RoomRetentionRefusal) throw cause;
					retentionStale("signing:transition");
				}
				const width = canonicalWidth(["storageMeta", row.key, row], codec.controlLimits);
				if (logicalBytes - controlBytes - removedBytes + width > LIMITS.maxUnionBytes) {
					throw new RoomRetentionRefusal("RETENTION_CAPACITY", "signing:union");
				}
				return Promise.resolve(
					Object.freeze({
						value: row,
						digest: retentionValueDigest("storageMeta", row.key, row),
						control: roomRetentionControlDigest(encodeCanonical(["storageMeta", row.key, row], codec.controlLimits)),
					})
				);
			},
			write: async (target: RoomRetentionTarget, writeBook: RoomRetentionProofBook): Promise<void> => {
				for (const row of deletes) {
					writeBook.write({ kind: "delete", owner: "signing", store: row.store });
					if (deleteSigningRow(db, row.store as OpfsSigningTable, row.key as OpfsSigningKey) !== 1) {
						throw new RoomRetentionRefusal("RETENTION_CORRUPT", "signing:delete-count");
					}
				}
				writeBook.write({ kind: "control", owner: "signing" });
				const metaRow = target.value as Readonly<{ key: string; value: SigningRetirementControl }>;
				putSigningMeta(db, metaRow.key, metaRow);
				return Promise.resolve();
			},
		});
	} finally {
		releaseCapturedSigningRetirementDataImage(actual.data);
	}
	return Promise.resolve(section);
}

// ============================================================================
// Retirement Observation Builder
// ============================================================================

function checkOpfsSigningScopeInTx(
	db: SqliteSyncDb,
	objectId: string,
	incarnation: string,
	input: Readonly<{ epoch: number; round: number; signerId: string }>
): Readonly<{ ok: true } | { ok: false; reason: string }> {
	if (
		!safeNonnegative(input.epoch) ||
		!safeNonnegative(input.round) ||
		typeof input.signerId !== "string" ||
		input.signerId.length === 0 ||
		input.signerId.includes("\0")
	) {
		throw new TypeError("INVALID_SIGNING_SCOPE");
	}
	let refusal: string | undefined;
	try {
		refusal = signingMutationRefusal(db, objectId, input.epoch, incarnation);
	} catch (cause) {
		if (cause instanceof Error && cause.message === "STORAGE_LOSS") {
			return Object.freeze({ ok: false as const, reason: "STORAGE_LOSS" });
		}
		throw cause;
	}
	if (refusal !== undefined) return Object.freeze({ ok: false as const, reason: refusal });
	const floor = readSigningFrontier(db, { objectId, epoch: input.epoch, signerId: input.signerId });
	return input.round < floor
		? Object.freeze({ ok: false as const, reason: "SIGNING_RETIRED" })
		: Object.freeze({ ok: true as const });
}

interface CachedSigningRawImage {
	readonly revision: number;
	readonly control: SigningRetirementControl;
	readonly rawFrames: readonly Uint8Array[];
	readonly digest: string;
	readonly logicalBytes: number;
	readonly controlBytes: number;
	readonly pendingEpochs: readonly number[];
	readonly present: boolean;
}

const signingImageMemo = new WeakMap<OpfsRoomDatabaseSession, Map<string, CachedSigningRawImage>>();

function loadCachedOpfsSigningImage(
	session: OpfsRoomDatabaseSession,
	objectId: string,
	incarnation: string,
	allowAbsent = false
): OpfsSigningImage {
	if (session.inTransaction) {
		return session.runReadSync((db) => loadOpfsSigningImage(db, objectId, incarnation, allowAbsent));
	}
	const currentRev = session.ownerRevision("signing");
	const cacheKey = `${objectId}\0${incarnation}`;
	let byKey = signingImageMemo.get(session);
	if (byKey === undefined) {
		byKey = new Map();
		signingImageMemo.set(session, byKey);
	}
	let cached = byKey.get(cacheKey);
	if (cached === undefined || cached.revision !== currentRev) {
		cached = session.runReadSync((db): CachedSigningRawImage => {
			const control = readSigningControl(db, objectId, incarnation);
			const frames: Uint8Array[] = [];
			const pendingEpochs: number[] = [];
			let logicalBytes = 0;
			let controlBytes = 0;
			let count = 0;
			let present = false;

			const add = (table: string, key: unknown, value: unknown): void => {
				if (++count > 65_536) throw new Error("SIGNING_IMAGE_COUNT_FULL");
				const bytes = encodeCanonical([table, key, value], {
					...IMAGE_LIMITS,
					maxBytes: LIMITS.maxUnionBytes - logicalBytes,
				});
				logicalBytes += bytes.byteLength;
				frames.push(bytes);
				if (table === "storageMeta" && key === codec.keyFor(objectId)) controlBytes = bytes.byteLength;
			};

			for (const key of ["incarnation", `ahe-retirement:${objectId}`, codec.keyFor(objectId)]) {
				add("storageMeta", key, getSigningMeta(db, key) ?? null);
			}
			for (const table of TABLES) {
				for (const { key, value } of listSigningRows(db, table, objectId)) {
					if (
						!codec.plainRecord(value) ||
						value.objectId !== objectId ||
						value.epoch !== key[1] ||
						value.signerId !== key[key.length - 1]
					) {
						throw new Error("INVALID_SIGNING_ADDRESS");
					}
					add(table, key, value);
					present = true;
					if (table === "voteOutbox" && value.dispatched !== true) pendingEpochs.push(key[1]);
				}
			}
			const digest = bytesToHex(hashDomain("ts-drp/signing-native-image/v1", ...frames));
			return Object.freeze({
				revision: currentRev,
				control,
				rawFrames: Object.freeze(frames),
				digest,
				logicalBytes,
				controlBytes,
				pendingEpochs: Object.freeze(pendingEpochs),
				present,
			});
		});
		byKey.set(cacheKey, cached);
	}
	if (!cached.present && !allowAbsent) throw new Error("SIGNING_ADDRESS_ABSENT");
	const data = captureSigningRetirementDataImage(
		cached.rawFrames.map((frame) => new Uint8Array(frame)),
		objectId
	);
	return Object.freeze({
		control: cached.control,
		get frames() {
			return data.readExactCanonicalRows();
		},
		logicalBytes: cached.logicalBytes,
		controlBytes: cached.controlBytes,
		pendingEpochs: cached.pendingEpochs,
		digest: cached.digest,
		dataDigest: data.digest(),
		data,
	});
}

/**
 * @param session - Shared database session.
 * @param incarnation - Expected storage incarnation.
 * @param input - Object whose signing state is observed.
 * @param allowAbsent - Whether the signing state may be absent.
 * @param tx - Optional active retirement transaction.
 * @param store - Signing capability to resolve.
 * @param acquireReservation - Acquires a read reservation for the observation.
 * @returns A reservation-backed observation for retirement.
 */
export async function acquireOpfsSigningRetirementObservation(
	session: OpfsRoomDatabaseSession,
	incarnation: string,
	input: Readonly<{ objectId: string }>,
	allowAbsent = false,
	tx?: OpfsRetirementTransaction,
	store?: unknown,
	acquireReservation?: (input: unknown) => Promise<Readonly<{ check(): Promise<void>; release(): Promise<void> }>>
): Promise<SigningRetirementObservation> {
	const objectId = input.objectId;
	const storeEntry =
		store !== undefined && typeof store === "object" && store !== null ? signingSessions.get(store) : undefined;
	const isStoreClosed = (): boolean => storeEntry !== undefined && storeEntry.isClosed();
	if (isStoreClosed()) throw new Error("STORE_CLOSED");

	let image: OpfsSigningImage;
	let pinnedEpoch: number | undefined;
	let reservation: Readonly<{ check(): Promise<void>; release(): Promise<void> }>;
	if (tx !== undefined) {
		image = await tx.runRead((db) => loadOpfsSigningImage(db, objectId, incarnation, allowAbsent));
		pinnedEpoch = tx.captureTxEpoch();
		reservation = Object.freeze({
			check: async (): Promise<void> => {
				if (isStoreClosed() || pinnedEpoch === undefined || !tx.isTxEpochCurrent(pinnedEpoch))
					return Promise.reject(new Error("NATIVE_READ_RESERVATION_STALE"));
				return Promise.resolve();
			},
			release: (): Promise<void> => Promise.resolve(),
		});
	} else {
		const rawReservation = await (acquireReservation !== undefined
			? acquireReservation({ objectId })
			: session.acquireNativeReadReservation("signing", { objectId }));
		let loadedImage: OpfsSigningImage | undefined;
		try {
			loadedImage = loadCachedOpfsSigningImage(session, objectId, incarnation, allowAbsent);
			await rawReservation.check();
		} catch (error) {
			if (loadedImage !== undefined) releaseCapturedSigningRetirementDataImage(loadedImage.data);
			await rawReservation.release().catch(() => undefined);
			throw error;
		}
		image = loadedImage;
		reservation = rawReservation;
	}
	const runWrite = <T>(fn: (db: SqliteSyncDb) => T): Promise<T> =>
		tx !== undefined ? tx.runWrite(["signing"], fn) : session.runWrite(["signing"], fn);
	const runReadSync = <T>(fn: (db: SqliteSyncDb) => T): T =>
		tx !== undefined ? tx.runReadSync(fn) : session.runReadSync(fn);
	let live = true;
	let used = false;
	let releaseTask: Promise<void> | undefined;
	const release = (): Promise<void> => {
		live = false;
		releaseCapturedSigningRetirementDataImage(image.data);
		return (releaseTask ??= reservation.release());
	};
	const mutateControl = async (
		kind: "prepare" | "abort" | "commit",
		expected: SigningRetirementControl,
		prep?: SigningRetirementPreparation
	): Promise<SigningRetirementResult> => {
		if (!live || used) return Object.freeze({ ok: false as const, reason: "READ_RELEASED" });
		used = true;
		await release();
		if (session.closed || isStoreClosed()) return Object.freeze({ ok: false as const, reason: "STORE_CLOSED" });
		if (tx !== undefined && (pinnedEpoch === undefined || !tx.isTxEpochCurrent(pinnedEpoch))) {
			return Object.freeze({ ok: false as const, reason: "STALE_RETIREMENT_CONTROL" });
		}
		return runWrite((db) => {
			const actual = loadOpfsSigningImage(db, objectId, incarnation, allowAbsent);
			try {
				if (actual.digest !== image.digest) {
					return Object.freeze({ ok: false as const, reason: "NATIVE_IMAGE_CHANGED" });
				}
				const current = actual.control;
				if (current.revision !== expected.revision || current.sequence !== expected.sequence) {
					return Object.freeze({ ok: false as const, reason: "STALE_RETIREMENT_CONTROL" });
				}
				const next = codec.control(
					signingRetirementMetadataFields(current, kind, kind === "prepare" ? prep : undefined, actual.digest),
					objectId,
					incarnation
				);
				const row = signingRetirementStorageMetaRow(objectId, next);
				putSigningMeta(db, row.key, row);
				return Object.freeze({ ok: true as const, control: next });
			} finally {
				releaseCapturedSigningRetirementDataImage(actual.data);
			}
		});
	};
	const mutateDrain = async (
		kind: "begin" | "batch",
		rawPlan?: SigningEvidenceRetirementPlan | SigningSummaryRetirementPlan
	): Promise<SigningRetirementResult> => {
		if (!live || used) return Object.freeze({ ok: false as const, reason: "READ_RELEASED" });
		used = true;
		await release();
		if (session.closed || isStoreClosed()) return Object.freeze({ ok: false as const, reason: "STORE_CLOSED" });
		if (tx !== undefined && (pinnedEpoch === undefined || !tx.isTxEpochCurrent(pinnedEpoch))) {
			return Object.freeze({ ok: false as const, reason: "STALE_RETIREMENT_CONTROL" });
		}
		return runWrite((db) => {
			const actual = loadOpfsSigningImage(db, objectId, incarnation, allowAbsent);
			try {
				if (actual.digest !== image.digest) {
					return Object.freeze({ ok: false as const, reason: "NATIVE_IMAGE_CHANGED" });
				}
				const old = actual.control;
				const plan = kind === "begin" ? rawPlan : old.drain?.plan;
				if (plan === undefined) return Object.freeze({ ok: false as const, reason: "ILLEGAL_TRANSITION" });
				const state = old.drain;
				const cursor = state?.cursor ?? 0;
				const batches = state?.batches ?? 0;
				if (kind === "batch" && cursor === plan.entries.length) {
					return Object.freeze({ ok: true as const, control: old });
				}
				const removed = new Set<string>();
				const nextCursor =
					kind === "begin" ? 0 : Math.min(cursor + SIGNING_DETAIL_RETIREMENT_BATCH_ROWS, plan.entries.length);
				for (let idx = cursor; idx < nextCursor; idx++) {
					const entry = plan.entries[idx];
					const storeName: OpfsSigningTable = "store" in entry ? (entry.store as OpfsSigningTable) : "sealEvidence";
					deleteSigningRow(db, storeName, entry.key as unknown as OpfsSigningKey);
					removed.add(Array.from(encodeCanonical([storeName, entry.key], IMAGE_LIMITS)).join(","));
				}
				const excluded = new Set<number>();
				for (const frame of actual.data.frames) {
					if (frame.addressKey !== undefined && removed.has(frame.addressKey)) {
						excluded.add(frame.index);
					}
				}
				const next = codec.control(
					signingRetirementDrainFields(
						old,
						plan,
						nextCursor,
						kind === "begin" ? 0 : batches + 1,
						actual.data.digest(excluded)
					),
					objectId,
					incarnation
				);
				const row = signingRetirementStorageMetaRow(objectId, next);
				putSigningMeta(db, row.key, row);
				return Object.freeze({ ok: true as const, control: next });
			} finally {
				releaseCapturedSigningRetirementDataImage(actual.data);
			}
		});
	};
	const observation: SigningRetirementObservation = Object.freeze({
		control: image.control,
		imageDigest: image.digest,
		logicalBytes: image.logicalBytes,
		readExactCanonicalRows: function () {
			if (this !== observation) throw new TypeError("FOREIGN_SIGNING_OBSERVATION");
			if (!live || used || session.closed) throw new Error("READ_RELEASED");
			return image.data.readExactCanonicalRows();
		},
		readRetirementDataImage: function () {
			if (this !== observation) throw new TypeError("FOREIGN_SIGNING_OBSERVATION");
			if (!live || used || session.closed) throw new Error("READ_RELEASED");
			return image.data;
		},
		check: async function () {
			if (this !== observation) throw new TypeError("FOREIGN_SIGNING_OBSERVATION");
			if (!live || used) throw new Error("READ_RELEASED");
			await reservation.check();
		},
		checkSigningScope: async function (scopeInput: Readonly<{ epoch: number; round: number; signerId: string }>) {
			if (this !== observation) throw new TypeError("FOREIGN_SIGNING_OBSERVATION");
			if (!live || used) return Object.freeze({ ok: false as const, reason: "READ_RELEASED" });
			await reservation.check();
			const res = runReadSync((db) => checkOpfsSigningScopeInTx(db, objectId, incarnation, scopeInput));
			await reservation.check();
			return res;
		},
		release: function () {
			if (this !== observation) return Promise.reject(new TypeError("FOREIGN_SIGNING_OBSERVATION"));
			return release();
		},
		prepareFence: function (prep: SigningRetirementPreparation) {
			if (this !== observation) return Promise.reject(new TypeError("FOREIGN_SIGNING_OBSERVATION"));
			return mutateControl("prepare", image.control, prep);
		},
		abortPrepared: function () {
			if (this !== observation) return Promise.reject(new TypeError("FOREIGN_SIGNING_OBSERVATION"));
			return mutateControl("abort", image.control);
		},
		commitPrepared: function () {
			if (this !== observation) return Promise.reject(new TypeError("FOREIGN_SIGNING_OBSERVATION"));
			return mutateControl("commit", image.control);
		},
		beginEvidenceDrain: function (plan: SigningEvidenceRetirementPlan) {
			if (this !== observation) return Promise.reject(new TypeError("FOREIGN_SIGNING_OBSERVATION"));
			return mutateDrain("begin", plan);
		},
		beginSummaryDrain: function (plan: SigningSummaryRetirementPlan) {
			if (this !== observation) return Promise.reject(new TypeError("FOREIGN_SIGNING_OBSERVATION"));
			return mutateDrain("begin", plan);
		},
		drainEvidenceBatch: function () {
			if (this !== observation) return Promise.reject(new TypeError("FOREIGN_SIGNING_OBSERVATION"));
			return mutateDrain("batch");
		},
	});
	return observation;
}

async function acquireOpfsSigningDependencyObservation(
	session: OpfsRoomDatabaseSession,
	incarnation: string,
	input: Readonly<{ objectId: string }>,
	store?: unknown,
	acquireReservation?: (input: unknown) => Promise<Readonly<{ check(): Promise<void>; release(): Promise<void> }>>
): Promise<SigningDependencyObservation> {
	const obs = await acquireOpfsSigningRetirementObservation(
		session,
		incarnation,
		input,
		true,
		undefined,
		store,
		acquireReservation
	);
	const read: SigningDependencyObservation = Object.freeze({
		control: obs.control,
		imageDigest: obs.imageDigest,
		logicalBytes: obs.logicalBytes,
		readExactCanonicalRows: function () {
			if (this !== read) throw new TypeError("FOREIGN_SIGNING_OBSERVATION");
			return obs.readExactCanonicalRows();
		},
		readRetirementDataImage: function () {
			if (this !== read) throw new TypeError("FOREIGN_SIGNING_OBSERVATION");
			if (obs.readRetirementDataImage === undefined) throw new TypeError("missing retirement image reader");
			return obs.readRetirementDataImage();
		},
		check: function () {
			if (this !== read) return Promise.reject(new TypeError("FOREIGN_SIGNING_OBSERVATION"));
			return obs.check();
		},
		release: function () {
			if (this !== read) return Promise.reject(new TypeError("FOREIGN_SIGNING_OBSERVATION"));
			return obs.release();
		},
	});
	return read;
}

// ============================================================================
// Public OPFS Signing Store Constructors
// ============================================================================

type WritePeerEvidence = (
	input: Readonly<{ evidence: PeerSealEvidence }>
) => Promise<Readonly<{ ok: false; reason: string } | { ok: true; duplicate: boolean }>>;
type OpfsSigningStore = Readonly<{
	close(): Promise<void>;
	vote: Readonly<{ observation: Readonly<{ incarnation: string; pendingCount: number }>; store: SealStorePort }>;
	evidence: Readonly<{
		observation: Readonly<{ incarnation: string; evidenceCount: number }>;
		persistPeerEvidence: WritePeerEvidence;
		restorePeerEvidence: WritePeerEvidence;
		servePeerEvidence(
			input: Readonly<{ objectId: string; signerId: string; epoch?: number }>
		): Promise<PeerSealEvidence | null>;
		store: CreatorCloseEvidenceStore;
	}>;
}>;
/**
 * @param options - Room database configuration.
 * @returns The paired vote and evidence stores.
 */
export async function openOpfsBrowserRoomSealSigningStore(
	options: Readonly<{ databaseName: string }>
): Promise<OpfsSigningStore> {
	const session = await acquireOpfsRoomSession(options.databaseName);
	try {
		let closed = false;
		const incarnation = session.runReadSync(() => session.readIncarnation());
		const readReservations = session.createFacadeReadReservationTracker("signing");

		const assertOpen = (): void => {
			if (closed || session.closed) throw new OpfsSqliteError("STORE_CLOSED", "OPFS signing store is closed");
		};

		// ---- Evidence Facet ----
		const readAllEvidence = (): Promise<readonly CreatorCloseEvidenceRecord[]> => {
			assertOpen();
			return Promise.resolve(
				session.runReadSync((db) => {
					const authored: CreatorCloseEvidenceRecord[] = [];
					for (const { value } of listSigningRows(db, "sealEvidence")) {
						const copied = copyStoredCreatorCloseEvidenceRecord(value);
						if (copied !== undefined) authored.push(copied);
						else if (storedPeerSealEvidenceFromRow(value) === undefined) {
							throw new Error("invalid durable creator-close evidence");
						}
					}
					return Object.freeze(authored);
				})
			);
		};

		const putEvidence = async (
			record: CreatorCloseEvidenceRecord,
			expectedPhase: CreatorCloseEvidencePhase | null
		): Promise<Readonly<{ ok: true; duplicate: boolean } | { ok: false; reason: string }>> => {
			assertOpen();
			const copied = copyStoredCreatorCloseEvidenceRecord(record);
			if (copied === undefined || copied.storageIncarnation !== incarnation) {
				return Object.freeze({ ok: false as const, reason: "STORAGE_LOSS" });
			}
			return session.runWrite(["signing"], (db) => {
				const floor = readSigningFrontier(db, copied);
				const round = storedCreatorEvidenceQcRound(copied);
				const refusal = signingMutationRefusal(db, copied.objectId, copied.epoch, incarnation);
				if (refusal !== undefined || (floor > 0 && (round === undefined || round < floor))) {
					return Object.freeze({
						ok: false as const,
						reason: refusal ?? (round === undefined ? "UNCLASSIFIED_SIGNING_EVIDENCE" : "SIGNING_RETIRED"),
					});
				}
				const key = [copied.objectId, copied.epoch, copied.signerId] as const;
				const existing = copyStoredCreatorCloseEvidenceRecord(getSigningRow(db, "sealEvidence", key));
				if (existing !== undefined && sameStoredCreatorCloseEvidenceRecord(existing, copied)) {
					return Object.freeze({ duplicate: true, ok: true as const });
				}
				if (
					(expectedPhase === null && existing !== undefined) ||
					(expectedPhase !== null && existing?.phase !== expectedPhase) ||
					(existing !== undefined &&
						(existing.anchor !== copied.anchor ||
							existing.objectId !== copied.objectId ||
							existing.signerId !== copied.signerId ||
							compareBytes(existing.signerPublicKey, copied.signerPublicKey) !== 0 ||
							existing.storageIncarnation !== copied.storageIncarnation ||
							existing.valueDigest !== copied.valueDigest ||
							compareBytes(existing.exactCanonicalCutValueBytes, copied.exactCanonicalCutValueBytes) !== 0))
				) {
					return Object.freeze({ ok: false as const, reason: "EVIDENCE_CONFLICT" });
				}
				putSigningRow(db, "sealEvidence", key, copyCreatorCloseEvidenceRecord(copied));
				return Object.freeze({ duplicate: false, ok: true as const });
			});
		};

		const acquireSigningDependencyObservation = (
			input: Readonly<{ objectId: string }>
		): Promise<SigningDependencyObservation> => {
			assertOpen();
			return acquireOpfsSigningDependencyObservation(
				session,
				incarnation,
				input,
				evidenceStore,
				readReservations.acquire
			);
		};

		const evidenceStore: CreatorCloseEvidenceStore = mintCreatorCloseEvidenceStore({
			acquireRecoveryRetirementObservation: (input) =>
				acquireOpfsSigningRetirementObservation(
					session,
					incarnation,
					input,
					true,
					undefined,
					evidenceStore,
					readReservations.acquire
				),
			acquireRetirementObservation: (input) =>
				acquireOpfsSigningRetirementObservation(
					session,
					incarnation,
					input,
					false,
					undefined,
					evidenceStore,
					readReservations.acquire
				),
			acquireSigningDependencyObservation,
			put: (record, expectedPhase) => putEvidence(record, expectedPhase),
			readAll: () => readAllEvidence(),
		});

		// ---- Vote Facet ----
		const commitSoloSealBatch = async (raw: SoloSealBatchInput): Promise<SoloSealBatchResult> => {
			assertOpen();
			if (
				!plainRecord(raw) ||
				raw.quorum !== 1 ||
				!Array.isArray(raw.signers) ||
				raw.signers.length !== 1 ||
				raw.signers[0] !== raw.signerId ||
				typeof raw.anchor !== "string" ||
				typeof raw.objectId !== "string" ||
				typeof raw.signerId !== "string" ||
				typeof raw.expectedIncarnation !== "string" ||
				typeof raw.proposalHash !== "string" ||
				!safeNonnegative(raw.epoch) ||
				!safeNonnegative(raw.round) ||
				!safeNonnegative(raw.expectedRevision) ||
				typeof raw.valueDigest !== "string" ||
				!DIGEST_HEX.test(raw.valueDigest) ||
				typeof raw.prepareQcDigest !== "string" ||
				!DIGEST_HEX.test(raw.prepareQcDigest) ||
				typeof raw.commitQcDigest !== "string" ||
				!DIGEST_HEX.test(raw.commitQcDigest)
			) {
				return Object.freeze({ ok: false as const, reason: "MALFORMED_INPUT", writes: 0 });
			}
			const prepareCarrier = copiedCarrier(raw.prepareVoteCarrier);
			const commitCarrier = copiedCarrier(raw.commitVoteCarrier);
			const evidence = copyStoredCreatorCloseEvidenceRecord(raw.evidenceRecord);
			if (prepareCarrier === undefined || commitCarrier === undefined || evidence === undefined) {
				return Object.freeze({ ok: false as const, reason: "MALFORMED_INPUT", writes: 0 });
			}
			if (evidence.storageIncarnation !== incarnation || raw.expectedIncarnation !== incarnation) {
				return Object.freeze({ ok: false as const, reason: "STORAGE_LOSS", writes: 0 });
			}
			let prepareVoteDecoded: unknown;
			let commitVoteDecoded: unknown;
			let prepareQcDecoded: unknown;
			let commitQcDecoded: unknown;
			let exactPrepareQcBytes: Uint8Array;
			let exactCommitQcBytes: Uint8Array;
			try {
				exactPrepareQcBytes = exactBytes(raw.prepareQcBytes);
				exactCommitQcBytes = exactBytes(raw.commitQcBytes);
				prepareVoteDecoded = decodeCanonical(prepareCarrier.exactCanonicalPreimageBytes);
				commitVoteDecoded = decodeCanonical(commitCarrier.exactCanonicalPreimageBytes);
				prepareQcDecoded = decodeCanonical(exactPrepareQcBytes);
				commitQcDecoded = decodeCanonical(exactCommitQcBytes);
			} catch {
				return Object.freeze({ ok: false as const, reason: "MALFORMED_INPUT", writes: 0 });
			}
			const validVote = (decoded: unknown, phase: "prepare" | "commit"): boolean =>
				plainRecord(decoded) &&
				decoded.kind === "drp-seal-vote" &&
				decoded.objectId === raw.objectId &&
				decoded.epoch === raw.epoch &&
				decoded.phase === phase &&
				decoded.round === raw.round &&
				decoded.signerId === raw.signerId &&
				decoded.proposalDigest === raw.valueDigest;
			const validQc = (decoded: unknown, phase: "prepare" | "commit"): boolean =>
				plainRecord(decoded) &&
				decoded.kind === "drp-seal-qc" &&
				decoded.objectId === raw.objectId &&
				decoded.epoch === raw.epoch &&
				decoded.phase === phase &&
				decoded.round === raw.round &&
				decoded.proposalDigest === raw.valueDigest &&
				decoded.proposalHash === raw.proposalHash;
			if (
				!validVote(prepareVoteDecoded, "prepare") ||
				!validVote(commitVoteDecoded, "commit") ||
				!validQc(prepareQcDecoded, "prepare") ||
				!validQc(commitQcDecoded, "commit") ||
				evidence.objectId !== raw.objectId ||
				evidence.epoch !== raw.epoch ||
				evidence.signerId !== raw.signerId ||
				evidence.anchor !== raw.anchor ||
				evidence.valueDigest !== raw.valueDigest
			) {
				return Object.freeze({ ok: false as const, reason: "MALFORMED_INPUT", writes: 0 });
			}

			return session.runWrite(["signing"], (db) => {
				const stateKey = [raw.objectId, raw.epoch, raw.signerId] as const;
				const prepareKey = voteKey({
					epoch: raw.epoch,
					objectId: raw.objectId,
					phase: "prepare",
					round: raw.round,
					signerId: raw.signerId,
				}) as OpfsSigningKey;
				const commitKey = voteKey({
					epoch: raw.epoch,
					objectId: raw.objectId,
					phase: "commit",
					round: raw.round,
					signerId: raw.signerId,
				}) as OpfsSigningKey;
				const retiredBeforeRound = readSigningFrontier(db, {
					objectId: raw.objectId,
					epoch: raw.epoch,
					signerId: raw.signerId,
				});
				const refusal = signingMutationRefusal(db, raw.objectId, raw.epoch, incarnation);
				const evRound = storedCreatorEvidenceQcRound(evidence);
				if (
					refusal !== undefined ||
					raw.round < retiredBeforeRound ||
					(retiredBeforeRound > 0 && (evRound === undefined || evRound < retiredBeforeRound))
				) {
					return Object.freeze({
						ok: false as const,
						reason: refusal ?? (evRound === undefined ? "UNCLASSIFIED_SIGNING_EVIDENCE" : "SIGNING_RETIRED"),
						writes: 0,
					});
				}
				const existingState = getSigningRow(db, "signerState", stateKey);
				const currentRevision =
					existingState === undefined ? 0 : plainRecord(existingState) ? existingState.revision : undefined;
				if (
					!safeNonnegative(currentRevision) ||
					currentRevision > Number.MAX_SAFE_INTEGER - 4 ||
					currentRevision !== raw.expectedRevision ||
					(existingState !== undefined &&
						(!plainRecord(existingState) ||
							existingState.anchor !== raw.anchor ||
							existingState.epoch !== raw.epoch ||
							!safeNonnegative(existingState.enteredRound) ||
							raw.round < existingState.enteredRound))
				) {
					return Object.freeze({ ok: false as const, reason: "REVALIDATION_REQUIRED", writes: 0 });
				}
				if (
					plainRecord(existingState) &&
					typeof existingState.committedValueDigest === "string" &&
					existingState.committedValueDigest !== raw.valueDigest
				) {
					return Object.freeze({ ok: false as const, reason: "COMMITTED_VALUE_CONFLICT", writes: 0 });
				}
				if (
					plainRecord(existingState) &&
					typeof existingState.lockedValueDigest === "string" &&
					existingState.lockedValueDigest !== raw.valueDigest
				) {
					return Object.freeze({ ok: false as const, reason: "LOCKED_VALUE_CONFLICT", writes: 0 });
				}
				if (plainRecord(existingState) && plainRecord(existingState.finalizedCommitQC)) {
					return Object.freeze({ ok: false as const, reason: "FINALIZED_VALUE_CONFLICT", writes: 0 });
				}
				const existingHighestPrepare =
					plainRecord(existingState) && plainRecord(existingState.highestPrepareQC)
						? existingState.highestPrepareQC
						: null;
				if (existingHighestPrepare !== null && safeNonnegative(existingHighestPrepare.round)) {
					if (existingHighestPrepare.round > raw.round) {
						return Object.freeze({ ok: false as const, reason: "QC_ROLLBACK", writes: 0 });
					}
					if (
						existingHighestPrepare.round === raw.round &&
						(existingHighestPrepare.valueDigest !== raw.valueDigest ||
							(existingHighestPrepare.digest === raw.prepareQcDigest &&
								compareBytes(exactBytes(existingHighestPrepare.exactCanonicalQcBytes), exactPrepareQcBytes) !== 0) ||
							typeof existingHighestPrepare.digest !== "string")
					) {
						return Object.freeze({ ok: false as const, reason: "PREPARE_QC_CONFLICT", writes: 0 });
					}
				}
				if (
					getSigningRow(db, "voteSlots", prepareKey) !== undefined ||
					getSigningRow(db, "voteSlots", commitKey) !== undefined
				) {
					return Object.freeze({ ok: false as const, reason: "VOTE_CONFLICT", writes: 0 });
				}
				const existingEvidence = copyStoredCreatorCloseEvidenceRecord(getSigningRow(db, "sealEvidence", stateKey));
				if (
					!(existingEvidence !== undefined && sameStoredCreatorCloseEvidenceRecord(existingEvidence, evidence)) &&
					((raw.expectedEvidencePhase === null && existingEvidence !== undefined) ||
						(raw.expectedEvidencePhase !== null && existingEvidence?.phase !== raw.expectedEvidencePhase))
				) {
					return Object.freeze({ ok: false as const, reason: "EVIDENCE_CONFLICT", writes: 0 });
				}
				const prepareOutboxRow: PendingVoteRow = {
					carrier: prepareCarrier,
					dispatched: false,
					epoch: raw.epoch,
					objectId: raw.objectId,
					phase: "prepare",
					round: raw.round,
					signerId: raw.signerId,
				};
				const commitOutboxRow: PendingVoteRow = {
					carrier: commitCarrier,
					dispatched: false,
					epoch: raw.epoch,
					objectId: raw.objectId,
					phase: "commit",
					round: raw.round,
					signerId: raw.signerId,
				};
				const prepareDispatched = storedSealQcContainsVote(prepareQcDecoded, prepareOutboxRow);
				const commitDispatched = storedSealQcContainsVote(commitQcDecoded, commitOutboxRow);
				const prepareExactQc = Object.freeze({
					digest: raw.prepareQcDigest,
					exactCanonicalQcBytes: Uint8Array.from(exactPrepareQcBytes),
					phase: "prepare" as const,
					proposalHash: raw.proposalHash,
					round: raw.round,
					valueDigest: raw.valueDigest,
				});
				const commitExactQc = Object.freeze({
					digest: raw.commitQcDigest,
					exactCanonicalQcBytes: Uint8Array.from(exactCommitQcBytes),
					phase: "commit" as const,
					proposalHash: raw.proposalHash,
					round: raw.round,
					valueDigest: raw.valueDigest,
				});
				const prepareAdvances =
					existingHighestPrepare === null ||
					!safeNonnegative(existingHighestPrepare.round) ||
					existingHighestPrepare.round < raw.round ||
					(existingHighestPrepare.round === raw.round &&
						typeof existingHighestPrepare.digest === "string" &&
						raw.prepareQcDigest < existingHighestPrepare.digest);
				const selectedPrepareQc = prepareAdvances ? prepareExactQc : existingHighestPrepare;
				const enteredRound = Math.max(
					plainRecord(existingState) && safeNonnegative(existingState.enteredRound) ? existingState.enteredRound : 0,
					raw.round
				);
				const finalRevision = currentRevision + (prepareAdvances ? 4 : 3);
				const selectedPrepareQcBytes =
					plainRecord(selectedPrepareQc) && selectedPrepareQc.exactCanonicalQcBytes instanceof Uint8Array
						? selectedPrepareQc.exactCanonicalQcBytes
						: exactPrepareQcBytes;
				if (
					(evidence.phase !== "commit-qc-committed" && evidence.phase !== "finalized") ||
					(evidence.phase === "finalized" && evidence.exactCanonicalTrustStateRecordBytes === null) ||
					evidence.revision !== finalRevision ||
					evidence.exactCanonicalPrepareQcBytes === null ||
					compareBytes(evidence.exactCanonicalPrepareQcBytes, selectedPrepareQcBytes) !== 0 ||
					evidence.exactCanonicalCommitQcBytes === null ||
					compareBytes(evidence.exactCanonicalCommitQcBytes, exactCommitQcBytes) !== 0
				) {
					return Object.freeze({ ok: false as const, reason: "MALFORMED_INPUT", writes: 0 });
				}
				const finalStateRow = {
					retiredBeforeRound,
					anchor: raw.anchor,
					committedValueDigest: raw.valueDigest,
					durableCommitQcCount:
						(plainRecord(existingState) && safeNonnegative(existingState.durableCommitQcCount)
							? existingState.durableCommitQcCount
							: 0) + 1,
					durablePrepareQcCount:
						(plainRecord(existingState) && safeNonnegative(existingState.durablePrepareQcCount)
							? existingState.durablePrepareQcCount
							: 0) + (prepareAdvances ? 1 : 0),
					enteredRound,
					epoch: raw.epoch,
					finalizedCommitQC: commitExactQc,
					finalizedValueDigest: raw.valueDigest,
					highestPrepareQC: selectedPrepareQc,
					lockRound: raw.round,
					lockedValueDigest: raw.valueDigest,
					objectId: raw.objectId,
					revision: finalRevision,
					signerId: raw.signerId,
				};
				putSigningRow(db, "voteSlots", prepareKey, {
					carrier: prepareCarrier,
					epoch: raw.epoch,
					objectId: raw.objectId,
					phase: "prepare",
					round: raw.round,
					signerId: raw.signerId,
					valueDigest: raw.valueDigest,
				});
				putSigningRow(db, "voteSlots", commitKey, {
					carrier: commitCarrier,
					epoch: raw.epoch,
					objectId: raw.objectId,
					phase: "commit",
					round: raw.round,
					signerId: raw.signerId,
					valueDigest: raw.valueDigest,
				});
				putSigningRow(db, "voteOutbox", prepareKey, { ...prepareOutboxRow, dispatched: prepareDispatched });
				putSigningRow(db, "voteOutbox", commitKey, { ...commitOutboxRow, dispatched: commitDispatched });
				putSigningRow(db, "signerState", stateKey, finalStateRow);
				putSigningRow(db, "sealEvidence", stateKey, copyCreatorCloseEvidenceRecord(evidence));
				return Object.freeze({
					ok: true as const,
					revision: finalRevision,
					writes: 6,
					evidenceDuplicate: false,
				});
			});
		};

		const commitVote = async (
			raw: unknown
		): Promise<Readonly<{ ok: false; reason: string } | { ok: true; duplicate: boolean; revision: number }>> => {
			assertOpen();
			if (!plainRecord(raw)) return Object.freeze({ ok: false as const, reason: "MALFORMED_INPUT" });
			const carrier = copiedCarrier(raw.carrier);
			const anchor = raw.anchor;
			const epoch = raw.epoch;
			const expectedIncarnation = raw.expectedIncarnation;
			const expectedRevision = raw.expectedRevision;
			const objectId = raw.objectId;
			const phase = raw.phase;
			const round = raw.round;
			const signerId = raw.signerId;
			const valueDigest = raw.valueDigest;
			if (
				carrier === undefined ||
				!safeNonnegative(epoch) ||
				typeof anchor !== "string" ||
				typeof expectedIncarnation !== "string" ||
				!safeNonnegative(expectedRevision) ||
				typeof objectId !== "string" ||
				(phase !== "prepare" && phase !== "commit") ||
				!safeNonnegative(round) ||
				typeof signerId !== "string" ||
				typeof valueDigest !== "string" ||
				!DIGEST_HEX.test(valueDigest)
			) {
				return Object.freeze({ ok: false as const, reason: "MALFORMED_INPUT" });
			}
			if (expectedIncarnation !== incarnation) return Object.freeze({ ok: false as const, reason: "STORAGE_LOSS" });
			return session.runWrite(["signing"], (db) => {
				const stateKey: OpfsSigningKey = [objectId, epoch, signerId];
				const slotKey = voteKey({
					epoch,
					objectId,
					phase,
					round,
					signerId,
				}) as OpfsSigningKey;
				const retiredBeforeRound = readSigningFrontier(db, {
					objectId,
					epoch,
					signerId,
				});
				const refusal = signingMutationRefusal(db, objectId, epoch, incarnation);
				if (refusal !== undefined || round < retiredBeforeRound) {
					return Object.freeze({ ok: false as const, reason: refusal ?? "SIGNING_RETIRED" });
				}
				const existingSlot = getSigningRow(db, "voteSlots", slotKey);
				const existingState = getSigningRow(db, "signerState", stateKey);
				const currentRevision =
					existingState === undefined
						? 0
						: plainRecord(existingState) && safeNonnegative(existingState.revision)
							? existingState.revision
							: -1;
				if (existingSlot !== undefined) {
					if (
						plainRecord(existingSlot) &&
						existingSlot.valueDigest === valueDigest &&
						plainRecord(existingSlot.carrier) &&
						compareBytes(
							exactBytes(existingSlot.carrier.exactCanonicalPreimageBytes),
							carrier.exactCanonicalPreimageBytes
						) === 0
					) {
						return Object.freeze({ ok: true as const, duplicate: true, revision: currentRevision });
					}
					return Object.freeze({ ok: false as const, reason: "VOTE_CONFLICT" });
				}
				if (currentRevision !== expectedRevision) {
					return Object.freeze({ ok: false as const, reason: "REVALIDATION_REQUIRED" });
				}
				const nextRevision = currentRevision + 1;
				const enteredRound = Math.max(
					plainRecord(existingState) && safeNonnegative(existingState.enteredRound) ? existingState.enteredRound : 0,
					round
				);
				const nextState = {
					retiredBeforeRound,
					anchor,
					committedValueDigest:
						phase === "commit"
							? valueDigest
							: plainRecord(existingState) && typeof existingState.committedValueDigest === "string"
								? existingState.committedValueDigest
								: null,
					durableCommitQcCount:
						plainRecord(existingState) && safeNonnegative(existingState.durableCommitQcCount)
							? existingState.durableCommitQcCount
							: 0,
					durablePrepareQcCount:
						plainRecord(existingState) && safeNonnegative(existingState.durablePrepareQcCount)
							? existingState.durablePrepareQcCount
							: 0,
					enteredRound,
					epoch,
					finalizedCommitQC:
						plainRecord(existingState) && plainRecord(existingState.finalizedCommitQC)
							? existingState.finalizedCommitQC
							: null,
					finalizedValueDigest:
						plainRecord(existingState) && typeof existingState.finalizedValueDigest === "string"
							? existingState.finalizedValueDigest
							: null,
					highestPrepareQC:
						plainRecord(existingState) && plainRecord(existingState.highestPrepareQC)
							? existingState.highestPrepareQC
							: null,
					lockRound:
						phase === "commit"
							? round
							: plainRecord(existingState) && safeNonnegative(existingState.lockRound)
								? existingState.lockRound
								: null,
					lockedValueDigest:
						phase === "commit"
							? valueDigest
							: plainRecord(existingState) && typeof existingState.lockedValueDigest === "string"
								? existingState.lockedValueDigest
								: null,
					objectId,
					revision: nextRevision,
					signerId,
				};
				putSigningRow(db, "voteSlots", slotKey, {
					carrier,
					epoch,
					objectId,
					phase,
					round,
					signerId,
					valueDigest,
				});
				putSigningRow(db, "voteOutbox", slotKey, {
					carrier,
					dispatched: false,
					epoch,
					objectId,
					phase,
					round,
					signerId,
				});
				putSigningRow(db, "signerState", stateKey, nextState);
				return Object.freeze({ ok: true as const, duplicate: false, revision: nextRevision });
			});
		};

		const commitRoundChange = async (
			raw: unknown
		): Promise<Readonly<{ ok: false; reason: string } | { ok: true; duplicate: boolean; revision: number }>> => {
			assertOpen();
			if (!plainRecord(raw)) return Object.freeze({ ok: false as const, reason: "MALFORMED_INPUT" });
			const carrier = copiedCarrier(raw.carrier);
			const objectId = raw.objectId;
			const epoch = raw.epoch;
			const round = raw.round;
			const signerId = raw.signerId;
			const anchor = raw.anchor;
			const expectedIncarnation = raw.expectedIncarnation;
			const expectedRevision = raw.expectedRevision;
			if (
				carrier === undefined ||
				typeof objectId !== "string" ||
				!safeNonnegative(epoch) ||
				!safeNonnegative(round) ||
				typeof signerId !== "string" ||
				typeof anchor !== "string" ||
				typeof expectedIncarnation !== "string" ||
				!safeNonnegative(expectedRevision)
			) {
				return Object.freeze({ ok: false as const, reason: "MALFORMED_INPUT" });
			}
			if (expectedIncarnation !== incarnation) return Object.freeze({ ok: false as const, reason: "STORAGE_LOSS" });
			return session.runWrite(["signing"], (db) => {
				const stateKey: OpfsSigningKey = [objectId, epoch, signerId];
				const slotKey = voteKey({
					epoch,
					objectId,
					phase: "round-change",
					round,
					signerId,
				}) as OpfsSigningKey;
				const retiredBeforeRound = readSigningFrontier(db, {
					objectId,
					epoch,
					signerId,
				});
				const refusal = signingMutationRefusal(db, objectId, epoch, incarnation);
				if (refusal !== undefined || round < retiredBeforeRound) {
					return Object.freeze({ ok: false as const, reason: refusal ?? "SIGNING_RETIRED" });
				}
				const existingState = getSigningRow(db, "signerState", stateKey);
				const currentRevision =
					existingState === undefined
						? 0
						: plainRecord(existingState) && safeNonnegative(existingState.revision)
							? existingState.revision
							: -1;
				if (getSigningRow(db, "voteSlots", slotKey) !== undefined) {
					return Object.freeze({ ok: true as const, duplicate: true, revision: currentRevision });
				}
				if (currentRevision !== expectedRevision) {
					return Object.freeze({ ok: false as const, reason: "REVALIDATION_REQUIRED" });
				}
				const nextRevision = currentRevision + 1;
				const nextState = {
					...(plainRecord(existingState) ? existingState : {}),
					retiredBeforeRound,
					anchor,
					enteredRound: Math.max(
						plainRecord(existingState) && safeNonnegative(existingState.enteredRound) ? existingState.enteredRound : 0,
						round
					),
					epoch,
					objectId,
					revision: nextRevision,
					signerId,
					committedValueDigest:
						plainRecord(existingState) && typeof existingState.committedValueDigest === "string"
							? existingState.committedValueDigest
							: null,
					durableCommitQcCount:
						plainRecord(existingState) && safeNonnegative(existingState.durableCommitQcCount)
							? existingState.durableCommitQcCount
							: 0,
					durablePrepareQcCount:
						plainRecord(existingState) && safeNonnegative(existingState.durablePrepareQcCount)
							? existingState.durablePrepareQcCount
							: 0,
					finalizedCommitQC:
						plainRecord(existingState) && plainRecord(existingState.finalizedCommitQC)
							? existingState.finalizedCommitQC
							: null,
					finalizedValueDigest:
						plainRecord(existingState) && typeof existingState.finalizedValueDigest === "string"
							? existingState.finalizedValueDigest
							: null,
					highestPrepareQC:
						plainRecord(existingState) && plainRecord(existingState.highestPrepareQC)
							? existingState.highestPrepareQC
							: null,
					lockRound:
						plainRecord(existingState) && safeNonnegative(existingState.lockRound) ? existingState.lockRound : null,
					lockedValueDigest:
						plainRecord(existingState) && typeof existingState.lockedValueDigest === "string"
							? existingState.lockedValueDigest
							: null,
				};
				putSigningRow(db, "voteSlots", slotKey, {
					carrier,
					epoch,
					objectId,
					phase: "round-change",
					round,
					signerId,
				});
				putSigningRow(db, "voteOutbox", slotKey, {
					carrier,
					dispatched: false,
					epoch,
					objectId,
					phase: "round-change",
					round,
					signerId,
				});
				putSigningRow(db, "signerState", stateKey, nextState);
				return Object.freeze({ ok: true as const, duplicate: false, revision: nextRevision });
			});
		};

		const commitQc = async (
			raw: unknown
		): Promise<
			Readonly<{ ok: false; reason: string }> | Readonly<{ ok: true; duplicate: false; revision: number }>
		> => {
			assertOpen();
			if (!plainRecord(raw)) return Object.freeze({ ok: false as const, reason: "MALFORMED_INPUT" });
			if (raw.expectedIncarnation !== incarnation) return Object.freeze({ ok: false as const, reason: "STORAGE_LOSS" });
			const objectId = raw.objectId as string;
			const epoch = raw.epoch as number;
			const signerId = raw.signerId as string;
			const round = raw.round as number;
			const phase = raw.phase as "prepare" | "commit";
			const digest = raw.digest as string;
			const valueDigest = raw.valueDigest as string;
			const proposalHash = raw.proposalHash as string;
			const exactQcBytes = exactBytes(raw.exactCanonicalQcBytes);
			const decodedQc = decodeCanonical(exactQcBytes);
			return session.runWrite(["signing"], (db) => {
				const stateKey = [objectId, epoch, signerId] as const;
				const retiredBeforeRound = readSigningFrontier(db, { objectId, epoch, signerId });
				const refusal = signingMutationRefusal(db, objectId, epoch, incarnation);
				if (refusal !== undefined || round < retiredBeforeRound) {
					return Object.freeze({ ok: false as const, reason: refusal ?? "SIGNING_RETIRED" });
				}
				const existingState = getSigningRow(db, "signerState", stateKey);
				const currentRevision =
					existingState === undefined
						? 0
						: plainRecord(existingState) && safeNonnegative(existingState.revision)
							? existingState.revision
							: 0;
				const qcObj = Object.freeze({
					digest,
					exactCanonicalQcBytes: Uint8Array.from(exactQcBytes),
					phase,
					proposalHash,
					round,
					valueDigest,
				});
				const nextRevision = currentRevision + 1;
				const nextState = {
					retiredBeforeRound,
					anchor: (raw.anchor as string) ?? (plainRecord(existingState) ? (existingState.anchor as string) : ""),
					committedValueDigest:
						phase === "commit"
							? valueDigest
							: plainRecord(existingState) && typeof existingState.committedValueDigest === "string"
								? existingState.committedValueDigest
								: null,
					durableCommitQcCount:
						(plainRecord(existingState) && safeNonnegative(existingState.durableCommitQcCount)
							? existingState.durableCommitQcCount
							: 0) + (phase === "commit" ? 1 : 0),
					durablePrepareQcCount:
						(plainRecord(existingState) && safeNonnegative(existingState.durablePrepareQcCount)
							? existingState.durablePrepareQcCount
							: 0) + (phase === "prepare" ? 1 : 0),
					enteredRound: Math.max(
						plainRecord(existingState) && safeNonnegative(existingState.enteredRound) ? existingState.enteredRound : 0,
						round
					),
					epoch,
					finalizedCommitQC:
						phase === "commit"
							? qcObj
							: plainRecord(existingState) && plainRecord(existingState.finalizedCommitQC)
								? existingState.finalizedCommitQC
								: null,
					finalizedValueDigest:
						phase === "commit"
							? valueDigest
							: plainRecord(existingState) && typeof existingState.finalizedValueDigest === "string"
								? existingState.finalizedValueDigest
								: null,
					highestPrepareQC:
						phase === "prepare"
							? qcObj
							: plainRecord(existingState) && plainRecord(existingState.highestPrepareQC)
								? existingState.highestPrepareQC
								: null,
					lockRound:
						phase === "prepare" || phase === "commit"
							? round
							: plainRecord(existingState) && safeNonnegative(existingState.lockRound)
								? existingState.lockRound
								: null,
					lockedValueDigest:
						phase === "prepare" || phase === "commit"
							? valueDigest
							: plainRecord(existingState) && typeof existingState.lockedValueDigest === "string"
								? existingState.lockedValueDigest
								: null,
					objectId,
					revision: nextRevision,
					signerId,
				};
				putSigningRow(db, "signerState", stateKey, nextState);
				// Mark matching outbox vote dispatched.
				const outboxKey = voteKey({ epoch, objectId, phase, round, signerId }) as OpfsSigningKey;
				const outbox = copiedPendingRow(getSigningRow(db, "voteOutbox", outboxKey));
				if (outbox !== undefined && !outbox.dispatched && storedSealQcContainsVote(decodedQc, outbox)) {
					putSigningRow(db, "voteOutbox", outboxKey, { ...outbox, dispatched: true });
				}
				return Object.freeze({ ok: true as const, duplicate: false, revision: nextRevision });
			});
		};

		const retireDetails = async (raw: unknown): Promise<SealDetailRetirementResult> => {
			assertOpen();
			if (!plainRecord(raw)) return Object.freeze({ ok: false as const, reason: "MALFORMED_INPUT" }) as never;
			const objectId = raw.objectId as string;
			const epoch = raw.epoch as number;
			const signerId = raw.signerId as string;
			const beforeRound = raw.beforeRound as number;
			return session.runWrite(["signing"], (db) => {
				const stateKey = [objectId, epoch, signerId] as const;
				const existingState = getSigningRow(db, "signerState", stateKey);
				if (!plainRecord(existingState)) {
					return Object.freeze({ ok: false as const, reason: "REVALIDATION_REQUIRED" }) as never;
				}
				let deleted = 0;
				for (const table of ["voteSlots", "voteOutbox"] as const) {
					for (const { key } of listSigningRows(db, table, objectId)) {
						if (deleted >= SIGNING_DETAIL_RETIREMENT_BATCH_ROWS) break;
						if (key[1] === epoch && key[4] === signerId && (key[2] as number) < beforeRound) {
							deleted += deleteSigningRow(db, table, key);
						}
					}
				}
				const nextRev = (existingState.revision as number) + 1;
				putSigningRow(db, "signerState", stateKey, {
					...existingState,
					retiredBeforeRound: Math.max(
						safeNonnegative(existingState.retiredBeforeRound) ? existingState.retiredBeforeRound : 0,
						beforeRound
					),
					revision: nextRev,
				});
				return Object.freeze({ ok: true as const, deleted, revision: nextRev, remaining: 0 }) as never;
			});
		};

		const openSnapshot = async (
			scoped: Readonly<{
				objectId: string;
				epoch: number;
				anchor?: string;
				signerId: string;
				expectedIncarnation: string;
			}>
		): Promise<
			| Readonly<{ enteredRound: 0; incarnation: string; revision: 0; storageLoss: true }>
			| Readonly<{
					durableCommitQcCount: number;
					durablePrepareQcCount: number;
					enteredRound: number;
					finalizedCommitQcBytes: Uint8Array | null;
					finalizedValueDigest: string | null;
					highestPrepareQcBytes: Uint8Array | null;
					highestPrepareQcDigest: string | null;
					incarnation: string;
					lockedValueDigest: string | null;
					pendingRoundChangeCount: number;
					revision: number;
					retiredBeforeRound: number;
			  }>
		> => {
			assertOpen();
			if (scoped.expectedIncarnation !== incarnation) {
				return Object.freeze({ enteredRound: 0, incarnation, revision: 0, storageLoss: true });
			}
			return Promise.resolve(
				session.runReadSync((db) => {
					const retiredBeforeRound = readSigningFrontier(db, scoped);
					const stateKey = [scoped.objectId, scoped.epoch, scoped.signerId] as const;
					const state = getSigningRow(db, "signerState", stateKey);
					let pendingRoundChangeCount = 0;
					for (const { key, value } of listSigningRows(db, "voteOutbox", scoped.objectId)) {
						if (
							key[1] === scoped.epoch &&
							key[3] === "round-change" &&
							key[4] === scoped.signerId &&
							plainRecord(value)
						) {
							pendingRoundChangeCount++;
						}
					}
					if (state === undefined) {
						return Object.freeze({
							durableCommitQcCount: 0,
							durablePrepareQcCount: 0,
							enteredRound: 0,
							finalizedCommitQcBytes: null,
							finalizedValueDigest: null,
							highestPrepareQcBytes: null,
							highestPrepareQcDigest: null,
							incarnation,
							lockedValueDigest: null,
							pendingRoundChangeCount,
							revision: 0,
							retiredBeforeRound,
						});
					}
					if (
						!plainRecord(state) ||
						(scoped.anchor !== undefined && state.anchor !== scoped.anchor) ||
						state.epoch !== scoped.epoch
					) {
						throw new Error("invalid scoped signer state snapshot");
					}
					const highest = plainRecord(state.highestPrepareQC) ? state.highestPrepareQC : null;
					const finalized = plainRecord(state.finalizedCommitQC) ? state.finalizedCommitQC : null;
					return Object.freeze({
						durableCommitQcCount: safeNonnegative(state.durableCommitQcCount) ? state.durableCommitQcCount : 0,
						durablePrepareQcCount: safeNonnegative(state.durablePrepareQcCount) ? state.durablePrepareQcCount : 0,
						enteredRound: safeNonnegative(state.enteredRound) ? state.enteredRound : 0,
						finalizedCommitQcBytes: finalized === null ? null : exactBytes(finalized.exactCanonicalQcBytes),
						finalizedValueDigest: typeof state.finalizedValueDigest === "string" ? state.finalizedValueDigest : null,
						highestPrepareQcBytes: highest === null ? null : exactBytes(highest.exactCanonicalQcBytes),
						highestPrepareQcDigest: highest === null || typeof highest.digest !== "string" ? null : highest.digest,
						incarnation,
						lockedValueDigest: typeof state.lockedValueDigest === "string" ? state.lockedValueDigest : null,
						pendingRoundChangeCount,
						revision: safeNonnegative(state.revision) ? state.revision : 0,
						retiredBeforeRound,
					});
				})
			);
		};

		const voteStore: SealStorePort = mintSealStorePort({
			browserCustody: null,
			acquireSigningDependencyObservation: (input: Readonly<{ objectId: string }>) => {
				assertOpen();
				return acquireOpfsSigningDependencyObservation(
					session,
					incarnation,
					input,
					voteStore,
					readReservations.acquire
				);
			},
			acquireSigningAdmission: async (enrollment: unknown): Promise<SigningNativeRead> => {
				assertOpen();
				const scoped = resolveSealVoterEnrollment(enrollment);
				if (scoped === undefined) throw new TypeError("UNTRUSTED_VOTER_ENROLLMENT");
				if (scoped.expectedIncarnation !== incarnation) throw new Error("STORAGE_LOSS");
				const reservation = await readReservations.acquire({ objectId: scoped.objectId });
				let released = false;
				const admission: SigningNativeRead = Object.freeze({
					incarnation,
					check: async function () {
						if (this !== admission) throw new TypeError("FOREIGN_SIGNING_ADMISSION");
						if (released) throw new Error("NATIVE_READ_RESERVATION_RELEASED");
						await reservation.check();
					},
					checkSigningScope: async function (scopeInput: Readonly<{ epoch: number; round: number; signerId: string }>) {
						if (this !== admission) throw new TypeError("FOREIGN_SIGNING_ADMISSION");
						if (released) return Object.freeze({ ok: false as const, reason: "READ_RELEASED" });
						await reservation.check();
						const res = session.runReadSync((db) =>
							checkOpfsSigningScopeInTx(db, scoped.objectId, incarnation, scopeInput)
						);
						await reservation.check();
						return res;
					},
					release: function () {
						if (this !== admission) return Promise.reject(new TypeError("FOREIGN_SIGNING_ADMISSION"));
						released = true;
						return reservation.release();
					},
				});
				return admission;
			},
			acquireRetirementObservation: (input) =>
				acquireOpfsSigningRetirementObservation(
					session,
					incarnation,
					input,
					false,
					undefined,
					voteStore,
					readReservations.acquire
				),
			acquireRecoveryRetirementObservation: (input) =>
				acquireOpfsSigningRetirementObservation(
					session,
					incarnation,
					input,
					true,
					undefined,
					voteStore,
					readReservations.acquire
				),
			commitQc: (enrollment: unknown, qc: unknown) => {
				const scoped = resolveSealVoterEnrollment(enrollment);
				return scoped === undefined
					? Promise.resolve(Object.freeze({ ok: false as const, reason: "UNTRUSTED_VOTER_ENROLLMENT" }))
					: commitQc({ ...(qc as object), ...scoped });
			},
			commitRoundChange: (roundChange: unknown) => {
				const intent = consumeSealRoundChangeIntent(roundChange);
				return intent === undefined
					? Promise.resolve(Object.freeze({ ok: false as const, reason: "UNTRUSTED_ROUND_CHANGE_INTENT" }))
					: commitRoundChange(intent);
			},
			commitSoloSealBatch: (batch: unknown) => {
				const intent = consumeSealSoloBatchIntent(batch);
				return intent === undefined
					? Promise.resolve(Object.freeze({ ok: false as const, reason: "UNTRUSTED_SOLO_BATCH_INTENT", writes: 0 }))
					: commitSoloSealBatch(intent as SoloSealBatchInput);
			},
			isPairedEvidenceStore: (candidate: unknown) => candidate === evidenceStore,
			commitVote: (vote: unknown) => {
				const intent = consumeSealVoteIntent(vote);
				return intent === undefined
					? Promise.resolve(Object.freeze({ ok: false as const, reason: "UNTRUSTED_VOTE_INTENT" }))
					: commitVote(intent);
			},
			retireDetails: (request: unknown) => {
				const intent = consumeSealDetailRetirementIntent(request);
				return intent === undefined
					? Promise.resolve(Object.freeze({ ok: false as const, reason: "UNTRUSTED_DETAIL_RETIREMENT_INTENT" }))
					: retireDetails(intent);
			},
			openSnapshot: (enrollment: unknown) => {
				const scoped = resolveSealVoterEnrollment(enrollment);
				return scoped === undefined
					? Promise.reject(new TypeError("untrusted voter enrollment"))
					: openSnapshot(scoped as never);
			},
		} as Parameters<typeof mintSealStorePort>[0]);

		const evidenceRows = await readAllEvidence();
		const pendingCount = session.runReadSync((db) => {
			let count = 0;
			for (const { value } of listSigningRows(db, "voteOutbox")) {
				const row = copiedPendingRow(value);
				if (row !== undefined && !row.dispatched) count++;
			}
			return count;
		});

		const close = async (): Promise<void> => {
			if (closed) return;
			closed = true;
			await readReservations.releaseAll();
			session.releaseRef();
		};

		const reg = Object.freeze({ session, incarnation, isClosed: () => closed });
		signingSessions.set(voteStore, reg);
		signingSessions.set(evidenceStore, reg);

		const writePeerEvidence = async (
			value: PeerSealEvidence
		): Promise<Readonly<{ ok: false; reason: string } | { ok: true; duplicate: boolean }>> => {
			assertOpen();
			const evidence = copyStoredPeerSealEvidence(value);
			const identity = evidence === undefined ? undefined : storedPeerSealIdentity(evidence);
			if (evidence === undefined || identity === undefined) {
				return Object.freeze({ ok: false as const, reason: "MALFORMED_EVIDENCE" });
			}
			return session.runWrite(["signing"], (db) => {
				const floor = readSigningFrontier(db, identity);
				const refusal = signingMutationRefusal(db, identity.objectId, identity.epoch, incarnation);
				if (refusal !== undefined || identity.round < floor) {
					return Object.freeze({ ok: false as const, reason: refusal ?? "SIGNING_RETIRED" });
				}
				const key = [identity.objectId, identity.epoch, identity.signerId] as const;
				const raw = getSigningRow(db, "sealEvidence", key);
				const existing = copyStoredCreatorCloseEvidenceRecord(raw);
				const existingPeer = storedPeerSealEvidenceFromRow(raw);
				if (existingPeer !== undefined && sameStoredPeerSealEvidence(existingPeer, evidence)) {
					return Object.freeze({ duplicate: true, ok: true as const });
				}
				if (raw !== undefined && (existingPeer !== undefined || existing === undefined)) {
					return Object.freeze({ ok: false as const, reason: "EVIDENCE_CONFLICT" });
				}
				putSigningRow(
					db,
					"sealEvidence",
					key,
					existing === undefined
						? {
								epoch: identity.epoch,
								objectId: identity.objectId,
								signerId: identity.signerId,
								peerEvidence: evidence,
							}
						: { ...existing, peerEvidence: evidence }
				);
				return Object.freeze({ duplicate: false, ok: true as const });
			});
		};

		const servePeerEvidence = async (
			input: Readonly<{ objectId: string; signerId: string; epoch?: number }>
		): Promise<PeerSealEvidence | null> => {
			assertOpen();
			const epoch = input.epoch ?? 0;
			return Promise.resolve(
				session.runReadSync((db) => {
					const raw = getSigningRow(db, "sealEvidence", [input.objectId, epoch, input.signerId]);
					return storedPeerSealEvidenceFromRow(raw) ?? null;
				})
			);
		};

		const voteFacet = Object.freeze({
			observation: Object.freeze({ incarnation, pendingCount }),
			store: voteStore,
		});
		const evidenceFacet = Object.freeze({
			observation: Object.freeze({ incarnation, evidenceCount: evidenceRows.length }),
			persistPeerEvidence: ({ evidence }: Readonly<{ evidence: PeerSealEvidence }>) => writePeerEvidence(evidence),
			restorePeerEvidence: ({ evidence }: Readonly<{ evidence: PeerSealEvidence }>) => writePeerEvidence(evidence),
			servePeerEvidence,
			store: evidenceStore,
		});

		void evidenceSafeRevision;
		return Object.freeze({
			close,
			vote: voteFacet,
			evidence: evidenceFacet,
		});
	} catch (error) {
		session.releaseRef();
		throw error;
	}
}

/**
 * @param options - Room database configuration.
 * @returns The vote store and its close handle.
 */
export async function openOpfsBrowserRoomSealVoteStore(options: Readonly<{ databaseName: string }>): Promise<
	Readonly<{
		close(): Promise<void>;
		observation: Readonly<{ incarnation: string; pendingCount: number }>;
		store: SealStorePort;
	}>
> {
	const both = await openOpfsBrowserRoomSealSigningStore(options);
	return Object.freeze({
		close: both.close,
		observation: both.vote.observation,
		store: both.vote.store,
	});
}

/**
 * @param options - Room database configuration.
 * @returns The evidence store and its close handle.
 */
export async function openOpfsBrowserRoomSealEvidenceStore(
	options: Readonly<{ databaseName: string }>
): Promise<OpfsSigningStore["evidence"] & Readonly<{ close(): Promise<void> }>> {
	const both = await openOpfsBrowserRoomSealSigningStore(options);
	return Object.freeze({
		close: both.close,
		observation: both.evidence.observation,
		persistPeerEvidence: both.evidence.persistPeerEvidence,
		restorePeerEvidence: both.evidence.restorePeerEvidence,
		servePeerEvidence: both.evidence.servePeerEvidence,
		store: both.evidence.store,
	});
}
