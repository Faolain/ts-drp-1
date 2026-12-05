import {
	AHE_BOUNDED_READ_LIMITS,
	type AheBoundedRecoveryRoleRead,
	type AheDurableStore,
	digestBlob,
	type ExpectedHead,
	type GenerationId,
	type NativeReadReservation,
	parseGenerationId,
	parseStorageObjectId,
	type StorageObjectId,
} from "@ts-drp/storage";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";

import { createSqliteAheDurableStore } from "../src/index.js";

// Delta program Q5 (formal/held-exclusion-currency.qnt, store reads; coordinator 2026-12-04: per-hold proofs for the
// store memos, same G12 basis as Q2). While the AHE store's native read reservation is held (BEGIN IMMEDIATE on its
// private connection) no connection can commit to the AHE file, so the store connection's revision read once inside
// the hold is its revision for the rest of the hold. Before Q5 every AHE read of a creator quote inside the hold read
// it again: the admission image's memo begin and end, the role read's revision and memo begin and end, and each
// currency check (7 revision statements for one image read, one role read and two checks). The bar: one per hold.
// A new hold proves again; a hold whose native transaction is lost proves nothing; reads outside a hold are unchanged;
// TS_DRP_DEBUG_QUOTE_STATE=1 reads the revision every time.
//
// Counted: executions of the connection revision statement (the one statement that reads pragma_data_version).

type Method = "all" | "get" | "iterate" | "run";
const METHODS: readonly Method[] = ["all", "get", "iterate", "run"];

function revisionCounter(): { count(): number; stop(): void } {
	const prototype = StatementSync.prototype as unknown as Record<Method, (...args: unknown[]) => unknown>;
	const originals = new Map<Method, (...args: unknown[]) => unknown>(METHODS.map((name) => [name, prototype[name]]));
	let executed = 0;
	for (const [name, original] of originals) {
		prototype[name] = function (this: StatementSync, ...args: unknown[]): unknown {
			if (this.sourceSQL.includes("pragma_data_version")) executed++;
			return Reflect.apply(original, this, args);
		};
	}
	return {
		count: (): number => executed,
		stop(): void {
			for (const [name, original] of originals) prototype[name] = original;
		},
	};
}

interface HeldReads {
	acquireBoundedRecoveryRoleRead(
		input: Readonly<{ objectId: StorageObjectId; limits: typeof AHE_BOUNDED_READ_LIMITS }>
	): Promise<Readonly<{ ok: true; value: AheBoundedRecoveryRoleRead }> | Readonly<{ ok: false; reason: string }>>;
	readRetirementAdmissionImage(
		objectId: StorageObjectId
	): Promise<Readonly<{ ok: true; value: unknown }> | Readonly<{ ok: false; reason: string }>>;
	acquireNativeReadReservation(input: Readonly<{ objectId: string }>): Promise<NativeReadReservation>;
}
type Store = AheDurableStore & HeldReads;

const directories: string[] = [];
const stores: Store[] = [];
afterEach(async () => {
	for (const store of stores.splice(0)) await store.close();
	for (const selected of directories.splice(0)) rmSync(selected, { force: true, recursive: true });
});

function must<T>(result: Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; reason?: unknown }>): T {
	if (!result.ok) throw new TypeError(`AHE fixture failed: ${String(result.reason)}`);
	return result.value;
}

const OBJECT = must(parseStorageObjectId(`held-proof:${"b".repeat(32)}`));
const generation = (letter: string): GenerationId => must(parseGenerationId(letter.repeat(64)));

function open(filename: string): Store {
	const store = createSqliteAheDurableStore({ filename }) as Store;
	stores.push(store);
	return store;
}

function file(): string {
	const selected = mkdtempSync(join(tmpdir(), "ts-drp-ahe-held-proof-"));
	directories.push(selected);
	return join(selected, "store.sqlite");
}

