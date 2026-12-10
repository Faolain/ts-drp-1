import type { DurableIssuanceRetirementControlRead } from "@ts-drp/issuance-store/maintenance";
import type { LiveJournalRetirementControlRead, LiveJournalRetirementResult } from "@ts-drp/live-journal";
import type { SigningRetirementObservation } from "@ts-drp/seal/internal/storage-port";
import type { AheDurableStore, AheRetirementControlRead, StorageObjectId, StoreResult } from "@ts-drp/storage";
import {
	createRoomRetentionProofBook,
	ROOM_RETENTION_LIMITS,
	ROOM_RETENTION_OWNERS,
	type RoomRetentionApplied,
	type RoomRetentionDecision,
	roomRetentionDecisionDigest,
	type RoomRetentionLabels,
	type RoomRetentionOwner,
	type RoomRetentionOwnerDecision,
	type RoomRetentionPlanned,
	type RoomRetentionProofBook,
	RoomRetentionRefusal,
	type RoomRetentionSelection,
	roomRetentionSourceDigest,
	type RoomRetentionTransactionLimits,
	roomRetentionWriteCount,
} from "@ts-drp/storage/room-head";
import type { SnapshotQuarantineScopeKey, SnapshotRetirementControlRead } from "@ts-drp/storage/snapshot-transfer";

import type { BrowserRoomRetentionOwners, BrowserRoomRetirement } from "../maintenance.js";
import {
	type RoomRetentionSectionDraft,
	type RoomRetentionTarget,
	retentionStale,
} from "../internal/room-retention.js";

import {
	acquireOpfsRoomAheRetirement,
	prepareOpfsAheRetentionSection,
	resolveOpfsRoomAheSession,
} from "./ahe-store.js";
import { OpfsSqliteError, type SqliteSyncDb } from "./engine.js";
import {
	acquireOpfsIssuanceRetirement,
	isOpfsRoomIssuanceStore,
	prepareOpfsIssuanceRetentionSection,
} from "./issuance-store.js";
import {
	acquireOpfsRoomJournalRetirement,
	prepareOpfsJournalRetentionSection,
	resolveOpfsRoomJournalSession,
} from "./live-journal-store.js";
import {
	acquireOpfsRoomSession,
	normalizeOpfsRoomDatabaseName,
	OPFS_ROOM_OWNERS,
	type OpfsExclusiveWriteTx,
	type OpfsRetirementTransaction,
	type OpfsRoomDatabaseSession,
} from "./room-database.js";
import {
	acquireOpfsSigningRetirementObservation,
	prepareOpfsSigningRetentionSection,
	resolveOpfsRoomSigningSession,
} from "./signing-store.js";
import {
	acquireOpfsRoomSnapshotRetirement,
	prepareOpfsSnapshotRetentionSection,
	resolveOpfsRoomSnapshotSession,
} from "./snapshot-store.js";

function checkLimits(limits: RoomRetentionTransactionLimits | undefined): RoomRetentionTransactionLimits {
	if (limits === undefined) return ROOM_RETENTION_LIMITS;
	if (
		!Number.isSafeInteger(limits.maxWrites) ||
		!Number.isSafeInteger(limits.maxChargedBytes) ||
		limits.maxWrites < 0 ||
		limits.maxChargedBytes < 0 ||
		limits.maxWrites > ROOM_RETENTION_LIMITS.maxWrites ||
		limits.maxChargedBytes > ROOM_RETENTION_LIMITS.maxChargedBytes
	) {
		throw new TypeError("INVALID_ARGUMENT");
	}
	return limits;
}

function checkSelection(selection: RoomRetentionSelection): void {
	if (
		selection === null ||
		typeof selection !== "object" ||
		selection.version !== 1 ||
		typeof selection.objectId !== "string" ||
		!Number.isSafeInteger(selection.stableEpoch) ||
		!Number.isSafeInteger(selection.throughEpoch) ||
		selection.throughEpoch < 0 ||
		selection.throughEpoch >= selection.stableEpoch
	) {
		throw new RoomRetentionRefusal("RETENTION_CORRUPT", "selection");
	}
	for (const owner of ROOM_RETENTION_OWNERS) {
		if (
			selection[owner] === null ||
			typeof selection[owner] !== "object" ||
			selection.controls === null ||
			typeof selection.controls !== "object" ||
			typeof selection.controls[owner] !== "string"
		) {
			throw new RoomRetentionRefusal("RETENTION_CORRUPT", `selection:${owner}`);
		}
	}
}

