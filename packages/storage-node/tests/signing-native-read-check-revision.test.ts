import { encodeCanonical } from "@ts-drp/canonical";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { sqliteIsOpen } from "./fixtures/sqlite-is-open.js";
import { SqliteSigningDatabase } from "../src/internal/signing-database.js";

/**
 * The signing database's native read: a held writer reservation plus a currency check (file identity,
 * the transaction snapshot's catalog, and the incarnation). Both catalog and incarnation checks are
 * memoized on the connection's exact revision (total_changes, data_version, schema_version), so a check
 * whose revision equals both memos returns early. Each check still opened an explicit read transaction
 * only to read that revision: on the steady move path that is 28 of the 58 read transactions per Writer
 * move (per-move-cost attribution at cand/int7-c3 49a20afe: the checkWhile reads in the seal creator,
 * signing dependency and retirement acquisitions, and the acquisition itself).
 *
 * Counts, not time: a revision equal to both memos proves (on this connection) that no row and no schema
 * changed since they were proven, so the check needs no transaction. Any other revision takes the
 * original transaction, which re-proves both. Identity and the held reservation are checked every time.
 */

const directories: string[] = [];
const owners: SqliteSigningDatabase[] = [];
const raws: DatabaseSync[] = [];
afterEach(async () => {
	for (const raw of raws.splice(0)) if (sqliteIsOpen(raw)) raw.close();
	for (const owner of owners.splice(0)) await owner.close();
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function database(): Promise<{ file: string; owner: SqliteSigningDatabase }> {
	const directory = await mkdtemp(join(tmpdir(), "ts-drp-signing-check-revision-"));
	directories.push(directory);
	const file = join(directory, "signing.sqlite");
	const owner = new SqliteSigningDatabase({ filename: file, initialization: "create" });
	owners.push(owner);
	return { file, owner };
}

function raw(file: string): DatabaseSync {
	const connection = new DatabaseSync(file);
	connection.exec("PRAGMA busy_timeout=1000");
	raws.push(connection);
	return connection;
}

/** Counts explicit READ transactions (a plain BEGIN; the reservation's own BEGIN IMMEDIATE is excluded) until restored. */
function countBegins(): { count(): number; restore(): void } {
	const original = DatabaseSync.prototype.exec;
	let begins = 0;
	DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string): void {
		if (/^\s*BEGIN(?:\s+DEFERRED)?\s*;?\s*$/iu.test(sql)) begins++;
		Reflect.apply(original, this, [sql]);
	};
	return {
		count: () => begins,
		restore: (): void => {
			DatabaseSync.prototype.exec = original;
		},
	};
}

describe("signing native read: a check proven by an unchanged revision opens no transaction", () => {
	it("8 checks of a held read open no read transaction (count-based)", async () => {
		const { owner } = await database();
		const held = await owner.acquireNativeRead();
		const begins = countBegins();
		try {
			for (let check = 0; check < 8; check++) await held.check();
			expect(begins.count(), "read transactions opened by 8 checks of an unchanged database").toBe(0);
		} finally {
			begins.restore();
			await held.release();
		}
	});

	it("re-acquiring an unchanged database opens no read transaction for its currency check (count-based)", async () => {
		const { owner } = await database();
		await (await owner.acquireNativeRead()).release();
		const begins = countBegins();
		try {
			const held = await owner.acquireNativeRead();
			await held.release();
			expect(begins.count(), "read transactions opened by acquiring an unchanged database").toBe(0);
		} finally {
			begins.restore();
		}
	});

	it("a commit by another connection is re-proven in a transaction; an unchanged incarnation passes", async () => {
		const { file, owner } = await database();
		await (await owner.acquireNativeRead()).release();
		raw(file).prepare("INSERT INTO signing_meta(key,value) VALUES ('unrelated',?)").run(Uint8Array.of(0));
		const begins = countBegins();
		try {
			const held = await owner.acquireNativeRead();
			await held.check();
			await held.release();
			expect(begins.count(), "the changed revision takes the original transaction").toBe(1);
		} finally {
			begins.restore();
		}
	});

	it("a changed incarnation is refused after any memo", async () => {
		const { file, owner } = await database();
		const held = await owner.acquireNativeRead();
		await held.check();
		await held.release();
		raw(file)
			.prepare("UPDATE signing_meta SET value=? WHERE key='incarnation'")
			.run(encodeCanonical({ key: "incarnation", value: "a-different-incarnation" }));
		await expect(owner.acquireNativeRead()).rejects.toThrow("STORAGE_LOSS");
	});

	it("a changed schema is refused after any memo", async () => {
		const { file, owner } = await database();
		await (await owner.acquireNativeRead()).release();
		raw(file).exec("CREATE TABLE intruder(id INTEGER)");
		await expect(owner.acquireNativeRead()).rejects.toThrow("SIGNING_UNSUPPORTED_SCHEMA");
	});

	it("a held read whose path names another file is refused on its next check", async () => {
		const { file, owner } = await database();
		const held = await owner.acquireNativeRead();
		await held.check();
		await rename(file, `${file}.moved`);
		new DatabaseSync(file).close();
		await expect(held.check()).rejects.toThrow("STORAGE_LOSS");
		await held.release().catch(() => undefined);
	});

	it("a released or closed read is refused", async () => {
		const { owner } = await database();
		const held = await owner.acquireNativeRead();
		await held.check();
		await held.release();
		await expect(held.check()).rejects.toThrow("NATIVE_READ_RESERVATION_RELEASED");
		await owner.close();
		await expect(owner.acquireNativeRead()).rejects.toThrow("STORE_CLOSED");
	});
});
