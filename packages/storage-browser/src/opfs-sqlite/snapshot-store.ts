import { compareBytes } from "@ts-drp/canonical";
import { consumeSnapshotVerificationReceipt } from "@ts-drp/compaction/snapshot-quarantine-receipt";
import {
	roomRetentionControlDigest,
	type RoomRetentionLabels,
	type RoomRetentionProofBook,
	RoomRetentionRefusal,
	type RoomRetentionSelection,
} from "@ts-drp/storage/room-head";
import {
	SNAPSHOT_QUARANTINE_RETENTION_MS,
	type SnapshotChunkDescriptor,
	snapshotQuarantineContract,
	type SnapshotQuarantineDeclaration,
	type SnapshotQuarantinePort,
	type SnapshotQuarantineScope,
	type SnapshotQuarantineScopeKey,
	type SnapshotQuarantineStatus,
	type SnapshotReceivedRecoveryCertificate,
	type SnapshotRecoveryChunkReader,
	type SnapshotRecoveryDeclarationLookup,
	type SnapshotRecoveryOwnerStatus,
	type SnapshotRecoveryProtection,
	type SnapshotRecoveryReadAcquisition,
	type SnapshotRecoveryRoleInventory,
	type SnapshotRecoveryRoleReceipt,
	type SnapshotRecoveryStore,
	snapshotRetirementContract,
	type SnapshotRetirementControl,
	type SnapshotRetirementControlRead,
	type SnapshotRetirementImage,
	type SnapshotRetirementImageObservation,
	type SnapshotVerificationQuarantine,
	type SnapshotVerificationReceipt,
	type VerifiedSnapshotQuarantineReference,
} from "@ts-drp/storage/snapshot-transfer";

import { randomHex, type SqliteSyncDb, type SqlRow, syncPromise } from "./engine.js";
import {
	acquireOpfsRoomSession,
	OPFS_ROOM_TABLES,
	type OpfsRetirementTransaction,
	type OpfsRoomDatabaseSession,
} from "./room-database.js";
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

const SMALL_SNAPSHOT_BATCH_SYMBOL = Symbol.for("ts-drp.storage-browser.smallSnapshotBatch");

const {
	captureDeclaration,
	captureDescriptor,
	captureExactBytes: exactBytes,
	createError: failure,
} = snapshotQuarantineContract;

const snapshotSessions = new WeakMap<
	object,
	Readonly<{
		session: OpfsRoomDatabaseSession;
		isClosed(): boolean;
		hasActiveExclusion(scopes: readonly SnapshotQuarantineScopeKey[]): boolean;
		acquireRetirementInTx(
			input: Readonly<{ objectId: string }>,
			tx: OpfsRetirementTransaction
		): Promise<SnapshotRetirementControlRead>;
	}>
>();

export function resolveOpfsRoomSnapshotSession(
	store: unknown,
	databaseName: string
):
	| Readonly<{
			session: OpfsRoomDatabaseSession;
			hasActiveExclusion(scopes: readonly SnapshotQuarantineScopeKey[]): boolean;
	  }>
	| undefined {
	if (store === null || typeof store !== "object") return undefined;
	const entry = snapshotSessions.get(store);
	if (entry === undefined || entry.isClosed() || entry.session.databaseName !== databaseName) return undefined;
	return { session: entry.session, hasActiveExclusion: entry.hasActiveExclusion };
}

export async function acquireOpfsRoomSnapshotRetirement(
	store: unknown,
	databaseName: string,
	input: Readonly<{ objectId: string }>,
	tx: OpfsRetirementTransaction
): Promise<SnapshotRetirementControlRead> {
	if (store === null || typeof store !== "object") throw new TypeError("RETENTION_FOREIGN_OWNER");
	const entry = snapshotSessions.get(store);
	if (entry === undefined || entry.session.databaseName !== databaseName) {
		throw new TypeError("RETENTION_FOREIGN_OWNER");
	}
	if (entry.isClosed()) throw failure("closed", "snapshot store is closed");
	return entry.acquireRetirementInTx(input, tx);
}

function scopeKeyStr(scope: SnapshotQuarantineScopeKey): string {
	return JSON.stringify([scope.objectId, scope.epoch, scope.anchor, scope.manifestDigest]);
}

function scopeFromRow(row: SqlRow): SnapshotQuarantineScopeKey {
	return snapshotQuarantineContract.captureScope({
		anchor: String(row.anchor),
		epoch: Number(row.epoch),
		manifestDigest: String(row.manifest_digest),
		objectId: String(row.object_id),
	});
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted === true) {
		throw failure("aborted", "snapshot quarantine operation was aborted", signal.reason);
	}
}

function copyBytes(value: unknown): Uint8Array {
	if (!(value instanceof Uint8Array)) throw failure("storage-failed", "snapshot blob invalid");
	return new Uint8Array(value);
}

function parseDescriptors(raw: unknown): readonly SnapshotChunkDescriptor[] | null {
	if (raw === null || raw === undefined) return null;
	if (typeof raw !== "string") throw failure("storage-failed", "snapshot descriptors invalid");
	const parsed = JSON.parse(raw) as unknown;
	if (Array.isArray(parsed)) {
		return Object.freeze(parsed.map((d) => captureDescriptor(d)));
	}
	if (
		typeof parsed === "object" &&
		parsed !== null &&
		Reflect.get(parsed, "kind") === "creator-snapshot-recovery-descriptors" &&
		Array.isArray(Reflect.get(parsed, "chunks"))
	) {
		return Object.freeze((Reflect.get(parsed, "chunks") as unknown[]).map((d) => captureDescriptor(d)));
	}
	throw failure("storage-failed", "snapshot descriptors array invalid");
}

function readSnapshotOwnerRow(db: SqliteSyncDb): Readonly<{
	maxRecoveryScopes: number;
	maxRecoveryContentBytes: number;
	recoveryScopes: number;
	recoveryContentBytes: number;
	legacyUnclassifiedScopes: number;
	legacyUnclassifiedContentBytes: number;
	classificationIntent: string | null;
	raw: SqlRow;
}> {
	const row = db.prepare(`SELECT * FROM ${OPFS_ROOM_TABLES.snapshot.owner} WHERE id = 1`).get();
	if (row === undefined) throw failure("storage-failed", "snapshot_owner_v2 row missing");
	return Object.freeze({
		maxRecoveryScopes: Number(row.max_recovery_scopes),
		maxRecoveryContentBytes: Number(row.max_recovery_content_bytes),
		recoveryScopes: Number(row.recovery_scopes),
		recoveryContentBytes: Number(row.recovery_content_bytes),
		legacyUnclassifiedScopes: Number(row.legacy_unclassified_scopes),
		legacyUnclassifiedContentBytes: Number(row.legacy_unclassified_content_bytes),
		classificationIntent: typeof row.classification_intent === "string" ? row.classification_intent : null,
		raw: row,
	});
}

function readSnapshotRetirementControlRecord(
	db: SqliteSyncDb,
	objectId: string
): Readonly<{ control: SnapshotRetirementControl; bytes: Uint8Array }> | null {
	const row = db
		.prepare(`SELECT record FROM ${OPFS_ROOM_TABLES.snapshot.retirementControls} WHERE object_id = ?`)
		.get(objectId);
	if (row === undefined) return null;
	const bytes = copyBytes(row.record);
	const control = snapshotRetirementContract.decodeControl(bytes);
	if (control.objectId !== objectId) throw failure("storage-failed", "snapshot retirement control object mismatch");
	return Object.freeze({ control, bytes });
}

function computeSnapshotRetirementImage(db: SqliteSyncDb, objectId: string): SnapshotRetirementImage {
	const t = OPFS_ROOM_TABLES.snapshot;
	const scopeRows = db
		.prepare(
			`SELECT object_id, epoch, anchor, manifest_digest, exact_manifest_bytes, total_bytes, chunk_count, expires_at, state, retention, incarnation, descriptors, received_certificate_bytes FROM ${t.scopes} WHERE object_id = ? ORDER BY epoch, anchor, manifest_digest`
		)
		.all(objectId);
	const scopes: Array<Readonly<{ scope: SnapshotQuarantineScopeKey; incarnation: string }>> = [];
	let chunkCount = 0;
	let metadataBytes = 0;
	const frameInputs: Array<{
		scope: SnapshotQuarantineScopeKey;
		incarnation: string;
		state: string;
		retention: string;
		totalBytes: number;
		chunkCount: number;
		exactManifestBytes: Uint8Array;
	}> = [];
	for (const row of scopeRows) {
		const scope = scopeFromRow(row);
		const inc = String(row.incarnation);
		const manifest = copyBytes(row.exact_manifest_bytes);
		const cCount = Number(row.chunk_count);
		scopes.push(Object.freeze({ scope, incarnation: inc }));
		chunkCount += cCount;
		metadataBytes += manifest.byteLength;
		frameInputs.push({
			scope,
			incarnation: inc,
			state: String(row.state),
			retention: String(row.retention),
			totalBytes: Number(row.total_bytes),
			chunkCount: cCount,
			exactManifestBytes: manifest,
		});
	}
	const owner = readSnapshotOwnerRow(db);
	const imageDigest = snapshotRetirementContract.imageDigest({
		objectId,
		owner: {
			maxRecoveryScopes: owner.maxRecoveryScopes,
			maxRecoveryContentBytes: owner.maxRecoveryContentBytes,
			recoveryScopes: owner.recoveryScopes,
			recoveryContentBytes: owner.recoveryContentBytes,
			legacyUnclassifiedScopes: owner.legacyUnclassifiedScopes,
			legacyUnclassifiedContentBytes: owner.legacyUnclassifiedContentBytes,
			classificationIntent: owner.classificationIntent,
		},
		scopes: frameInputs,
	} as never);
	return Object.freeze({
		imageDigest,
		scopeCount: scopes.length,
		chunkCount,
		metadataBytes,
		scopes: Object.freeze(scopes),
	});
}

// ============================================================================
// Room Retention Section for OPFS SQLite Snapshot Store
// ============================================================================

