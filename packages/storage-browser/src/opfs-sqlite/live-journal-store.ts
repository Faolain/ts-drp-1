import { compareBytes } from "@ts-drp/canonical";
import {
	advanceJournalRetirementMutationControl,
	type AppendAcceptedLocalBatchInput,
	type AppendAcceptedLocalBatchResult,
	type AppendAcceptedVertexInput,
	type AppendAcceptedVertexResult,
	captureJournalClosedMembershipInput,
	captureJournalClosedMembershipObservation,
	captureJournalClosedMembershipReadInput,
	captureJournalRetirementControl,
	captureJournalRetirementObject,
	captureLiveJournalAnchorReadObservation,
	captureLiveJournalHistoricalAnchorImportInput,
	captureLiveJournalInput,
	captureLiveJournalSignedAnchorReadInput,
	captureLiveJournalSignedAnchorReadObservation,
	captureLocalBatchJournalAppendInput,
	captureSourceBoundJournalAppendInput,
	createJournalRetirementControlRead,
	createJournalRetirementDrainSourceMemo,
	createJournalRetirementImageCapture,
	createLiveJournalSnapshotValidation,
	decideLiveJournalDuplicate,
	decodeJournalRetirementNativeCarriers,
	deriveLiveJournalSnapshot,
	deriveLiveJournalSnapshotReadiness,
	type DurableLiveJournalStore,
	encodeJournalRetirementControl,
	type InstallLiveJournalGenesisInput,
	type InstallLiveJournalGenesisResult,
	journalClosedMembershipCanExtend,
	journalRetirementAllows,
	journalRetirementCanonicalRow,
	type JournalRetirementDrainRow,
	LIVE_JOURNAL_RETIREMENT_LIMITS,
	type LiveJournalAcceptedRow,
	type LiveJournalAnchorReadInput,
	type LiveJournalAnchorReadResult,
	type LiveJournalClosedMembershipReadInput,
	type LiveJournalClosedMembershipReadResult,
	type LiveJournalFailureKind,
	type LiveJournalHistoricalAnchorImportInput,
	type LiveJournalHistoricalAnchorImportResult,
	type LiveJournalPageInput,
	type LiveJournalPageResult,
	type LiveJournalReadinessInput,
	type LiveJournalReadinessResult,
	type LiveJournalRetirementControl,
	type LiveJournalRetirementControlRead,
	type LiveJournalRetirementImage,
	type LiveJournalRetirementImageObservation,
	type LiveJournalRetirementImageReader,
	type LiveJournalRetirementResult,
	type LiveJournalScope,
	type LiveJournalSignedAnchorReadInput,
	type LiveJournalSignedAnchorReadResult,
	type LiveJournalSnapshotToken,
	reconstructJournalRetirementDrainSource,
} from "@ts-drp/live-journal";
import {
	roomRetentionControlDigest,
	type RoomRetentionLabels,
	type RoomRetentionProofBook,
	type RoomRetentionSelection,
} from "@ts-drp/storage/room-head";

import { randomHex, type SqliteSyncDb, type SqlRow, syncPromise } from "./engine.js";
import {
	acquireOpfsRoomSession,
	OPFS_ROOM_TABLES,
	type OpfsRetirementTransaction,
	type OpfsRoomDatabaseSession,
	registerOpfsJournalCoordinatorParticipant,
} from "./room-database.js";
import type { NativeReadReservationPort } from "../internal/native-read-reservation.js";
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

const journalSessions = new WeakMap<
	object,
	Readonly<{
		session: OpfsRoomDatabaseSession;
		isClosed(): boolean;
		acquireRetirementInTx(
			rawInput: Readonly<{ objectId: string }>,
			tx: OpfsRetirementTransaction
		): Promise<LiveJournalRetirementResult<LiveJournalRetirementControlRead>>;
	}>
>();

export function resolveOpfsRoomJournalSession(
	store: unknown,
	databaseName: string
): OpfsRoomDatabaseSession | undefined {
	if (store === null || typeof store !== "object") return undefined;
	const entry = journalSessions.get(store);
	if (entry === undefined || entry.isClosed() || entry.session.databaseName !== databaseName) return undefined;
	return entry.session;
}

export async function acquireOpfsRoomJournalRetirement(
	store: unknown,
	databaseName: string,
	rawInput: Readonly<{ objectId: string }>,
	tx: OpfsRetirementTransaction
): Promise<LiveJournalRetirementResult<LiveJournalRetirementControlRead>> {
	if (store === null || typeof store !== "object") throw new TypeError("RETENTION_FOREIGN_OWNER");
	const entry = journalSessions.get(store);
	if (entry === undefined || entry.session.databaseName !== databaseName) {
		throw new TypeError("RETENTION_FOREIGN_OWNER");
	}
	if (entry.isClosed()) return Object.freeze({ ok: false as const, kind: "store-closed" as const });
	return entry.acquireRetirementInTx(rawInput, tx);
}

const SCOPE_SELECT_COLS =
	"object_id, epoch, anchor_digest, next_journal_sequence, exact_anchor_preimage, detached_anchor_signature, parameters_digest, exact_parameters_carrier, closed_membership_bytes";
const ENTRY_SELECT_COLS =
	"object_id, epoch, anchor_digest, journal_sequence, source_kind, vertex_digest, received_preimage, received_signature, local_author, local_author_sequence";

function copyBlobOrNull(value: unknown): Uint8Array | null {
	return value instanceof Uint8Array ? new Uint8Array(value) : null;
}

function requireBlob(value: unknown, field: string): Uint8Array {
	if (!(value instanceof Uint8Array)) throw new TypeError(`corrupt journal blob: ${field}`);
	return new Uint8Array(value);
}

function sameControlBytes(a: Uint8Array | null, b: Uint8Array | null): boolean {
	if (a === null || b === null) return a === b;
	return compareBytes(a, b) === 0;
}

function sameScopeKey(a: LiveJournalScope, b: LiveJournalScope): boolean {
	return a.objectId === b.objectId && a.epoch === b.epoch && a.anchorDigest === b.anchorDigest;
}

function capturedRowForImage(table: "scopes" | "accepted_entries", row: SqlRow): Record<string, unknown> {
	if (table === "scopes") {
		const out: Record<string, unknown> = {
			object_id: String(row.object_id),
			epoch: Number(row.epoch),
			anchor_digest: String(row.anchor_digest),
			next_journal_sequence: Number(row.next_journal_sequence),
			exact_anchor_preimage: copyBlobOrNull(row.exact_anchor_preimage),
			detached_anchor_signature: copyBlobOrNull(row.detached_anchor_signature),
			parameters_digest: String(row.parameters_digest),
			exact_parameters_carrier: copyBlobOrNull(row.exact_parameters_carrier),
		};
		const closedMembership = copyBlobOrNull(row.closed_membership_bytes);
		if (closedMembership !== null) out.closed_membership_bytes = closedMembership;
		return out;
	}
	return {
		object_id: String(row.object_id),
		epoch: Number(row.epoch),
		anchor_digest: String(row.anchor_digest),
		journal_sequence: Number(row.journal_sequence),
		source_kind: String(row.source_kind),
		vertex_digest: String(row.vertex_digest),
		received_preimage: copyBlobOrNull(row.received_preimage),
		received_signature: copyBlobOrNull(row.received_signature),
		local_author: row.local_author === null || row.local_author === undefined ? null : String(row.local_author),
		local_author_sequence:
			row.local_author_sequence === null || row.local_author_sequence === undefined
				? null
				: Number(row.local_author_sequence),
	};
}

export function readOpfsJournalRetirementControlRecord(
	db: SqliteSyncDb,
	objectId: string
): Readonly<{ control: LiveJournalRetirementControl; bytes: Uint8Array; planBytes: Uint8Array | null }> | null {
	const row = db
		.prepare(`SELECT record, plan_record FROM ${OPFS_ROOM_TABLES.journal.retirementControls} WHERE object_id = ?`)
		.get(objectId);
	if (row === undefined) return null;
	if (!(row.record instanceof Uint8Array)) throw new TypeError("corrupt journal retirement control");
	const bytes = new Uint8Array(row.record);
	const planBytes = copyBlobOrNull(row.plan_record);
	const control =
		planBytes !== null
			? decodeJournalRetirementNativeCarriers(bytes, planBytes)
			: decodeJournalRetirementNativeCarriers(bytes);
	if (control.objectId !== objectId) throw new TypeError("journal retirement control object mismatch");
	return Object.freeze({ control, bytes, planBytes });
}

function opfsJournalRetirementFrame(selected: JournalRetirementDrainRow): Uint8Array {
	if (selected.row.exactCanonicalNativeFrameBytes !== undefined) {
		return selected.row.exactCanonicalNativeFrameBytes.slice();
	}
	return journalRetirementCanonicalRow(
		"accepted_entries",
		[selected.scope.objectId, selected.scope.epoch, selected.scope.anchorDigest, selected.row.journalSequence],
		{
			object_id: selected.scope.objectId,
			epoch: selected.scope.epoch,
			anchor_digest: selected.scope.anchorDigest,
			journal_sequence: selected.row.journalSequence,
			source_kind: "local-issued",
			vertex_digest: selected.row.vertexDigest,
			received_preimage: null,
			received_signature: null,
			local_author: selected.row.author,
			local_author_sequence: selected.row.authorSequence,
		}
	);
}

