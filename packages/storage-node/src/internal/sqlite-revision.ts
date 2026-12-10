import type { DatabaseSync } from "node:sqlite";

import { cachedStatement } from "./sqlite-statement-cache.js";

// Exact revision of one SQLite connection's view of its database, and a memo of
// pure read results keyed on it.
//
// The revision is (total_changes, data_version, schema_version), read in one
// statement on the owning connection:
// - total_changes counts every row this connection inserted, updated or deleted
//   (trigger and cascade changes included, rolled-back changes included);
// - data_version changes whenever ANY other connection (this process or another)
//   committed to the file since this connection last read it;
// - schema_version changes on every schema change by any connection.
// So two equal revisions read on the same connection prove that no row and no
// schema changed in between. A changed revision only discards the memo; it
// never proves a change. Read inside an explicit transaction, the revision
// pins the transaction's snapshot: the memoized results equal what the reads
// would return in that transaction.
//
// Use: inside the caller's own read transaction, call `begin` once, then
// `load` for each pure read, then `end` before the transaction ends. A
// transaction that writes must not use the memo (a write before `begin` could
// later roll back without changing total_changes back); `end` discards
// everything if the revision moved during use.
// Every hit returns a private deep copy (bytes included), so no caller can
// alter a remembered value or observe another caller's object.

const REVISION_SQL =
	"SELECT total_changes() AS c,(SELECT data_version FROM pragma_data_version) AS d,(SELECT schema_version FROM pragma_schema_version) AS s";

/**
 * Reads the connection's exact revision (see the module comment).
 * @param database - Owning connection.
 * @returns Opaque revision text; equal texts on one connection prove an unchanged database.
 */
