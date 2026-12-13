import type { NativeReadReservation } from "@ts-drp/storage";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { enforceNativeLocalSessionFile, type LocalSessionLifetime } from "./local-session-lifetime.js";
import {
	awaitNativeWriterFree,
	holdNativeWriter,
	nativeWriterBusyError,
	nativeWriterHeld,
} from "./native-writer-gate.js";
import { cachedStatement } from "./sqlite-statement-cache.js";

/**
 * Captures a mechanical object selector without executing getters.
 * @param input - The untrusted closed selector.
 * @returns The finite object identifier; never protocol authority.
 */
export function captureSqliteReadReservationObject(input: unknown): string {
	if (typeof input !== "object" || input === null || Array.isArray(input)) throw new TypeError("INVALID_ARGUMENT");
	const prototype = Object.getPrototypeOf(input),
		keys = Reflect.ownKeys(input),
		field = Object.getOwnPropertyDescriptor(input, "objectId");
	if (
		(prototype !== Object.prototype && prototype !== null) ||
		keys.length !== 1 ||
		keys[0] !== "objectId" ||
		field === undefined ||
		!("value" in field) ||
		!field.enumerable ||
		typeof field.value !== "string" ||
		field.value.length === 0 ||
		field.value.includes("\0")
	)
		throw new TypeError("INVALID_ARGUMENT");
	return field.value;
}

/**
 * The connection's native transaction state (node's `isTransaction`: not in autocommit mode), read without a
 * statement.
 * @param database - The connection.
 * @returns Whether a transaction is open, or undefined when the runtime does not expose it.
 */
export function nativeTransactionOpen(database: DatabaseSync): boolean | undefined {
	const open = (database as { isTransaction?: unknown }).isTransaction;
	return typeof open === "boolean" ? open : undefined;
}

// Native proofs made by reservation checks in this module instance (observation only; never read by the store):
// each check reads its connection's native transaction state once, and runs its statement only when it must.
const proofWork = { nativeStates: 0, statements: 0 };

/** @returns The reservation checks' native state reads and statements so far (a frozen copy). */
export function nativeReadReservationProofCounts(): Readonly<{ nativeStates: number; statements: number }> {
	return Object.freeze({ ...proofWork });
}

/** @returns Whether the D-Q debug cross-check is on (TS_DRP_DEBUG_QUOTE_STATE=1): every check runs its statements. */
export function heldCheckDebug(): boolean {
	const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
	return env?.TS_DRP_DEBUG_QUOTE_STATE === "1";
}

/**
 * Diagnostics only (TS_DRP_DURABLE_DEBUG_WAITS=1 or 2, durability E inventory): whether an acquisition that meets
 * this owner's open hold reports both JS stacks (the holder's, captured at its acquisition, and the acquirer's).
 * It never changes an outcome: the acquisition is refused exactly as without it.
 * @returns Whether overlap reporting is on.
 */
function overlapDebug(): boolean {
	const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
	return env?.TS_DRP_DURABLE_DEBUG_WAITS === "1" || env?.TS_DRP_DURABLE_DEBUG_WAITS === "2";
}

/**
 * Diagnostics only: a deep stack of the current call (async frames included).
 * @returns The stack text.
 */
export function deepDiagnosticStack(): string {
	const limit = Error.stackTraceLimit;
	Error.stackTraceLimit = 60;
	try {
		return new Error("native read reservation").stack ?? "";
	} finally {
		Error.stackTraceLimit = limit;
	}
}

/**
 * Durability E route A (decision row 201, model formal/durable-hold-mirror.qnt): a held reservation's watch, for the
 * durable worker only. `provenFree()` says whether a later check() of the hold is answered by state alone: its first
 * check proved it inside its open native transaction, it has no disposable session, the D-Q debug cross-check is off,
 * and it is neither released, lost nor closed. `onEnd(listener)` runs the listener synchronously, once, at the first
 * event that changes that answer (release() called, the owner revoked or closed); the private connection runs no
 * statement but ROLLBACK (inside release), so its native transaction cannot end any other way.
 */
export type ProvenHoldWatch = Readonly<{ provenFree(): boolean; onEnd(listener: () => void): void }>;
const holdWatches = new WeakMap<object, ProvenHoldWatch>();

/**
 * The watch of a held reservation, or of a view whose check() is exactly the held reservation's check.
 * @param lease - The held reservation (or a linked view).
 * @returns Its watch, or undefined.
 */