export function captureOpfsJournalRetirementImage(
	db: SqliteSyncDb,
	objectId: string,
	frames?: Uint8Array[]
): LiveJournalRetirementImage {
	const t = OPFS_ROOM_TABLES.journal;
	const capture = createJournalRetirementImageCapture();
	for (const row of db
		.prepare(`SELECT ${SCOPE_SELECT_COLS} FROM ${t.scopes} WHERE object_id = ? ORDER BY epoch, anchor_digest`)
		.all(objectId)) {
		const captured = capturedRowForImage("scopes", row);
		const key = frames === undefined ? undefined : [captured.object_id, captured.epoch, captured.anchor_digest];
		const frame = capture.append("scopes", captured, key);
		if (frame !== undefined && frames !== undefined) frames.push(frame);
	}
	for (const row of db
		.prepare(
			`SELECT ${ENTRY_SELECT_COLS} FROM ${t.acceptedEntries} WHERE object_id = ? ORDER BY epoch, anchor_digest, journal_sequence`
		)
		.all(objectId)) {
		const captured = capturedRowForImage("accepted_entries", row);
		const key =
			frames === undefined
				? undefined
				: [captured.object_id, captured.epoch, captured.anchor_digest, captured.journal_sequence];
		const frame = capture.append("accepted_entries", captured, key);
		if (frame !== undefined && frames !== undefined) frames.push(frame);
	}
	return capture.finish();
}

function readScopeHeaderRow(db: SqliteSyncDb, scope: LiveJournalScope): SqlRow | undefined {
	return db
		.prepare(
			`SELECT ${SCOPE_SELECT_COLS} FROM ${OPFS_ROOM_TABLES.journal.scopes} WHERE object_id = ? AND epoch = ? AND anchor_digest = ?`
		)
		.get(scope.objectId, scope.epoch, scope.anchorDigest);
}

function hasInstalledEpochScope(db: SqliteSyncDb, scope: Pick<LiveJournalScope, "objectId" | "epoch">): boolean {
	return (
		db
			.prepare(`SELECT 1 FROM ${OPFS_ROOM_TABLES.journal.scopes} WHERE object_id = ? AND epoch = ? LIMIT 1`)
			.get(scope.objectId, scope.epoch) !== undefined
	);
}

function toAcceptedRow(row: SqlRow): LiveJournalAcceptedRow {
	const scope: LiveJournalScope = Object.freeze({
		objectId: String(row.object_id),
		epoch: Number(row.epoch),
		anchorDigest: String(row.anchor_digest),
	});
	const journalSequence = Number(row.journal_sequence);
	const vertexDigest = String(row.vertex_digest);
	if (row.source_kind === "received") {
		return Object.freeze({
			scope,
			journalSequence,
			sourceKind: "received" as const,
			vertexDigest,
			exactCanonicalPreimageBytes: requireBlob(row.received_preimage, "received_preimage"),
			detachedSignature: requireBlob(row.received_signature, "received_signature"),
		});
	}
	return Object.freeze({
		scope,
		journalSequence,
		sourceKind: "local-issued" as const,
		vertexDigest,
		author: String(row.local_author),
		authorSequence: Number(row.local_author_sequence),
	});
}

function loadDurableSnapshot(
	db: SqliteSyncDb,
	scope: LiveJournalScope,
	header: SqlRow
): Readonly<{
	scope: Readonly<{
		scope: LiveJournalScope;
		nextJournalSequence: number;
		exactCanonicalAnchorPreimageBytes: Uint8Array;
		detachedAnchorSignature: Uint8Array;
		parametersDigest: string;
		exactCanonicalParametersCarrierBytes: Uint8Array;
	}>;
	rows: readonly LiveJournalAcceptedRow[];
}> {
	const t = OPFS_ROOM_TABLES.journal;
	const entryRows = db
		.prepare(
			`SELECT ${ENTRY_SELECT_COLS} FROM ${t.acceptedEntries} WHERE object_id = ? AND epoch = ? AND anchor_digest = ? ORDER BY journal_sequence`
		)
		.all(scope.objectId, scope.epoch, scope.anchorDigest);
	return Object.freeze({
		scope: Object.freeze({
			scope: Object.freeze({ ...scope }),
			nextJournalSequence: Number(header.next_journal_sequence),
			exactCanonicalAnchorPreimageBytes: requireBlob(header.exact_anchor_preimage, "exact_anchor_preimage"),
			detachedAnchorSignature: requireBlob(header.detached_anchor_signature, "detached_anchor_signature"),
			parametersDigest: String(header.parameters_digest),
			exactCanonicalParametersCarrierBytes: requireBlob(header.exact_parameters_carrier, "exact_parameters_carrier"),
		}),
		rows: Object.freeze(entryRows.map(toAcceptedRow)),
	});
}

function advanceJournalControlOnMutation(db: SqliteSyncDb, control: LiveJournalRetirementControl): Uint8Array {
	const next = advanceJournalRetirementMutationControl(control);
	const encoded = encodeJournalRetirementControl(next);
	db.prepare(
		`UPDATE ${OPFS_ROOM_TABLES.journal.retirementControls} SET record = ?, plan_record = NULL WHERE object_id = ?`
	).run(encoded, control.objectId);
	return encoded;
}

// ============================================================================
// Room Retention Section for OPFS SQLite Live Journal
// ============================================================================

export function prepareOpfsJournalRetentionSection(
	input: Readonly<{
		db: SqliteSyncDb;
		selection: RoomRetentionSelection;
		book: RoomRetentionProofBook;
	}>
): Promise<RoomRetentionSectionDraft> {
	return syncPromise(() => {
		const { db, selection, book } = input;
		const t = OPFS_ROOM_TABLES.journal;
		const objectId = selection.objectId;
		const through = selection.throughEpoch;
		const chosen = selection.journal;

		const rawControlRow = db
			.prepare(`SELECT record, plan_record FROM ${t.retirementControls} WHERE object_id = ?`)
			.get(objectId);
		const birth = rawControlRow === undefined;
		const base = birth
			? RETENTION_ABSENT_BASE
			: chargeRetentionRow(book, "journal", "retirementControls", objectId, {
					objectId,
					record: copyBlobOrNull(rawControlRow.record),
				});

		let control: LiveJournalRetirementControl;
		if (birth) {
			control = captureJournalRetirementControl({
				kind: "v3-live-journal-retirement-control-1",
				objectId,
				incarnation: randomHex(32),
				revision: 0,
				sequence: 0,
				active: null,
				completed: null,
			});
		} else {
			const rec = readOpfsJournalRetirementControlRecord(db, objectId);
			if (rec === null) throw retentionStale("journal:control-absent");
			control = rec.control;
		}
		if (control.active !== null) retentionStale("journal:active");
		const drain = control.kind === "v3-live-journal-retirement-control-2" ? (control.drain ?? null) : null;
		if (drain !== null) retentionStale("journal:drain-pending");

		const headerRows = db
			.prepare(`SELECT ${SCOPE_SELECT_COLS} FROM ${t.scopes} WHERE object_id = ? ORDER BY epoch, anchor_digest`)
			.all(objectId);
		const headers = headerRows.map((row) => {
			const raw = capturedRowForImage("scopes", row);
			const scope: LiveJournalScope = Object.freeze({
				objectId: String(raw.object_id),
				epoch: Number(raw.epoch),
				anchorDigest: String(raw.anchor_digest),
			});
			const key = Object.freeze([scope.objectId, scope.epoch, scope.anchorDigest] as const);
			const digest = chargeRetentionRow(book, "journal", "scopes", key, raw);
			return Object.freeze({
				scope,
				key,
				raw,
				digest,
				nextJournalSequence: Number(raw.next_journal_sequence),
			});
		});

		const prefixRetireMap = new Map<string, Set<number>>();
		for (const prefix of chosen.prefixes) {
			const k = `${prefix.scope.epoch}:${prefix.scope.anchorDigest}`;
			const set = prefixRetireMap.get(k) ?? new Set<number>();
			for (const r of prefix.rows) set.add(r.journalSequence);
			prefixRetireMap.set(k, set);
		}
		const retireHeaderSet = new Set(chosen.headers.map((h) => `${h.scope.epoch}:${h.scope.anchorDigest}`));

		const preCensus = captureOpfsJournalRetirementImage(db, objectId);
		const deletes: RoomRetentionDraftDelete[] = [];
		const rewrites: RoomRetentionDraftRewrite[] = [];
		const deletedHeaderKeys: Array<readonly [string, number, string]> = [];
		const deletedEntryKeys: Array<readonly [string, number, string, number]> = [];
		const strippedHeaderKeys: Array<readonly [string, number, string]> = [];

		for (const h of headers) {
			const scopeKey = `${h.scope.epoch}:${h.scope.anchorDigest}`;
			const entryRows = db
				.prepare(
					`SELECT ${ENTRY_SELECT_COLS} FROM ${t.acceptedEntries} WHERE object_id = ? AND epoch = ? AND anchor_digest = ? ORDER BY journal_sequence`
				)
				.all(h.scope.objectId, h.scope.epoch, h.scope.anchorDigest);

			const seqsToDelete = prefixRetireMap.get(scopeKey);
			let survivingCount = 0;
			for (const er of entryRows) {
				const raw = capturedRowForImage("accepted_entries", er);
				const seq = Number(raw.journal_sequence);
				const eKey = Object.freeze([h.scope.objectId, h.scope.epoch, h.scope.anchorDigest, seq] as const);
				const digest = chargeRetentionRow(book, "journal", "accepted_entries", eKey, raw);
				if (seqsToDelete?.has(seq) === true) {
					deletes.push(Object.freeze({ store: "accepted_entries", key: eKey, digest }));
					deletedEntryKeys.push(eKey);
				} else {
					survivingCount++;
				}
			}

			const retireHeader =
				retireHeaderSet.has(scopeKey) &&
				survivingCount === 0 &&
				h.scope.epoch !== 0 &&
				h.scope.anchorDigest !== chosen.genesisAnchorDigest;
			if (retireHeader) {
				deletes.push(Object.freeze({ store: "scopes", key: h.key, digest: h.digest }));
				deletedHeaderKeys.push(h.key);
			} else if (seqsToDelete !== undefined && Object.hasOwn(h.raw, "closed_membership_bytes")) {
				const strippedRaw: Record<string, unknown> = { ...h.raw };
				delete strippedRaw.closed_membership_bytes;
				rewrites.push(
					Object.freeze({
						store: "scopes",
						key: h.key,
						before: h.digest,
						after: retentionValueDigest("scopes", h.key, strippedRaw),
						value: Object.freeze(strippedRaw),
					})
				);
				strippedHeaderKeys.push(h.key);
			}
		}

		const prior = control.completed;
		const protectedScopes = headers
			.map((h) => h.scope)
			.filter(
				(scope) =>
					scope.epoch <= through &&
					!chosen.prefixes.some((p) => sameScopeKey(p.scope, scope)) &&
					(prior === null ||
						scope.epoch > prior.throughEpoch ||
						prior.protectedScopes.some((hole) => sameScopeKey(hole, scope)))
			)
			.map((scope) =>
				Object.freeze({ objectId: scope.objectId, epoch: scope.epoch, anchorDigest: scope.anchorDigest })
			);

		return Object.freeze({
			owner: "journal" as const,
			base,
			control: roomRetentionControlDigest(birth ? null : encodeJournalRetirementControl(control)),
			through,
			census: preCensus.imageDigest,
			deletes: Object.freeze(deletes),
			rewrites: Object.freeze(rewrites),
			compose: (labels: RoomRetentionLabels): Promise<RoomRetentionTarget> =>
				syncPromise(() => {
					const preparation = {
						decisionDigest: labels.decisionDigest,
						sourceProofDigest: labels.sourceProofDigest,
						throughEpoch: through,
						protectedScopes,
					};
					const idle = control.kind === "v3-live-journal-retirement-control-2" ? { ...control, drain: null } : control;
					const prepared = captureJournalRetirementControl({
						...idle,
						revision: control.revision + 1,
						sequence: control.sequence + 1,
						active: { sequence: control.sequence + 1, preparation },
					});
					const active = prepared.active;
					if (active === null) throw new TypeError("journal retirement active state missing");
					const nextControl = captureJournalRetirementControl({
						...prepared,
						revision: control.revision + 2,
						active: null,
						completed: active.preparation,
					});
					const bytes = encodeJournalRetirementControl(nextControl);
					const value = { objectId, record: bytes };
					chargeRetentionRow(book, "journal", "retirementControls", objectId, value);
					return Object.freeze({
						value,
						digest: retentionValueDigest("retirementControls", objectId, value),
						control: roomRetentionControlDigest(bytes),
					});
				}),
			write: (target: RoomRetentionTarget, writeBook: RoomRetentionProofBook): Promise<void> =>
				syncPromise(() => {
					const delEntry = db.prepare(
						`DELETE FROM ${t.acceptedEntries} WHERE object_id = ? AND epoch = ? AND anchor_digest = ? AND journal_sequence = ?`
					);
					for (const k of deletedEntryKeys) {
						writeBook.write({ kind: "delete", owner: "journal", store: "accepted_entries" });
						delEntry.run(k[0], k[1], k[2], k[3]);
					}
					const delScope = db.prepare(
						`DELETE FROM ${t.scopes} WHERE object_id = ? AND epoch = ? AND anchor_digest = ?`
					);
					for (const k of deletedHeaderKeys) {
						writeBook.write({ kind: "delete", owner: "journal", store: "scopes" });
						delScope.run(k[0], k[1], k[2]);
					}
					const stripScope = db.prepare(
						`UPDATE ${t.scopes} SET closed_membership_bytes = NULL WHERE object_id = ? AND epoch = ? AND anchor_digest = ?`
					);
					for (const k of strippedHeaderKeys) {
						writeBook.write({ kind: "rewrite", owner: "journal", store: "scopes" });
						stripScope.run(k[0], k[1], k[2]);
					}
					writeBook.write({ kind: "control", owner: "journal" });
					const row = target.value as Readonly<{ objectId: string; record: Uint8Array }>;
					if (birth) {
						db.prepare(`INSERT INTO ${t.retirementControls} (object_id, record, plan_record) VALUES (?, ?, NULL)`).run(
							objectId,
							row.record
						);
					} else {
						db.prepare(`UPDATE ${t.retirementControls} SET record = ?, plan_record = NULL WHERE object_id = ?`).run(
							row.record,
							objectId
						);
					}
				}),
		});
	});
}

