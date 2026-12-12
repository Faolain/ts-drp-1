import { mkdtemp, rename, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { sqliteIsOpen } from "./fixtures/sqlite-is-open.js";
import { SqliteNativeReadReservationOwner } from "../src/internal/native-read-reservation.js";

/**
 * A native read reservation is a no-change BEGIN IMMEDIATE on a private connection: SQLite's writer
 * exclusion, nothing else. The steady move path takes four of them per Writer move (local replacement
 * custody, the journal, the room head, the signing image). Each used to open a fresh DatabaseSync,
 * prepare its custody and check statements, and close it again on release: ~14% of the per-move CPU
 * (per-move-cost profile at cand/int7-c3 49a20afe: DatabaseSync open, prepare, close).
 *
 * Counts, not time: a statement object executed for the first time is one prepare (the per-move
 * harness's rule). After the first acquisition, an owner that opts in (keepIdle; no disposable session)
 * reuses its own idle connection, so later acquisitions prepare nothing. The signing database opts in:
 * its owner has no session on the shipped path, and so do the journal, the issuance store, the room head and
 * (owner decision 2026-12-03) the AHE store (native-read-reservation-steady-owners.test.ts). For an opted-in
 * owner a native close failure is its close's rejection. A non-opted owner and every session-bound owner keep
 * the original contract, pinned below: release closes the private connection, so a native close failure is
 * that release's rejection. Reuse never weakens what a reservation is:
 * the exclusion is still taken fresh per acquisition, custody is re-enforced on every acquisition, and
 * an idle connection is reused only while the path still names the file it opened (else the original
 * fresh open runs, which refuses a lost store exactly as before).
 */

const directories: string[] = [];
const owners: SqliteNativeReadReservationOwner[] = [];
const connections: DatabaseSync[] = [];
afterEach(async () => {
	await Promise.all(owners.splice(0).map((owner) => owner.close()));
	for (const connection of connections.splice(0)) if (sqliteIsOpen(connection)) connection.close();
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function store(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "native-read-reservation-reuse-"));
	directories.push(directory);
	const filename = join(directory, "owner.sqlite");
	create(filename);
	return filename;
}

function create(filename: string): void {
	const database = new DatabaseSync(filename);
	database.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS rows(id INTEGER PRIMARY KEY, value TEXT)");
	database.close();
}

function owner(filename: string, keepIdle = true): SqliteNativeReadReservationOwner {
	const created = new SqliteNativeReadReservationOwner(filename, undefined, { keepIdle });
	owners.push(created);
	return created;
}

/** Counts native connection closes until restored. */
function countCloses(): { count(): number; restore(): void } {
	const original = DatabaseSync.prototype.close;
	let closes = 0;
	DatabaseSync.prototype.close = function (this: DatabaseSync): void {
		closes++;
		Reflect.apply(original, this, []);
	};
	return {
		count: () => closes,
		restore: (): void => {
			DatabaseSync.prototype.close = original;
		},
	};
}

/** A second ordinary writer: BEGIN IMMEDIATE without waiting reports whether the writer slot is free. */
function writerFree(filename: string): boolean {
	const database = new DatabaseSync(filename);
	connections.push(database);
	database.exec("PRAGMA busy_timeout=0");
	try {
		database.exec("BEGIN IMMEDIATE");
		database.exec("ROLLBACK");
		return true;
	} catch (error) {
		if (!/locked|busy/iu.test(String((error as Error).message))) throw error;
		return false;
	} finally {
		database.close();
	}
}

/**
 * Counts statement objects executed for the first time (the per-move harness's prepare rule). The counter
 * is installed before the first acquisition, so a statement prepared then and reused later is not new.
 * @returns The running count and its restore.
 */
function countPrepares(): { count(): number; restore(): void } {
	const target = StatementSync.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
	const seen = new WeakSet<object>();
	let prepares = 0;
	const originals = new Map<string, (...args: unknown[]) => unknown>();
	for (const method of ["run", "get", "all", "iterate"]) {
		const original = target[method];
		originals.set(method, original);
		target[method] = function (this: object, ...args: unknown[]): unknown {
			if (!seen.has(this)) {
				seen.add(this);
				prepares++;
			}
			return original.apply(this, args);
		};
	}
	return {
		count: () => prepares,
		restore: (): void => {
			for (const [method, original] of originals) target[method] = original;
		},
	};
}

describe("native read reservation: an owner reuses its idle private connection", () => {
	it("prepares nothing after its first acquisition (count-based)", async () => {
		const reservations = owner(await store());
		const prepares = countPrepares();
		try {
			const warm = await reservations.acquire();
			await warm.check();
			await warm.release();
			const afterFirst = prepares.count();
			for (let cycle = 0; cycle < 8; cycle++) {
				const held = await reservations.acquire();
				await held.check();
				await held.release();
			}
			expect(prepares.count() - afterFirst, "statements prepared by 8 acquisitions after the first").toBe(0);
		} finally {
			prepares.restore();
		}
	});

	it("each acquisition still holds the native writer exclusion, and each release frees it", async () => {
		const filename = await store();
		const reservations = owner(filename);
		for (let cycle = 0; cycle < 4; cycle++) {
			expect(writerFree(filename), `writer free before acquisition ${cycle}`).toBe(true);
			const held = await reservations.acquire();
			expect(writerFree(filename), `writer excluded while acquisition ${cycle} is held`).toBe(false);
			await held.release();
			expect(writerFree(filename), `writer free after release ${cycle}`).toBe(true);
		}
	});

	it("a path that names a new file is reserved on the new file, never on the idle connection's old one", async () => {
		const filename = await store();
		const reservations = owner(filename);
		await (await reservations.acquire()).release();
		// The path now names another file (the old one survives under another name).
		await rename(filename, `${filename}.old`);
		await rm(`${filename}-wal`, { force: true });
		await rm(`${filename}-shm`, { force: true });
		create(filename);
		const held = await reservations.acquire();
		expect(writerFree(filename), "the file the path names now is excluded").toBe(false);
		expect(writerFree(`${filename}.old`), "the file the idle connection opened is not what is held").toBe(true);
		await held.release();
		expect(writerFree(filename)).toBe(true);
	});

	it("an idle connection the path no longer names is closed by the next acquisition; its close failure is that acquisition's rejection", async () => {
		const filename = await store();
		const reservations = owner(filename);
		await (await reservations.acquire()).release();
		// A reopen or a replaced file: the path now names another file (the old one survives under another name).
		await rename(filename, `${filename}.old`);
		await rm(`${filename}-wal`, { force: true });
		await rm(`${filename}-shm`, { force: true });
		create(filename);
		const failure = new Error("controlled native close failure");
		const original = DatabaseSync.prototype.close;
		const failureState: { failed?: DatabaseSync } = {};
		DatabaseSync.prototype.close = function (this: DatabaseSync): void {
			DatabaseSync.prototype.close = original;
			failureState.failed = this;
			throw failure;
		};
		try {
			await expect(reservations.acquire()).rejects.toBe(failure);
		} finally {
			DatabaseSync.prototype.close = original;
			const { failed } = failureState;
			if (failed !== undefined && sqliteIsOpen(failed)) failed.close();
		}
		expect(failureState.failed, "the acquisition closed the idle connection").toBeDefined();
		expect(writerFree(`${filename}.old`), "the failed acquisition holds nothing on the old file").toBe(true);
		expect(writerFree(filename), "the failed acquisition holds nothing on the new file").toBe(true);
		// The idle connection is gone either way: the next acquisition opens the file the path names.
		const held = await reservations.acquire();
		expect(writerFree(filename), "the file the path names now is excluded").toBe(false);
		await held.release();
	});

	it("a lost store is refused exactly as by a fresh open", async () => {
		const filename = await store();
		const reservations = owner(filename);
		await (await reservations.acquire()).release();
		await unlink(filename);
		await rm(`${filename}-wal`, { force: true });
		await rm(`${filename}-shm`, { force: true });
		await expect(reservations.acquire()).rejects.toThrow();
	});

	it("an opted-in owner closes no connection per release, and closes its idle one when it closes (count-based)", async () => {
		const reservations = owner(await store());
		const closes = countCloses();
		try {
			for (let cycle = 0; cycle < 4; cycle++) await (await reservations.acquire()).release();
			expect(closes.count(), "native closes by 4 releases").toBe(0);
			await reservations.close();
			expect(closes.count(), "native closes by the owner's close").toBe(1);
		} finally {
			closes.restore();
		}
	});

	it("an owner that does not opt in closes its connection on every release; a close failure is that release's rejection", async () => {
		const reservations = owner(await store(), false);
		const closes = countCloses();
		try {
			for (let cycle = 0; cycle < 3; cycle++) await (await reservations.acquire()).release();
			expect(closes.count(), "native closes by 3 releases").toBe(3);
		} finally {
			closes.restore();
		}
		const held = await reservations.acquire();
		const failure = new Error("controlled native close failure");
		const original = DatabaseSync.prototype.close;
		const failureState: { failed?: DatabaseSync } = {};
		DatabaseSync.prototype.close = function (this: DatabaseSync): void {
			DatabaseSync.prototype.close = original;
			failureState.failed = this;
			throw failure;
		};
		try {
			await expect(held.release()).rejects.toBe(failure);
		} finally {
			DatabaseSync.prototype.close = original;
			const { failed } = failureState;
			if (failed !== undefined && sqliteIsOpen(failed)) failed.close();
		}
	});

	it("a closed owner refuses new acquisitions", async () => {
		const reservations = owner(await store());
		await (await reservations.acquire()).release();
		await reservations.close();
		await expect(reservations.acquire()).rejects.toThrow("STORE_CLOSED");
	});
});
