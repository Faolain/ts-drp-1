import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";

import { d109bIssue } from "../../../tests/fixtures/phase-6b/issuance-retention-contract.js";
import { createSqliteAheDurableStore } from "../src/index.js";
import { createNodeDurableIssuanceStore } from "../src/issuance.js";
import { createNodeDurableLiveJournalStore } from "../src/live-journal.js";
import { createNodeRoomHeadAuthority } from "../src/room-head.js";

/**
 * The steady move path and every retained replay turn take a native read reservation (a no-change
 * BEGIN IMMEDIATE on a private connection) from the journal, the issuance store and the room head,
 * plus the AHE store. In the 1 move/s three-peer scorecard (cand/int7-c6 + 5a78b3d1 harness) the
 * retained replay alone took ~25 turns/s at idle, four reservations each: ~100 BEGIN IMMEDIATE +
 * ROLLBACK/s, each opening a DatabaseSync, preparing its custody and check statements and closing it
 * again. That connection churn was 10.5% of main-thread busy time (prepare 5.3%, close 2.8%, open 2.4%).
 *
 * These owners have no disposable session on the shipped path, so they opt into the existing idle
 * reuse rule (packages/storage-node/formal/native-read-reservation-reuse.qnt): the exclusion is taken
 * fresh by every acquisition, custody is enforced again on every acquisition, and the idle connection is
 * reused only while the path still names the file it opened. Counts, not time: after the first
 * acquisition, an owner prepares no statement and closes no connection per acquisition.
 *
 * The AHE store joined them by owner decision (2026-12-03, decision row 121 amended): its reservation used
 * to close its private connection at every release so that a native close failure was that release's
 * rejection. Now the idle connection closes at the store's close, and a close failure is that close's
 * rejection: it still surfaces, at the owner's close instead of at a release.
 */

const directories: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function directory(): Promise<string> {
	const created = await mkdtemp(join(tmpdir(), "native-read-reservation-steady-owners-"));
	directories.push(created);
	return created;
}

type Reserving = Readonly<{ acquire(): Promise<{ check(): Promise<void>; release(): Promise<void> }> }>;

/** Native closes and first executions of a statement object (the per-move harness's prepare rule). */
function countNative(): { closes(): number; prepares(): number; restore(): void } {
	const close = DatabaseSync.prototype.close;
	let closes = 0,
		prepares = 0;
	DatabaseSync.prototype.close = function (this: DatabaseSync): void {
		closes++;
		Reflect.apply(close, this, []);
	};
	const target = StatementSync.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
	const seen = new WeakSet<object>();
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
		closes: () => closes,
		prepares: () => prepares,
		restore: (): void => {
			DatabaseSync.prototype.close = close;
			for (const [method, original] of originals) target[method] = original;
		},
	};
}

/**
 * Counts installed before the first acquisition, so a statement prepared then and reused later is not new.
 * @param owner - The owner's acquisition.
 * @returns Native closes and prepares by 4 acquisitions after the first.
 */
async function steadyCounts(owner: Reserving): Promise<{ closes: number; prepares: number }> {
	const counts = countNative();
	try {
		const warm = await owner.acquire();
		await warm.check();
		await warm.release();
		const closes = counts.closes(),
			prepares = counts.prepares();
		for (let cycle = 0; cycle < 4; cycle++) {
			const held = await owner.acquire();
			await held.check();
			await held.release();
		}
		return { closes: counts.closes() - closes, prepares: counts.prepares() - prepares };
	} finally {
		counts.restore();
	}
}

it("the journal's native read reservation reuses its idle private connection (count-based)", async () => {
	const primaryFilename = join(await directory(), "primary.sqlite");
	const store = createNodeDurableLiveJournalStore({ primaryFilename });
	closers.push(() => store.close());
	const objectId = "steady-owner-journal";
	const counts = await steadyCounts({ acquire: () => store.acquireNativeReadReservation({ objectId }) });
	expect(counts, "4 journal acquisitions after the first").toEqual({ closes: 0, prepares: 0 });
});

it("the issuance store's native read reservation reuses its idle private connection (count-based)", async () => {
	const primaryFilename = join(await directory(), "primary.sqlite");
	const store = createNodeDurableIssuanceStore({ primaryFilename });
	closers.push(() => store.close());
	const scope = { objectId: "steady-owner-issuance", author: "writer" };
	await d109bIssue(store, scope, 0);
	const reserving = store as unknown as {
		acquireNativeReadReservation(input: { objectId: string }): ReturnType<Reserving["acquire"]>;
	};
	const counts = await steadyCounts({
		acquire: () => reserving.acquireNativeReadReservation({ objectId: scope.objectId }),
	});
	expect(counts, "4 issuance acquisitions after the first").toEqual({ closes: 0, prepares: 0 });
});