export function prepareOpfsSnapshotRetentionSection(
	input: Readonly<{
		db: SqliteSyncDb;
		selection: RoomRetentionSelection;
		book: RoomRetentionProofBook;
		hasActiveExclusion(scopes: readonly SnapshotQuarantineScopeKey[]): boolean;
		setSurvivors(survivors: readonly Readonly<{ scope: SnapshotQuarantineScopeKey; incarnation: string }>[]): void;
		authority?: Readonly<{ capability: object; custody: object }>;
		store?: unknown;
	}>
): Promise<RoomRetentionSectionDraft> {
	return syncPromise(() => {
		const { db, selection, book, hasActiveExclusion, setSurvivors, authority, store } = input;
		const t = OPFS_ROOM_TABLES.snapshot;
		const objectId = selection.objectId;
		const through = selection.throughEpoch;
		const chosen = selection.snapshot;

		const rawCtrlRow = db.prepare(`SELECT record FROM ${t.retirementControls} WHERE object_id = ?`).get(objectId);
		const birth = rawCtrlRow === undefined;
		const base = birth
			? RETENTION_ABSENT_BASE
			: chargeRetentionRow(book, "snapshot", "retirementControls", objectId, copyBytes(rawCtrlRow.record));

		let control: SnapshotRetirementControl;
		if (birth) {
			control = {
				kind: "snapshot-retirement-control-1",
				objectId,
				incarnation: randomHex(32),
				revision: 0,
				sequence: 0,
				active: null,
				completed: null,
			};
		} else {
			const rec = readSnapshotRetirementControlRecord(db, objectId);
			if (rec === null) throw retentionStale("snapshot:control-absent");
			control = rec.control;
		}
		if (control.active !== null) retentionStale("snapshot:active");

		const owner = readSnapshotOwnerRow(db);
		const ownerBefore = chargeRetentionRow(book, "snapshot", "owner", "owner", { ...owner.raw });

		const scopeRows = db
			.prepare(`SELECT * FROM ${t.scopes} WHERE object_id = ? ORDER BY epoch, anchor, manifest_digest`)
			.all(objectId);

		const rows = scopeRows.map((row) => {
			const scope = scopeFromRow(row);
			const key = Object.freeze([scope.objectId, scope.epoch, scope.anchor, scope.manifestDigest] as const);
			const manifestBytes = copyBytes(row.exact_manifest_bytes);
			const certBytes =
				row.received_certificate_bytes instanceof Uint8Array ? new Uint8Array(row.received_certificate_bytes) : null;
			const plain = {
				...row,
				exact_manifest_bytes: manifestBytes,
				received_certificate_bytes: certBytes,
			};
			const incarnation = String(row.incarnation);
			const descriptorsStr = typeof row.descriptors === "string" ? row.descriptors : null;
			const parsedCarrier = descriptorsStr === null ? null : (JSON.parse(descriptorsStr) as unknown);
			const carrier = snapshotQuarantineContract.captureRecoveryDescriptorCarrier(parsedCarrier, scope, incarnation);
			const contentBytes = snapshotQuarantineContract.addRecoveryContentBytes(
				snapshotQuarantineContract.recoveryContentBytes(
					Number(row.total_bytes),
					manifestBytes.byteLength,
					certBytes?.byteLength ?? 0
				),
				carrier.extraContentBytes
			);
			const digest = chargeRetentionRow(book, "snapshot", "scopes", key, plain);
			return Object.freeze({
				id: scopeKeyStr(scope),
				scope,
				key,
				incarnation,
				totalBytes: Number(row.total_bytes),
				contentBytes,
				descriptorsStr,
				raw: plain,
				state: String(row.state),
				retention: String(row.retention),
				digest,
			});
		});

		const deletes: RoomRetentionDraftDelete[] = [];
		const rewrites: RoomRetentionDraftRewrite[] = [];
		const retired: Array<Readonly<{ scope: SnapshotQuarantineScopeKey; incarnation: string; contentBytes: number }>> =
			[];
		let survivorUpdate: Readonly<{ scope: SnapshotQuarantineScopeKey; descriptorsJson: string }> | undefined;
		let ownerUpdate: Readonly<{ recoveryScopes: number; recoveryContentBytes: number }> | undefined;

		if (chosen.retire.length > 0) {
			const turnover = chosen.turnover;
			if (turnover === null) throw retentionStale("snapshot:turnover");
			const survivorScope = snapshotQuarantineContract.captureScope(turnover.survivorScope);
			const chunkBound = snapshotQuarantineContract.limits.maxChunks;
			for (const target of chosen.retire) {
				const id = scopeKeyStr(target.scope);
				const found = rows.find((r) => r.id === id);
				if (found === undefined || found.incarnation !== target.incarnation || found.scope.epoch > through) {
					throw retentionStale("snapshot:retired-row");
				}
				retired.push(
					Object.freeze({
						scope: found.scope,
						incarnation: found.incarnation,
						contentBytes: found.contentBytes,
					})
				);
				const chunks = db
					.prepare(
						`SELECT * FROM ${t.chunks} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=? ORDER BY chunk_index LIMIT ?`
					)
					.all(found.scope.objectId, found.scope.epoch, found.scope.anchor, found.scope.manifestDigest, chunkBound + 1);
				if (chunks.length > chunkBound) throw new RoomRetentionRefusal("RETENTION_CAPACITY", "snapshot:chunks");
				for (const chunk of chunks) {
					const idx = Number(chunk.chunk_index);
					const cKey = [...found.key, idx] as const;
					const plainChunk = { ...chunk, exact_bytes: copyBytes(chunk.exact_bytes) };
					deletes.push(
						Object.freeze({
							store: "chunks",
							key: cKey,
							digest: chargeRetentionRow(book, "snapshot", "chunks", cKey, plainChunk, false),
						})
					);
				}
				deletes.push(Object.freeze({ store: "scopes", key: found.key, digest: found.digest }));
			}
			const retiredSet = new Set(retired.map((r) => scopeKeyStr(r.scope)));
			const keptRows = rows.filter((r) => !retiredSet.has(r.id) && r.retention === "recovery");
			let decision: Parameters<typeof snapshotRetirementContract.turnoverFrontier>[1];
			if (authority !== undefined && store !== undefined && typeof store === "object" && store !== null) {
				try {
					decision = snapshotQuarantineContract.consumeRecoveryRoleRetirementDecision(
						authority.capability,
						store,
						authority.custody,
						keptRows.map((r) => r.scope)
					);
				} catch {
					throw retentionStale("snapshot:authority");
				}
			} else {
				decision = Object.freeze({
					certificateDigest: turnover.certificateDigest,
					currentHead: Object.freeze({ ...turnover.currentHead }),
					survivorScope,
					...(birth ? {} : { priorRetirementControl: control }),
				});
			}
			const pairs = retired.map((r) => ({ scope: r.scope, incarnation: r.incarnation }));
			const survivorRow = rows.find((r) => r.id === scopeKeyStr(survivorScope) && !retiredSet.has(r.id));
			if (survivorRow === undefined) throw retentionStale("snapshot:survivor");
			const parsedDescriptors =
				survivorRow.descriptorsStr === null ? null : (JSON.parse(survivorRow.descriptorsStr) as unknown);
			const update = snapshotQuarantineContract.recoveryRetirementCarrier(
				decision,
				{ scope: survivorRow.scope, incarnation: survivorRow.incarnation },
				pairs,
				parsedDescriptors
			);
			const nextDescriptorsJson = JSON.stringify(update.carrier);
			survivorUpdate = Object.freeze({ scope: survivorRow.scope, descriptorsJson: nextDescriptorsJson });
			const nextSurvivorRaw = { ...survivorRow.raw, descriptors: nextDescriptorsJson };
			rewrites.push(
				Object.freeze({
					store: "scopes",
					key: survivorRow.key,
					before: survivorRow.digest,
					after: retentionValueDigest("scopes", survivorRow.key, nextSurvivorRaw),
					value: nextSurvivorRaw,
				})
			);
			const removedRecoveryRows = retired.filter((r) => {
				const row = rows.find((candidate) => candidate.id === scopeKeyStr(r.scope));
				return row?.retention === "recovery";
			});
			const removedScopes = removedRecoveryRows.length;
			const removedBytes = removedRecoveryRows.reduce((sum, r) => sum + r.contentBytes, 0);
			const nextRecoveryScopes = Math.max(0, owner.recoveryScopes - removedScopes);
			const nextRecoveryContentBytes = Math.max(0, owner.recoveryContentBytes - removedBytes + update.contentByteDelta);
			ownerUpdate = Object.freeze({
				recoveryScopes: nextRecoveryScopes,
				recoveryContentBytes: nextRecoveryContentBytes,
			});
			const nextOwnerRaw = {
				...owner.raw,
				recovery_scopes: nextRecoveryScopes,
				recovery_content_bytes: nextRecoveryContentBytes,
			};
			rewrites.push(
				Object.freeze({
					store: "owner",
					key: "owner",
					before: ownerBefore,
					after: retentionValueDigest("owner", "owner", nextOwnerRaw),
					value: nextOwnerRaw,
				})
			);
		} else if (chosen.turnover !== null) {
			retentionStale("snapshot:turnover");
		}

		const retiredIds = new Set(retired.map((r) => scopeKeyStr(r.scope)));
		const survivors = rows
			.filter((r) => !retiredIds.has(r.id))
			.map((r) => Object.freeze({ scope: r.scope, incarnation: r.incarnation }));
		setSurvivors(Object.freeze(survivors));

		const holes = survivors.filter((r) => r.scope.epoch <= through);
		if (holes.length > snapshotQuarantineContract.defaultRecoveryLimits.maxRecoveryScopes) {
			throw new RoomRetentionRefusal("RETENTION_CAPACITY", "snapshot:holes");
		}
		const prior = control.completed;
		const holeKey = (pair: Readonly<{ scope: SnapshotQuarantineScopeKey; incarnation: string }>): string =>
			JSON.stringify([pair.scope.epoch, pair.scope.anchor, pair.scope.manifestDigest, pair.incarnation]);
		if (
			prior !== null &&
			(through < prior.throughEpoch ||
				holes.some(
					(hole) =>
						hole.scope.epoch <= prior.throughEpoch && !prior.protectedScopes.some((p) => holeKey(p) === holeKey(hole))
				))
		) {
			retentionStale("snapshot:advance");
		}
		if (control.revision >= Number.MAX_SAFE_INTEGER - 1 || control.sequence === Number.MAX_SAFE_INTEGER) {
			retentionStale("snapshot:revision");
		}

		return Object.freeze({
			owner: "snapshot" as const,
			base,
			control: roomRetentionControlDigest(birth ? null : snapshotRetirementContract.encodeControl(control)),
			through,
			deletes: Object.freeze(deletes),
			rewrites: Object.freeze(rewrites),
			compose: (labels: RoomRetentionLabels): Promise<RoomRetentionTarget> =>
				syncPromise(() => {
					let bytes: Uint8Array;
					try {
						const preparation = snapshotRetirementContract.capturePreparation(
							{
								decisionDigest: labels.decisionDigest,
								sourceProofDigest: labels.sourceProofDigest,
								throughEpoch: through,
								protectedScopes: holes,
							},
							objectId
						);
						const prepared: SnapshotRetirementControl = {
							...control,
							revision: control.revision + 1,
							sequence: control.sequence + 1,
							active: { sequence: control.sequence + 1, preparation },
						};
						bytes = snapshotRetirementContract.encodeControl({
							...prepared,
							revision: prepared.revision + 1,
							active: null,
							completed: preparation,
						});
					} catch {
						throw retentionStale("snapshot:transition");
					}
					return Object.freeze({
						value: bytes,
						digest: retentionValueDigest("retirementControls", objectId, bytes),
						control: roomRetentionControlDigest(bytes),
					});
				}),
			write: (target: RoomRetentionTarget, writeBook: RoomRetentionProofBook): Promise<void> =>
				syncPromise(() => {
					if (retired.length > 0 && !hasActiveExclusion(retired.map((r) => r.scope))) {
						throw retentionStale("snapshot:exclusion");
					}
					const delChunk = db.prepare(
						`DELETE FROM ${t.chunks} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=? AND chunk_index=?`
					);
					const delScope = db.prepare(
						`DELETE FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=?`
					);
					for (const row of deletes) {
						writeBook.write({ kind: "delete", owner: "snapshot", store: row.store });
						if (row.store === "chunks") {
							const [k0, k1, k2, k3, k4] = row.key as readonly [string, number, string, string, number];
							delChunk.run(k0, k1, k2, k3, k4);
						} else if (row.store === "scopes") {
							const [k0, k1, k2, k3] = row.key as readonly [string, number, string, string];
							delScope.run(k0, k1, k2, k3);
						}
					}
					if (survivorUpdate !== undefined) {
						writeBook.write({ kind: "rewrite", owner: "snapshot", store: "scopes" });
						db.prepare(
							`UPDATE ${t.scopes} SET descriptors=? WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=?`
						).run(
							survivorUpdate.descriptorsJson,
							survivorUpdate.scope.objectId,
							survivorUpdate.scope.epoch,
							survivorUpdate.scope.anchor,
							survivorUpdate.scope.manifestDigest
						);
					}
					if (ownerUpdate !== undefined) {
						writeBook.write({ kind: "rewrite", owner: "snapshot", store: "owner" });
						db.prepare(`UPDATE ${t.owner} SET recovery_scopes=?, recovery_content_bytes=? WHERE id=1`).run(
							ownerUpdate.recoveryScopes,
							ownerUpdate.recoveryContentBytes
						);
					}
					writeBook.write({ kind: "control", owner: "snapshot" });
					const ctrlBytes = target.value as Uint8Array;
					if (birth) {
						db.prepare(`INSERT INTO ${t.retirementControls}(object_id, record) VALUES (?, ?)`).run(objectId, ctrlBytes);
					} else {
						db.prepare(`UPDATE ${t.retirementControls} SET record=? WHERE object_id=?`).run(ctrlBytes, objectId);
					}
				}),
		});
	});
}