export function provenHoldWatch(lease: object): ProvenHoldWatch | undefined {
	return holdWatches.get(lease);
}

/**
 * Links a view (a store's or queue's lease wrapper) to its held reservation's watch. Only for a view whose check()
 * is `() => inner.check()` and whose release() releases `inner`: the view adds no state to the answer.
 * @param view - The wrapper.
 * @param inner - The held reservation (or an already linked view).
 */
export function linkHoldView(view: object, inner: object): void {
	const watch = holdWatches.get(inner);
	if (watch !== undefined) holdWatches.set(view, watch);
}

/** The file a path names now (device and inode), or undefined when it names none. */
function fileIdentity(filename: string): Readonly<{ dev: number; ino: number }> | undefined {
	try {
		const identity = statSync(filename);
		return { dev: identity.dev, ino: identity.ino };
	} catch {
		return undefined;
	}
}

/**
 * SQLite WAL readers do not exclude writers. This no-change transaction holds
 * SQLite's native writer reservation; it grants no application authority.
 *
 * An owner that opts in (keepIdle) and has no disposable session keeps the private connection of its
 * last cleanly released reservation open, idle (no transaction, no lock), and the next acquisition
 * reuses it instead of opening, preparing and closing a fresh one. Reuse changes no rule: the writer exclusion is taken
 * fresh by every acquisition, custody is enforced again on every acquisition, and the idle connection
 * is reused only while the path still names the file it opened (device and inode, checked before and
 * after its open, as the signing database does); otherwise it is closed and the original fresh open
 * runs, which refuses a lost store exactly as before. Session-bound owners keep the fresh open per
 * acquisition: an idle connection is a session native handle, which would hold a slot of the account's
 * bounded handle capacity while no reservation is held, or else go unaccounted
 * (formal/native-read-reservation-session-reuse.qnt). An owner that does not opt in
 * keeps the original contract: release closes the private connection, and a native close failure is
 * that release's rejection. For an opted-in owner, the close (and any failure of it) moves to the
 * owner's close() or to the acquisition that finds the path names another file.
 */
export class SqliteNativeReadReservationOwner {
	#held?: NativeReadReservation;
	/** Diagnostics only (overlapDebug): the current hold's acquisition stack. */
	#holderStack?: string;
	#provenNow?: () => object | undefined;
	#idle?: Readonly<{ database: DatabaseSync; dev: number; ino: number }>;
	#closed = false;
	#close?: Promise<void>;
	#heldJoin?: Promise<void>;
	/** Ends the current hold's watch listeners (route A); set while a hold exists. */
	#endHeld?: () => void;
	/**
	 * Opens reservations only over an already installed native owner.
	 * @param filename - Original owner database path.
	 * @param session - The disposable session whose native handles this owner accounts, if any.
	 * @param options - keepIdle: reuse the idle private connection (ignored with a session).
	 */
	constructor(
		private readonly filename: string,
		private readonly session?: LocalSessionLifetime,
		private readonly options?: Readonly<{ keepIdle?: boolean }>
	) {}

	/** Original live exclusion identity only. It carries no admitted rows,
	 * protocol authority or permission to reuse facts after release/revocation. */
	current(): NativeReadReservation | undefined {
		this.session?.assertCurrent();
		return this.#closed ? undefined : this.#held;
	}