// ============================================================================
// OPFS SQLite Live Journal Store Facade
// ============================================================================

export async function createOpfsBrowserRoomLiveJournalStore(
	options: Readonly<{ databaseName: string }>
): Promise<DurableLiveJournalStore & NativeReadReservationPort> {
	const session = await acquireOpfsRoomSession(options.databaseName);
	const snapshotValidation = createLiveJournalSnapshotValidation();
	const drainSourceMemo = createJournalRetirementDrainSourceMemo();
	const readReservations = session.createFacadeReadReservationTracker("journal");
	let closed = false;
	let poisoned = false;

	let retirementImageCacheRev = -1;
	const retirementImageCache = new Map<
		string,
		Readonly<{
			revision: number;
			controlRec: ReturnType<typeof readOpfsJournalRetirementControlRecord>;
			image: ReturnType<typeof captureOpfsJournalRetirementImage>;
			frames: readonly Uint8Array[];
		}>
	>();

	let durableSnapshotCacheRev = -1;
	let durableSnapshotCacheBytes = 0;
	const DURABLE_SNAPSHOT_CACHE_MAX_BYTES = 4 * 1024 * 1024;
	const DURABLE_SNAPSHOT_CACHE_MAX_ENTRY_BYTES = 1 * 1024 * 1024;
	const durableSnapshotCache = new Map<string, ReturnType<typeof loadDurableSnapshot>>();

	const estimateDurableSnapshotBytes = (durable: ReturnType<typeof loadDurableSnapshot>): number | undefined => {
		const anchor = durable.scope.exactCanonicalAnchorPreimageBytes;
		const sig = durable.scope.detachedAnchorSignature;
		const params = durable.scope.exactCanonicalParametersCarrierBytes;
		if (!(anchor instanceof Uint8Array) || !(sig instanceof Uint8Array) || !(params instanceof Uint8Array)) {
			return undefined;
		}
		let bytes = 256 + anchor.byteLength + sig.byteLength + params.byteLength;
		for (const row of durable.rows) {
			bytes += 128;
			if (row.sourceKind === "received") {
				if (
					!(row.exactCanonicalPreimageBytes instanceof Uint8Array) ||
					!(row.detachedSignature instanceof Uint8Array)
				) {
					return undefined;
				}
				bytes += row.exactCanonicalPreimageBytes.byteLength + row.detachedSignature.byteLength;
			}
		}
		return bytes;
	};

	const readCachedJournalImageDigest = (
		db: SqliteSyncDb,
		objectId: string
	): Readonly<{ imageDigest: string; controlBytes: Uint8Array | null }> => {
		const currentRev = session.ownerRevision("journal");
		if (currentRev !== retirementImageCacheRev) {
			retirementImageCache.clear();
			retirementImageCacheRev = currentRev;
		}
		const cached = retirementImageCache.get(objectId);
		if (cached !== undefined && cached.revision === currentRev) {
			return { imageDigest: cached.image.imageDigest, controlBytes: cached.controlRec?.bytes ?? null };
		}
		const controlRec = readOpfsJournalRetirementControlRecord(db, objectId);
		const img = captureOpfsJournalRetirementImage(db, objectId);
		return { imageDigest: img.imageDigest, controlBytes: controlRec?.bytes ?? null };
	};

	const loadDurableSnapshotCached = (
		db: SqliteSyncDb,
		scope: LiveJournalScope,
		header: SqlRow
	): ReturnType<typeof loadDurableSnapshot> => {
		if (session.inTransaction) {
			return loadDurableSnapshot(db, scope, header);
		}
		const rev = session.ownerRevision("journal");
		if (rev !== durableSnapshotCacheRev) {
			durableSnapshotCache.clear();
			durableSnapshotCacheBytes = 0;
			durableSnapshotCacheRev = rev;
		}
		const key = JSON.stringify([scope.objectId, scope.epoch, scope.anchorDigest]);
		const cached = durableSnapshotCache.get(key);
		if (cached !== undefined) {
			return cached;
		}
		const durable = loadDurableSnapshot(db, scope, header);
		const entryBytes = estimateDurableSnapshotBytes(durable);
		if (entryBytes !== undefined && entryBytes <= DURABLE_SNAPSHOT_CACHE_MAX_ENTRY_BYTES) {
			if (
				durableSnapshotCache.size >= 16 ||
				durableSnapshotCacheBytes + entryBytes > DURABLE_SNAPSHOT_CACHE_MAX_BYTES
			) {
				durableSnapshotCache.clear();
				durableSnapshotCacheBytes = 0;
			}
			durableSnapshotCache.set(key, durable);
			durableSnapshotCacheBytes += entryBytes;
		}
		return durable;
	};

	const unavailable = (): Readonly<{ ok: false; kind: LiveJournalFailureKind }> | undefined => {
		if (closed || session.closed) return Object.freeze({ ok: false as const, kind: "store-closed" as const });
		if (poisoned) return Object.freeze({ ok: false as const, kind: "store-poisoned" as const });
		return undefined;
	};

	const installScope = async (
		operation: "install" | "installEpochAnchor",
		rawInput: InstallLiveJournalGenesisInput
	): Promise<InstallLiveJournalGenesisResult> => {
		const blocked = unavailable();
		if (blocked !== undefined) return blocked;
		const captured = captureLiveJournalInput(operation, rawInput);
		if (!captured.ok) return captured;
		const { stored, parametersDigest } = captured.value as Readonly<{
			stored: Readonly<{
				scope: LiveJournalScope;
				exactCanonicalAnchorPreimageBytes: Uint8Array;
				detachedAnchorSignature: Uint8Array;
				parametersDigest: string;
				exactCanonicalParametersCarrierBytes: Uint8Array;
			}>;
			parametersDigest: string;
		}>;
		const scope = stored.scope;
		const t = OPFS_ROOM_TABLES.journal;

		// Read-first fast path: idempotent re-installs (e.g., predecessor scope validation during
		// activateCreatorSuccessorLive) and fenced/conflicting scopes return without opening a write tx.
		const precheck = await session.runRead((db): InstallLiveJournalGenesisResult | undefined => {
			const controlRec = readOpfsJournalRetirementControlRecord(db, scope.objectId);
			if (controlRec !== null && !journalRetirementAllows(controlRec.control, scope)) {
				return Object.freeze({ ok: false, kind: "retirement-fenced" });
			}
			const existing = readScopeHeaderRow(db, scope);
			if (existing === undefined) return undefined;
			const same =
				compareBytes(
					requireBlob(existing.exact_anchor_preimage, "exact_anchor_preimage"),
					stored.exactCanonicalAnchorPreimageBytes
				) === 0 &&
				compareBytes(
					requireBlob(existing.detached_anchor_signature, "detached_anchor_signature"),
					stored.detachedAnchorSignature
				) === 0 &&
				String(existing.parameters_digest) === parametersDigest &&
				compareBytes(
					requireBlob(existing.exact_parameters_carrier, "exact_parameters_carrier"),
					stored.exactCanonicalParametersCarrierBytes
				) === 0;
			if (!same) return Object.freeze({ ok: false, kind: "genesis-conflict" });
			return Object.freeze({
				ok: true,
				idempotent: true,
				scope: Object.freeze({ ...scope }),
				parametersDigest,
			});
		});
		if (precheck !== undefined) return precheck;

		return session.runWrite(["journal"], (db): InstallLiveJournalGenesisResult => {
			const controlRec = readOpfsJournalRetirementControlRecord(db, scope.objectId);
			if (controlRec !== null && !journalRetirementAllows(controlRec.control, scope)) {
				return Object.freeze({ ok: false, kind: "retirement-fenced" });
			}
			const existing = readScopeHeaderRow(db, scope);
			if (existing !== undefined) {
				const same =
					compareBytes(
						requireBlob(existing.exact_anchor_preimage, "exact_anchor_preimage"),
						stored.exactCanonicalAnchorPreimageBytes
					) === 0 &&
					compareBytes(
						requireBlob(existing.detached_anchor_signature, "detached_anchor_signature"),
						stored.detachedAnchorSignature
					) === 0 &&
					String(existing.parameters_digest) === parametersDigest &&
					compareBytes(
						requireBlob(existing.exact_parameters_carrier, "exact_parameters_carrier"),
						stored.exactCanonicalParametersCarrierBytes
					) === 0;
				if (!same) return Object.freeze({ ok: false, kind: "genesis-conflict" });
				return Object.freeze({
					ok: true,
					idempotent: true,
					scope: Object.freeze({ ...scope }),
					parametersDigest,
				});
			}
			db.prepare(
				`INSERT INTO ${t.scopes} (object_id, epoch, anchor_digest, next_journal_sequence, exact_anchor_preimage, detached_anchor_signature, parameters_digest, exact_parameters_carrier, closed_membership_bytes) VALUES (?, ?, ?, 0, ?, ?, ?, ?, NULL)`
			).run(
				scope.objectId,
				scope.epoch,
				scope.anchorDigest,
				stored.exactCanonicalAnchorPreimageBytes,
				stored.detachedAnchorSignature,
				parametersDigest,
				stored.exactCanonicalParametersCarrierBytes
			);
			if (controlRec !== null) {
				advanceJournalControlOnMutation(db, controlRec.control);
			}
			return Object.freeze({
				ok: true,
				idempotent: false,
				scope: Object.freeze({ ...scope }),
				parametersDigest,
			});
		});
	};

	const appendAccepted = async (rawInput: AppendAcceptedVertexInput): Promise<AppendAcceptedVertexResult> => {
		const blocked = unavailable();
		if (blocked !== undefined) return blocked;
		let candidate: AppendAcceptedVertexInput;
		let expectedNativeImage: Readonly<{ imageDigest: string; controlBytes: Uint8Array | null }> | undefined;
		if (
			rawInput !== null &&
			typeof rawInput === "object" &&
			Object.getOwnPropertyDescriptor(rawInput, "expectedNativeImage") !== undefined
		) {
			const source = captureSourceBoundJournalAppendInput(rawInput);
			if (!source.ok) return source;
			expectedNativeImage = source.value.expectedNativeImage;
			candidate = source.value.row as AppendAcceptedVertexInput;
		} else {
			const captured = captureLiveJournalInput("append", rawInput);
			if (!captured.ok) return captured;
			candidate = captured.value as AppendAcceptedVertexInput;
		}
		const t = OPFS_ROOM_TABLES.journal;

		// Read-first fast path: idempotent replays (e.g., predecessor epoch validation during
		// activateCreatorSuccessorLive) and read-detectable refusals avoid opening a write tx / fsync.
		// Check duplicate index rows first so non-duplicate appends avoid scanning retirement images twice.
		const precheck = await session.runRead((db): AppendAcceptedVertexResult | undefined => {
			const byDigestRaw = db
				.prepare(
					`SELECT ${ENTRY_SELECT_COLS} FROM ${t.acceptedEntries} WHERE object_id = ? AND epoch = ? AND anchor_digest = ? AND vertex_digest = ?`
				)
				.get(candidate.scope.objectId, candidate.scope.epoch, candidate.scope.anchorDigest, candidate.vertexDigest);
			const byRefRaw =
				candidate.sourceKind === "local-issued"
					? db
							.prepare(
								`SELECT ${ENTRY_SELECT_COLS} FROM ${t.acceptedEntries} WHERE object_id = ? AND epoch = ? AND anchor_digest = ? AND local_author = ? AND local_author_sequence = ?`
							)
							.get(
								candidate.scope.objectId,
								candidate.scope.epoch,
								candidate.scope.anchorDigest,
								candidate.author,
								candidate.authorSequence
							)
					: undefined;
			if (byDigestRaw === undefined && byRefRaw === undefined) {
				return undefined;
			}
			const controlRec = readOpfsJournalRetirementControlRecord(db, candidate.scope.objectId);
			let cachedDigest: string | undefined;
			if (expectedNativeImage !== undefined) {
				const actual = readCachedJournalImageDigest(db, candidate.scope.objectId);
				if (
					actual.imageDigest !== expectedNativeImage.imageDigest ||
					!sameControlBytes(controlRec?.bytes ?? null, expectedNativeImage.controlBytes)
				) {
					return Object.freeze({ ok: false, kind: "retirement-stale" });
				}
				cachedDigest = actual.imageDigest;
			}
			if (controlRec !== null && !journalRetirementAllows(controlRec.control, candidate.scope)) {
				return Object.freeze({ ok: false, kind: "retirement-fenced" });
			}
			const header = readScopeHeaderRow(db, candidate.scope);
			if (header === undefined) {
				return Object.freeze({
					ok: false,
					kind: hasInstalledEpochScope(db, candidate.scope) ? "wrong-scope" : "not-installed",
				});
			}
			const decision = decideLiveJournalDuplicate({
				candidate,
				digestRow: byDigestRaw === undefined ? null : toAcceptedRow(byDigestRaw),
				referenceRow: byRefRaw === undefined ? null : toAcceptedRow(byRefRaw),
			});
			if (decision.action === "conflict") {
				return Object.freeze({ ok: false, kind: "evidence-conflict" });
			}
			if (decision.action === "idempotent") {
				const nativeImage =
					expectedNativeImage === undefined
						? undefined
						: Object.freeze({
								imageDigest: cachedDigest ?? readCachedJournalImageDigest(db, candidate.scope.objectId).imageDigest,
								controlBytes: controlRec?.bytes ? new Uint8Array(controlRec.bytes) : null,
							});
				return Object.freeze({
					ok: true,
					scope: Object.freeze({ ...candidate.scope }),
					journalSequence: decision.journalSequence,
					vertexDigest: candidate.vertexDigest,
					sourceKind: decision.sourceKind,
					idempotent: true,
					...(nativeImage === undefined ? {} : { nativeImage }),
				});
			}
			return undefined;
		});
		if (precheck !== undefined) return precheck;

		return session.runWrite(["journal"], (db): AppendAcceptedVertexResult => {
			const controlRec = readOpfsJournalRetirementControlRecord(db, candidate.scope.objectId);
			let preImageDigest: string | undefined;
			if (expectedNativeImage !== undefined) {
				const actual = readCachedJournalImageDigest(db, candidate.scope.objectId);
				if (
					actual.imageDigest !== expectedNativeImage.imageDigest ||
					!sameControlBytes(controlRec?.bytes ?? null, expectedNativeImage.controlBytes)
				) {
					return Object.freeze({ ok: false, kind: "retirement-stale" });
				}
				preImageDigest = actual.imageDigest;
			}
			if (controlRec !== null && !journalRetirementAllows(controlRec.control, candidate.scope)) {
				return Object.freeze({ ok: false, kind: "retirement-fenced" });
			}
			const header = readScopeHeaderRow(db, candidate.scope);
			if (header === undefined) {
				return Object.freeze({
					ok: false,
					kind: hasInstalledEpochScope(db, candidate.scope) ? "wrong-scope" : "not-installed",
				});
			}

			const byDigestRaw = db
				.prepare(
					`SELECT ${ENTRY_SELECT_COLS} FROM ${t.acceptedEntries} WHERE object_id = ? AND epoch = ? AND anchor_digest = ? AND vertex_digest = ?`
				)
				.get(candidate.scope.objectId, candidate.scope.epoch, candidate.scope.anchorDigest, candidate.vertexDigest);
			const byRefRaw =
				candidate.sourceKind === "local-issued"
					? db
							.prepare(
								`SELECT ${ENTRY_SELECT_COLS} FROM ${t.acceptedEntries} WHERE object_id = ? AND epoch = ? AND anchor_digest = ? AND local_author = ? AND local_author_sequence = ?`
							)
							.get(
								candidate.scope.objectId,
								candidate.scope.epoch,
								candidate.scope.anchorDigest,
								candidate.author,
								candidate.authorSequence
							)
					: undefined;

			const decision = decideLiveJournalDuplicate({
				candidate,
				digestRow: byDigestRaw === undefined ? null : toAcceptedRow(byDigestRaw),
				referenceRow: byRefRaw === undefined ? null : toAcceptedRow(byRefRaw),
			});

			if (decision.action === "conflict") {
				return Object.freeze({ ok: false, kind: "evidence-conflict" });
			}
			if (decision.action === "idempotent") {
				const nativeImage =
					expectedNativeImage === undefined
						? undefined
						: Object.freeze({
								imageDigest: preImageDigest ?? readCachedJournalImageDigest(db, candidate.scope.objectId).imageDigest,
								controlBytes: controlRec?.bytes ? new Uint8Array(controlRec.bytes) : null,
							});
				return Object.freeze({
					ok: true,
					scope: Object.freeze({ ...candidate.scope }),
					journalSequence: decision.journalSequence,
					vertexDigest: candidate.vertexDigest,
					sourceKind: decision.sourceKind,
					idempotent: true,
					...(nativeImage === undefined ? {} : { nativeImage }),
				});
			}

			const seq = Number(header.next_journal_sequence);
			if (candidate.sourceKind === "received") {
				db.prepare(
					`INSERT INTO ${t.acceptedEntries} (object_id, epoch, anchor_digest, journal_sequence, source_kind, vertex_digest, received_preimage, received_signature, local_author, local_author_sequence) VALUES (?, ?, ?, ?, 'received', ?, ?, ?, NULL, NULL)`
				).run(
					candidate.scope.objectId,
					candidate.scope.epoch,
					candidate.scope.anchorDigest,
					seq,
					candidate.vertexDigest,
					candidate.exactCanonicalPreimageBytes,
					candidate.detachedSignature
				);
			} else {
				db.prepare(
					`INSERT INTO ${t.acceptedEntries} (object_id, epoch, anchor_digest, journal_sequence, source_kind, vertex_digest, received_preimage, received_signature, local_author, local_author_sequence) VALUES (?, ?, ?, ?, 'local-issued', ?, NULL, NULL, ?, ?)`
				).run(
					candidate.scope.objectId,
					candidate.scope.epoch,
					candidate.scope.anchorDigest,
					seq,
					candidate.vertexDigest,
					candidate.author,
					candidate.authorSequence
				);
			}
			db.prepare(
				`UPDATE ${t.scopes} SET next_journal_sequence = ? WHERE object_id = ? AND epoch = ? AND anchor_digest = ?`
			).run(seq + 1, candidate.scope.objectId, candidate.scope.epoch, candidate.scope.anchorDigest);

			let nextCtrlBytes: Uint8Array | null = controlRec?.bytes ? new Uint8Array(controlRec.bytes) : null;
			if (controlRec !== null) {
				nextCtrlBytes = advanceJournalControlOnMutation(db, controlRec.control);
			}
			const nativeImage =
				expectedNativeImage === undefined
					? undefined
					: Object.freeze({
							imageDigest: captureOpfsJournalRetirementImage(db, candidate.scope.objectId).imageDigest,
							controlBytes: nextCtrlBytes,
						});
			return Object.freeze({
				ok: true,
				scope: Object.freeze({ ...candidate.scope }),
				journalSequence: seq,
				vertexDigest: candidate.vertexDigest,
				sourceKind: candidate.sourceKind,
				idempotent: false,
				...(nativeImage === undefined ? {} : { nativeImage }),
			});
		});
	};

	const appendLocalBatchInTx = (
		db: SqliteSyncDb,
		input: Readonly<{
			readonly scope: LiveJournalScope;
			readonly rows: readonly Readonly<{
				readonly author: string;
				readonly authorSequence: number;
				readonly vertexDigest: string;
			}>[];
			readonly expectedNativeImage?: Readonly<{
				readonly imageDigest: string;
				readonly controlBytes: Uint8Array | null;
			}>;
			/** `best-effort`: when the image cannot be made (past its limits, say), the rows are saved without it. */
			readonly includeNativeImage?: true | "best-effort";
		}>
	):
		| Readonly<{
				ok: true;
				journalRows: readonly Readonly<{ readonly journalSequence: number; readonly vertexDigest: string }>[];
				journalNativeImage?: Readonly<{ readonly imageDigest: string; readonly controlBytes: Uint8Array | null }>;
		  }>
		| Readonly<{ ok: false; kind: LiveJournalFailureKind }> => {
		const t = OPFS_ROOM_TABLES.journal;
		const controlRec = readOpfsJournalRetirementControlRecord(db, input.scope.objectId);
		if (input.expectedNativeImage !== undefined) {
			const actual = readCachedJournalImageDigest(db, input.scope.objectId);
			if (
				actual.imageDigest !== input.expectedNativeImage.imageDigest ||
				!sameControlBytes(controlRec?.bytes ?? null, input.expectedNativeImage.controlBytes)
			) {
				return Object.freeze({ ok: false, kind: "retirement-stale" });
			}
		}
		if (controlRec !== null && !journalRetirementAllows(controlRec.control, input.scope)) {
			return Object.freeze({ ok: false, kind: "retirement-fenced" });
		}
		const header = readScopeHeaderRow(db, input.scope);
		if (header === undefined) {
			return Object.freeze({
				ok: false,
				kind: hasInstalledEpochScope(db, input.scope) ? "wrong-scope" : "not-installed",
			});
		}

		let seq = Number(header.next_journal_sequence);
		const inserted: Array<Readonly<{ journalSequence: number; vertexDigest: string }>> = [];
		const insertStmt = db.prepare(
			`INSERT INTO ${t.acceptedEntries} (object_id, epoch, anchor_digest, journal_sequence, source_kind, vertex_digest, received_preimage, received_signature, local_author, local_author_sequence) VALUES (?, ?, ?, ?, 'local-issued', ?, NULL, NULL, ?, ?)`
		);
		const byDigestStmt = db.prepare(
			`SELECT 1 FROM ${t.acceptedEntries} WHERE object_id = ? AND epoch = ? AND anchor_digest = ? AND vertex_digest = ?`
		);
		const byRefStmt = db.prepare(
			`SELECT 1 FROM ${t.acceptedEntries} WHERE object_id = ? AND epoch = ? AND anchor_digest = ? AND local_author = ? AND local_author_sequence = ?`
		);
		// Pre-validate every row in the batch (including duplicates within the batch itself)
		// BEFORE inserting any row so a conflict on a later row never leaves partial writes committed.
		const seenDigests = new Set<string>();
		const seenRefs = new Set<string>();
		for (const row of input.rows) {
			const refKey = JSON.stringify([row.author, row.authorSequence]);
			if (
				seenDigests.has(row.vertexDigest) ||
				seenRefs.has(refKey) ||
				byDigestStmt.get(input.scope.objectId, input.scope.epoch, input.scope.anchorDigest, row.vertexDigest) !==
					undefined ||
				byRefStmt.get(
					input.scope.objectId,
					input.scope.epoch,
					input.scope.anchorDigest,
					row.author,
					row.authorSequence
				) !== undefined
			) {
				return Object.freeze({ ok: false, kind: "evidence-conflict" });
			}
			seenDigests.add(row.vertexDigest);
			seenRefs.add(refKey);
		}
		for (const row of input.rows) {
			insertStmt.run(
				input.scope.objectId,
				input.scope.epoch,
				input.scope.anchorDigest,
				seq,
				row.vertexDigest,
				row.author,
				row.authorSequence
			);
			inserted.push(Object.freeze({ journalSequence: seq, vertexDigest: row.vertexDigest }));
			seq++;
		}
		db.prepare(
			`UPDATE ${t.scopes} SET next_journal_sequence = ? WHERE object_id = ? AND epoch = ? AND anchor_digest = ?`
		).run(seq, input.scope.objectId, input.scope.epoch, input.scope.anchorDigest);

		let nextCtrlBytes: Uint8Array | null = controlRec?.bytes ? new Uint8Array(controlRec.bytes) : null;
		if (controlRec !== null) {
			nextCtrlBytes = advanceJournalControlOnMutation(db, controlRec.control);
		}
		let journalNativeImage: Readonly<{ imageDigest: string; controlBytes: Uint8Array | null }> | undefined;
		if (input.includeNativeImage !== undefined || input.expectedNativeImage !== undefined) {
			try {
				journalNativeImage = Object.freeze({
					imageDigest: captureOpfsJournalRetirementImage(db, input.scope.objectId).imageDigest,
					controlBytes: nextCtrlBytes,
				});
			} catch (error) {
				// Only the commit decides whether a best-effort caller's rows are saved.
				if (input.includeNativeImage !== "best-effort" || input.expectedNativeImage !== undefined) throw error;
			}
		}
		return Object.freeze({
			ok: true,
			journalRows: Object.freeze(inserted),
			...(journalNativeImage === undefined ? {} : { journalNativeImage }),
		});
	};

	const appendAcceptedLocalBatch = async (
		rawInput: AppendAcceptedLocalBatchInput
	): Promise<AppendAcceptedLocalBatchResult> => {
		const blocked = unavailable();
		if (blocked !== undefined) return blocked;
		const captured = captureLocalBatchJournalAppendInput(rawInput);
		if (!captured.ok) return captured;
		return session.runWrite(["journal"], (db): AppendAcceptedLocalBatchResult => {
			const res = appendLocalBatchInTx(db, {
				scope: captured.value.scope,
				rows: captured.value.rows,
				...(captured.value.expectedNativeImage === undefined
					? {}
					: { expectedNativeImage: captured.value.expectedNativeImage }),
				includeNativeImage: true,
			});
			if (!res.ok) return res;
			if (res.journalNativeImage === undefined) {
				throw new TypeError("missing journal native image after local batch append");
			}
			return Object.freeze({
				ok: true,
				scope: Object.freeze({ ...captured.value.scope }),
				rows: res.journalRows,
				nativeImage: res.journalNativeImage,
			});
		});
	};

	// Readiness and a requested first page describe one complete SQLite snapshot.
	// A standalone readiness call still validates the full journal without cloning rows.
	type Replay = Readonly<{
		readiness: LiveJournalReadinessResult;
		firstPage?: LiveJournalPageResult;
		limit?: number;
		isCurrent?(): boolean;
	}>;
	const currentSnapshot = (db: SqliteSyncDb, scope: LiveJournalScope, firstLimit?: number): Replay => {
		const controlRec = readOpfsJournalRetirementControlRecord(db, scope.objectId);
		if (controlRec !== null && !journalRetirementAllows(controlRec.control, scope)) {
			return { readiness: Object.freeze({ ok: false, kind: "stale-snapshot" }) };
		}
		const header = readScopeHeaderRow(db, scope);
		if (header === undefined) {
			return {
				readiness: hasInstalledEpochScope(db, scope)
					? Object.freeze({ ok: false, kind: "wrong-scope" })
					: Object.freeze({ ok: true, ready: false, kind: "not-installed" }),
			};
		}
		const durable = loadDurableSnapshotCached(db, scope, header);
		const derived =
			firstLimit === undefined
				? deriveLiveJournalSnapshotReadiness({ durable, validation: snapshotValidation } as never)
				: deriveLiveJournalSnapshot({ durable, validation: snapshotValidation } as never);
		if (!derived.ok) {
			poisoned = true;
			return { readiness: Object.freeze({ ok: false, kind: "store-poisoned" }) };
		}
		const rowCount = "rows" in derived ? derived.rows.length : derived.rowCount;
		const ready = Object.freeze({
			ok: true as const,
			ready: true as const,
			scope: Object.freeze({ ...scope }),
			snapshot: derived.token,
			rowCount,
		});
		if (firstLimit === undefined || !("rows" in derived)) return { readiness: ready };
		// deriveLiveJournalSnapshot detaches every row from the cached durable image.
		const limit = rowCount === 0 ? 1 : Math.min(firstLimit, rowCount);
		const firstPage = Object.freeze({
			ok: true as const,
			scope: ready.scope,
			snapshot: derived.token,
			rows: Object.freeze(derived.rows.slice(0, limit)),
			nextSequence: rowCount > limit ? limit - 1 : null,
		});
		return { readiness: ready, firstPage, limit };
	};
	const readCurrent = <T>(
		input: LiveJournalReadinessInput,
		firstLimit: number | undefined,
		project: (replay: Replay) => T
	): T | Promise<T> => {
		const blocked = unavailable();
		if (blocked !== undefined) return project({ readiness: blocked });
		const captured = captureLiveJournalInput("readiness", input);
		if (!captured.ok) return project({ readiness: captured });
		return session.readStep((db) => project(currentSnapshot(db, captured.value as LiveJournalScope, firstLimit)));
	};
	const readiness = (input: LiveJournalReadinessInput): Promise<LiveJournalReadinessResult> =>
		syncPromise(() => readCurrent(input, undefined, (replay) => replay.readiness));
	const readReplay = (input: Readonly<{ scope: LiveJournalScope; firstLimit: number }>): Promise<Replay> =>
		syncPromise(() => {
			const { scope, firstLimit } = input;
			if (!Number.isSafeInteger(firstLimit) || firstLimit < 1 || firstLimit > 128)
				throw new TypeError("malformed-input");
			return readCurrent({ scope }, firstLimit, (replay) => {
				if (replay.firstPage === undefined) return Object.freeze(replay);
				// The consumer can yield before it uses the page. A journal write (a retirement fence included), a
				// close or a poisoned store in between sends it back to readPage, which answers for that later state.
				const revision = session.ownerRevision("journal");
				const isCurrent = (): boolean => unavailable() === undefined && session.ownerRevision("journal") === revision;
				return Object.freeze({ ...replay, isCurrent });
			});
		});

	const readAnchorPreimage = (rawInput: LiveJournalAnchorReadInput): Promise<LiveJournalAnchorReadResult> =>
		syncPromise(() => {
			const blocked = unavailable();
			if (blocked !== undefined) return blocked;
			const captured = captureLiveJournalInput("anchorRead", rawInput);
			if (!captured.ok) return captured;
			const input = captured.value as LiveJournalAnchorReadInput;
			return session.readStep((db): LiveJournalAnchorReadResult => {
				const header = readScopeHeaderRow(db, input.scope);
				if (header === undefined) return Object.freeze({ ok: true, kind: "missing" });
				return captureLiveJournalAnchorReadObservation(input, {
					scope: input.scope,
					exactCanonicalAnchorPreimageBytes: copyBlobOrNull(header.exact_anchor_preimage),
				});
			});
		});

	const readSignedAnchorEnvelope = (
		rawInput: LiveJournalSignedAnchorReadInput
	): Promise<LiveJournalSignedAnchorReadResult> =>
		syncPromise(() => {
			const blocked = unavailable();
			if (blocked !== undefined) return blocked;
			const captured = captureLiveJournalSignedAnchorReadInput(rawInput);
			if (!captured.ok) return captured;
			return session.readStep((db): LiveJournalSignedAnchorReadResult => {
				const header = readScopeHeaderRow(db, captured.value.scope);
				if (header === undefined) return Object.freeze({ ok: true, kind: "missing" });
				const obs = captureLiveJournalSignedAnchorReadObservation(captured.value, {
					scope: captured.value.scope,
					nextJournalSequence: Number(header.next_journal_sequence),
					exactCanonicalAnchorPreimageBytes: copyBlobOrNull(header.exact_anchor_preimage),
					detachedAnchorSignature: copyBlobOrNull(header.detached_anchor_signature),
					parametersDigest: String(header.parameters_digest),
					exactCanonicalParametersCarrierBytes: copyBlobOrNull(header.exact_parameters_carrier),
				});
				if (!obs.ok) return obs;
				const v = obs.value;
				return Object.freeze({
					ok: true,
					kind: "present",
					scope: v.scope,
					parametersDigest: v.parametersDigest,
					envelope: Object.freeze({
						objectId: v.scope.objectId,
						exactCanonicalAnchorPreimageBytes: v.exactCanonicalAnchorPreimageBytes,
						detachedAnchorSignature: v.detachedAnchorSignature,
						exactCanonicalParametersCarrierBytes: v.exactCanonicalParametersCarrierBytes,
					}),
				});
			});
		});

	const importHistoricalAnchor = async (
		rawInput: LiveJournalHistoricalAnchorImportInput
	): Promise<LiveJournalHistoricalAnchorImportResult> => {
		const blocked = unavailable();
		if (blocked !== undefined) return blocked;
		const captured = captureLiveJournalHistoricalAnchorImportInput(rawInput);
		if (!captured.ok) return captured;
		const { stored, parametersDigest } = captured.value;
		const scope = stored.scope;
		const t = OPFS_ROOM_TABLES.journal;

		return session.runWrite(["journal"], (db): LiveJournalHistoricalAnchorImportResult => {
			const controlRec = readOpfsJournalRetirementControlRecord(db, scope.objectId);
			if (controlRec !== null && !journalRetirementAllows(controlRec.control, scope)) {
				return Object.freeze({ ok: false, kind: "retirement-fenced" });
			}
			const existing = readScopeHeaderRow(db, scope);
			if (existing !== undefined) {
				const same =
					compareBytes(
						requireBlob(existing.exact_anchor_preimage, "exact_anchor_preimage"),
						stored.exactCanonicalAnchorPreimageBytes
					) === 0 &&
					compareBytes(
						requireBlob(existing.detached_anchor_signature, "detached_anchor_signature"),
						stored.detachedAnchorSignature
					) === 0 &&
					String(existing.parameters_digest) === parametersDigest &&
					compareBytes(
						requireBlob(existing.exact_parameters_carrier, "exact_parameters_carrier"),
						stored.exactCanonicalParametersCarrierBytes
					) === 0;
				if (!same) return Object.freeze({ ok: false, kind: "genesis-conflict" });
				return Object.freeze({
					ok: true,
					idempotent: true,
					scope: Object.freeze({ ...scope }),
					parametersDigest,
				});
			}
			db.prepare(
				`INSERT INTO ${t.scopes} (object_id, epoch, anchor_digest, next_journal_sequence, exact_anchor_preimage, detached_anchor_signature, parameters_digest, exact_parameters_carrier, closed_membership_bytes) VALUES (?, ?, ?, 0, ?, ?, ?, ?, NULL)`
			).run(
				scope.objectId,
				scope.epoch,
				scope.anchorDigest,
				stored.exactCanonicalAnchorPreimageBytes,
				stored.detachedAnchorSignature,
				parametersDigest,
				stored.exactCanonicalParametersCarrierBytes
			);
			if (controlRec !== null) {
				advanceJournalControlOnMutation(db, controlRec.control);
			}
			return Object.freeze({
				ok: true,
				idempotent: false,
				scope: Object.freeze({ ...scope }),
				parametersDigest,
			});
		});
	};

	const readPage = (rawInput: LiveJournalPageInput): Promise<LiveJournalPageResult> =>
		syncPromise(() => {
			const blocked = unavailable();
			if (blocked !== undefined) return blocked;
			const captured = captureLiveJournalInput("page", rawInput);
			if (!captured.ok) return captured;
			const page = captured.value as Readonly<{
				scope: LiveJournalScope;
				snapshot: LiveJournalSnapshotToken;
				afterSequence: number;
				limit: number;
			}>;
			return session.readStep((db): LiveJournalPageResult => {
				const controlRec = readOpfsJournalRetirementControlRecord(db, page.scope.objectId);
				if (controlRec !== null && !journalRetirementAllows(controlRec.control, page.scope)) {
					return Object.freeze({ ok: false, kind: "stale-snapshot" });
				}
				const header = readScopeHeaderRow(db, page.scope);
				if (header === undefined) {
					return Object.freeze({
						ok: false,
						kind: hasInstalledEpochScope(db, page.scope) ? "wrong-scope" : "not-installed",
					});
				}
				const durable = loadDurableSnapshotCached(db, page.scope, header);
				const derived = deriveLiveJournalSnapshot({
					durable,
					validation: snapshotValidation,
					highWatermark: page.snapshot.highWatermark,
					supplied: page.snapshot,
				} as never);
				if (!derived.ok) {
					if (derived.kind === "store-poisoned") poisoned = true;
					return Object.freeze({ ok: false, kind: derived.kind });
				}
				const rows = derived.rows.filter((r) => r.journalSequence > page.afterSequence);
				const selected = Object.freeze(
					rows.slice(0, page.limit).map((r) =>
						r.sourceKind === "received"
							? Object.freeze({
									...r,
									exactCanonicalPreimageBytes: new Uint8Array(r.exactCanonicalPreimageBytes),
									detachedSignature: new Uint8Array(r.detachedSignature),
								})
							: r
					)
				);
				const nextSequence =
					selected.length < rows.length ? (selected[selected.length - 1]?.journalSequence ?? null) : null;
				return Object.freeze({
					ok: true,
					scope: Object.freeze({ ...page.scope }),
					snapshot: derived.token,
					rows: selected,
					nextSequence,
				});
			});
		});

	const readClosedMembership = (
		rawInput: LiveJournalClosedMembershipReadInput
	): Promise<LiveJournalClosedMembershipReadResult> =>
		syncPromise(() => {
			const blocked = unavailable();
			if (blocked !== undefined) return blocked;
			let input: LiveJournalClosedMembershipReadInput;
			try {
				input = captureJournalClosedMembershipReadInput(rawInput);
			} catch {
				return Object.freeze({ ok: false, kind: "malformed-input" });
			}
			return session.readStep((db): LiveJournalClosedMembershipReadResult => {
				const header = readScopeHeaderRow(db, input.scope);
				if (header === undefined || header.closed_membership_bytes === null) {
					return Object.freeze({ ok: true, kind: "missing" });
				}
				return captureJournalClosedMembershipObservation(
					input,
					input.scope,
					copyBlobOrNull(header.closed_membership_bytes)
				);
			});
		});

	const recordClosedMembership = async (
		rawInput: Readonly<{
			scope: LiveJournalScope;
			exactCanonicalMembershipBytes: Uint8Array;
			expectedNativeImage: Readonly<{ imageDigest: string; controlBytes: Uint8Array | null }>;
		}>
	): Promise<
		LiveJournalRetirementResult<Readonly<{ idempotent: boolean; imageDigest: string; controlBytes: Uint8Array | null }>>
	> => {
		const blocked = unavailable();
		if (blocked !== undefined) return blocked;
		let input: ReturnType<typeof captureJournalClosedMembershipInput>;
		try {
			input = captureJournalClosedMembershipInput(rawInput);
		} catch {
			return Object.freeze({ ok: false, kind: "malformed-input" });
		}
		const t = OPFS_ROOM_TABLES.journal;
		// Read-first fast path: idempotent closed-membership recording skips BEGIN IMMEDIATE / fsync.
		const precheck = await session.runRead((db) => {
			const controlRec = readOpfsJournalRetirementControlRecord(db, input.scope.objectId);
			const img = captureOpfsJournalRetirementImage(db, input.scope.objectId);
			if (
				img.imageDigest !== input.expectedNativeImage.imageDigest ||
				!sameControlBytes(controlRec?.bytes ?? null, input.expectedNativeImage.controlBytes)
			) {
				return Object.freeze({ ok: false as const, kind: "retirement-stale" as const });
			}
			const header = readScopeHeaderRow(db, input.scope);
			if (header === undefined) return Object.freeze({ ok: false as const, kind: "not-installed" as const });
			const existing = copyBlobOrNull(header.closed_membership_bytes);
			if (existing !== null && compareBytes(existing, input.exactCanonicalMembershipBytes) === 0) {
				return Object.freeze({
					ok: true as const,
					value: Object.freeze({
						idempotent: true,
						imageDigest: img.imageDigest,
						controlBytes: controlRec?.bytes ? new Uint8Array(controlRec.bytes) : null,
					}),
				});
			}
			return undefined;
		});
		if (precheck !== undefined) return precheck;

		return session.runWrite(["journal"], (db) => {
			const controlRec = readOpfsJournalRetirementControlRecord(db, input.scope.objectId);
			const img = captureOpfsJournalRetirementImage(db, input.scope.objectId);
			if (
				img.imageDigest !== input.expectedNativeImage.imageDigest ||
				!sameControlBytes(controlRec?.bytes ?? null, input.expectedNativeImage.controlBytes)
			) {
				return Object.freeze({ ok: false as const, kind: "retirement-stale" as const });
			}
			const header = readScopeHeaderRow(db, input.scope);
			if (header === undefined) return Object.freeze({ ok: false as const, kind: "not-installed" as const });
			const existing = copyBlobOrNull(header.closed_membership_bytes);
			if (existing !== null) {
				if (compareBytes(existing, input.exactCanonicalMembershipBytes) === 0) {
					return Object.freeze({
						ok: true as const,
						value: Object.freeze({
							idempotent: true,
							imageDigest: img.imageDigest,
							controlBytes: controlRec?.bytes ? new Uint8Array(controlRec.bytes) : null,
						}),
					});
				}
				if (!journalClosedMembershipCanExtend(existing, input.exactCanonicalMembershipBytes)) {
					return Object.freeze({ ok: false as const, kind: "evidence-conflict" as const });
				}
			}
			db.prepare(
				`UPDATE ${t.scopes} SET closed_membership_bytes = ? WHERE object_id = ? AND epoch = ? AND anchor_digest = ?`
			).run(input.exactCanonicalMembershipBytes, input.scope.objectId, input.scope.epoch, input.scope.anchorDigest);
			let nextCtrlBytes: Uint8Array | null = controlRec?.bytes ? new Uint8Array(controlRec.bytes) : null;
			if (controlRec !== null) {
				nextCtrlBytes = advanceJournalControlOnMutation(db, controlRec.control);
			}
			const nextImg = captureOpfsJournalRetirementImage(db, input.scope.objectId);
			return Object.freeze({
				ok: true as const,
				value: Object.freeze({
					idempotent: false,
					imageDigest: nextImg.imageDigest,
					controlBytes: nextCtrlBytes,
				}),
			});
		});
	};

	const enrolledRetirementObservations = new WeakMap<
		LiveJournalRetirementImageObservation,
		Readonly<{ objectId: string; revision: number }>
	>();

	const readRetirementImageImpl = (
		rawInput: Readonly<{ objectId: string }>
	): Promise<LiveJournalRetirementResult<LiveJournalRetirementImageObservation>> =>
		syncPromise(() => {
			const blocked = unavailable();
			if (blocked !== undefined) return blocked;
			let objectId: string;
			try {
				objectId = captureJournalRetirementObject(rawInput);
			} catch {
				return Object.freeze({ ok: false, kind: "malformed-input" });
			}
			const currentRev = session.ownerRevision("journal");
			if (currentRev !== retirementImageCacheRev) {
				retirementImageCache.clear();
				retirementImageCacheRev = currentRev;
			}
			let entry = retirementImageCache.get(objectId);
			if (entry === undefined || entry.revision !== currentRev) {
				entry = session.runReadSync((db) => {
					const controlRec = readOpfsJournalRetirementControlRecord(db, objectId);
					const frames: Uint8Array[] = [];
					const image = captureOpfsJournalRetirementImage(db, objectId, frames);
					return Object.freeze({ revision: currentRev, controlRec, image, frames });
				});
				retirementImageCache.set(objectId, entry);
			}
			if (entry.image.scopeCount === 0) {
				return Object.freeze({ ok: false as const, kind: "not-installed" as const });
			}
			const carriers: Uint8Array[] = [];
			if (entry.controlRec !== null) {
				carriers.push(new Uint8Array(entry.controlRec.bytes));
				if (entry.controlRec.planBytes !== null) carriers.push(new Uint8Array(entry.controlRec.planBytes));
			}
			const drainSource = reconstructJournalRetirementDrainSource(
				entry.controlRec?.control ?? null,
				entry.image,
				entry.frames,
				opfsJournalRetirementFrame,
				drainSourceMemo
			);
			const observation: LiveJournalRetirementImageObservation = Object.freeze({
				control: entry.controlRec?.control ?? null,
				exactCanonicalControlCarriers: Object.freeze(carriers),
				image: entry.image,
				canonicalRows: Object.freeze(entry.frames.map((frame) => new Uint8Array(frame))),
				...(drainSource === undefined ? {} : { drainSource }),
			});
			if (session.hasReadHold("journal")) {
				enrolledRetirementObservations.set(observation, Object.freeze({ objectId, revision: currentRev }));
			}
			return Object.freeze({
				ok: true as const,
				value: observation,
			});
		});

	const readRetirementImage: LiveJournalRetirementImageReader = (input) => readRetirementImageImpl(input);
	Object.defineProperty(readRetirementImage, "captureCurrentProbe", {
		value: function (
			this: LiveJournalRetirementImageReader,
			observation: LiveJournalRetirementImageObservation
		): Readonly<{ checkCurrent(): Promise<LiveJournalRetirementResult<null>> }> | undefined {
			if (this !== readRetirementImage || unavailable() !== undefined) return undefined;
			const enrolled = enrolledRetirementObservations.get(observation);
			if (enrolled === undefined) return undefined;
			enrolledRetirementObservations.delete(observation);
			if (!session.hasReadHold("journal")) return undefined;
			const capturedRevision = enrolled.revision;
			const probe = Object.freeze({
				checkCurrent: function (
					this: Readonly<{ checkCurrent(): Promise<LiveJournalRetirementResult<null>> }>
				): Promise<LiveJournalRetirementResult<null>> {
					if (this !== probe) {
						return Promise.resolve(Object.freeze({ ok: false as const, kind: "malformed-input" as const }));
					}
					return syncPromise(() => {
						const blocked = unavailable();
						if (blocked !== undefined) return blocked;
						if (!session.hasReadHold("journal")) {
							return Object.freeze({ ok: false as const, kind: "retirement-released" as const });
						}
						if (session.ownerRevision("journal") !== capturedRevision) {
							return Object.freeze({ ok: false as const, kind: "retirement-stale" as const });
						}
						return Object.freeze({ ok: true as const, value: null });
					});
				},
			});
			return probe;
		},
	});
	Object.freeze(readRetirementImage);

	const acquireRetirementControlWithTx = async (
		rawInput: Readonly<{ objectId: string }>,
		tx?: OpfsRetirementTransaction
	): Promise<LiveJournalRetirementResult<LiveJournalRetirementControlRead>> => {
		const blocked = unavailable();
		if (blocked !== undefined) return blocked;
		let objectId: string;
		try {
			objectId = captureJournalRetirementObject(rawInput);
		} catch {
			return Object.freeze({ ok: false, kind: "malformed-input" });
		}
		const t = OPFS_ROOM_TABLES.journal;
		const runRead = <T>(fn: (db: SqliteSyncDb) => T): Promise<T> =>
			tx !== undefined ? tx.runRead(fn) : session.runRead(fn);
		const runWrite = <T>(fn: (db: SqliteSyncDb) => T): Promise<T> =>
			tx !== undefined ? tx.runWrite(["journal"], fn) : session.runWrite(["journal"], fn);
		const existingLoaded = await runRead((db) => {
			const rec = readOpfsJournalRetirementControlRecord(db, objectId);
			if (rec === null) return undefined;
			const frames: Uint8Array[] = [];
			const image = captureOpfsJournalRetirementImage(db, objectId, frames);
			return Object.freeze({ control: rec.control, bytes: rec.bytes, image, frames });
		});
		const loaded =
			existingLoaded ??
			(await runWrite((db) => {
				let rec = readOpfsJournalRetirementControlRecord(db, objectId);
				if (rec === null) {
					const born = captureJournalRetirementControl({
						kind: "v3-live-journal-retirement-control-1",
						objectId,
						incarnation: randomHex(32),
						revision: 0,
						sequence: 0,
						active: null,
						completed: null,
					});
					const bytes = encodeJournalRetirementControl(born);
					db.prepare(`INSERT INTO ${t.retirementControls} (object_id, record, plan_record) VALUES (?, ?, NULL)`).run(
						objectId,
						bytes
					);
					rec = Object.freeze({ control: born, bytes, planBytes: null });
				}
				const frames: Uint8Array[] = [];
				const image = captureOpfsJournalRetirementImage(db, objectId, frames);
				return Object.freeze({ control: rec.control, bytes: rec.bytes, image, frames });
			}));
		const pinnedEpoch = tx?.captureTxEpoch();

		let currentControlBytes = loaded.bytes;
		const drainSource = reconstructJournalRetirementDrainSource(
			loaded.control,
			loaded.image,
			loaded.frames,
			opfsJournalRetirementFrame,
			drainSourceMemo
		);
		return Object.freeze({
			ok: true as const,
			value: createJournalRetirementControlRead(
				loaded.control,
				loaded.image,
				async (next, deletions, nextCarriers) => {
					const b = unavailable();
					if (b !== undefined) return b;
					if (tx !== undefined && (pinnedEpoch === undefined || !tx.isTxEpochCurrent(pinnedEpoch))) {
						return Object.freeze({ ok: false as const, kind: "retirement-stale" as const });
					}
					return runWrite((db) => {
						const live = readOpfsJournalRetirementControlRecord(db, objectId);
						if (live === null || !sameControlBytes(live.bytes, currentControlBytes)) {
							return Object.freeze({ ok: false as const, kind: "retirement-stale" as const });
						}
						if (deletions !== undefined && deletions.length > 0) {
							const delEntryStmt = db.prepare(
								`DELETE FROM ${t.acceptedEntries} WHERE object_id = ? AND epoch = ? AND anchor_digest = ? AND journal_sequence = ?`
							);
							const delScopeStmt = db.prepare(
								`DELETE FROM ${t.scopes} WHERE object_id = ? AND epoch = ? AND anchor_digest = ?`
							);
							for (const item of deletions) {
								if ("row" in item) {
									delEntryStmt.run(
										item.scope.objectId,
										item.scope.epoch,
										item.scope.anchorDigest,
										item.row.journalSequence
									);
								} else {
									delScopeStmt.run(item.scope.objectId, item.scope.epoch, item.scope.anchorDigest);
								}
							}
						}
						const nextBytes = new Uint8Array(nextCarriers.controlBytes);
						const nextPlanBytes = nextCarriers.planBytes === undefined ? null : new Uint8Array(nextCarriers.planBytes);
						db.prepare(`UPDATE ${t.retirementControls} SET record = ?, plan_record = ? WHERE object_id = ?`).run(
							nextBytes,
							nextPlanBytes,
							objectId
						);
						currentControlBytes = nextBytes;
						return Object.freeze({ ok: true as const, value: next });
					});
				},
				loaded.frames,
				drainSource
			),
		});
	};
	const acquireRetirementControl = (
		rawInput: Readonly<{ objectId: string }>
	): Promise<LiveJournalRetirementResult<LiveJournalRetirementControlRead>> => acquireRetirementControlWithTx(rawInput);

	const facade: DurableLiveJournalStore & NativeReadReservationPort = {
		installGenesis: (input: InstallLiveJournalGenesisInput) => installScope("install", input),
		installEpochAnchor: (input: InstallLiveJournalGenesisInput) => installScope("installEpochAnchor", input),
		appendAccepted,
		appendAcceptedLocalBatch,
		readiness,
		readAnchorPreimage,
		readSignedAnchorEnvelope,
		importHistoricalAnchor,
		readPage,
		readClosedMembership,
		recordClosedMembership,
		readRetirementImage,
		acquireRetirementControl,
		acquireNativeReadReservation: (input: Readonly<{ objectId: string }>) => readReservations.acquire(input),
		close: async () => {
			if (closed) return;
			closed = true;
			await readReservations.releaseAll();
			retirementImageCache.clear();
			durableSnapshotCache.clear();
			durableSnapshotCacheBytes = 0;
			session.releaseRef();
		},
	};
	// A decorator replacing readiness or readPage must not inherit the internal replay hook via spread.
	Object.defineProperty(facade, "readReplay", { value: readReplay });
	const storeObj = Object.freeze(facade);

	journalSessions.set(
		storeObj,
		Object.freeze({
			session,
			isClosed: () => closed,
			acquireRetirementInTx: (rawInput, tx) => acquireRetirementControlWithTx(rawInput, tx),
		})
	);

	registerOpfsJournalCoordinatorParticipant(storeObj, {
		session,
		originalAppendAccepted: storeObj.appendAccepted,
		originalAppendAcceptedLocalBatch: storeObj.appendAcceptedLocalBatch,
		isClosed: () => closed,
		appendInTx: (db, input) => {
			const blocked = unavailable();
			if (blocked !== undefined) throw new Error(`LIVE_JOURNAL_APPEND_FAILED:${blocked.kind}`);
			const captured = captureLocalBatchJournalAppendInput({
				scope: input.scope,
				rows: input.rows,
				...(input.expectedNativeImage === undefined ? {} : { expectedNativeImage: input.expectedNativeImage }),
			});
			if (!captured.ok) throw new Error(`LIVE_JOURNAL_APPEND_FAILED:${captured.kind}`);
			const res = appendLocalBatchInTx(db, {
				scope: captured.value.scope,
				rows: captured.value.rows,
				...(captured.value.expectedNativeImage === undefined
					? {}
					: { expectedNativeImage: captured.value.expectedNativeImage }),
				...(input.includeNativeImage === true ? { includeNativeImage: "best-effort" as const } : {}),
			});
			if (!res.ok) throw new Error(`LIVE_JOURNAL_APPEND_FAILED:${res.kind}`);
			return Object.freeze({
				journalRows: res.journalRows,
				...(res.journalNativeImage === undefined ? {} : { journalNativeImage: res.journalNativeImage }),
			});
		},
	});

	void sameScopeKey;
	void LIVE_JOURNAL_RETIREMENT_LIMITS;
	return storeObj;
}