async function adopt(store: AheDurableStore, generationId: GenerationId, head: ExpectedHead): Promise<ExpectedHead> {
	const payload = new TextEncoder().encode(`payload:${generationId}`);
	const digest = must(digestBlob(payload));
	must(
		await store.beginGeneration({
			baseExpectedHead: head,
			closure: [{ byteLength: payload.byteLength, digest }],
			generationId,
			objectId: OBJECT,
		})
	);
	must(await store.putCachedBlob({ bytes: payload, digest, generationId, objectId: OBJECT }));
	must(await store.promoteReference({ digest, generationId, objectId: OBJECT }));
	must(await store.completeGeneration({ generationId, objectId: OBJECT }));
	return must(await store.swapHead({ expectedHead: head, generationId, objectId: OBJECT })).head;
}

const roleRead = async (store: Store): Promise<AheBoundedRecoveryRoleRead> =>
	must(await store.acquireBoundedRecoveryRoleRead({ objectId: OBJECT, limits: AHE_BOUNDED_READ_LIMITS }));

/**
 * One creator quote's AHE reads inside the hold: the admission image, the role read and its two currency checks, the
 * admission image again.
 * @param store - The AHE store.
 * @returns The role read's head, as text.
 */
async function quoteReads(store: Store): Promise<string> {
	must(await store.readRetirementAdmissionImage(OBJECT));
	const reader = await roleRead(store);
	try {
		expect(must(await reader.checkCurrency())).toEqual({ kind: "current" });
		expect(must(await reader.checkCurrency())).toEqual({ kind: "current" });
		must(await store.readRetirementAdmissionImage(OBJECT));
		return JSON.stringify(reader.head);
	} finally {
		await reader.release();
	}
}

async function withDebug<T>(run: () => Promise<T>): Promise<T> {
	const prior = process.env.TS_DRP_DEBUG_QUOTE_STATE;
	process.env.TS_DRP_DEBUG_QUOTE_STATE = "1";
	try {
		return await run();
	} finally {
		if (prior === undefined) delete process.env.TS_DRP_DEBUG_QUOTE_STATE;
		else process.env.TS_DRP_DEBUG_QUOTE_STATE = prior;
	}
}

const debugRun = process.env.TS_DRP_DEBUG_QUOTE_STATE === "1";
const countBased = debugRun ? it.skip : it;

countBased("a quote's AHE reads inside one hold read the store revision once (count-based)", async () => {
	const store = open(file());
	await adopt(store, generation("a"), { kind: "none", objectId: OBJECT });
	await quoteReads(store); // warm the memos outside any hold
	const perHold: number[] = [];
	for (let index = 0; index < 3; index++) {
		const hold = await store.acquireNativeReadReservation({ objectId: OBJECT });
		const revisions = revisionCounter();
		try {
			await quoteReads(store);
			await quoteReads(store);
		} finally {
			revisions.stop();
			await hold.release();
		}
		perHold.push(revisions.count());
	}
	console.info("AHE_HELD_REVISION_STATEMENTS", JSON.stringify(perHold));
	expect(perHold).toEqual([1, 1, 1]);
});

it("each hold proves again: a foreign adoption between holds is seen by the next hold", async () => {
	const filename = file();
	const store = open(filename);
	const head = await adopt(store, generation("a"), { kind: "none", objectId: OBJECT });
	const first = await store.acquireNativeReadReservation({ objectId: OBJECT });
	const before = await quoteReads(store);
	const reader = await roleRead(store);
	expect(must(await reader.checkCurrency())).toEqual({ kind: "current" });
	await first.release();
	const producer = createSqliteAheDurableStore({ filename }) as Store;
	try {
		await adopt(producer, generation("b"), head);
	} finally {
		await producer.close();
	}
	const second = await store.acquireNativeReadReservation({ objectId: OBJECT });
	try {
		expect(await reader.checkCurrency()).toEqual({ ok: false, reason: "READ_STALE_ROLE_VIEW" });
		const after = await quoteReads(store);
		expect(after).not.toBe(before);
		expect(JSON.parse(after)).toMatchObject({ generationId: generation("b") });
	} finally {
		await reader.release();
		await second.release();
	}
});

