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