it("the room head's native read reservation reuses its idle private connection (count-based)", async () => {
	const filename = join(await directory(), "head.sqlite");
	const owner = createNodeRoomHeadAuthority({ filename, initialization: { kind: "create" } });
	closers.push(() => owner.close());
	const scope = { objectId: "steady-owner-head", pinnedGenesisAnchorDigest: "0".repeat(64) };
	await owner.create({
		scope,
		stable: { objectId: scope.objectId, epoch: 0, currentAnchorDigest: scope.pinnedGenesisAnchorDigest },
	});
	const counts = await steadyCounts({ acquire: () => owner.acquireNativeReadReservation({ scope }) });
	expect(counts, "4 room head acquisitions after the first").toEqual({ closes: 0, prepares: 0 });
});

it("each owner's close closes its idle connection: no native connection outlives the owner", async () => {
	const base = await directory();
	const journal = createNodeDurableLiveJournalStore({ primaryFilename: join(base, "journal.sqlite") });
	await (await journal.acquireNativeReadReservation({ objectId: "steady-owner-close" })).release();
	const head = createNodeRoomHeadAuthority({ filename: join(base, "head.sqlite"), initialization: { kind: "create" } });
	const scope = { objectId: "steady-owner-close", pinnedGenesisAnchorDigest: "0".repeat(64) };
	await head.create({
		scope,
		stable: { objectId: scope.objectId, epoch: 0, currentAnchorDigest: scope.pinnedGenesisAnchorDigest },
	});
	await (await head.acquireNativeReadReservation({ scope })).release();
	const counts = countNative();
	try {
		await journal.close();
		await head.close();
	} finally {
		counts.restore();
	}
	// Each owner closes its main connection and its reservation's idle connection.
	expect(counts.closes(), "native closes by two owner closes").toBe(4);
});

const aheObjectId = `steady-owner-ahe:${"a".repeat(32)}`;

it("the AHE store's native read reservation reuses its idle private connection (count-based)", async () => {
	const store = createSqliteAheDurableStore({ filename: join(await directory(), "ahe.sqlite") });
	closers.push(() => store.close());
	const counts = await steadyCounts({ acquire: () => store.acquireNativeReadReservation({ objectId: aheObjectId }) });
	expect(counts, "4 AHE acquisitions after the first").toEqual({ closes: 0, prepares: 0 });
});

/**
 * The private connection behind the AHE store's next reservation: the connection that takes its BEGIN IMMEDIATE.
 * @param acquire - The acquisition to observe.
 * @returns The held reservation and its connection.
 */
async function reservationConnection<T>(acquire: () => Promise<T>): Promise<{ held: T; connection: DatabaseSync }> {
	const exec = DatabaseSync.prototype.exec;
	const seen: DatabaseSync[] = [];
	DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string): void {
		if (sql === "BEGIN IMMEDIATE") seen.push(this);
		Reflect.apply(exec, this, [sql]);
	};
	try {
		const held = await acquire();
		expect(seen, "one BEGIN IMMEDIATE per acquisition").toHaveLength(1);
		return { held, connection: seen[0] };
	} finally {
		DatabaseSync.prototype.exec = exec;
	}
}

it("the AHE store's close closes its idle connection, and a native close failure there is the close's rejection", async () => {
	const store = createSqliteAheDurableStore({ filename: join(await directory(), "ahe.sqlite") });
	const { held, connection } = await reservationConnection(() =>
		store.acquireNativeReadReservation({ objectId: aheObjectId })
	);
	await held.check();
	await held.release(); // Kept idle: the release closes nothing, so it cannot fail on a close.
	await expect(held.check()).rejects.toThrow("RELEASED");
	const failure = new Error("controlled idle reservation close failure");
	const close = DatabaseSync.prototype.close;
	let closes = 0;
	DatabaseSync.prototype.close = function (this: DatabaseSync): void {
		closes++;
		if (this === connection) throw failure;
		Reflect.apply(close, this, []);
	};
	try {
		await expect(store.close(), "the owner's close surfaces the idle close failure").rejects.toBe(failure);
		await expect(store.close(), "the close terminal is stable").rejects.toBe(failure);
	} finally {
		DatabaseSync.prototype.close = close;
		connection.close(); // The controlled failure left the native handle open.
	}
	expect(closes, "the store's close closed its main connection and its reservation's idle connection").toBe(2);
});

it("a reservation held across the AHE store's close is revoked and closes its connection at its release", async () => {
	const store = createSqliteAheDurableStore({ filename: join(await directory(), "ahe.sqlite") });
	const warm = await store.acquireNativeReadReservation({ objectId: aheObjectId });
	await warm.release();
	const held = await store.acquireNativeReadReservation({ objectId: aheObjectId });
	const counts = countNative();
	try {
		await store.close();
		await expect(held.check()).rejects.toThrow("RELEASED");
		await held.release();
	} finally {
		counts.restore();
	}
	expect(counts.closes(), "main connection + the held reservation's connection").toBe(2);
});
