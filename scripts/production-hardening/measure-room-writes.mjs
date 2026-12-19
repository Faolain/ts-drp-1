/* eslint-disable @typescript-eslint/explicit-function-return-type -- Plain JavaScript SQLite write counter helper. */
import { DatabaseSync } from "node:sqlite";

/** Count committed SQLite row changes on each connection in an isolated native test worker. */
export function measureRoomWrites() {
	const start = new WeakMap();
	const original = DatabaseSync.prototype.exec;
	const changes = (db) => Number(db.prepare("SELECT total_changes() AS n").get().n);
	let peak = 0;
	DatabaseSync.prototype.exec = function (sql) {
		const result = original.call(this, sql);
		if (sql.startsWith("BEGIN ")) start.set(this, changes(this));
		if (sql === "COMMIT" && start.has(this)) {
			peak = Math.max(peak, changes(this) - start.get(this));
			start.delete(this);
		}
		if (sql === "ROLLBACK") start.delete(this);
		return result;
	};
	return {
		peak: () => peak,
		restore: () => {
			DatabaseSync.prototype.exec = original;
		},
	};
}
