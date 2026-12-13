import "fake-indexeddb/auto";
import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { DurableIssuanceStore, DurableIssueCommit, DurableIssueScope } from "@ts-drp/issuance-store";
import { afterEach, describe, expect, it } from "vitest";

import { prepareBrowserRoomDatabase } from "../src/internal/schema-idb.js";
import { createBrowserRoomDurableIssuanceStore } from "../src/issuance.js";

// Track 49 B4 (docs/realtime-latency/tracks/49-per-move-storage): the issuance reservation and its
// `entered` marker are one readwrite transaction, and the signing job's transaction is created
// before that write commits, so no foreign writer can interpose between the durable entered intent
// and this attempt's job. Model: packages/storage-browser/formal/issuance-entered-fold.qnt.
// fake-indexeddb is mechanism evidence only.

const scope: DurableIssueScope = Object.freeze({ objectId: "entered-fold-room", author: "writer" });
const stores: DurableIssuanceStore[] = [];
const restores: (() => void)[] = [];
afterEach(async () => {
	for (const restore of restores.splice(0).reverse()) restore();
	await Promise.all(stores.splice(0).map((store) => store.close()));
});

let databases = 0;
async function openStore(databaseName = `entered-fold-${String(++databases)}`): Promise<DurableIssuanceStore> {
	await prepareBrowserRoomDatabase({ databaseName });
	const store = await createBrowserRoomDurableIssuanceStore({ databaseName });
	stores.push(store);
	return store;
}

function commitFor(sequence: number): DurableIssueCommit {
	const canonicalPreimageBytes = encodeCanonical({
		author: scope.author,
		authorSequence: sequence,
		epoch: 0,
		kind: "drp-vertex",
		objectId: scope.objectId,
		protocolMajor: 3,
	});
	const envelope = {
		canonicalPreimageBytes,
		digest: hashDomain("ts-drp/vertex/v3", canonicalPreimageBytes),
		signature: new Uint8Array(64).fill(sequence + 1),
	};
	return {
		authorSequence: sequence,
		envelope,
		issuedRecord: { authorSequence: sequence, envelope, scope },
		outboxEntry: { authorSequence: sequence, envelope, scope },
	};
}

/**
 * One issue through the store's own native sign admission (the shipped Writer path).
 * @param store
 * @param onSign
 */
function issue(store: DurableIssuanceStore, onSign?: () => void): Promise<DurableIssueCommit> {
	return store.transactIssue(scope, async (sequence, admission) => {
		const commit = commitFor(sequence);
		if (admission === undefined) throw new Error("native sign admission is unavailable");
		await admission(commit.envelope.canonicalPreimageBytes, () => {
			onSign?.();
			return Promise.resolve(commit.envelope.signature);
		});
		return commit;
	});
}

type Event = Readonly<{ kind: "create" | "complete"; id: number; mode: IDBTransactionMode; enteredWrite: boolean }>;

/**
 * Records every IndexedDB transaction's creation and completion, in order, and which readwrite
 * transactions put a lineage whose pending intent is `entered`.
 * @returns The live event list (restored after the test).
 */
function recordTransactions(): Event[] {
	const events: Event[] = [];
	const proto = IDBDatabase.prototype;
	const original = proto.transaction;
	const putOriginal = IDBObjectStore.prototype.put;
	const entered = new WeakSet<IDBTransaction>();
	const ids = new WeakMap<IDBTransaction, number>();
	let next = 0;
	proto.transaction = function (this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>) {
		const transaction = Reflect.apply(original, this, args) as IDBTransaction;
		const id = next++;
		ids.set(transaction, id);
		const mode = args[1] ?? "readonly";
		events.push({ kind: "create", id, mode, enteredWrite: false });
		transaction.addEventListener("complete", () =>
			events.push({ kind: "complete", id, mode, enteredWrite: entered.has(transaction) })
		);
		return transaction;
	} as IDBDatabase["transaction"];
	IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
		const value = args[0] as { pendingUnsigned?: { phase?: unknown } } | undefined;
		if (value?.pendingUnsigned?.phase === "entered") entered.add(this.transaction);
		return Reflect.apply(putOriginal, this, args) as IDBRequest<IDBValidKey>;
	} as IDBObjectStore["put"];
	restores.push(() => {
		proto.transaction = original;
		IDBObjectStore.prototype.put = putOriginal;
	});
	return events;
}

describe("browser issuance: reservation and entered marker in one write (B4)", () => {
	it("an issue through the native sign admission commits in two readwrite transactions (count-based)", async () => {
		const store = await openStore();
		await issue(store); // warm: lineage, control and catalog exist
		const events = recordTransactions();
		const commit = await issue(store);
		expect(commit.authorSequence).toBe(1);
		const writes = events.filter((event) => event.kind === "create" && event.mode === "readwrite").length;
		expect(writes, "readwrite transactions per issue (reserve+entered, signed job)").toBe(2);
	});

	it("the signing job's transaction is created before the entered intent's write commits", async () => {
		const store = await openStore();
		await issue(store);
		const events = recordTransactions();
		let signedAt = -1;
		await issue(store, () => {
			signedAt = events.length;
		});
		const enteredCommit = events.findIndex((event) => event.kind === "complete" && event.enteredWrite);
		expect(enteredCommit, "a write commits the entered intent").toBeGreaterThanOrEqual(0);
		expect(signedAt, "crypto runs after the entered intent is durable").toBeGreaterThan(enteredCommit);
		const enteredId = events[enteredCommit]?.id ?? -1;
		// The job is the readwrite transaction that is still live when crypto runs: created after the
		// entered write, and it must be created before that write's completion event.
		const job = events.find(
			(event) =>
				event.kind === "create" &&
				event.mode === "readwrite" &&
				event.id > enteredId &&
				!events.slice(0, signedAt).some((done) => done.kind === "complete" && done.id === event.id)
		);
		expect(job, "a readwrite job transaction is live while signing").toBeDefined();
		const jobCreatedAt = job === undefined ? Number.POSITIVE_INFINITY : events.indexOf(job);
		expect(jobCreatedAt, "job created before the entered write committed").toBeLessThan(enteredCommit);
	});

	it("an issue from another connection while the first is signing never commits two payloads on one ordinal", async () => {
		const databaseName = `entered-fold-${String(++databases)}`;
		const first = await openStore(databaseName);
		await issue(first);
		const second = await openStore(databaseName);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		let signing!: () => void;
		const entered = new Promise<void>((resolve) => (signing = resolve));
		const a = first.transactIssue(scope, async (sequence, admission) => {
			const commit = commitFor(sequence);
			if (admission === undefined) throw new Error("native sign admission is unavailable");
			await admission(commit.envelope.canonicalPreimageBytes, async () => {
				signing();
				await gate;
				return commit.envelope.signature;
			});
			return commit;
		});
		void a.catch(() => undefined);
		await entered;
		const b = issue(second);
		void b.catch(() => undefined);
		release();
		const [ra, rb] = await Promise.allSettled([a, b]);
		const committed = [ra, rb].flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
		expect(committed.length, "at least one attempt commits").toBeGreaterThanOrEqual(1);
		const ordinals = committed.map((value) => value.authorSequence);
		expect(new Set(ordinals).size, "no ordinal committed twice").toBe(ordinals.length);
		for (const value of committed)
			expect(value.envelope.digest, "each ordinal carries its own intent").toEqual(
				commitFor(value.authorSequence).envelope.digest
			);
		const after = await issue(first);
		expect(after.authorSequence, "the lineage is not stalled").toBe(Math.max(...ordinals) + 1);
	});
});