export function connectionRevision(database: DatabaseSync): string {
	const row = cachedStatement(database, REVISION_SQL).get();
	const { c, d, s } = (row ?? {}) as Record<string, unknown>;
	if (![c, d, s].every((value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0))
		throw new Error("SQLITE_REVISION_UNAVAILABLE");
	return `${String(c)}:${String(d)}:${String(s)}`;
}

/** @returns Whether the D-Q debug cross-check is on (TS_DRP_DEBUG_QUOTE_STATE=1). */
function heldRevisionDebug(): boolean {
	const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
	return env?.TS_DRP_DEBUG_QUOTE_STATE === "1";
}

// The proof each connection holds (registered when a read proves one), so a write transaction begun on that connection
// drops it wherever it begins (beginWriteTransaction).
const heldByConnection = new WeakMap<DatabaseSync, HeldRevision>();

/**
 * Begins a write transaction (BEGIN IMMEDIATE) on `database`, first dropping any per-hold revision proof that
 * connection holds: our own write is a currency change for it (formal/held-exclusion-currency.qnt, ownWriteKeeps),
 * whether or not it commits. (While the hold is open it cannot: BEGIN IMMEDIATE meets the writer lock.)
 * @param database - The connection that writes.
 */
export function beginWriteTransaction(database: DatabaseSync): void {
	heldByConnection.get(database)?.drop();
	database.exec("BEGIN IMMEDIATE");
}

/**
 * One store connection's revision proven inside one native hold (delta Q5, formal/held-exclusion-currency.qnt store
 * reads). While the store's native read reservation is held (BEGIN IMMEDIATE on its private connection) no
 * connection can commit to the file (G12), so the revision this connection reads with one statement inside the hold
 * stays its exact revision until the hold ends: later reads in the same hold answer it with no statement.
 *
 * `hold` is the token the reservation owner's `heldProof()` returned, taken synchronously (no await between) before
 * the read transaction the revision is read in began, or at the read itself outside any transaction; a read in a
 * transaction that began before the hold passes undefined (its snapshot can predate a commit). Undefined reads with
 * one statement and keeps no proof. A different token reads with one statement and proves for that hold.
 * TS_DRP_DEBUG_QUOTE_STATE=1 reads with the statement every time and refuses a proof the statement contradicts.
 */
export class HeldRevision {
	#hold: object | undefined;
	#revision: string | undefined;

	/**
	 * @param reader - Reads the connection's exact revision with one statement (connectionRevision; a store passes
	 * the binding it imports, so a test's substitute of that export still reaches every revision read).
	 */
	public constructor(private readonly reader: (database: DatabaseSync) => string = connectionRevision) {}

	/**
	 * @param database - The store's own connection.
	 * @param hold - The proven hold token (see the class comment), or undefined.
	 * @returns The connection's exact revision.
	 */
	public read(database: DatabaseSync, hold: object | undefined): string {
		if (hold !== undefined && hold === this.#hold && this.#revision !== undefined) {
			if (!heldRevisionDebug()) return this.#revision;
			const now = this.reader(database);
			if (now !== this.#revision) {
				this.drop();
				throw new Error("HELD_REVISION_DIVERGED");
			}
			return now;
		}
		const revision = this.reader(database);
		this.#hold = hold;
		this.#revision = hold === undefined ? undefined : revision;
		if (hold !== undefined) heldByConnection.set(database, this);
		return revision;
	}

	/** Drops the proof (the store connection is about to write, or its file was replaced). */
	public drop(): void {
		this.#hold = undefined;
		this.#revision = undefined;
	}
}

/**
 * A private deep copy of a native read result: bytes, arrays and plain records
 * are copied; primitives are returned as they are.
 * @param value - A value built only from primitives, Uint8Array, arrays and plain records.
 * A frozen array or record is copied frozen.
 * @returns The copy and its retained byte size, or undefined for any other shape.
 */
function copied(value: unknown): { value: unknown; bytes: number } | undefined {
	if (
		value === null ||
		value === undefined ||
		typeof value === "boolean" ||
		typeof value === "number" ||
		typeof value === "string"
	)
		return { value, bytes: typeof value === "string" ? value.length * 2 : 8 };
	if (value instanceof Uint8Array) return { value: Uint8Array.prototype.slice.call(value), bytes: value.byteLength };
	if (Array.isArray(value)) {
		const out: unknown[] = [];
		let bytes = 16;
		for (const item of value) {
			const next = copied(item);
			if (next === undefined) return undefined;
			out.push(next.value);
			bytes += next.bytes;
		}
		return { value: Object.isFrozen(value) ? Object.freeze(out) : out, bytes };
	}
	const prototype = Object.getPrototypeOf(value) as unknown;
	if (typeof value !== "object" || (prototype !== Object.prototype && prototype !== null)) return undefined;
	const out: Record<string, unknown> = {};
	let bytes = 16;
	for (const [key, item] of Object.entries(value)) {
		const next = copied(item);
		if (next === undefined) return undefined;
		out[key] = next.value;
		bytes += next.bytes + key.length * 2;
	}
	return { value: Object.isFrozen(value) ? Object.freeze(out) : out, bytes };
}

/**
 * Structural equality of two read results built from primitives, Uint8Array, arrays and plain records (the shapes
 * `copied` keeps): used by the debug cross-check of a revision-proven answer against a whole read.
 * @param left - One result.
 * @param right - The other result.
 * @returns Whether both hold the same data.
 */
export function sameReadResult(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	if (left instanceof Uint8Array || right instanceof Uint8Array)
		return (
			left instanceof Uint8Array &&
			right instanceof Uint8Array &&
			left.byteLength === right.byteLength &&
			left.every((byte, index) => byte === right[index])
		);
	if (Array.isArray(left) || Array.isArray(right))
		return (
			Array.isArray(left) &&
			Array.isArray(right) &&
			left.length === right.length &&
			left.every((item, index) => sameReadResult(item, right[index]))
		);
	if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) return false;
	const keys = Object.keys(left);
	return (
		keys.length === Object.keys(right).length &&
		keys.every(
			(key) =>
				Object.hasOwn(right, key) &&
				sameReadResult((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key])
		)
	);
}

/** Bounded memo of pure read results for one connection, valid for one exact revision. */
export class RevisionReadMemo {
	#revision: string | undefined;
	#entries = new Map<string, unknown>();
	#bytes = 0;
	#current = false;
	#database: DatabaseSync | undefined;
	#hold: object | undefined;

