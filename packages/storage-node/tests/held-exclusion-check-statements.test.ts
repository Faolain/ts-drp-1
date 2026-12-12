import { encodeCanonical } from "@ts-drp/canonical";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { sqliteIsOpen } from "./fixtures/sqlite-is-open.js";
import { SqliteNativeReadReservationOwner } from "../src/internal/native-read-reservation.js";
import { SqliteSigningDatabase } from "../src/internal/signing-database.js";

/**
 * Delta program Q2/Q5 (model packages/storage-node/formal/held-exclusion-currency.qnt). A native read
 * reservation is a BEGIN IMMEDIATE transaction on a private connection: SQLite's writer lock on the file.
 * While it is held no connection can commit to the file, so neither the reservation nor the file's revision
 * can change underneath it. Every check still ran one statement on the reservation connection and, for the
 * signing store, one revision statement on the store's connection: in the chat long room that was 52 signing
 * reservation checks and 80 signing revision probes per room move (PROBE_SITES, mostly the seal creator's
 * checkWhile before and after each read), and 136 reservation checks over all stores.
 *
 * Counts, not time. The hold's first check runs the statements as before; later checks in the same hold
 * read the reservation connection's native transaction state (no statement) and the JS release and revoke
 * flags. A lost transaction, a release, a revoke and a new hold are each still caught or proven again. With
 * TS_DRP_DEBUG_QUOTE_STATE=1 every check runs the original statements.
 */

const RESERVATION_CHECK = /^\s*SELECT\s+name\s+FROM\s+sqlite_schema\s+LIMIT\s+1\s*$/iu;
const REVISION = /^\s*SELECT\s+total_changes\(\)[\s\S]*data_version[\s\S]*schema_version/iu;