function decisionOf(
	selection: RoomRetentionSelection,
	drafts: readonly RoomRetentionSectionDraft[],
	targets?: ReadonlyMap<RoomRetentionOwner, string>
): RoomRetentionDecision {
	const owners: Partial<Record<RoomRetentionOwner, RoomRetentionOwnerDecision>> = {};
	for (const draft of drafts) {
		owners[draft.owner] = Object.freeze({
			base: draft.base,
			target: targets?.get(draft.owner) ?? "",
			through: draft.through,
			...(draft.census === undefined ? {} : { census: draft.census }),
			delete: Object.freeze(
				draft.deletes.map((row) => Object.freeze({ store: row.store, key: row.key, digest: row.digest }))
			),
			rewrite: Object.freeze(
				draft.rewrites.map((row) =>
					Object.freeze({ store: row.store, key: row.key, before: row.before, after: row.after })
				)
			),
		});
	}
	return Object.freeze({
		version: 1,
		kind: "room-retention-decision-1",
		objectId: selection.objectId,
		stableEpoch: selection.stableEpoch,
		owners: Object.freeze(owners),
	});
}

async function draftAllOwners(
	session: OpfsRoomDatabaseSession,
	databaseName: string,
	owners: BrowserRoomRetentionOwners,
	selection: RoomRetentionSelection,
	book: RoomRetentionProofBook,
	snapshotAuthority?: Readonly<{ capability: object; custody: object }>
): Promise<readonly RoomRetentionSectionDraft[]> {
	if (owners === null || typeof owners !== "object") throw new TypeError("INVALID_ARGUMENT");

	const aheSession = resolveOpfsRoomAheSession(owners.ahe, databaseName);
	if (aheSession === undefined) throw new TypeError("RETENTION_FOREIGN_OWNER");
	const snapResolved = resolveOpfsRoomSnapshotSession(owners.snapshot, databaseName);
	if (snapResolved === undefined) throw new TypeError("RETENTION_FOREIGN_OWNER");
	const journalSession = resolveOpfsRoomJournalSession(owners.journal, databaseName);
	if (journalSession === undefined) throw new TypeError("RETENTION_FOREIGN_OWNER");
	if (owners.issuance !== undefined && !isOpfsRoomIssuanceStore(owners.issuance, databaseName)) {
		throw new TypeError("RETENTION_FOREIGN_OWNER");
	}

	let signingIncarnation: string;
	if (owners.signing !== undefined) {
		const sigResolved = resolveOpfsRoomSigningSession(owners.signing, databaseName);
		if (sigResolved === undefined) throw new TypeError("RETENTION_FOREIGN_OWNER");
		signingIncarnation = sigResolved.incarnation;
	} else {
		signingIncarnation = session.readIncarnation();
	}

	let snapshotSurvivors: readonly Readonly<{ scope: SnapshotQuarantineScopeKey; incarnation: string }>[] | undefined;

	const drafts: RoomRetentionSectionDraft[] = [];
	const db = session.db;

	for (const owner of ROOM_RETENTION_OWNERS) {
		let draft: RoomRetentionSectionDraft;
		if (owner === "snapshot") {
			draft = await prepareOpfsSnapshotRetentionSection({
				db,
				selection,
				book,
				hasActiveExclusion: snapResolved.hasActiveExclusion,
				setSurvivors: (survivors) => {
					snapshotSurvivors = survivors;
				},
				...(snapshotAuthority === undefined ? {} : { authority: snapshotAuthority, store: owners.snapshot }),
			});
		} else if (owner === "journal") {
			draft = await prepareOpfsJournalRetentionSection({ db, selection, book });
		} else if (owner === "signing") {
			draft = await prepareOpfsSigningRetentionSection({
				db,
				incarnation: signingIncarnation,
				selection,
				book,
			});
		} else if (owner === "ahe") {
			draft = await prepareOpfsAheRetentionSection({
				db,
				selection,
				book,
				...(snapshotSurvivors === undefined ? {} : { snapshotSurvivors }),
			});
		} else {
			draft = prepareOpfsIssuanceRetentionSection(db, selection, book);
		}

		if (draft.owner !== owner || draft.through !== selection.throughEpoch) {
			throw new RoomRetentionRefusal("RETENTION_CORRUPT", `draft:${owner}`);
		}
		if (draft.control !== selection.controls[owner]) {
			retentionStale(`${owner}:control`);
		}
		drafts.push(draft);
	}
	return drafts;
}

/**
 * Opens one strict room retirement session over an OPFS SQLite room database.
 * All 5 owner retention sections execute inside ONE `BEGIN IMMEDIATE ... COMMIT`
 * transaction backed by `PRAGMA synchronous=FULL` (`FileSystemSyncAccessHandle.flush()`).
 */