	/**
	 * The current hold's token when its first check proved it and its native transaction is open now (no statement:
	 * the connection's transaction state), for per-hold proofs of the store's own reads (HeldRevision, delta Q5).
	 * Synchronous; the caller uses it before any await.
	 * @returns The hold token, or undefined (no hold, unproven, released, lost, closed or a stale session).
	 */
	heldProof(): object | undefined {
		if (this.#closed) return undefined;
		try {
			this.session?.assertCurrent();
		} catch {
			return undefined;
		}
		return this.#provenNow?.();
	}

	/**
	 * Acquires actual native exclusion, without any row or schema mutation.
	 * @returns A revocable capability whose release joins rollback and close.
	 */
	async acquire(custodySession: LocalSessionLifetime | undefined = this.session): Promise<NativeReadReservation> {
		this.session?.assertCurrent();
		if (this.#closed) throw new Error("STORE_CLOSED");
		if (this.#held !== undefined) {
			if (overlapDebug())
				console.error(
					`DURABLE-OVERLAP owner ${this.filename}: acquisition during an open hold (refused, as always)\n` +
						`${deepDiagnosticStack()}\n=== behind hold\n${this.#holderStack ?? "(unrecorded)"}`
				);
			throw new Error("NATIVE_READ_RESERVATION_BUSY");
		}
		const joined = this.session?.enter();
		let releaseHandle: (() => void) | undefined;
		try {
			releaseHandle = this.session?.reserveNativeHandle();
		} catch (primary) {
			joined?.();
			throw primary;
		}
		const uri = pathToFileURL(resolve(this.filename));
		uri.searchParams.set("mode", "rw"); // Never recreate a lost native store.
		let acquired: DatabaseSync | undefined;
		// The file this connection opened, when it may be kept idle for the next acquisition.
		let opened: Readonly<{ dev: number; ino: number }> | undefined;
		try {
			const keepIdle = this.session === undefined && this.options?.keepIdle === true;
			const reused = keepIdle ? this.#takeIdle() : undefined;
			if (reused !== undefined) {
				acquired = reused.database;
				opened = reused;
			} else {
				const before = keepIdle ? fileIdentity(this.filename) : undefined;
				acquired = new DatabaseSync(uri.href, {
					allowExtension: false,
					enableDoubleQuotedStringLiterals: false,
					enableForeignKeyConstraints: false,
				});
				const after = before === undefined ? undefined : fileIdentity(this.filename);
				if (before !== undefined && after !== undefined && before.dev === after.dev && before.ino === after.ino)
					opened = after;
			}
			enforceNativeLocalSessionFile(acquired, this.filename, custodySession, false);
		} catch (primary) {
			try {
				acquired?.close();
			} catch (cleanup) {
				this.session?.fail(cleanup);
				throw new AggregateError([primary, cleanup], "native read open and native close failed", { cause: primary });
			}
			try {
				releaseHandle?.();
				joined?.();
			} catch (cleanup) {
				throw new AggregateError([primary, cleanup], "native read open and handle release failed", { cause: primary });
			}
			throw primary;
		}
		const database = acquired;
		let active = false,
			released = false;
		let releaseWriter: (() => void) | undefined;
		let resolveJoin!: () => void, rejectJoin!: (cause: unknown) => void;
		this.#heldJoin = new Promise<void>((resolve, reject) => {
			resolveJoin = resolve;
			rejectJoin = reject;
		});
		void this.#heldJoin.catch(() => undefined);
		let terminal: Promise<void> | undefined;
		// Route A (row 201): listeners of this hold's watch, run once at the first event that changes a proven check.
		const endListeners = new Set<() => void>();
		const ended = (): void => {
			for (const listener of [...endListeners]) {
				endListeners.delete(listener);
				try {
					listener();
				} catch {
					/* an observer never alters the hold */
				}
			}
		};
		const release = (): Promise<void> => {
			released = true;
			ended();
			return (terminal ??= new Promise<void>((resolve, reject) => {
				const failures: unknown[] = [];
				const begun = active;
				if (active)
					try {
						database.exec("ROLLBACK");
						active = false;
					} catch (cause) {
						failures.push(cause);
					}
				// Only a connection whose exclusion was taken and rolled back cleanly is kept idle.
				if (begun && !failures.length && opened !== undefined && !this.#closed && this.#idle === undefined)
					this.#idle = Object.freeze({ database, dev: opened.dev, ino: opened.ino });
				else
					try {
						database.close();
					} catch (cause) {
						failures.push(cause);
					}
				releaseWriter?.();
				if (this.#held === held) this.#held = undefined;
				if (this.#provenNow === provenNow) this.#provenNow = undefined;
				if (this.#endHeld === ended) this.#endHeld = undefined;
				if (!failures.length)
					try {
						releaseHandle?.();
					} catch (cause) {
						failures.push(cause);
					}
				if (!failures.length) joined?.();
				if (failures.length) {
					const cause =
						failures.length === 1
							? failures[0]
							: new AggregateError(failures, "native read reservation release failed", { cause: failures[0] });
					this.session?.fail(cause);
					rejectJoin(cause);
					reject(cause);
				} else {
					resolveJoin();
					resolve();
				}
			}));
		};
		// Whether this hold's first check ran its statement inside the open native transaction (delta Q2/Q5,
		// model held-exclusion-currency.qnt). While that BEGIN IMMEDIATE is open no connection can commit to the
		// file, and only a statement on this private connection (which runs none but ROLLBACK) could end it. So a
		// later check of the same hold reads the connection's native transaction state (sqlite3_get_autocommit,
		// no statement) instead of running the statement again; a transaction found closed is a lost reservation.
		// A runtime without `isTransaction` keeps the statement on every check, as does
		// TS_DRP_DEBUG_QUOTE_STATE=1.
		let proven = false;
		const held = Object.freeze({
			// Native check executes synchronously; the port preserves Promise rejection.
			// eslint-disable-next-line @typescript-eslint/require-await
			check: async (): Promise<void> => {
				this.session?.assertCurrent();
				if (released || this.#closed) throw new Error("NATIVE_READ_RESERVATION_RELEASED");
				if (!active) throw new Error("NATIVE_READ_RESERVATION_LOST");
				const open = nativeTransactionOpen(database);
				proofWork.nativeStates++;
				if (open === false) throw new Error("NATIVE_READ_RESERVATION_LOST");
				if (proven && open === true && !heldCheckDebug()) return;
				proofWork.statements++;
				cachedStatement(database, "SELECT name FROM sqlite_schema LIMIT 1").get();
				proven = open === true;
			},
			release,
		});
		// The hold's token for per-hold proofs of the store's own reads: only while this hold's first check proved it,
		// it is neither released nor lost, and its native transaction is open now (heldProof, HeldRevision).
		const provenNow = (): object | undefined =>
			!released && active && proven && nativeTransactionOpen(database) === true ? held : undefined;
		this.#held = held;
		this.#provenNow = provenNow;
		this.#endHeld = ended;
		const session = this.session;
		holdWatches.set(
			held,
			Object.freeze({
				provenFree: (): boolean =>
					session === undefined && !heldCheckDebug() && !this.#closed && provenNow() !== undefined,
				onEnd: (listener: () => void): void => {
					if (released || this.#closed) listener();
					else endListeners.add(listener);
				},
			})
		);
		if (overlapDebug()) this.#holderStack = deepDiagnosticStack();
		try {
			if (nativeWriterHeld(this.filename)) {
				// Another private writer in this thread holds across awaits; BEGIN IMMEDIATE would sleep it out.
				const free = await awaitNativeWriterFree(this.filename, 1000);
				this.session?.assertCurrent();
				if (this.#closed || released) throw new Error("NATIVE_READ_RESERVATION_RELEASED");
				if (!free) throw nativeWriterBusyError();
			}
			database.exec("PRAGMA busy_timeout=1000");
			releaseWriter = holdNativeWriter(this.filename);
			database.exec("BEGIN IMMEDIATE");
			active = true;
			await held.check();
			this.session?.assertCurrent();
			if (this.#closed || released) throw new Error("NATIVE_READ_RESERVATION_RELEASED");
			return held;
		} catch (primary) {
			try {
				await release();
			} catch (cleanup) {
				throw new AggregateError([primary, cleanup], "native read reservation acquisition failed", { cause: primary });
			}
			throw primary;
		}
	}

	/**
	 * Takes the idle connection when the path still names the file it opened; otherwise closes it.
	 * @returns The reusable connection and its file, or undefined (open fresh).
	 */
	#takeIdle(): Readonly<{ database: DatabaseSync; dev: number; ino: number }> | undefined {
		const idle = this.#idle;
		if (idle === undefined) return undefined;
		this.#idle = undefined;
		const now = fileIdentity(this.filename);
		if (now !== undefined && now.dev === idle.dev && now.ino === idle.ino) return idle;
		idle.database.close();
		return undefined;
	}

	/** Revokes new acquisitions and successful checks immediately, retaining exclusion. */
	revoke(): void {
		this.#closed = true;
		this.#endHeld?.();
	}

	/**
	 * Joins the original capability after its owning native work has joined.
	 * @returns The stable joined terminal, preserving native cleanup failures.
	 */
	close(): Promise<void> {
		this.revoke();
		return (this.#close ??= (async (): Promise<void> => {
			// An idle connection holds no transaction; it closes before (and independently of) any held one.
			const idle = this.#idle;
			this.#idle = undefined;
			idle?.database.close();
			await (this.session ? (this.#heldJoin ?? Promise.resolve()) : (this.#held?.release() ?? Promise.resolve()));
		})());
	}
}