	/**
	 * @param maxEntries - Hard bound on remembered results.
	 * @param maxBytes - Hard bound on retained copies.
	 * @param held - The store's per-hold revision proof, shared with its direct revision reads (delta Q5); without it
	 * every revision read is a statement.
	 */
	public constructor(
		private readonly maxEntries: number,
		private readonly maxBytes: number,
		private readonly held?: HeldRevision
	) {}

	#revisionOf(database: DatabaseSync, hold: object | undefined): string {
		return this.held === undefined ? connectionRevision(database) : this.held.read(database, hold);
	}

	/**
	 * Starts use inside the caller's read transaction: reads the revision and
	 * keeps the remembered results only if it is unchanged.
	 * @param database - The owning connection, inside its read transaction.
	 * @param hold - The proven hold token taken before that transaction began (HeldRevision), or undefined.
	 */
	public begin(database: DatabaseSync, hold?: object): void {
		this.#current = false;
		// Outside an explicit transaction the reads would not share one snapshot.
		if ((database as { isTransaction?: boolean }).isTransaction === false)
			throw new Error("SQLITE_REVISION_OUTSIDE_TRANSACTION");
		const revision = this.#revisionOf(database, hold);
		this.#hold = hold;
		if (revision !== this.#revision) this.clear();
		this.#revision = revision;
		this.#database = database;
		this.#current = true;
	}

	/**
	 * Ends use (before the transaction ends); the next use must begin again. If
	 * the connection wrote during use (a contract breach), everything is discarded.
	 */
	public end(): void {
		const database = this.#database;
		const current = this.#current;
		const hold = this.#hold;
		this.#current = false;
		this.#database = undefined;
		this.#hold = undefined;
		if (!current || database === undefined) return;
		try {
			if (this.#revisionOf(database, hold) !== this.#revision) this.clear();
		} catch {
			this.clear();
		}
	}

	/** Discards every remembered result. */
	public clear(): void {
		this.#entries.clear();
		this.#bytes = 0;
		this.#revision = undefined;
	}

	/**
	 * Returns a private copy of the remembered result for `key`, or loads it.
	 * Outside a begun transaction it always loads. A failed load is not remembered.
	 * @param key - Exact identity of the pure read.
	 * @param load - The original read.
	 * @returns The read result (a private copy on a hit).
	 */
	/**
	 * Answers a remembered read with no transaction when that is proven current. Outside any
	 * transaction, one statement reads the connection's revision; when it equals the revision at which
	 * a read transaction remembered `key` (between begin and end, rechecked by end), no row and no schema
	 * changed since on this connection's file (the SQLite data_version bracket), so the remembered
	 * result is what that transaction would read now. Otherwise, inside a transaction, or for a key not
	 * remembered, it answers nothing and the caller runs its original read transaction.
	 * @param database - The owning connection, outside any transaction.
	 * @param key - Exact identity of the pure read.
	 * @param hold - The proven hold token taken now (HeldRevision), or undefined.
	 * @returns A private copy of the remembered result, or undefined.
	 */
	public probe<T>(database: DatabaseSync, key: string, hold?: object): { value: T } | undefined {
		if (this.#current || this.#revision === undefined || !this.#entries.has(key)) return undefined;
		if ((database as { isTransaction?: boolean }).isTransaction !== false) return undefined;
		let revision: string;
		try {
			revision = this.#revisionOf(database, hold);
		} catch {
			return undefined;
		}
		if (revision !== this.#revision) return undefined;
		const kept = copied(this.#entries.get(key));
		return kept === undefined ? undefined : { value: kept.value as T };
	}

	public load<T>(key: string, load: () => T): T {
		if (!this.#current) return load();
		if (this.#entries.has(key)) return copied(this.#entries.get(key))?.value as T;
		const value = load();
		const kept = copied(value);
		if (kept !== undefined) {
			if (this.#entries.size >= this.maxEntries || this.#bytes + kept.bytes > this.maxBytes) {
				this.#entries.clear();
				this.#bytes = 0;
			}
			if (kept.bytes <= this.maxBytes) {
				this.#entries.set(key, kept.value);
				this.#bytes += kept.bytes;
			}
		}
		return value;
	}
}