const directories: string[] = [];
const closers: (() => Promise<void> | void)[] = [];
const raws: DatabaseSync[] = [];
afterEach(async () => {
	for (const raw of raws.splice(0)) if (sqliteIsOpen(raw)) raw.close();
	for (const close of closers.splice(0)) await close();
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function directory(): Promise<string> {
	const created = await mkdtemp(join(tmpdir(), "ts-drp-held-exclusion-"));
	directories.push(created);
	return created;
}

function raw(file: string, busyMs = 1000): DatabaseSync {
	const connection = new DatabaseSync(file);
	connection.exec(`PRAGMA busy_timeout=${busyMs}`);
	raws.push(connection);
	return connection;
}

/**
 * Counts reservation-check and revision statements (StatementSync.get) until restored.
 * @returns The two counts and the restore.
 */
function countStatements(): { reservation(): number; revision(): number; restore(): void } {
	const original = StatementSync.prototype.get;
	let reservation = 0,
		revision = 0;
	StatementSync.prototype.get = function (this: StatementSync, ...args: unknown[]): unknown {
		const sql = String((this as { sourceSQL?: string }).sourceSQL ?? "");
		if (RESERVATION_CHECK.test(sql)) reservation++;
		if (REVISION.test(sql)) revision++;
		return Reflect.apply(original, this, args) as unknown;
	} as typeof StatementSync.prototype.get;
	return {
		reservation: () => reservation,
		revision: () => revision,
		restore: (): void => {
			StatementSync.prototype.get = original;
		},
	};
}

/**
 * Captures the private connection that runs BEGIN IMMEDIATE next (the reservation's), until restored.
 * @returns The captured connection and the restore.
 */
function captureReservationConnection(): { connection(): DatabaseSync | undefined; restore(): void } {
	const original = DatabaseSync.prototype.exec;
	const captured: DatabaseSync[] = [];
	DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string): void {
		if (/^\s*BEGIN\s+IMMEDIATE\b/iu.test(sql)) captured.splice(0, captured.length, this);
		Reflect.apply(original, this, [sql]);
	};
	return {
		connection: (): DatabaseSync | undefined => captured[0],
		restore: (): void => {
			DatabaseSync.prototype.exec = original;
		},
	};
}

function withDebug<T>(run: () => Promise<T>): Promise<T> {
	const prior = process.env.TS_DRP_DEBUG_QUOTE_STATE;
	process.env.TS_DRP_DEBUG_QUOTE_STATE = "1";
	return run().finally(() => {
		if (prior === undefined) delete process.env.TS_DRP_DEBUG_QUOTE_STATE;
		else process.env.TS_DRP_DEBUG_QUOTE_STATE = prior;
	});
}

async function reservationOwner(): Promise<{ file: string; owner: SqliteNativeReadReservationOwner }> {
	const file = join(await directory(), "owner.sqlite");
	const setup = raw(file);
	setup.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(x)");
	const owner = new SqliteNativeReadReservationOwner(file);
	closers.push(() => owner.close());
	return { file, owner };
}

async function signing(): Promise<{ file: string; owner: SqliteSigningDatabase }> {
	const file = join(await directory(), "signing.sqlite");
	const owner = new SqliteSigningDatabase({ filename: file, initialization: "create" });
	closers.push(() => owner.close());
	return { file, owner };
}

const disabled = (env = process.env.TS_DRP_DEBUG_QUOTE_STATE): boolean => env === "1";

describe("native read reservation: the hold's first check proves it; later checks read the native transaction state", () => {
	it("8 checks after the acquisition run no statement (count-based)", async () => {
		if (disabled()) return;
		const { owner } = await reservationOwner();
		const held = await owner.acquire();
		const counts = countStatements();
		try {
			for (let check = 0; check < 8; check++) await held.check();
			expect(counts.reservation(), "reservation statements run by 8 checks of a held reservation").toBe(0);
		} finally {
			counts.restore();
			await held.release();
		}
	});

	it("no other connection can commit while the reservation is held (the exclusion the reuse rests on)", async () => {
		const { file, owner } = await reservationOwner();
		const held = await owner.acquire();
		const foreign = raw(file, 50);
		try {
			expect(() => foreign.exec("BEGIN IMMEDIATE")).toThrow(/locked|busy/iu);
		} finally {
			await held.release();
		}
		foreign.exec("BEGIN IMMEDIATE; INSERT INTO t VALUES (1); COMMIT");
	});

	it("a lost native transaction, a release and a revoke are each refused", async () => {
		const { owner } = await reservationOwner();
		const capture = captureReservationConnection();
		let held;
		try {
			held = await owner.acquire();
		} finally {
			capture.restore();
		}
		await held.check();
		// The transaction ends without the owner (abstract in the model; forced here on the private connection).
		const connection = capture.connection();
		if (connection === undefined) throw new Error("reservation connection not captured");
		connection.exec("ROLLBACK");
		await expect(held.check()).rejects.toThrow("NATIVE_READ_RESERVATION_LOST");
		await held.release().catch(() => undefined);
		const again = await owner.acquire();
		await again.check();
		await again.release();
		await expect(again.check()).rejects.toThrow("NATIVE_READ_RESERVATION_RELEASED");
		const revoked = await owner.acquire();
		owner.revoke();
		await expect(revoked.check()).rejects.toThrow("NATIVE_READ_RESERVATION_RELEASED");
		await revoked.release();
	});

	it("each new hold runs its first check again", async () => {
		if (disabled()) return;
		const { owner } = await reservationOwner();
		const counts = countStatements();
		try {
			for (let hold = 0; hold < 3; hold++) {
				const held = await owner.acquire();
				await held.check();
				await held.check();
				await held.release();
			}
			// The acquisition runs the hold's first check; the two later checks run none.
			expect(counts.reservation(), "reservation statements over 3 holds of 2 checks").toBe(3);
		} finally {
			counts.restore();
		}
	});

	it("with TS_DRP_DEBUG_QUOTE_STATE=1 every check runs the original statement", async () => {
		await withDebug(async () => {
			const { owner } = await reservationOwner();
			const held = await owner.acquire();
			const counts = countStatements();
			try {
				for (let check = 0; check < 4; check++) await held.check();
				expect(counts.reservation()).toBe(4);
			} finally {
				counts.restore();
				await held.release();
			}
		});
	});
});

describe("signing native read: currency proven once per hold", () => {
	it("8 checks of a held signing read run no statement (count-based)", async () => {
		if (disabled()) return;
		const { owner } = await signing();
		const held = await owner.acquireNativeRead();
		const counts = countStatements();
		try {
			for (let check = 0; check < 8; check++) await held.check();
			expect(counts.reservation(), "reservation statements").toBe(0);
			expect(counts.revision(), "revision statements").toBe(0);
		} finally {
			counts.restore();
			await held.release();
		}
	});

	it("a second reader joining the same hold proves nothing again (count-based)", async () => {
		if (disabled()) return;
		const { owner } = await signing();
		const first = await owner.acquireNativeRead();
		const counts = countStatements();
		try {
			const second = await owner.acquireNativeRead();
			await second.check();
			expect(counts.reservation() + counts.revision(), "statements for a joining reader and its check").toBe(0);
			await second.release();
		} finally {
			counts.restore();
			await first.release();
		}
	});

	it("our own write during the hold cannot commit, and drops the hold's proof (count-based)", async () => {
		if (disabled()) return;
		const { owner } = await signing();
		const held = await owner.acquireNativeRead();
		await held.check();
		try {
			// The reservation holds the writer lock: our own store connection's BEGIN IMMEDIATE meets SQLITE_BUSY.
			// (The reservation's private connection runs only BEGIN IMMEDIATE, its check and ROLLBACK; it never writes.)
			expect(() => owner.transact(true, () => undefined)).toThrow(/locked|busy/iu);
			const counts = countStatements();
			try {
				await held.check();
				await held.check();
				// The write attempt is a currency change for the hold's proof: the next check proves again, once.
				expect(counts.revision(), "revision statements after our own write attempt").toBe(1);
			} finally {
				counts.restore();
			}
		} finally {
			await held.release();
		}
		owner.transact(true, () => undefined);
	});

	it("a foreign incarnation change between holds is refused by the next hold", async () => {
		const { file, owner } = await signing();
		const first = await owner.acquireNativeRead();
		await first.check();
		await first.check();
		await first.release();
		const foreign = raw(file);
		foreign
			.prepare("UPDATE signing_meta SET value=? WHERE key='incarnation'")
			.run(encodeCanonical({ key: "incarnation", value: "a-different-incarnation" }));
		await expect(owner.acquireNativeRead()).rejects.toThrow("STORAGE_LOSS");
	});

	it("a lost reservation transaction refuses the signing check", async () => {
		const { owner } = await signing();
		const capture = captureReservationConnection();
		let held;
		try {
			held = await owner.acquireNativeRead();
		} finally {
			capture.restore();
		}
		await held.check();
		const connection = capture.connection();
		if (connection === undefined) throw new Error("reservation connection not captured");
		connection.exec("ROLLBACK");
		await expect(held.check()).rejects.toThrow("NATIVE_READ_RESERVATION_LOST");
		await held.release().catch(() => undefined);
	});

	it("with TS_DRP_DEBUG_QUOTE_STATE=1 every signing check runs the original statements", async () => {
		await withDebug(async () => {
			const { owner } = await signing();
			const held = await owner.acquireNativeRead();
			const counts = countStatements();
			try {
				for (let check = 0; check < 4; check++) await held.check();
				expect(counts.reservation()).toBe(4);
				expect(counts.revision()).toBe(4);
			} finally {
				counts.restore();
				await held.release();
			}
		});
	});
});

/**
 * Delta program Q5 (held-exclusion-currency.qnt, store reads): the signing store's own reads inside the group's hold.
 * Each read transaction read the store revision again (its transaction revision for the catalog and currency checks,
 * and the image memo's begin and end): 24 revision statements per room move over 4 holds. While the hold's BEGIN
 * IMMEDIATE is open no connection can commit to the file, so the revision its acquisition proved answers every later
 * read of the same hold. A new hold proves again; reads outside a hold are unchanged.
 */
describe("signing store reads inside a hold read the revision once (Q5)", () => {
	const quoteRead = (owner: SqliteSigningDatabase, key: string): unknown =>
		owner.transact(false, () => owner.readImageMemoized(key, () => owner.getMeta(key) ?? null));

	it("read transactions and image memo reads inside a held signing read run no revision statement (count-based)", async () => {
		if (disabled()) return;
		const { owner } = await signing();
		quoteRead(owner, "probe-key");
		const held = await owner.acquireNativeRead();
		const counts = countStatements();
		try {
			for (let read = 0; read < 4; read++) {
				expect(quoteRead(owner, "probe-key")).toBeNull();
				await held.check();
			}
			expect(counts.revision(), "revision statements inside the hold after its acquisition").toBe(0);
		} finally {
			counts.restore();
			await held.release();
		}
	});

	it("a foreign write between holds is read by the next hold's reads", async () => {
		const { file, owner } = await signing();
		const first = await owner.acquireNativeRead();
		expect(quoteRead(owner, "probe-key")).toBeNull();
		await first.release();
		const foreign = raw(file);
		foreign
			.prepare("INSERT INTO signing_meta(key,value) VALUES('probe-key',?)")
			.run(encodeCanonical({ key: "probe-key", value: 7 }));
		const second = await owner.acquireNativeRead();
		try {
			expect(quoteRead(owner, "probe-key")).toEqual({ key: "probe-key", value: 7 });
		} finally {
			await second.release();
		}
	});

	it("reads outside a hold read the revision every time (unchanged)", async () => {
		if (disabled()) return;
		const { owner } = await signing();
		quoteRead(owner, "probe-key");
		const counts = countStatements();
		try {
			quoteRead(owner, "probe-key");
			quoteRead(owner, "probe-key");
			expect(counts.revision()).toBeGreaterThanOrEqual(2);
		} finally {
			counts.restore();
		}
	});

	it("with TS_DRP_DEBUG_QUOTE_STATE=1 every read inside the hold reads the revision", async () => {
		await withDebug(async () => {
			const { owner } = await signing();
			const held = await owner.acquireNativeRead();
			const counts = countStatements();
			try {
				quoteRead(owner, "probe-key");
				quoteRead(owner, "probe-key");
				expect(counts.revision()).toBeGreaterThanOrEqual(2);
			} finally {
				counts.restore();
				await held.release();
			}
		});
	});
});