export async function openOpfsBrowserRoomRetirement(
	input: Readonly<{ databaseName: string }>
): Promise<BrowserRoomRetirement> {
	if (
		input === null ||
		typeof input !== "object" ||
		typeof input.databaseName !== "string" ||
		input.databaseName.length === 0
	) {
		throw new TypeError("INVALID_ARGUMENT");
	}
	const databaseName = normalizeOpfsRoomDatabaseName(input.databaseName);
	const session = await acquireOpfsRoomSession(databaseName);
	let closed = false;
	let activeTx: OpfsExclusiveWriteTx | null = null;
	let openingTx: Promise<OpfsExclusiveWriteTx> | null = null;
	let txEpoch = 0;
	let savepointSeq = 0;

	const assertOpen = (): void => {
		if (closed || session.closed) {
			throw new OpfsSqliteError("STORE_CLOSED", "OPFS room retirement session is closed");
		}
	};

	const ensureTx = async (): Promise<OpfsExclusiveWriteTx> => {
		assertOpen();
		if (activeTx !== null) return activeTx;
		if (openingTx === null) {
			const pending = session.beginExclusiveWriteTransaction(OPFS_ROOM_OWNERS).then(
				(tx) => {
					if (openingTx === pending) openingTx = null;
					if (closed || session.closed) {
						tx.rollback();
						throw new OpfsSqliteError("STORE_CLOSED", "OPFS room retirement session is closed");
					}
					activeTx = tx;
					txEpoch++;
					return tx;
				},
				(error) => {
					if (openingTx === pending) openingTx = null;
					throw error;
				}
			);
			openingTx = pending;
		}
		return openingTx;
	};

	const finishActiveTx = async (shouldCommit: boolean): Promise<void> => {
		if (openingTx !== null) {
			try {
				await openingTx;
			} catch {
				// Opening transaction already failed or rolled back on close.
			}
		}
		if (activeTx === null) return;
		const tx = activeTx;
		activeTx = null;
		txEpoch++;
		if (shouldCommit) {
			tx.commit();
		} else {
			tx.rollback();
		}
	};

	const txRunner: OpfsRetirementTransaction = Object.freeze({
		runRead: async <T>(fn: (db: SqliteSyncDb) => T): Promise<T> => {
			const tx = await ensureTx();
			return fn(tx.db);
		},
		runReadSync: <T>(fn: (db: SqliteSyncDb) => T): T => {
			assertOpen();
			if (activeTx === null) {
				throw new OpfsSqliteError("TRANSACTION_BUSY", "OPFS room retirement transaction is not active");
			}
			return fn(activeTx.db);
		},
		runWrite: async <T>(
			_owners: readonly (typeof OPFS_ROOM_OWNERS)[number][],
			fn: (db: SqliteSyncDb) => T
		): Promise<T> => {
			const tx = await ensureTx();
			const savepointName = `opfs_ret_op_${++savepointSeq}`;
			tx.db.exec(`SAVEPOINT ${savepointName}`);
			try {
				const result = fn(tx.db);
				tx.db.exec(`RELEASE SAVEPOINT ${savepointName}`);
				return result;
			} catch (error) {
				try {
					tx.db.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`);
					tx.db.exec(`RELEASE SAVEPOINT ${savepointName}`);
				} catch {
					// Preserve primary error.
				}
				throw error;
			}
		},
		captureTxEpoch: (): number => txEpoch,
		isTxEpochCurrent: (epoch: number): boolean => !closed && !session.closed && activeTx !== null && txEpoch === epoch,
	});

	return Object.freeze<BrowserRoomRetirement>({
		acquireAhe: async (
			store: AheDurableStore,
			objectId: StorageObjectId
		): Promise<StoreResult<AheRetirementControlRead>> => {
			assertOpen();
			return acquireOpfsRoomAheRetirement(store, databaseName, objectId, txRunner);
		},
		acquireSnapshot: async (
			store: unknown,
			request: Readonly<{ objectId: string }>
		): Promise<SnapshotRetirementControlRead> => {
			assertOpen();
			return acquireOpfsRoomSnapshotRetirement(store, databaseName, request, txRunner);
		},
		acquireJournal: async (
			store: unknown,
			request: Readonly<{ objectId: string }>
		): Promise<LiveJournalRetirementResult<LiveJournalRetirementControlRead>> => {
			assertOpen();
			return acquireOpfsRoomJournalRetirement(store, databaseName, request, txRunner);
		},
		acquireIssuance: async (
			request: Readonly<{ objectId: string }>,
			store?: unknown
		): Promise<DurableIssuanceRetirementControlRead> => {
			assertOpen();
			if (store !== undefined && !isOpfsRoomIssuanceStore(store, databaseName)) {
				throw new TypeError("RETENTION_FOREIGN_OWNER");
			}
			return acquireOpfsIssuanceRetirement(session, request, txRunner, store);
		},
		acquireSigning: async (
			request: Readonly<{ objectId: string }>,
			recovery?: boolean,
			store?: unknown
		): Promise<SigningRetirementObservation> => {
			assertOpen();
			let incarnation = session.readIncarnation();
			if (store !== undefined) {
				const resolved = resolveOpfsRoomSigningSession(store, databaseName);
				if (resolved === undefined) throw new TypeError("RETENTION_FOREIGN_OWNER");
				incarnation = resolved.incarnation;
			}
			return acquireOpfsSigningRetirementObservation(session, incarnation, request, recovery ?? false, txRunner, store);
		},
		planRetention: async (
			owners: BrowserRoomRetentionOwners,
			selection: RoomRetentionSelection,
			limits?: RoomRetentionTransactionLimits
		): Promise<RoomRetentionPlanned> => {
			assertOpen();
			checkSelection(selection);
			const bounds = checkLimits(limits);
			await ensureTx();
			const book = createRoomRetentionProofBook(bounds.maxChargedBytes);
			const drafts = await draftAllOwners(session, databaseName, owners, selection, book);
			const decision = decisionOf(selection, drafts);
			return Object.freeze({
				decision,
				decisionDigest: roomRetentionDecisionDigest(decision),
				writes: roomRetentionWriteCount(decision),
				charged: book.charged(),
			});
		},
		applyRetention: async (
			owners: BrowserRoomRetentionOwners,
			selection: RoomRetentionSelection,
			labels: RoomRetentionLabels,
			options?: Readonly<{
				limits?: RoomRetentionTransactionLimits;
				snapshotAuthority?: Readonly<{ capability: object; custody: object }>;
			}>
		): Promise<RoomRetentionApplied> => {
			assertOpen();
			checkSelection(selection);
			const bounds = checkLimits(options?.limits);
			if (
				labels === null ||
				typeof labels !== "object" ||
				labels.throughEpoch !== selection.throughEpoch ||
				labels.sourceProofDigest !== roomRetentionSourceDigest(selection) ||
				typeof labels.decisionDigest !== "string"
			) {
				throw new RoomRetentionRefusal("RETENTION_CORRUPT", "labels");
			}
			const openedHere = activeTx === null && openingTx === null;
			const tx = await ensureTx();
			const savepointName = `opfs_retention_${++savepointSeq}`;
			tx.db.exec(`SAVEPOINT ${savepointName}`);
			try {
				const book = createRoomRetentionProofBook(bounds.maxChargedBytes);
				const drafts = await draftAllOwners(session, databaseName, owners, selection, book, options?.snapshotAuthority);
				const planned = decisionOf(selection, drafts);
				if (roomRetentionDecisionDigest(planned) !== labels.decisionDigest) {
					retentionStale("decision");
				}
				const writes = roomRetentionWriteCount(planned);
				if (writes > bounds.maxWrites) {
					throw new RoomRetentionRefusal("RETENTION_CAPACITY", `${writes}>${bounds.maxWrites}`);
				}
				const targets = new Map<RoomRetentionOwner, RoomRetentionTarget>();
				for (const draft of drafts) {
					targets.set(draft.owner, await draft.compose(labels));
				}
				for (const draft of drafts) {
					const target = targets.get(draft.owner);
					if (target === undefined) throw new RoomRetentionRefusal("RETENTION_CORRUPT", `target:${draft.owner}`);
					await draft.write(target, book);
				}
				const decision = decisionOf(
					selection,
					drafts,
					new Map([...targets].map(([owner, target]) => [owner, target.digest]))
				);
				tx.db.exec(`RELEASE SAVEPOINT ${savepointName}`);
				// Leave activeTx open until caller invokes checkpoint() or commit(), so abort() rolls back cleanly.
				return Object.freeze({
					decision,
					decisionDigest: labels.decisionDigest,
					writes,
					charged: book.charged(),
					trace: book.trace(),
					controls: Object.freeze(
						Object.fromEntries([...targets].map(([owner, target]) => [owner, target.control]))
					) as RoomRetentionApplied["controls"],
				});
			} catch (error) {
				try {
					tx.db.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`);
					tx.db.exec(`RELEASE SAVEPOINT ${savepointName}`);
				} catch {
					// Preserve primary error.
				}
				if (openedHere && activeTx === tx) {
					await finishActiveTx(false);
				}
				throw error;
			}
		},
		checkpoint: async (): Promise<void> => {
			assertOpen();
			await finishActiveTx(true);
		},
		commit: async (): Promise<void> => {
			if (closed) return;
			closed = true;
			try {
				await finishActiveTx(true);
			} finally {
				session.releaseRef();
			}
		},
		abort: async (_cause?: unknown): Promise<void> => {
			if (closed) return;
			closed = true;
			try {
				await finishActiveTx(false);
			} finally {
				session.releaseRef();
			}
		},
	});
}