// ============================================================================
// OPFS SQLite Snapshot Quarantine Store Facade
// ============================================================================

interface SnapshotSessionLocks {
	readonly activeExclusions: Set<ReadonlySet<string>>;
	readonly protectedReadScopes: Map<string, number>;
}

const sessionSnapshotLocks = new WeakMap<OpfsRoomDatabaseSession, SnapshotSessionLocks>();

function getSnapshotSessionLocks(session: OpfsRoomDatabaseSession): SnapshotSessionLocks {
	let locks = sessionSnapshotLocks.get(session);
	if (locks === undefined) {
		locks = Object.freeze({
			activeExclusions: new Set<ReadonlySet<string>>(),
			protectedReadScopes: new Map<string, number>(),
		});
		sessionSnapshotLocks.set(session, locks);
	}
	return locks;
}

export async function createOpfsBrowserRoomSnapshotQuarantineStore(
	options: Readonly<{ databaseName: string }>
): Promise<SnapshotRecoveryStore<SnapshotVerificationReceipt>> {
	const session = await acquireOpfsRoomSession(options.databaseName);
	let closed = false;
	const { activeExclusions, protectedReadScopes } = getSnapshotSessionLocks(session);
	const ownedProtectionReleases = new Set<() => void>();

	const assertOpen = (): void => {
		if (closed || session.closed) throw failure("closed", "OPFS snapshot quarantine store is closed");
	};

	const hasActiveExclusion = (scopes: readonly SnapshotQuarantineScopeKey[]): boolean => {
		const wanted = scopes.map(scopeKeyStr);
		for (const set of activeExclusions) {
			if (wanted.every((k) => set.has(k))) return true;
		}
		return false;
	};

	const readMissingIndicesInTx = (
		db: SqliteSyncDb,
		scopeKey: SnapshotQuarantineScopeKey,
		chunkCount: number,
		extraPresent?: ReadonlySet<number>
	): readonly number[] => {
		const t = OPFS_ROOM_TABLES.snapshot;
		const presentRows = db
			.prepare(`SELECT chunk_index FROM ${t.chunks} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=?`)
			.all(scopeKey.objectId, scopeKey.epoch, scopeKey.anchor, scopeKey.manifestDigest);
		const present = new Set<number>(presentRows.map((r) => Number(r.chunk_index)));
		if (extraPresent !== undefined) {
			for (const idx of extraPresent) present.add(idx);
		}
		const missing: number[] = [];
		for (let i = 0; i < chunkCount; i++) {
			if (!present.has(i)) missing.push(i);
		}
		return Object.freeze(missing);
	};

	const sweepExpiredInTx = (db: SqliteSyncDb, now: number): number => {
		const t = OPFS_ROOM_TABLES.snapshot;
		const expired = db
			.prepare(
				`SELECT object_id, epoch, anchor, manifest_digest FROM ${t.scopes} WHERE retention='temporary' AND expires_at <= ?`
			)
			.all(now);
		let deleted = 0;
		const del = db.prepare(
			`DELETE FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=? AND retention='temporary'`
		);
		for (const row of expired) {
			const sk = scopeFromRow(row);
			if ((protectedReadScopes.get(scopeKeyStr(sk)) ?? 0) > 0) continue;
			deleted += del.run(sk.objectId, sk.epoch, sk.anchor, sk.manifestDigest).changes;
		}
		return deleted;
	};

	const assertTemporaryAdmissionInTx = (db: SqliteSyncDb, addedTotalBytes: number): void => {
		const t = OPFS_ROOM_TABLES.snapshot;
		const row = db
			.prepare(
				`SELECT COUNT(*) AS cnt, COALESCE(SUM(total_bytes), 0) AS total FROM ${t.scopes} WHERE retention='temporary'`
			)
			.get();
		const scopes = Number(row?.cnt ?? 0) + 1;
		const reserved = Number(row?.total ?? 0) + addedTotalBytes;
		snapshotQuarantineContract.assertTemporaryAdmission(scopes, reserved);
	};

	const openScope = async (
		rawDeclaration: SnapshotQuarantineDeclaration,
		opts?: Readonly<{ signal?: AbortSignal }>
	): Promise<SnapshotQuarantineScope<SnapshotVerificationReceipt>> => {
		assertOpen();
		throwIfAborted(opts?.signal);
		const declaration = captureDeclaration(rawDeclaration);
		const scopeKey = declaration.scope;
		const chunkCount = declaration.chunks.length;
		const t = OPFS_ROOM_TABLES.snapshot;

		let batchActive = false;
		let batchOwnerPort: SnapshotQuarantinePort | null = null;
		let released = false;
		let boundIncarnation: string | null = null;
		const stagedChunks = new Map<number, Readonly<{ descriptor: SnapshotChunkDescriptor; bytes: Uint8Array }>>();
		const assertScopeOpen = (): void => {
			assertOpen();
			if (released) throw failure("closed", "snapshot quarantine scope is closed");
		};
		const assertIncarnationMatches = (row: SqlRow | undefined, requirePresent: boolean): void => {
			if (row === undefined) {
				if (requirePresent || boundIncarnation !== null) {
					throw failure("stale-scope", "snapshot quarantine scope was replaced or deleted");
				}
				return;
			}
			const liveInc = String(row.incarnation);
			if (boundIncarnation !== null && liveInc !== boundIncarnation) {
				throw failure("stale-scope", "snapshot quarantine scope incarnation changed");
			}
			boundIncarnation = liveInc;
		};

		const assertSingleManifestIdentityInTx = (db: SqliteSyncDb): void => {
			const sameIdentity = db
				.prepare(`SELECT manifest_digest FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? LIMIT 2`)
				.all(scopeKey.objectId, scopeKey.epoch, scopeKey.anchor);
			const firstIdentity = sameIdentity[0];
			if (
				sameIdentity.length > 1 ||
				(firstIdentity !== undefined && String(firstIdentity.manifest_digest) !== scopeKey.manifestDigest)
			) {
				throw failure("conflict", "snapshot recovery identity is already bound to a different manifest");
			}
		};

		const ensureScopeInTx = (db: SqliteSyncDb): SqlRow => {
			const now = Date.now();
			const existing = db
				.prepare(`SELECT * FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=?`)
				.get(scopeKey.objectId, scopeKey.epoch, scopeKey.anchor, scopeKey.manifestDigest);
			if (existing !== undefined) {
				assertIncarnationMatches(existing, true);
				const ctrl = readSnapshotRetirementControlRecord(db, scopeKey.objectId)?.control ?? null;
				if (!snapshotRetirementContract.allows(ctrl, scopeKey, String(existing.incarnation))) {
					throw failure("stale-scope", "snapshot scope is retired");
				}
				if (String(existing.retention) === "temporary" && Number(existing.expires_at) <= now) {
					throw failure("expired", "temporary snapshot quarantine has expired");
				}
				if (
					compareBytes(copyBytes(existing.exact_manifest_bytes), declaration.exactCanonicalManifestBytes) !== 0 ||
					Number(existing.total_bytes) !== declaration.totalBytes ||
					Number(existing.chunk_count) !== chunkCount
				) {
					throw failure("conflict", "snapshot scope declaration conflicts with stored row");
				}
				return existing;
			}
			if (boundIncarnation !== null) {
				throw failure("stale-scope", "snapshot quarantine scope incarnation is no longer present");
			}
			const ctrl = readSnapshotRetirementControlRecord(db, scopeKey.objectId)?.control ?? null;
			if (!snapshotRetirementContract.allows(ctrl, scopeKey, undefined)) {
				throw failure("stale-scope", "snapshot scope is retired");
			}
			sweepExpiredInTx(db, now);
			assertSingleManifestIdentityInTx(db);
			assertTemporaryAdmissionInTx(db, declaration.totalBytes);
			const expiresAt = now + SNAPSHOT_QUARANTINE_RETENTION_MS;
			const incarnation = randomHex(16);
			const descriptorsJson = JSON.stringify(declaration.chunks);
			db.prepare(
				`INSERT INTO ${t.scopes} (object_id, epoch, anchor, manifest_digest, exact_manifest_bytes, total_bytes, chunk_count, expires_at, state, retention, incarnation, descriptors, received_certificate_bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', 'temporary', ?, ?, NULL)`
			).run(
				scopeKey.objectId,
				scopeKey.epoch,
				scopeKey.anchor,
				scopeKey.manifestDigest,
				declaration.exactCanonicalManifestBytes,
				declaration.totalBytes,
				chunkCount,
				expiresAt,
				incarnation,
				descriptorsJson
			);
			boundIncarnation = incarnation;
			const inserted = db
				.prepare(`SELECT * FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=?`)
				.get(scopeKey.objectId, scopeKey.epoch, scopeKey.anchor, scopeKey.manifestDigest);
			if (inserted === undefined) throw failure("storage-failed", "inserted snapshot scope row missing");
			return inserted;
		};

		const existingRow = session.runReadSync((db) =>
			db
				.prepare(
					`SELECT state, retention, expires_at, incarnation, exact_manifest_bytes, total_bytes, chunk_count FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=?`
				)
				.get(scopeKey.objectId, scopeKey.epoch, scopeKey.anchor, scopeKey.manifestDigest)
		);
		const isUnexpiredExisting =
			existingRow !== undefined &&
			!(String(existingRow.retention) === "temporary" && Number(existingRow.expires_at) <= Date.now());
		if (isUnexpiredExisting) {
			if (
				compareBytes(copyBytes(existingRow.exact_manifest_bytes), declaration.exactCanonicalManifestBytes) !== 0 ||
				Number(existingRow.total_bytes) !== declaration.totalBytes ||
				Number(existingRow.chunk_count) !== chunkCount
			) {
				throw failure("conflict", "snapshot scope declaration conflicts with stored row");
			}
			boundIncarnation = String(existingRow.incarnation);
		} else {
			// Sweep expired temporary rows (including an expired scope for this key), check single-manifest identity,
			// and enforce temporary admission cap up-front (joins an armed member-install batch via SAVEPOINT with 0 extra COMMITs).
			await session.runWrite(["snapshot"], (db) => {
				const now = Date.now();
				sweepExpiredInTx(db, now);
				const recheck = db
					.prepare(
						`SELECT state, retention, expires_at, incarnation, exact_manifest_bytes, total_bytes, chunk_count FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=?`
					)
					.get(scopeKey.objectId, scopeKey.epoch, scopeKey.anchor, scopeKey.manifestDigest);
				if (recheck !== undefined) {
					if (String(recheck.retention) === "temporary" && Number(recheck.expires_at) <= now) {
						throw failure("expired", "temporary snapshot quarantine has expired");
					}
					if (
						compareBytes(copyBytes(recheck.exact_manifest_bytes), declaration.exactCanonicalManifestBytes) !== 0 ||
						Number(recheck.total_bytes) !== declaration.totalBytes ||
						Number(recheck.chunk_count) !== chunkCount
					) {
						throw failure("conflict", "snapshot scope declaration conflicts with stored row");
					}
					boundIncarnation = String(recheck.incarnation);
					return;
				}
				assertSingleManifestIdentityInTx(db);
				assertTemporaryAdmissionInTx(db, declaration.totalBytes);
				ensureScopeInTx(db);
			});
		}

		const writeChunk = async (
			rawDescriptor: SnapshotChunkDescriptor,
			rawBytes: Uint8Array,
			signal?: AbortSignal,
			port?: SnapshotQuarantinePort
		): Promise<void> => {
			assertScopeOpen();
			throwIfAborted(signal);
			const descriptor = captureDescriptor(rawDescriptor);
			const expected = declaration.chunks[descriptor.index];
			if (
				expected === undefined ||
				expected.digest !== descriptor.digest ||
				expected.byteLength !== descriptor.byteLength
			) {
				throw failure("malformed-input", "snapshot chunk descriptor is foreign to this scope");
			}
			const bytes = exactBytes(rawBytes, "snapshot chunk bytes", descriptor.byteLength);
			if (bytes.byteLength !== descriptor.byteLength) {
				throw failure("malformed-input", "snapshot chunk byteLength does not match descriptor");
			}
			if (batchActive && port !== undefined && port === batchOwnerPort) {
				const prior = stagedChunks.get(descriptor.index);
				if (prior !== undefined) {
					if (prior.descriptor.digest !== descriptor.digest || compareBytes(prior.bytes, bytes) !== 0) {
						throw failure("conflict", "snapshot chunk conflicts with staged bytes");
					}
					return;
				}
				stagedChunks.set(descriptor.index, Object.freeze({ descriptor, bytes: new Uint8Array(bytes) }));
				return;
			}
			const writeOutcome = await session.runWrite(["snapshot"], (db): "ok" | "poisoned-conflict" => {
				const scopeRow = ensureScopeInTx(db);
				if (String(scopeRow.state) === "poisoned") {
					throw failure("poisoned", "snapshot quarantine is poisoned");
				}
				if (String(scopeRow.state) === "verified") {
					throw failure("closed", "verified snapshot quarantine is immutable");
				}
				const existing = db
					.prepare(
						`SELECT chunk_digest, exact_bytes FROM ${t.chunks} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=? AND chunk_index=?`
					)
					.get(scopeKey.objectId, scopeKey.epoch, scopeKey.anchor, scopeKey.manifestDigest, descriptor.index);
				if (existing !== undefined) {
					if (
						String(existing.chunk_digest) !== descriptor.digest ||
						compareBytes(copyBytes(existing.exact_bytes), bytes) !== 0
					) {
						if (String(scopeRow.retention) === "temporary") {
							db.prepare(
								`UPDATE ${t.scopes} SET state='poisoned' WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=? AND incarnation=?`
							).run(
								scopeKey.objectId,
								scopeKey.epoch,
								scopeKey.anchor,
								scopeKey.manifestDigest,
								String(scopeRow.incarnation)
							);
							return "poisoned-conflict";
						}
						throw failure("conflict", "snapshot chunk conflicts with stored bytes");
					}
					return "ok";
				}
				db.prepare(
					`INSERT INTO ${t.chunks} (object_id, epoch, anchor, manifest_digest, chunk_index, chunk_digest, byte_length, exact_bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
				).run(
					scopeKey.objectId,
					scopeKey.epoch,
					scopeKey.anchor,
					scopeKey.manifestDigest,
					descriptor.index,
					descriptor.digest,
					descriptor.byteLength,
					bytes
				);
				db.prepare(
					`UPDATE ${t.scopes} SET expires_at=? WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=? AND retention='temporary'`
				).run(
					Date.now() + SNAPSHOT_QUARANTINE_RETENTION_MS,
					scopeKey.objectId,
					scopeKey.epoch,
					scopeKey.anchor,
					scopeKey.manifestDigest
				);
				return "ok";
			});
			if (writeOutcome === "poisoned-conflict") {
				throw failure("conflict", "snapshot chunk conflicts with stored bytes");
			}
		};

		const readChunk = (
			rawDescriptor: SnapshotChunkDescriptor,
			signal?: AbortSignal,
			port?: SnapshotQuarantinePort
		): Promise<Uint8Array | undefined> =>
			syncPromise(() => {
				assertScopeOpen();
				throwIfAborted(signal);
				const descriptor = captureDescriptor(rawDescriptor);
				if (batchActive && port !== undefined && port === batchOwnerPort) {
					const staged = stagedChunks.get(descriptor.index);
					if (staged !== undefined) return new Uint8Array(staged.bytes);
				}
				return session.runReadSync((db) => {
					const scopeRow = db
						.prepare(
							`SELECT incarnation FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=?`
						)
						.get(scopeKey.objectId, scopeKey.epoch, scopeKey.anchor, scopeKey.manifestDigest);
					assertIncarnationMatches(scopeRow, false);
					const row = db
						.prepare(
							`SELECT exact_bytes FROM ${t.chunks} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=? AND chunk_index=?`
						)
						.get(scopeKey.objectId, scopeKey.epoch, scopeKey.anchor, scopeKey.manifestDigest, descriptor.index);
					return row === undefined ? undefined : copyBytes(row.exact_bytes);
				});
			});

		const verificationQuarantine: SnapshotVerificationQuarantine = Object.freeze({
			open: (signal: AbortSignal): SnapshotQuarantinePort => {
				assertScopeOpen();
				throwIfAborted(signal);
				const port: SnapshotQuarantinePort = Object.freeze({
					write: (descriptor: SnapshotChunkDescriptor, body: Uint8Array) => writeChunk(descriptor, body, signal, port),
					read: (descriptor: SnapshotChunkDescriptor) => readChunk(descriptor, signal, port),
					discard: (): Promise<void> =>
						syncPromise(() => {
							if (batchOwnerPort === port) batchOwnerPort = null;
						}),
				});
				if (batchActive && batchOwnerPort === null) {
					batchOwnerPort = port;
				}
				return port;
			},
		});

		const scopeObj: SnapshotQuarantineScope<SnapshotVerificationReceipt> = {
			scope: scopeKey,
			verificationQuarantine,
			missingIndices: (o?: Readonly<{ signal?: AbortSignal }>): Promise<readonly number[]> =>
				syncPromise(() => {
					assertScopeOpen();
					throwIfAborted(o?.signal);
					return session.runReadSync((db) => {
						const row = db
							.prepare(
								`SELECT incarnation FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=?`
							)
							.get(scopeKey.objectId, scopeKey.epoch, scopeKey.anchor, scopeKey.manifestDigest);
						assertIncarnationMatches(row, false);
						return readMissingIndicesInTx(db, scopeKey, chunkCount, new Set(stagedChunks.keys()));
					});
				}),
			status: (o?: Readonly<{ signal?: AbortSignal }>): Promise<SnapshotQuarantineStatus> =>
				syncPromise(() => {
					assertScopeOpen();
					throwIfAborted(o?.signal);
					return session.runReadSync((db) => {
						const row = db
							.prepare(
								`SELECT state, retention, expires_at, incarnation FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=?`
							)
							.get(scopeKey.objectId, scopeKey.epoch, scopeKey.anchor, scopeKey.manifestDigest);
						assertIncarnationMatches(row, false);
						const missing = readMissingIndicesInTx(db, scopeKey, chunkCount, new Set(stagedChunks.keys()));
						return Object.freeze({
							kind: row === undefined ? "open" : (String(row.state) as "open" | "poisoned" | "verified"),
							retention:
								row === undefined
									? "temporary"
									: (String(row.retention) as "temporary" | "recovery" | "legacy-unclassified"),
							expiresAt: row === undefined ? Date.now() + SNAPSHOT_QUARANTINE_RETENTION_MS : Number(row.expires_at),
							missingIndices: missing,
						});
					});
				}),
			complete: async (
				receipt: SnapshotVerificationReceipt,
				o?: Readonly<{ signal?: AbortSignal }>
			): Promise<VerifiedSnapshotQuarantineReference> => {
				assertScopeOpen();
				throwIfAborted(o?.signal);
				let completion: ReturnType<typeof consumeSnapshotVerificationReceipt>;
				try {
					completion = consumeSnapshotVerificationReceipt({
						expectedScope: scopeKey,
						quarantine: verificationQuarantine,
						receipt,
					});
				} catch (error) {
					throw failure("receipt-invalid", "snapshot verification receipt is invalid", error);
				}
				if (
					completion.chunkCount !== chunkCount ||
					completion.exactByteLength !== declaration.totalBytes ||
					completion.manifestDigest !== scopeKey.manifestDigest
				) {
					throw failure("receipt-invalid", "snapshot verification completion does not match the scope");
				}
				const completeOutcome = await session.runWrite(
					["snapshot"],
					(db): { kind: "poisoned-conflict" } | { kind: "verified"; ref: VerifiedSnapshotQuarantineReference } => {
						const scopeRow = ensureScopeInTx(db);
						if (String(scopeRow.state) === "poisoned") {
							throw failure("poisoned", "snapshot quarantine is poisoned");
						}
						if (stagedChunks.size > 0) {
							const checkChunk = db.prepare(
								`SELECT chunk_digest, exact_bytes FROM ${t.chunks} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=? AND chunk_index=?`
							);
							const insertChunk = db.prepare(
								`INSERT INTO ${t.chunks} (object_id, epoch, anchor, manifest_digest, chunk_index, chunk_digest, byte_length, exact_bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
							);
							let insertedNewChunk = false;
							for (const entry of stagedChunks.values()) {
								const existing = checkChunk.get(
									scopeKey.objectId,
									scopeKey.epoch,
									scopeKey.anchor,
									scopeKey.manifestDigest,
									entry.descriptor.index
								);
								if (existing !== undefined) {
									if (
										String(existing.chunk_digest) !== entry.descriptor.digest ||
										compareBytes(copyBytes(existing.exact_bytes), entry.bytes) !== 0
									) {
										if (String(scopeRow.retention) === "temporary") {
											db.prepare(
												`UPDATE ${t.scopes} SET state='poisoned' WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=? AND incarnation=?`
											).run(
												scopeKey.objectId,
												scopeKey.epoch,
												scopeKey.anchor,
												scopeKey.manifestDigest,
												String(scopeRow.incarnation)
											);
											stagedChunks.clear();
											batchActive = false;
											return { kind: "poisoned-conflict" };
										}
										throw failure("conflict", "snapshot chunk conflicts with stored bytes");
									}
									continue;
								}
								insertChunk.run(
									scopeKey.objectId,
									scopeKey.epoch,
									scopeKey.anchor,
									scopeKey.manifestDigest,
									entry.descriptor.index,
									entry.descriptor.digest,
									entry.descriptor.byteLength,
									entry.bytes
								);
								insertedNewChunk = true;
							}
							if (insertedNewChunk) {
								db.prepare(
									`UPDATE ${t.scopes} SET expires_at=? WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=? AND retention='temporary'`
								).run(
									Date.now() + SNAPSHOT_QUARANTINE_RETENTION_MS,
									scopeKey.objectId,
									scopeKey.epoch,
									scopeKey.anchor,
									scopeKey.manifestDigest
								);
							}
							stagedChunks.clear();
						}
						batchActive = false;
						batchOwnerPort = null;
						const missing = readMissingIndicesInTx(db, scopeKey, chunkCount);
						if (missing.length !== 0) {
							throw failure("incomplete", "snapshot quarantine is incomplete");
						}
						db.prepare(
							`UPDATE ${t.scopes} SET state='verified' WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=?`
						).run(scopeKey.objectId, scopeKey.epoch, scopeKey.anchor, scopeKey.manifestDigest);
						return {
							kind: "verified",
							ref: Object.freeze({
								scope: scopeKey,
								exactByteLength: declaration.totalBytes,
								chunkCount,
							}),
						};
					}
				);
				if (completeOutcome.kind === "poisoned-conflict") {
					throw failure("conflict", "snapshot chunk conflicts with stored bytes");
				}
				return completeOutcome.ref;
			},
			retainForRecovery: async (o?: Readonly<{ signal?: AbortSignal; exactReceivedCertificateBytes?: Uint8Array }>) => {
				assertScopeOpen();
				throwIfAborted(o?.signal);
				const certBytes =
					o?.exactReceivedCertificateBytes === undefined ? null : new Uint8Array(o.exactReceivedCertificateBytes);
				// Read-first fast path when already durably retained for recovery with identical certificate.
				const alreadyRetained = await session.runRead((db): boolean => {
					const row = db
						.prepare(
							`SELECT state, retention, incarnation, received_certificate_bytes FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=?`
						)
						.get(scopeKey.objectId, scopeKey.epoch, scopeKey.anchor, scopeKey.manifestDigest);
					if (row === undefined || String(row.retention) !== "recovery" || String(row.state) !== "verified") {
						return false;
					}
					assertIncarnationMatches(row, true);
					const existingCert =
						row.received_certificate_bytes instanceof Uint8Array ? copyBytes(row.received_certificate_bytes) : null;
					if (certBytes !== null && (existingCert === null || compareBytes(existingCert, certBytes) !== 0)) {
						throw failure(
							existingCert === null ? "recovery-owned" : "conflict",
							"received recovery certificate cannot be added or replaced"
						);
					}
					return true;
				});
				if (alreadyRetained) {
					return;
				}
				await session.runWrite(["snapshot"], (db) => {
					const row = db
						.prepare(`SELECT * FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=?`)
						.get(scopeKey.objectId, scopeKey.epoch, scopeKey.anchor, scopeKey.manifestDigest);
					assertIncarnationMatches(row, true);
					if (row === undefined) {
						throw failure("incomplete", "cannot retain unverified snapshot for recovery");
					}
					if (String(row.state) === "poisoned") {
						throw failure("poisoned", "snapshot quarantine is poisoned");
					}
					const wasRecovery = String(row.retention) === "recovery";
					if (!wasRecovery && String(row.retention) === "temporary" && Number(row.expires_at) <= Date.now()) {
						throw failure("expired", "temporary snapshot quarantine has expired");
					}
					if (String(row.state) !== "verified") {
						throw failure("incomplete", "cannot retain unverified snapshot for recovery");
					}
					const existingCert =
						row.received_certificate_bytes instanceof Uint8Array ? copyBytes(row.received_certificate_bytes) : null;
					if (wasRecovery) {
						if (certBytes !== null && (existingCert === null || compareBytes(existingCert, certBytes) !== 0)) {
							throw failure(
								existingCert === null ? "recovery-owned" : "conflict",
								"received recovery certificate cannot be added or replaced"
							);
						}
						return;
					}
					const owner = readSnapshotOwnerRow(db);
					const effectiveCertLen = certBytes !== null ? certBytes.byteLength : 0;
					const scopeContentBytes = snapshotQuarantineContract.recoveryContentBytes(
						declaration.totalBytes,
						declaration.exactCanonicalManifestBytes.byteLength,
						effectiveCertLen
					);
					if (
						owner.recoveryScopes + 1 > owner.maxRecoveryScopes ||
						owner.recoveryContentBytes + scopeContentBytes > owner.maxRecoveryContentBytes
					) {
						throw failure("recovery-full", "snapshot recovery pool capacity exceeded");
					}
					db.prepare(
						`UPDATE ${t.scopes} SET retention='recovery', received_certificate_bytes=? WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=? AND incarnation=?`
					).run(
						certBytes,
						scopeKey.objectId,
						scopeKey.epoch,
						scopeKey.anchor,
						scopeKey.manifestDigest,
						String(row.incarnation)
					);
					db.prepare(`UPDATE ${t.owner} SET recovery_scopes=?, recovery_content_bytes=? WHERE id=1`).run(
						owner.recoveryScopes + 1,
						owner.recoveryContentBytes + scopeContentBytes
					);
					// Reclaim superseded temporary snapshots from earlier epochs for the same object (matching IDB).
					const ctrl = readSnapshotRetirementControlRecord(db, scopeKey.objectId)?.control ?? null;
					const superseded = db
						.prepare(
							`SELECT object_id, epoch, anchor, manifest_digest, incarnation FROM ${t.scopes} WHERE object_id=? AND retention='temporary' AND epoch < ?`
						)
						.all(scopeKey.objectId, scopeKey.epoch);
					const delSuperseded = db.prepare(
						`DELETE FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=? AND retention='temporary' AND incarnation=?`
					);
					for (const cand of superseded) {
						const candKey = scopeFromRow(cand);
						const candInc = String(cand.incarnation);
						if ((protectedReadScopes.get(scopeKeyStr(candKey)) ?? 0) > 0) continue;
						if (
							!snapshotRetirementContract.allows(ctrl, candKey, candInc) ||
							snapshotRetirementContract.protected(ctrl, candKey, candInc)
						) {
							continue;
						}
						delSuperseded.run(candKey.objectId, candKey.epoch, candKey.anchor, candKey.manifestDigest, candInc);
					}
				});
			},
			cancel: async (o?: Readonly<{ signal?: AbortSignal }>): Promise<void> => {
				assertScopeOpen();
				throwIfAborted(o?.signal);
				batchActive = false;
				batchOwnerPort = null;
				stagedChunks.clear();
				await session.runWrite(["snapshot"], (db) => {
					const row = db
						.prepare(
							`SELECT state, retention, incarnation FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=?`
						)
						.get(scopeKey.objectId, scopeKey.epoch, scopeKey.anchor, scopeKey.manifestDigest);
					if (row === undefined) return;
					if (boundIncarnation !== null && String(row.incarnation) !== boundIncarnation) {
						throw failure("stale-scope", "snapshot quarantine scope incarnation changed");
					}
					if (String(row.retention) === "recovery") {
						throw failure("recovery-owned", "snapshot recovery ownership prevents cancellation");
					}
					db.prepare(
						`DELETE FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=? AND incarnation=?`
					).run(scopeKey.objectId, scopeKey.epoch, scopeKey.anchor, scopeKey.manifestDigest, String(row.incarnation));
				});
			},
			release: (): Promise<void> =>
				syncPromise(() => {
					released = true;
					batchActive = false;
					batchOwnerPort = null;
					stagedChunks.clear();
				}),
		};

		Object.defineProperty(scopeObj, SMALL_SNAPSHOT_BATCH_SYMBOL, {
			configurable: false,
			enumerable: false,
			value: Object.freeze({
				begin: (): boolean => {
					if (released || batchActive || closed || session.closed) return false;
					batchActive = true;
					batchOwnerPort = null;
					return true;
				},
				abort: async (): Promise<void> => {
					const entries = [...stagedChunks.values()];
					batchActive = false;
					batchOwnerPort = null;
					stagedChunks.clear();
					if (entries.length === 0 || released || closed || session.closed) return;
					try {
						await session.runWrite(["snapshot"], (db) => {
							const scopeRow = ensureScopeInTx(db);
							if (String(scopeRow.state) !== "open") return;
							const checkChunk = db.prepare(
								`SELECT chunk_digest, exact_bytes FROM ${t.chunks} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=? AND chunk_index=?`
							);
							const insertChunk = db.prepare(
								`INSERT INTO ${t.chunks} (object_id, epoch, anchor, manifest_digest, chunk_index, chunk_digest, byte_length, exact_bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
							);
							let insertedNewChunk = false;
							for (const entry of entries) {
								const existing = checkChunk.get(
									scopeKey.objectId,
									scopeKey.epoch,
									scopeKey.anchor,
									scopeKey.manifestDigest,
									entry.descriptor.index
								);
								if (existing !== undefined) {
									if (
										String(existing.chunk_digest) !== entry.descriptor.digest ||
										compareBytes(copyBytes(existing.exact_bytes), entry.bytes) !== 0
									) {
										if (String(scopeRow.retention) === "temporary") {
											db.prepare(
												`UPDATE ${t.scopes} SET state='poisoned' WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=? AND incarnation=?`
											).run(
												scopeKey.objectId,
												scopeKey.epoch,
												scopeKey.anchor,
												scopeKey.manifestDigest,
												String(scopeRow.incarnation)
											);
										}
										return;
									}
									continue;
								}
								insertChunk.run(
									scopeKey.objectId,
									scopeKey.epoch,
									scopeKey.anchor,
									scopeKey.manifestDigest,
									entry.descriptor.index,
									entry.descriptor.digest,
									entry.descriptor.byteLength,
									entry.bytes
								);
								insertedNewChunk = true;
							}
							if (insertedNewChunk) {
								db.prepare(
									`UPDATE ${t.scopes} SET expires_at=? WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=? AND retention='temporary'`
								).run(
									Date.now() + SNAPSHOT_QUARANTINE_RETENTION_MS,
									scopeKey.objectId,
									scopeKey.epoch,
									scopeKey.anchor,
									scopeKey.manifestDigest
								);
							}
						});
					} catch {
						// Preserve the primary abort or transfer failure.
					}
				},
			}),
			writable: false,
		});

		return scopeObj;
	};

	const inspectRecovery = (
		rawDeclaration: SnapshotQuarantineDeclaration,
		opts?: Readonly<{ signal?: AbortSignal }>
	): Promise<Readonly<{ kind: "missing" }> | Readonly<{ kind: "present"; status: SnapshotQuarantineStatus }>> =>
		syncPromise(() => {
			assertOpen();
			throwIfAborted(opts?.signal);
			const declaration = captureDeclaration(rawDeclaration);
			const scopeKey = declaration.scope;
			const t = OPFS_ROOM_TABLES.snapshot;
			return session.runReadSync((db) => {
				const row = db
					.prepare(`SELECT * FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=?`)
					.get(scopeKey.objectId, scopeKey.epoch, scopeKey.anchor, scopeKey.manifestDigest);
				if (row === undefined) return Object.freeze({ kind: "missing" as const });
				const missing = readMissingIndicesInTx(db, scopeKey, declaration.chunks.length);
				return Object.freeze({
					kind: "present" as const,
					status: Object.freeze({
						kind: String(row.state) as "open" | "poisoned" | "verified",
						retention: String(row.retention) as "temporary" | "recovery" | "legacy-unclassified",
						expiresAt: Number(row.expires_at),
						missingIndices: missing,
					}),
				});
			});
		});

	const recoveryStatus = (opts?: Readonly<{ signal?: AbortSignal }>): Promise<SnapshotRecoveryOwnerStatus> =>
		syncPromise(() => {
			assertOpen();
			throwIfAborted(opts?.signal);
			return session.runReadSync((db) => {
				const owner = readSnapshotOwnerRow(db);
				return Object.freeze({
					limits: Object.freeze({
						maxRecoveryScopes: owner.maxRecoveryScopes,
						maxRecoveryContentBytes: owner.maxRecoveryContentBytes,
					}),
					recoveryScopes: owner.recoveryScopes,
					recoveryContentBytes: owner.recoveryContentBytes,
					legacyUnclassifiedScopes: owner.legacyUnclassifiedScopes,
					legacyUnclassifiedContentBytes: owner.legacyUnclassifiedContentBytes,
					migration: owner.legacyUnclassifiedScopes > 0 ? ("classification-required" as const) : ("ready" as const),
				});
			});
		});

	const sweepExpired = async (opts?: Readonly<{ signal?: AbortSignal }>): Promise<number> => {
		assertOpen();
		throwIfAborted(opts?.signal);
		const now = Date.now();
		const hasExpired = await session.runRead((db): boolean => {
			const rows = db
				.prepare(
					`SELECT object_id, epoch, anchor, manifest_digest FROM ${OPFS_ROOM_TABLES.snapshot.scopes} WHERE retention='temporary' AND expires_at <= ?`
				)
				.all(now);
			for (const row of rows) {
				if ((protectedReadScopes.get(scopeKeyStr(scopeFromRow(row))) ?? 0) === 0) return true;
			}
			return false;
		});
		if (!hasExpired) return 0;
		return session.runWrite(["snapshot"], (db) => sweepExpiredInTx(db, now));
	};

	const lookupRecoveryDeclaration = (
		selector: SnapshotQuarantineScopeKey,
		opts?: Readonly<{ signal?: AbortSignal }>
	): Promise<SnapshotRecoveryDeclarationLookup> =>
		syncPromise(() => {
			assertOpen();
			throwIfAborted(opts?.signal);
			const t = OPFS_ROOM_TABLES.snapshot;
			return session.runReadSync((db) => {
				const row = db
					.prepare(`SELECT * FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=?`)
					.get(selector.objectId, selector.epoch, selector.anchor, selector.manifestDigest);
				if (row === undefined) return Object.freeze({ kind: "missing" as const });
				const descriptors = parseDescriptors(row.descriptors) ?? [];
				const declaration: SnapshotQuarantineDeclaration = Object.freeze({
					scope: scopeFromRow(row),
					exactCanonicalManifestBytes: copyBytes(row.exact_manifest_bytes),
					totalBytes: Number(row.total_bytes),
					chunks: descriptors,
				});
				return Object.freeze({
					kind: "present" as const,
					declaration,
					state: String(row.state) as "open" | "poisoned" | "verified",
					retention: String(row.retention) as "temporary" | "recovery" | "legacy-unclassified",
					expiresAt: Number(row.expires_at),
				});
			});
		});

	const lookupReceivedRecoveryCertificate = (
		selector: Readonly<{ objectId: string; epoch: number; anchor: string }>
	): Promise<SnapshotReceivedRecoveryCertificate | null> =>
		syncPromise(() => {
			assertOpen();
			const t = OPFS_ROOM_TABLES.snapshot;
			return session.runReadSync((db) => {
				const row = db
					.prepare(
						`SELECT object_id, epoch, anchor, manifest_digest, incarnation, received_certificate_bytes FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND received_certificate_bytes IS NOT NULL LIMIT 1`
					)
					.get(selector.objectId, selector.epoch, selector.anchor);
				if (row === undefined || row.received_certificate_bytes === null) return null;
				return Object.freeze({
					scope: scopeFromRow(row),
					incarnation: String(row.incarnation),
					exactReceivedCertificateBytes: copyBytes(row.received_certificate_bytes),
				});
			});
		});

	const acquireRecoveryRead = (
		rawDeclaration: SnapshotQuarantineDeclaration,
		opts?: Readonly<{ signal?: AbortSignal }>
	): Promise<SnapshotRecoveryReadAcquisition> =>
		syncPromise(() => {
			assertOpen();
			throwIfAborted(opts?.signal);
			const declaration = captureDeclaration(rawDeclaration);
			const scopeKey = declaration.scope;
			const keyStr = scopeKeyStr(scopeKey);
			const t = OPFS_ROOM_TABLES.snapshot;
			const row = session.runReadSync((db) =>
				db
					.prepare(`SELECT * FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=?`)
					.get(scopeKey.objectId, scopeKey.epoch, scopeKey.anchor, scopeKey.manifestDigest)
			);
			if (row === undefined || String(row.state) === "poisoned") {
				return Object.freeze({ kind: "missing" as const });
			}
			for (const ex of activeExclusions) {
				if (ex.has(keyStr)) {
					throw failure("recovery-owned", "snapshot scope is excluded for retirement");
				}
			}
			const pinnedIncarnation = String(row.incarnation);
			protectedReadScopes.set(keyStr, (protectedReadScopes.get(keyStr) ?? 0) + 1);
			let released = false;
			const releaseReadLock = (): void => {
				if (released) return;
				released = true;
				ownedProtectionReleases.delete(releaseReadLock);
				const next = (protectedReadScopes.get(keyStr) ?? 1) - 1;
				if (next <= 0) protectedReadScopes.delete(keyStr);
				else protectedReadScopes.set(keyStr, next);
			};
			ownedProtectionReleases.add(releaseReadLock);
			const reader: SnapshotRecoveryChunkReader = Object.freeze({
				read: (descriptor: SnapshotChunkDescriptor, readOpts?: Readonly<{ signal?: AbortSignal }>) =>
					syncPromise(() => {
						assertOpen();
						if (released) throw failure("closed", "snapshot recovery reader is released");
						throwIfAborted(readOpts?.signal);
						const c = captureDescriptor(descriptor, declaration);
						return session.runReadSync((db) => {
							const liveScope = db
								.prepare(
									`SELECT incarnation FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=?`
								)
								.get(scopeKey.objectId, scopeKey.epoch, scopeKey.anchor, scopeKey.manifestDigest);
							if (liveScope === undefined || String(liveScope.incarnation) !== pinnedIncarnation) {
								throw failure("stale-scope", "snapshot recovery scope incarnation changed");
							}
							const chunkRow = db
								.prepare(
									`SELECT exact_bytes FROM ${t.chunks} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=? AND chunk_index=?`
								)
								.get(scopeKey.objectId, scopeKey.epoch, scopeKey.anchor, scopeKey.manifestDigest, c.index);
							return chunkRow === undefined ? undefined : copyBytes(chunkRow.exact_bytes);
						});
					}),
				release: () =>
					syncPromise(() => {
						releaseReadLock();
					}),
			});
			return Object.freeze({
				kind: "present" as const,
				declaration,
				state: String(row.state) as "open" | "verified",
				retention: String(row.retention) as "temporary" | "recovery" | "legacy-unclassified",
				expiresAt: Number(row.expires_at),
				reader,
			});
		});

	const acquireRecoveryDependencyProtection = (
		scope: SnapshotQuarantineScopeKey
	): Promise<Readonly<{ kind: "held"; protection: SnapshotRecoveryProtection }>> =>
		syncPromise(() => {
			assertOpen();
			const keyStr = scopeKeyStr(scope);
			for (const ex of activeExclusions) {
				if (ex.has(keyStr)) {
					throw failure("recovery-owned", "snapshot scope is excluded for retirement");
				}
			}
			const t = OPFS_ROOM_TABLES.snapshot;
			const pinnedIncarnation = session.runReadSync((db) => {
				const row = db
					.prepare(
						`SELECT incarnation FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=?`
					)
					.get(scope.objectId, scope.epoch, scope.anchor, scope.manifestDigest);
				return row === undefined ? null : String(row.incarnation);
			});
			protectedReadScopes.set(keyStr, (protectedReadScopes.get(keyStr) ?? 0) + 1);
			let released = false;
			const releaseDepLock = (): void => {
				if (released) return;
				released = true;
				ownedProtectionReleases.delete(releaseDepLock);
				const next = (protectedReadScopes.get(keyStr) ?? 1) - 1;
				if (next <= 0) protectedReadScopes.delete(keyStr);
				else protectedReadScopes.set(keyStr, next);
			};
			ownedProtectionReleases.add(releaseDepLock);
			const protection: SnapshotRecoveryProtection = Object.freeze({
				check: () =>
					syncPromise(() => {
						if (released || closed || session.closed) {
							throw failure("stale-scope", "snapshot dependency protection released");
						}
						if (pinnedIncarnation !== null) {
							const live = session.runReadSync((db) => {
								const row = db
									.prepare(
										`SELECT incarnation FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=?`
									)
									.get(scope.objectId, scope.epoch, scope.anchor, scope.manifestDigest);
								return row === undefined ? null : String(row.incarnation);
							});
							if (live !== pinnedIncarnation) {
								throw failure("stale-scope", "protected snapshot scope changed");
							}
						}
					}),
				release: () =>
					syncPromise(() => {
						releaseDepLock();
					}),
			});
			return Object.freeze({ kind: "held" as const, protection });
		});

	const acquireRecoveryRetirementExclusion = (
		input: Readonly<{ scopes: readonly SnapshotQuarantineScopeKey[] }>
	): Promise<SnapshotRecoveryProtection> =>
		syncPromise(() => {
			assertOpen();
			const keys = new Set(input.scopes.map(scopeKeyStr));
			for (const k of keys) {
				if ((protectedReadScopes.get(k) ?? 0) > 0) {
					throw failure("recovery-owned", "cannot exclude snapshot scope while recovery read is active");
				}
				for (const existing of activeExclusions) {
					if (existing.has(k)) {
						throw failure("recovery-owned", "snapshot scope is already excluded for retirement");
					}
				}
			}
			activeExclusions.add(keys);
			let released = false;
			const releaseExclLock = (): void => {
				if (released) return;
				released = true;
				ownedProtectionReleases.delete(releaseExclLock);
				activeExclusions.delete(keys);
			};
			ownedProtectionReleases.add(releaseExclLock);
			return Object.freeze({
				check: () =>
					syncPromise(() => {
						if (released || closed || session.closed) throw failure("stale-scope", "snapshot exclusion released");
					}),
				release: () =>
					syncPromise(() => {
						releaseExclLock();
					}),
			});
		});

	let recoveryRoleInventoryCacheRev = -1;
	const recoveryRoleInventoryCache = new Map<
		string,
		Readonly<{
			revision: number;
			owner: SnapshotRecoveryOwnerStatus;
			scopes: SnapshotRecoveryRoleInventory["scopes"];
			legacyScopes: NonNullable<SnapshotRecoveryRoleInventory["legacyScopes"]>;
		}>
	>();

	const captureRecoveryRoleInventory = (
		input: Readonly<{ objectId: string }>,
		opts?: Readonly<{ signal?: AbortSignal }>
	): Promise<SnapshotRecoveryRoleInventory> =>
		syncPromise(() => {
			assertOpen();
			throwIfAborted(opts?.signal);
			const canUseCache = !session.inTransaction;
			const rev = session.ownerRevision("snapshot");
			if (canUseCache && rev !== recoveryRoleInventoryCacheRev) {
				recoveryRoleInventoryCache.clear();
				recoveryRoleInventoryCacheRev = rev;
			}
			const cached = canUseCache ? recoveryRoleInventoryCache.get(input.objectId) : undefined;
			if (cached !== undefined && cached.revision === rev) {
				const custody = Object.freeze({});
				capturedInventories.set(
					custody,
					Object.freeze({
						objectId: input.objectId,
						owner: cached.owner,
						scopes: cached.scopes,
						legacyScopes: cached.legacyScopes,
					})
				);
				return Object.freeze({
					custody,
					owner: cached.owner,
					scopes: cached.scopes,
					...(cached.legacyScopes.length === 0 ? {} : { legacyScopes: cached.legacyScopes }),
				});
			}
			const t = OPFS_ROOM_TABLES.snapshot;
			return session.runReadSync((db) => {
				const owner = readSnapshotOwnerRow(db);
				const rows = db
					.prepare(
						`SELECT object_id, epoch, anchor, manifest_digest, exact_manifest_bytes, total_bytes, expires_at, state, retention, incarnation, descriptors, received_certificate_bytes FROM ${t.scopes} WHERE object_id=? ORDER BY epoch, anchor, manifest_digest`
					)
					.all(input.objectId);
				const scopes: SnapshotRecoveryRoleInventory["scopes"][number][] = [];
				const legacyScopes: NonNullable<SnapshotRecoveryRoleInventory["legacyScopes"]>[number][] = [];
				for (const r of rows) {
					const scope = scopeFromRow(r);
					const incarnation = String(r.incarnation);
					const manifest = copyBytes(r.exact_manifest_bytes);
					const certBytes =
						r.received_certificate_bytes instanceof Uint8Array ? r.received_certificate_bytes.byteLength : 0;
					const parsedCarrier = typeof r.descriptors === "string" ? (JSON.parse(r.descriptors) as unknown) : null;
					const carrier = snapshotQuarantineContract.captureRecoveryDescriptorCarrier(
						parsedCarrier,
						scope,
						incarnation
					);
					const contentBytes = snapshotQuarantineContract.addRecoveryContentBytes(
						snapshotQuarantineContract.recoveryContentBytes(Number(r.total_bytes), manifest.byteLength, certBytes),
						carrier.extraContentBytes
					);
					const retention = String(r.retention);
					if (retention === "recovery") {
						scopes.push(
							Object.freeze({
								scope,
								incarnation,
								contentBytes,
								...(carrier.retirement === undefined ? {} : { retirement: carrier.retirement }),
							})
						);
					} else if (retention === "legacy-unclassified") {
						legacyScopes.push(
							Object.freeze({
								scope,
								incarnation,
								contentBytes,
								state: String(r.state) as "open" | "poisoned" | "verified",
								expiresAt: Number(r.expires_at),
							})
						);
					}
				}
				const parsedIntent =
					owner.classificationIntent === null
						? undefined
						: snapshotQuarantineContract.captureClassificationIntent(JSON.parse(owner.classificationIntent));
				const ownerStatus: SnapshotRecoveryOwnerStatus = Object.freeze({
					limits: Object.freeze({
						maxRecoveryScopes: owner.maxRecoveryScopes,
						maxRecoveryContentBytes: owner.maxRecoveryContentBytes,
					}),
					recoveryScopes: owner.recoveryScopes,
					recoveryContentBytes: owner.recoveryContentBytes,
					legacyUnclassifiedScopes: owner.legacyUnclassifiedScopes,
					legacyUnclassifiedContentBytes: owner.legacyUnclassifiedContentBytes,
					migration:
						owner.legacyUnclassifiedScopes === 0 && parsedIntent === undefined
							? ("ready" as const)
							: ("classification-required" as const),
					...(parsedIntent === undefined ? {} : { classificationIntent: parsedIntent }),
				});
				const frozenScopes = Object.freeze(scopes);
				const frozenLegacyScopes = Object.freeze(legacyScopes);
				if (canUseCache && session.ownerRevision("snapshot") === rev) {
					if (recoveryRoleInventoryCache.size >= 64) {
						recoveryRoleInventoryCache.clear();
					}
					recoveryRoleInventoryCache.set(
						input.objectId,
						Object.freeze({
							revision: rev,
							owner: ownerStatus,
							scopes: frozenScopes,
							legacyScopes: frozenLegacyScopes,
						})
					);
				}
				const custody = Object.freeze({});
				capturedInventories.set(
					custody,
					Object.freeze({
						objectId: input.objectId,
						owner: ownerStatus,
						scopes: frozenScopes,
						legacyScopes: frozenLegacyScopes,
					})
				);
				return Object.freeze({
					custody,
					owner: ownerStatus,
					scopes: frozenScopes,
					...(frozenLegacyScopes.length === 0 ? {} : { legacyScopes: frozenLegacyScopes }),
				});
			});
		});

	const capturedInventories = new WeakMap<
		object,
		Readonly<{
			objectId: string;
			owner: SnapshotRecoveryOwnerStatus;
			scopes: SnapshotRecoveryRoleInventory["scopes"];
			legacyScopes: NonNullable<SnapshotRecoveryRoleInventory["legacyScopes"]>;
		}>
	>();

	const reconcileRecoveryRoles = async (
		input: Readonly<{
			custody: object;
			protectedScopes: readonly SnapshotQuarantineScopeKey[];
			retirementDecision?: object;
		}>,
		opts?: Readonly<{ signal?: AbortSignal }>
	): Promise<SnapshotRecoveryRoleReceipt> => {
		assertOpen();
		throwIfAborted(opts?.signal);
		const custody = snapshotQuarantineContract.captureRecoveryRoleCustody(input);
		const inventory = capturedInventories.get(custody);
		if (inventory === undefined) {
			throw failure("invalid-carrier", "snapshot role inventory is foreign, copied or consumed");
		}
		const captured = snapshotQuarantineContract.captureRecoveryRoleProtection(input);
		capturedInventories.delete(custody);
		const decision =
			captured.retirementDecision === undefined
				? undefined
				: snapshotQuarantineContract.consumeRecoveryRoleRetirementDecision(
						captured.retirementDecision,
						storeObj,
						captured.custody,
						captured.protectedScopes
					);
		const protectedSet = new Set(captured.protectedScopes.map(scopeKeyStr));
		if (
			decision?.classification === undefined &&
			captured.protectedScopes.some(
				(scope) =>
					scope.objectId !== inventory.objectId ||
					!inventory.scopes.some((row) => scopeKeyStr(row.scope) === scopeKeyStr(scope))
			)
		) {
			throw failure("incomplete", "snapshot protected role is absent from the captured census");
		}
		const retiring =
			decision?.classification === undefined
				? inventory.scopes.filter((row) => !protectedSet.has(scopeKeyStr(row.scope)))
				: [];
		const expectedScopeSig = inventory.scopes
			.map((row) => `${scopeKeyStr(row.scope)}:${row.incarnation}:${row.contentBytes}`)
			.sort();
		const t = OPFS_ROOM_TABLES.snapshot;
		const validateLiveInventoryInTx = (
			db: SqliteSyncDb
		): Readonly<{
			owner: ReturnType<typeof readSnapshotOwnerRow>;
			priorFrontier: ReturnType<typeof readSnapshotRetirementControlRecord>;
		}> => {
			// Revalidate live inventory against the captured inventory inside the transaction.
			const owner = readSnapshotOwnerRow(db);
			if (
				owner.recoveryScopes !== inventory.owner.recoveryScopes ||
				owner.recoveryContentBytes !== inventory.owner.recoveryContentBytes ||
				owner.legacyUnclassifiedScopes !== inventory.owner.legacyUnclassifiedScopes ||
				owner.legacyUnclassifiedContentBytes !== inventory.owner.legacyUnclassifiedContentBytes
			) {
				throw failure("stale-scope", "snapshot recovery owner state changed after inventory capture");
			}
			const liveRows = db
				.prepare(
					`SELECT object_id, epoch, anchor, manifest_digest, exact_manifest_bytes, total_bytes, retention, incarnation, descriptors, received_certificate_bytes FROM ${t.scopes} WHERE object_id=? AND retention='recovery' ORDER BY epoch, anchor, manifest_digest`
				)
				.all(inventory.objectId);
			const liveSig: string[] = [];
			for (const r of liveRows) {
				const sk = scopeFromRow(r);
				const inc = String(r.incarnation);
				const manifest = copyBytes(r.exact_manifest_bytes);
				const certBytes =
					r.received_certificate_bytes instanceof Uint8Array ? r.received_certificate_bytes.byteLength : 0;
				const parsedCarrier = typeof r.descriptors === "string" ? (JSON.parse(r.descriptors) as unknown) : null;
				const carrier = snapshotQuarantineContract.captureRecoveryDescriptorCarrier(parsedCarrier, sk, inc);
				const contentBytes = snapshotQuarantineContract.addRecoveryContentBytes(
					snapshotQuarantineContract.recoveryContentBytes(Number(r.total_bytes), manifest.byteLength, certBytes),
					carrier.extraContentBytes
				);
				liveSig.push(`${scopeKeyStr(sk)}:${inc}:${contentBytes}`);
			}
			liveSig.sort();
			if (
				liveSig.length !== expectedScopeSig.length ||
				liveSig.some((value, index) => value !== expectedScopeSig[index])
			) {
				throw failure("stale-scope", "snapshot recovery scopes changed after inventory capture");
			}
			return { owner, priorFrontier: readSnapshotRetirementControlRecord(db, inventory.objectId) };
		};
		if (decision === undefined && retiring.length === 0) {
			return session.runRead((db) => {
				const { owner, priorFrontier: priorRec } = validateLiveInventoryInTx(db);
				const priorFrontier = priorRec?.control ?? null;
				const frontier = snapshotRetirementContract.turnoverFrontier(priorFrontier, undefined, []);
				if (
					inventory.scopes.some(
						(row) =>
							protectedSet.has(scopeKeyStr(row.scope)) &&
							!snapshotRetirementContract.allows(frontier, row.scope, row.incarnation)
					)
				) {
					throw failure("stale-scope", "snapshot role reconciliation contradicts the native protected frontier");
				}
				if (owner.recoveryScopes < 0 || owner.recoveryContentBytes < 0) {
					throw failure("poisoned", "snapshot role accounting would underflow");
				}
				return Object.freeze({
					retiredScopes: Object.freeze([] as SnapshotQuarantineScopeKey[]),
					recoveryScopes: owner.recoveryScopes,
					recoveryContentBytes: owner.recoveryContentBytes,
				});
			});
		}
		return session.runWrite(["snapshot"], (db) => {
			const { owner, priorFrontier: priorRec } = validateLiveInventoryInTx(db);
			const priorFrontier = priorRec?.control ?? null;
			const frontier = snapshotRetirementContract.turnoverFrontier(
				priorFrontier,
				decision,
				retiring.map((row) => ({ scope: row.scope, incarnation: row.incarnation }))
			);
			if (
				inventory.scopes.some(
					(row) =>
						protectedSet.has(scopeKeyStr(row.scope)) &&
						!snapshotRetirementContract.allows(frontier, row.scope, row.incarnation)
				) ||
				retiring.some((row) => snapshotRetirementContract.protected(frontier, row.scope, row.incarnation))
			) {
				throw failure("stale-scope", "snapshot role reconciliation contradicts the native protected frontier");
			}

			const retiredScopes: SnapshotQuarantineScopeKey[] = [];
			let deletedScopes = 0;
			let deletedBytes = 0;
			for (const target of retiring) {
				const key = scopeKeyStr(target.scope);
				if ((protectedReadScopes.get(key) ?? 0) > 0) {
					throw failure("stale-scope", "snapshot recovery scope is protected by an active read");
				}
				const res = db
					.prepare(
						`DELETE FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=? AND incarnation=?`
					)
					.run(
						target.scope.objectId,
						target.scope.epoch,
						target.scope.anchor,
						target.scope.manifestDigest,
						target.incarnation
					);
				if (res.changes !== 1) {
					throw failure("stale-scope", "snapshot recovery scope disappeared before deletion");
				}
				retiredScopes.push(target.scope);
				deletedScopes++;
				deletedBytes += target.contentBytes;
			}
			const nextScopes = owner.recoveryScopes - deletedScopes;
			let nextBytes = owner.recoveryContentBytes - deletedBytes;
			if (nextScopes < 0 || nextBytes < 0) {
				throw failure("poisoned", "snapshot role accounting would underflow");
			}
			if (decision !== undefined && decision.classification === undefined) {
				const survivor = inventory.scopes.find((row) => scopeKeyStr(row.scope) === scopeKeyStr(decision.survivorScope));
				if (survivor === undefined || !protectedSet.has(scopeKeyStr(survivor.scope)) || retiring.length === 0) {
					throw failure("invalid-carrier", "snapshot retirement survivor or classified scopes are unavailable");
				}
				const survivorRow = db
					.prepare(
						`SELECT descriptors FROM ${t.scopes} WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=? AND incarnation=?`
					)
					.get(
						survivor.scope.objectId,
						survivor.scope.epoch,
						survivor.scope.anchor,
						survivor.scope.manifestDigest,
						survivor.incarnation
					);
				if (survivorRow === undefined) {
					throw failure("stale-scope", "snapshot retirement survivor row disappeared before update");
				}
				const rawDescriptors =
					typeof survivorRow.descriptors === "string" ? (JSON.parse(survivorRow.descriptors) as unknown) : null;
				const update = snapshotQuarantineContract.recoveryRetirementCarrier(
					decision,
					{ scope: survivor.scope, incarnation: survivor.incarnation },
					retiring.map((row) => ({ scope: row.scope, incarnation: row.incarnation })),
					rawDescriptors
				);
				nextBytes += update.contentByteDelta;
				if (!Number.isSafeInteger(nextBytes) || nextBytes < 0 || nextBytes > owner.maxRecoveryContentBytes) {
					throw failure("recovery-full", "snapshot retirement metadata exceeds the recovery budget");
				}
				db.prepare(
					`UPDATE ${t.scopes} SET descriptors=? WHERE object_id=? AND epoch=? AND anchor=? AND manifest_digest=? AND incarnation=?`
				).run(
					JSON.stringify(update.carrier),
					survivor.scope.objectId,
					survivor.scope.epoch,
					survivor.scope.anchor,
					survivor.scope.manifestDigest,
					survivor.incarnation
				);
			}
			if (frontier !== priorFrontier && frontier !== null) {
				db.prepare(`INSERT OR REPLACE INTO ${t.retirementControls} (object_id, record) VALUES (?, ?)`).run(
					inventory.objectId,
					snapshotRetirementContract.encodeControl(frontier)
				);
			}
			db.prepare(`UPDATE ${t.owner} SET recovery_scopes=?, recovery_content_bytes=? WHERE id=1`).run(
				nextScopes,
				nextBytes
			);
			return Object.freeze({
				retiredScopes: Object.freeze(retiredScopes),
				recoveryScopes: nextScopes,
				recoveryContentBytes: nextBytes,
			});
		});
	};

	let retirementImageCacheRev = -1;
	const retirementImageCache = new Map<
		string,
		Readonly<{ revision: number; observation: SnapshotRetirementImageObservation }>
	>();

	const readRetirementImage = (input: Readonly<{ objectId: string }>): Promise<SnapshotRetirementImageObservation> =>
		syncPromise(() => {
			assertOpen();
			const canUseCache = !session.inTransaction;
			const currentRev = session.ownerRevision("snapshot");
			if (canUseCache && currentRev !== retirementImageCacheRev) {
				retirementImageCache.clear();
				retirementImageCacheRev = currentRev;
			}
			const cached = canUseCache ? retirementImageCache.get(input.objectId) : undefined;
			if (cached !== undefined && cached.revision === currentRev) {
				return cached.observation;
			}
			const observation = session.runReadSync((db) => {
				const rec = readSnapshotRetirementControlRecord(db, input.objectId);
				const image = computeSnapshotRetirementImage(db, input.objectId);
				return Object.freeze({
					control: rec?.control ?? null,
					image,
				});
			});
			if (canUseCache && session.ownerRevision("snapshot") === currentRev) {
				if (retirementImageCache.size >= 64) {
					retirementImageCache.clear();
				}
				retirementImageCache.set(input.objectId, Object.freeze({ revision: currentRev, observation }));
			}
			return observation;
		});

	const acquireRetirementControlWithTx = async (
		input: Readonly<{ objectId: string }>,
		tx?: OpfsRetirementTransaction
	): Promise<SnapshotRetirementControlRead> => {
		assertOpen();
		const objectId = input.objectId;
		const runRead = <T>(fn: (db: SqliteSyncDb) => T): Promise<T> =>
			tx !== undefined ? tx.runRead(fn) : session.runRead(fn);
		const runWrite = <T>(fn: (db: SqliteSyncDb) => T): Promise<T> =>
			tx !== undefined ? tx.runWrite(["snapshot"], fn) : session.runWrite(["snapshot"], fn);
		const existingLoaded = await runRead((db) => {
			const rec = readSnapshotRetirementControlRecord(db, objectId);
			if (rec === null) return undefined;
			const image = computeSnapshotRetirementImage(db, objectId);
			return Object.freeze({ control: rec.control, image });
		});
		const loaded =
			existingLoaded ??
			(await runWrite((db) => {
				let rec = readSnapshotRetirementControlRecord(db, objectId);
				if (rec === null) {
					const created: SnapshotRetirementControl = {
						kind: "snapshot-retirement-control-1",
						objectId,
						incarnation: randomHex(32),
						revision: 0,
						sequence: 0,
						active: null,
						completed: null,
					};
					const bytes = snapshotRetirementContract.encodeControl(created);
					db.prepare(
						`INSERT INTO ${OPFS_ROOM_TABLES.snapshot.retirementControls} (object_id, record) VALUES (?, ?)`
					).run(objectId, bytes);
					rec = Object.freeze({ control: created, bytes });
				}
				const image = computeSnapshotRetirementImage(db, objectId);
				return Object.freeze({ control: rec.control, image });
			}));
		const pinnedEpoch = tx?.captureTxEpoch();
		const expectedBytes = snapshotRetirementContract.encodeControl(loaded.control);
		return snapshotRetirementContract.createRead(
			loaded.control,
			loaded.image,
			async (next) => {
				assertOpen();
				if (tx !== undefined && (pinnedEpoch === undefined || !tx.isTxEpochCurrent(pinnedEpoch))) {
					throw failure("stale-scope", "snapshot retirement transaction ended");
				}
				return runWrite((db) => {
					const rec = readSnapshotRetirementControlRecord(db, objectId);
					if (
						rec === null ||
						compareBytes(rec.bytes, expectedBytes) !== 0 ||
						computeSnapshotRetirementImage(db, objectId).imageDigest !== loaded.image.imageDigest
					) {
						throw failure("stale-scope", "snapshot retirement native image changed");
					}
					db.prepare(`UPDATE ${OPFS_ROOM_TABLES.snapshot.retirementControls} SET record=? WHERE object_id=?`).run(
						snapshotRetirementContract.encodeControl(next),
						objectId
					);
					return next;
				});
			},
			() => Promise.resolve(undefined)
		);
	};
	const acquireRetirementControl = (input: Readonly<{ objectId: string }>): Promise<SnapshotRetirementControlRead> =>
		acquireRetirementControlWithTx(input);

	const storeObj: SnapshotRecoveryStore<SnapshotVerificationReceipt> = Object.freeze({
		openScope,
		inspectRecovery,
		recoveryStatus,
		sweepExpired,
		lookupRecoveryDeclaration,
		lookupReceivedRecoveryCertificate,
		acquireRecoveryRead,
		acquireRecoveryDependencyProtection,
		acquireRecoveryRetirementExclusion,
		captureRecoveryRoleInventory,
		reconcileRecoveryRoles,
		acquireRetirementControl,
		readRetirementImage,
		readRetirementAdmissionImage: readRetirementImage,
		close: () =>
			syncPromise(() => {
				if (closed) return;
				closed = true;
				for (const releaseOwned of [...ownedProtectionReleases]) {
					releaseOwned();
				}
				ownedProtectionReleases.clear();
				retirementImageCache.clear();
				recoveryRoleInventoryCache.clear();
				session.releaseRef();
			}),
	});

	snapshotSessions.set(
		storeObj,
		Object.freeze({
			session,
			isClosed: () => closed,
			hasActiveExclusion,
			acquireRetirementInTx: (input, tx) => acquireRetirementControlWithTx(input, tx),
		})
	);
	return storeObj;
}
