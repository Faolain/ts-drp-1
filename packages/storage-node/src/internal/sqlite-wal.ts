import type { DatabaseSync } from "node:sqlite";

import { configuredStatement } from "./sqlite-statement-cache.js";

const SQLITE_BUSY = 5;
const RETRY_MS = 5;

/**
 * Switches a file to WAL while other processes may be opening it for the first time too.
 *
 * The statement reads the file before it takes the write lock. When another connection has begun to write by then,
 * SQLite refuses at once, whatever `busy_timeout` says: two connections that both read and both want to write would
 * wait for each other. So the wait is made here, between attempts. It blocks the thread like SQLite's own wait; the
 * other openers are done within a few milliseconds.
 * @param database - A connection outside any transaction.
 * @param boundMs - The longest wait, the connection's `busy_timeout`.
 * @returns The journal mode SQLite reports, in lower case.
 */
export function enterWalMode(database: DatabaseSync, boundMs = 1000): string {
	const deadline = performance.now() + boundMs;
	for (;;) {
		try {
			return String(configuredStatement(database, "PRAGMA journal_mode=WAL").get()?.journal_mode).toLowerCase();
		} catch (cause) {
			// The low byte is the primary code of an extended one (SQLITE_BUSY_RECOVERY).
			const code = cause instanceof Error ? Number(Reflect.get(cause, "errcode")) & 0xff : undefined;
			if (code !== SQLITE_BUSY || performance.now() >= deadline) throw cause;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_MS);
		}
	}
}
