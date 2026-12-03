import {
	AHE_BOUNDED_READ_LIMITS,
	type AheBoundedRecoveryRoleRead,
	type AheDurableStore,
	digestBlob,
	type ExpectedHead,
	type GenerationId,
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

// Delta program OQ2b (formal/ahe-role-revision-currency.qnt; coordinator decision B, 2026-12-03: R2 extended to
// the AHE role read and currency check). Every creator quote acquires the AHE bounded recovery-role read and checks
// its currency twice. Before OQ2b each was a whole native read (the census plus every candidate blob), growing with
// the retained generations, although the AHE file changes only on adoption or retirement. The bar: a move on an
// unchanged file executes no row statement (only the connection's revision read), flat across epochs; a foreign
// write, a tampered borrowed carrier and a reopen are each still caught.
//
// Counted: native statement executions (StatementSync all/get/iterate/run) other than the revision read itself.

type Method = "all" | "get" | "iterate" | "run";
const METHODS: readonly Method[] = ["all", "get", "iterate", "run"];

function counter(): { count(): number; stop(): void } {
	const prototype = StatementSync.prototype as unknown as Record<Method, (...args: unknown[]) => unknown>;
	const originals = new Map<Method, (...args: unknown[]) => unknown>(METHODS.map((name) => [name, prototype[name]]));
	let executed = 0;
	for (const [name, original] of originals) {
		prototype[name] = function (this: StatementSync, ...args: unknown[]): unknown {
			if (!this.sourceSQL.includes("pragma_data_version")) executed++;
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

interface RoleStore {
	acquireBoundedRecoveryRoleRead(
		input: Readonly<{ objectId: StorageObjectId; limits: typeof AHE_BOUNDED_READ_LIMITS }>
	): Promise<Readonly<{ ok: true; value: AheBoundedRecoveryRoleRead }> | Readonly<{ ok: false; reason: string }>>;
}
type Store = AheDurableStore & RoleStore;

const directories: string[] = [];
const stores: Store[] = [];
afterEach(async () => {
	for (const store of stores.splice(0)) await store.close();
	for (const selected of directories.splice(0)) rmSync(selected, { force: true, recursive: true });
});

function must<T>(result: Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; reason?: unknown }>): T {
	if (!result.ok) throw new TypeError(`role read fixture failed: ${String(result.reason)}`);
	return result.value;
}

const OBJECT = must(parseStorageObjectId(`role-memo:${"a".repeat(32)}`));
const generation = (letter: string): GenerationId => must(parseGenerationId(letter.repeat(64)));

function open(filename: string): Store {
	const store = createSqliteAheDurableStore({ filename }) as Store;
	stores.push(store);
	return store;
}

function file(): string {
	const selected = mkdtempSync(join(tmpdir(), "ts-drp-ahe-role-memo-"));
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

const acquire = async (store: Store): Promise<AheBoundedRecoveryRoleRead> =>
	must(await store.acquireBoundedRecoveryRoleRead({ objectId: OBJECT, limits: AHE_BOUNDED_READ_LIMITS }));
const view = (reader: AheBoundedRecoveryRoleRead): string =>
	JSON.stringify({
		head: reader.head,
		generations: reader.generations,
		blobs: reader.blobs.map(({ ref, bytes }) => ({ ref, bytes: Array.from(bytes) })),
	});

/** One creator quote's AHE role work: acquire, two currency checks, release. */
async function move(store: Store): Promise<string> {
	const reader = await acquire(store);
	try {
		expect(must(await reader.checkCurrency())).toEqual({ kind: "current" });
		expect(must(await reader.checkCurrency())).toEqual({ kind: "current" });
		return view(reader);
	} finally {
		await reader.release();
	}
}

it("a move's role read and currency checks execute no row statement on an unchanged AHE file, flat across epochs", async () => {
	const store = open(file());
	let head: ExpectedHead = { kind: "none", objectId: OBJECT };
	const perEpoch: { epoch: number; firstMove: number; perMove: number }[] = [];
	for (const [epoch, letter] of ["a", "b", "c", "d"].entries()) {
		head = await adopt(store, generation(letter), head);
		const census = counter();
		let first: string, firstMove: number;
		const moves: number[] = [];
		try {
			first = await move(store);
			firstMove = census.count();
			for (let index = 0; index < 4; index++) {
				const before = census.count();
				expect(await move(store)).toBe(first);
				moves.push(census.count() - before);
			}
		} finally {
			census.stop();
		}
		perEpoch.push({ epoch, firstMove, perMove: Math.max(...moves) });
	}
	console.info("AHE_ROLE_READ_STATEMENTS", JSON.stringify(perEpoch));
	for (const { firstMove } of perEpoch) expect(firstMove).toBeGreaterThan(0);
	expect(perEpoch.map(({ perMove }) => perMove)).toEqual([0, 0, 0, 0]);
});

it("a foreign write, a tampered borrowed carrier and a reopen are each still caught", async () => {
	const filename = file();
	const store = open(filename);
	await adopt(store, generation("a"), { kind: "none", objectId: OBJECT });
	await move(store);
	// A foreign write that leaves the role image unchanged (an unreferenced blob): the check takes the whole read,
	// answers current, and the next check is proven again by the revision.
	const raw = new DatabaseSync(filename);
	try {
		const reader = await acquire(store);
		const stray = new TextEncoder().encode("stray blob");
		raw.prepare("INSERT INTO blobs(digest,bytes) VALUES (?,?)").run(must(digestBlob(stray)), stray);
		const census = counter();
		try {
			expect(must(await reader.checkCurrency())).toEqual({ kind: "current" });
			const whole = census.count();
			expect(whole).toBeGreaterThan(0);
			expect(must(await reader.checkCurrency())).toEqual({ kind: "current" });
			expect(census.count()).toBe(whole);
		} finally {
			census.stop();
		}
		await reader.release();
		// A foreign write that changes the role image (the head's blob replaced): stale.
		const changed = await acquire(store);
		const [lent] = changed.blobs;
		if (lent === undefined) throw new Error("ROLE_READ_WITHOUT_BLOB");
		raw.exec("PRAGMA foreign_keys=OFF");
		raw.prepare("UPDATE blobs SET bytes=? WHERE digest=?").run(Uint8Array.of(9), lent.ref.digest);
		expect(await changed.checkCurrency()).toEqual({ ok: false, reason: "READ_STALE_ROLE_VIEW" });
		await changed.release();
		raw
			.prepare("UPDATE blobs SET bytes=? WHERE digest=?")
			.run(new TextEncoder().encode(`payload:${generation("a")}`), lent.ref.digest);
	} finally {
		raw.close();
	}
	// A borrowed carrier overwritten by the caller at an unchanged revision: stale.
	const tampered = await acquire(store);
	expect(must(await tampered.checkCurrency())).toEqual({ kind: "current" });
	tampered.blobs[0]?.bytes.fill(0);
	expect(await tampered.checkCurrency()).toEqual({ ok: false, reason: "READ_STALE_ROLE_VIEW" });
	await tampered.release();
	// A reopen: a new connection reads the whole image.
	const expected = await move(store);
	await store.close();
	stores.splice(stores.indexOf(store), 1);
	const reopened = open(filename);
	const census = counter();
	try {
		expect(await move(reopened)).toBe(expected);
		expect(census.count()).toBeGreaterThan(0);
	} finally {
		census.stop();
	}
});
