import type { RollbackMaintenance, RollbackObservation } from "@ts-drp/node/v3-room";
import type { DatabaseSync } from "node:sqlite";

/** Use a dedicated maintenance connection with the AHE/archive databases attached.
 * BEGIN IMMEDIATE holds all attached writers across the final synchronous census.
 * Only the companion database receives writes. The caller owns the connection. */
export function createSqliteRollbackMaintenance(
	db: DatabaseSync,
	minMirrorReceipts: number,
	census: (db: DatabaseSync, generationId: string) => Omit<RollbackObservation, "released">
): RollbackMaintenance {
	db.exec(
		"CREATE TABLE IF NOT EXISTS main.rollback_releases(object_id TEXT, generation_id TEXT, archive_root TEXT NOT NULL, policy_digest TEXT NOT NULL, PRIMARY KEY(object_id,generation_id)) STRICT"
	);
	const released = db.prepare("SELECT 1 FROM main.rollback_releases WHERE object_id=? AND generation_id=?");
	const insert = db.prepare("INSERT INTO main.rollback_releases VALUES(?,?,?,?)");
	const observe = (id: string): RollbackObservation => {
		const facts = census(db, id);
		const isReleased = (generation: string): boolean => released.get(facts.manifest.objectId, generation) !== undefined;
		return {
			...facts,
			released: isReleased(id),
			usableRollbackIds: facts.usableRollbackIds.filter((g) => !isReleased(g)),
		};
	};
	return {
		minMirrorReceipts,
		observe: (id) => Promise.resolve(observe(id)),
		markReleased(id, decide): Promise<boolean> {
			db.exec("BEGIN IMMEDIATE");
			try {
				const current = observe(id);
				const accepted = !current.released && decide(current);
				if (accepted)
					insert.run(
						current.manifest.objectId,
						id,
						current.manifest.archiveRootDigest,
						current.availabilityPolicyDigest
					);
				db.exec("COMMIT");
				return Promise.resolve(accepted);
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			}
		},
	};
}

/** Durable register of the cross-object reserves an object has not reconciled yet. */
export interface SqliteOpenReserveTracker {
	/** Registers a reserve. Repeating the same registration is a no-op; a different epoch for it throws. */
	recordOpenReserve(objectId: string, reservationDigest: string, reserveEpoch: number): void;
	/** Removes a finalized or aborted reserve. Returns whether it was registered. */
	reconcileReserve(objectId: string, reservationDigest: string): boolean;
	/** Ascending, distinct epochs that still hold a registered reserve. */
	listUnreconciledReserveEpochs(objectId: string): number[];
}

/**
 * Opens the open-reserve register in `main`. Each method is one statement and starts no transaction, so call it inside
 * the transaction that writes the matching saga state: a crash then keeps both or neither.
 */
export function createSqliteOpenReserveTracker(db: DatabaseSync): SqliteOpenReserveTracker {
	db.exec(
		"CREATE TABLE IF NOT EXISTS main.sharding_open_reserves(object_id TEXT NOT NULL, reservation_digest TEXT NOT NULL, reserve_epoch INTEGER NOT NULL, PRIMARY KEY(object_id, reservation_digest)) STRICT"
	);
	const insert = db.prepare("INSERT INTO main.sharding_open_reserves VALUES(?,?,?) ON CONFLICT DO NOTHING");
	const registered = db.prepare(
		"SELECT reserve_epoch FROM main.sharding_open_reserves WHERE object_id=? AND reservation_digest=?"
	);
	const remove = db.prepare("DELETE FROM main.sharding_open_reserves WHERE object_id=? AND reservation_digest=?");
	const epochs = db.prepare(
		"SELECT DISTINCT reserve_epoch FROM main.sharding_open_reserves WHERE object_id=? ORDER BY reserve_epoch"
	);
	const checkIdentity = (objectId: string, reservationDigest: string): void => {
		if (typeof objectId !== "string" || objectId.length === 0) throw new TypeError("invalid objectId");
		if (typeof reservationDigest !== "string" || !/^[0-9a-f]{64}$/u.test(reservationDigest))
			throw new TypeError("invalid reservationDigest");
	};
	return {
		recordOpenReserve(objectId, reservationDigest, reserveEpoch): void {
			checkIdentity(objectId, reservationDigest);
			if (!Number.isSafeInteger(reserveEpoch) || reserveEpoch < 0) throw new TypeError("invalid reserveEpoch");
			insert.run(objectId, reservationDigest, reserveEpoch);
			if (registered.get(objectId, reservationDigest)?.reserve_epoch !== reserveEpoch)
				throw new Error("reserve is already registered in another epoch");
		},
		reconcileReserve(objectId, reservationDigest): boolean {
			checkIdentity(objectId, reservationDigest);
			return remove.run(objectId, reservationDigest).changes !== 0;
		},
		listUnreconciledReserveEpochs: (objectId) => epochs.all(objectId).map((row) => row.reserve_epoch as number),
	};
}

/** A census may leave the reserve epochs to `withSqliteOpenReserveEpochs`. */
export type OpenReserveCensus = (
	db: DatabaseSync,
	generationId: string
) => Omit<RollbackObservation, "released" | "unreconciledReserveEpochs"> &
	Partial<Pick<RollbackObservation, "unreconciledReserveEpochs">>;

/**
 * Adds the registered open reserves to a rollback census. `createSqliteRollbackMaintenance` runs its census inside
 * `BEGIN IMMEDIATE` before it marks a release, so no reserve can be registered between that read and the marker.
 * Epochs the census reports itself are kept, and an invalid report is passed on so that the release stays pinned.
 */
export function withSqliteOpenReserveEpochs(
	db: DatabaseSync,
	census: OpenReserveCensus
): (db: DatabaseSync, generationId: string) => Omit<RollbackObservation, "released"> {
	const tracker = createSqliteOpenReserveTracker(db);
	return (connection, generationId) => {
		// Another connection would read outside the caller's write transaction.
		if (connection !== db) throw new TypeError("open reserves belong to another connection");
		const facts = census(connection, generationId);
		// Only a left-out report means "none". `null` is a failed census, and reading it as "none" would unpin.
		const reported: unknown = facts.unreconciledReserveEpochs === undefined ? [] : facts.unreconciledReserveEpochs;
		if (!Array.isArray(reported)) return { ...facts, unreconciledReserveEpochs: reported as readonly number[] };
		const tracked = tracker.listUnreconciledReserveEpochs(facts.manifest.objectId);
		return { ...facts, unreconciledReserveEpochs: [...new Set<number>([...reported, ...tracked])] };
	};
}
