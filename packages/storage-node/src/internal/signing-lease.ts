import { resolve } from "node:path";

import type { LocalSessionLifetime } from "./local-session-lifetime.js";
import { SqliteSigningDatabase } from "./signing-database.js";
import { SqliteSigningRetirementOwner } from "./signing-retirement.js";

export interface NodeSigningStoreOptions {
	readonly filename: string;
	readonly initialization: "create" | "reopen";
}

interface SharedSigningDatabase {
	readonly database: SqliteSigningDatabase;
	references: number;
	closing: boolean;
}
const databases = new Map<string, SharedSigningDatabase>();

export interface SqliteSigningLease {
	readonly database: SqliteSigningDatabase;
	readonly retirement: SqliteSigningRetirementOwner;
	run<T>(write: boolean, operation: () => T): Promise<T>;
	close(): Promise<void>;
}

/**
 * Vote and evidence aliases share the original physical signing domain and
 * incarnation. Each alias retains its own revocation and admitted-work join.
 * This registry grants neither source authority nor a JavaScript writer lock.
 * @param options - Exact native filename and initialization policy.
 * @returns Alias lifetime over actual SQLite custody.
 */
export function acquireSqliteSigningLease(
	options: NodeSigningStoreOptions,
	session?: LocalSessionLifetime,
	roomMode = false
): SqliteSigningLease {
	session?.assertCurrent();
	if (options === null || typeof options !== "object" || Array.isArray(options))
		throw new TypeError("INVALID_SIGNING_DATABASE");
	const fields = Object.getOwnPropertyDescriptors(options);
	if (
		Reflect.ownKeys(fields).length !== 2 ||
		!fields.filename ||
		!("value" in fields.filename) ||
		!fields.initialization ||
		!("value" in fields.initialization) ||
		typeof fields.filename.value !== "string" ||
		!fields.filename.value ||
		fields.filename.value.includes("\0") ||
		!["create", "reopen"].includes(fields.initialization.value as string)
	)
		throw new TypeError("INVALID_SIGNING_DATABASE");
	const filename = resolve(fields.filename.value as string);
	const key = roomMode ? `room:${filename}` : filename;
	let shared = databases.get(key);
	if (shared?.closing) throw new Error("STORE_CLOSING");
	if (shared === undefined) {
		shared = {
			database: new SqliteSigningDatabase(
				{
					filename,
					initialization: fields.initialization.value as "create" | "reopen",
				},
				session,
				roomMode
			),
			references: 0,
			closing: false,
		};
		databases.set(key, shared);
	} else {
		shared.database.enforceLocalCustody(session);
		shared.database.transact(false, () => shared?.database.assertCurrency());
	}
	shared.references++;
	const captured = shared;
	const retirement = new SqliteSigningRetirementOwner(
		captured.database,
		async (): Promise<void> => {
			captured.references--;
			if (captured.references !== 0) return;
			captured.closing = true;
			try {
				await captured.database.close();
			} finally {
				if (databases.get(key) === captured) databases.delete(key);
			}
		},
		session
	);
	let closed = false;
	const assertCurrent = (): void => {
		session?.assertCurrent();
		if (closed) throw new Error("STORE_CLOSED");
	};
	// Uncontended this commits in the caller's own frame.
	const write = async <T>(operation: () => T): Promise<T> => {
		for (const wait of captured.database.writerWaits()) {
			await wait;
			assertCurrent();
		}
		return captured.database.transact(true, operation);
	};
	return Object.freeze({
		database: captured.database,
		retirement,
		run<T>(writes: boolean, operation: () => T): Promise<T> {
			try {
				assertCurrent();
				if (writes) {
					const written = session ? session.run(() => write(operation)) : write(operation);
					// Close joins an admitted write, which may be waiting; its failure is its caller's, not the close's.
					void retirement.track(Promise.allSettled([written]));
					return written;
				}
				return session
					? session.run(() => captured.database.transact(false, operation))
					: Promise.resolve(captured.database.transact(false, operation));
			} catch (cause) {
				return Promise.reject(cause);
			}
		},
		close(): Promise<void> {
			closed = true;
			return retirement.close();
		},
	});
}
