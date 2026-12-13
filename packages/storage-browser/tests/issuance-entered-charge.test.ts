import "fake-indexeddb/auto";
import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { DurableIssuanceStore, DurableIssueCommit, DurableIssueScope } from "@ts-drp/issuance-store";
import type * as Maintenance from "@ts-drp/issuance-store/maintenance";
import { afterEach, describe, expect, it, vi } from "vitest";

import { prepareBrowserRoomDatabase } from "../src/internal/schema-idb.js";
import { createBrowserRoomDurableIssuanceStore } from "../src/issuance.js";

// Track 49 B4, G21 (docs/realtime-latency/tracks/49-per-move-storage): a write that makes an unsigned
// intent durable is charged for the bytes it writes. Once the reservation and the entered marker are
// one write, the pending image it must charge is the ENTERED one; charging the reserved form charges
// bytes that are never written (the phase string differs), so the bound would gate a state that does
// not exist. fake-indexeddb is mechanism evidence only.

type Event =
	| Readonly<{ kind: "charge"; pending: string }>
	| Readonly<{ kind: "create" | "complete"; id: number }>
	| Readonly<{ kind: "put"; id: number; pending: string }>;

const recorder = vi.hoisted(() => ({ events: undefined as unknown[] | undefined }));

vi.mock("@ts-drp/issuance-store/maintenance", async (importOriginal) => {
	const actual = await importOriginal<typeof Maintenance>();
	const record = (rows: Maintenance.IssuanceRetirementRows): void => {
		if (recorder.events === undefined) return;
		for (const lineage of rows.lineages)
			if (lineage.pendingUnsigned !== undefined)
				recorder.events.push({
					kind: "charge",
					pending: Buffer.from(encodeCanonical(lineage.pendingUnsigned)).toString("hex"),
				});
	};
	return {
		...actual,
		issuanceRetirementImage: (
			rows: Maintenance.IssuanceRetirementRows,
			objectId: string
		): ReturnType<typeof actual.issuanceRetirementImage> => {
			record(rows);
			return actual.issuanceRetirementImage(rows, objectId);
		},
		issuanceRetirementImageBound: (rows: Maintenance.IssuanceRetirementRows, objectId: string): number => {
			record(rows);
			return actual.issuanceRetirementImageBound(rows, objectId);
		},
	};
});

const scope: DurableIssueScope = Object.freeze({ objectId: "entered-charge-room", author: "writer" });
const stores: DurableIssuanceStore[] = [];
const restores: (() => void)[] = [];
afterEach(async () => {
	recorder.events = undefined;
	for (const restore of restores.splice(0).reverse()) restore();
	await Promise.all(stores.splice(0).map((store) => store.close()));
});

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

function issue(store: DurableIssuanceStore): Promise<DurableIssueCommit> {
	return store.transactIssue(scope, async (sequence, admission) => {
		const commit = commitFor(sequence);
		if (admission === undefined) throw new Error("native sign admission is unavailable");
		await admission(commit.envelope.canonicalPreimageBytes, () => Promise.resolve(commit.envelope.signature));
		return commit;
	});
}

/**
 * Records charges (pending images bound-checked or imaged), transaction lifetimes, and every
 * lineage put that carries a pending intent, in order.
 * @returns The live event list.
 */
function recordWrites(): Event[] {
	const events: Event[] = [];
	recorder.events = events;
	const proto = IDBDatabase.prototype;
	const original = proto.transaction;
	const putOriginal = IDBObjectStore.prototype.put;
	const ids = new WeakMap<IDBTransaction, number>();
	let next = 0;
	proto.transaction = function (this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>) {
		const transaction = Reflect.apply(original, this, args) as IDBTransaction;
		const id = next++;
		ids.set(transaction, id);
		events.push({ kind: "create", id });
		transaction.addEventListener("complete", () => events.push({ kind: "complete", id }));
		return transaction;
	} as IDBDatabase["transaction"];
	IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
		const value = args[0] as { pendingUnsigned?: unknown } | undefined;
		const id = ids.get(this.transaction);
		if (value?.pendingUnsigned !== undefined && id !== undefined)
			events.push({ kind: "put", id, pending: Buffer.from(encodeCanonical(value.pendingUnsigned)).toString("hex") });
		return Reflect.apply(putOriginal, this, args) as IDBRequest<IDBValidKey>;
	} as IDBObjectStore["put"];
	restores.push(() => {
		proto.transaction = original;
		IDBObjectStore.prototype.put = putOriginal;
	});
	return events;
}

describe("browser issuance: the durable pending intent is charged for the bytes written (B4, G21)", () => {
	it("every write of a pending intent is charged with that exact intent's image before it commits", async () => {
		await prepareBrowserRoomDatabase({ databaseName: "entered-charge-1" });
		const store = await createBrowserRoomDurableIssuanceStore({ databaseName: "entered-charge-1" });
		stores.push(store);
		await issue(store); // warm: lineage, control and catalog exist
		const events = recordWrites();
		expect((await issue(store)).authorSequence).toBe(1);
		const puts = events.flatMap((event, index) => (event.kind === "put" ? [{ event, index }] : []));
		expect(puts.length, "a pending intent is written").toBeGreaterThan(0);
		for (const { event: put, index } of puts) {
			const created = events.findIndex((event) => event.kind === "create" && event.id === put.id);
			const completed = events.findIndex((event) => event.kind === "complete" && event.id === put.id);
			const charged = events
				.slice(created, completed < 0 ? index : completed)
				.some((event) => event.kind === "charge" && event.pending === put.pending);
			expect(charged, `write ${String(put.id)} is charged for the pending bytes it writes`).toBe(true);
		}
	});
});