it("no other connection can commit to the AHE file while the hold is open (the exclusion the proof rests on)", async () => {
	const filename = file();
	const store = open(filename);
	await adopt(store, generation("a"), { kind: "none", objectId: OBJECT });
	const hold = await store.acquireNativeReadReservation({ objectId: OBJECT });
	const raw = new DatabaseSync(filename);
	try {
		raw.exec("PRAGMA busy_timeout=1");
		expect(() => raw.exec("BEGIN IMMEDIATE")).toThrow(/locked|busy/iu);
		const stray = new TextEncoder().encode("stray blob");
		const insert = raw.prepare("INSERT INTO blobs(digest,bytes) VALUES (?,?)");
		expect(() => insert.run(must(digestBlob(stray)), stray)).toThrow(/locked|busy/iu);
	} finally {
		raw.close();
		await hold.release();
	}
});

it("a hold whose native transaction is lost proves nothing: the next check reads the revision and sees a foreign commit", async () => {
	const filename = file();
	const store = open(filename);
	await adopt(store, generation("a"), { kind: "none", objectId: OBJECT });
	const immediates: DatabaseSync[] = [];
	const originalExec = DatabaseSync.prototype.exec;
	DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string): void {
		if (/^\s*BEGIN\s+IMMEDIATE\b/iu.test(sql)) immediates.push(this);
		Reflect.apply(originalExec, this, [sql]);
	};
	let hold: NativeReadReservation | undefined;
	const raw = new DatabaseSync(filename);
	try {
		hold = await store.acquireNativeReadReservation({ objectId: OBJECT });
		const leaseConnection = immediates.at(-1);
		if (leaseConnection === undefined) throw new Error("reservation connection not captured");
		const reader = await roleRead(store);
		expect(must(await reader.checkCurrency())).toEqual({ kind: "current" });
		originalExec.call(leaseConnection, "ROLLBACK");
		// The writer lock is gone: a foreign connection commits (an unreferenced blob: the role image is unchanged).
		const stray = new TextEncoder().encode("stray blob");
		raw.prepare("INSERT INTO blobs(digest,bytes) VALUES (?,?)").run(must(digestBlob(stray)), stray);
		const revisions = revisionCounter();
		try {
			// Without a proven open hold the check reads the revision, finds it moved and takes the whole read.
			expect(must(await reader.checkCurrency())).toEqual({ kind: "current" });
		} finally {
			revisions.stop();
		}
		expect(revisions.count()).toBeGreaterThan(0);
		await reader.release();
	} finally {
		DatabaseSync.prototype.exec = originalExec;
		raw.close();
		await hold?.release().catch(() => undefined);
	}
});

it("reads outside a hold read the revision every time (unchanged)", async () => {
	const store = open(file());
	await adopt(store, generation("a"), { kind: "none", objectId: OBJECT });
	await quoteReads(store);
	const revisions = revisionCounter();
	try {
		await quoteReads(store);
	} finally {
		revisions.stop();
	}
	// image begin+end twice, role read revision + memo begin+end, two checks.
	expect(revisions.count()).toBeGreaterThanOrEqual(7);
});

it("with TS_DRP_DEBUG_QUOTE_STATE=1 every read inside the hold reads the revision", async () => {
	const store = open(file());
	await adopt(store, generation("a"), { kind: "none", objectId: OBJECT });
	await quoteReads(store);
	const unheld = revisionCounter();
	try {
		await quoteReads(store);
	} finally {
		unheld.stop();
	}
	const hold = await store.acquireNativeReadReservation({ objectId: OBJECT });
	const held = revisionCounter();
	try {
		await withDebug(async () => {
			await quoteReads(store);
		});
	} finally {
		held.stop();
		await hold.release();
	}
	// Inside the hold the held admission image answers the second image read (as before Q5); every other read reads.
	expect(held.count()).toBeGreaterThanOrEqual(unheld.count() - 2);
	expect(held.count()).toBeGreaterThan(1);
});
