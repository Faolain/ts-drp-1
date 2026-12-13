import "fake-indexeddb/auto";
import type { DurableLiveJournalStore } from "@ts-drp/live-journal";
import { afterEach, describe, expect, it } from "vitest";

import { requireMethods } from "./fixtures/requirements.js";
import { anchorMaterial } from "../../../tests/fixtures/journal-anchor-read/material.js";
import { prepareBrowserRoomDatabase } from "../src/internal/schema-idb.js";
import { createBrowserRoomLiveJournalStore } from "../src/live-journal.js";

// Track 2e SB5 (Owner #35, decision row 214) — Browser IndexedDB parity:
// Write-behind `appendAcceptedLocalBatch` without `expectedNativeImage` commits N signed own rows
// in 1 strict-durability readwrite IDB txn, matching sequential `appendAccepted` image digest,
// and rolls back atomically on any conflicting row.

let counter = 0;
const stores: DurableLiveJournalStore[] = [];

afterEach(async () => {
	await Promise.allSettled(stores.splice(0).map((s) => s.close()));
});

async function openRoomJournal(label: string): Promise<DurableLiveJournalStore> {
	const databaseName = `sb5-browser-journal-${label}-${++counter}`;
	await prepareBrowserRoomDatabase({ databaseName });
	const store = await createBrowserRoomLiveJournalStore({ databaseName });
	stores.push(store);
	return store;
}

const digestFor = (ordinal: number): string => ordinal.toString(16).padStart(2, "0").repeat(32);

describe("SB5: Browser IDB live-journal write-behind batch append", () => {
	it("commits N own rows in 1 readwrite IDB txn without expectedNativeImage and matches sequential digest", async () => {
		const material = anchorMaterial(0);
		const { scope } = material;
		const batched = await openRoomJournal("batched");
		const singles = await openRoomJournal("singles");

		expect((await batched.installGenesis(material.install)).ok).toBe(true);
		expect((await singles.installGenesis(material.install)).ok).toBe(true);

		const chunk = Array.from({ length: 5 }, (_, i) => ({
			author: "writer",
			authorSequence: i,
			vertexDigest: digestFor(i + 1),
		}));

		for (const row of chunk) {
			expect((await singles.appendAccepted({ ...row, scope, sourceKind: "local-issued" })).ok).toBe(true);
		}
		requireMethods(singles, "readRetirementImage");
		const singlesImage = await singles.readRetirementImage({ objectId: scope.objectId });
		expect(singlesImage.ok).toBe(true);

		const proto = IDBDatabase.prototype;
		const original = proto.transaction;
		let readwriteTxns = 0;
		proto.transaction = function (this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>) {
			if ((args[1] ?? "readonly") === "readwrite") readwriteTxns += 1;
			return Reflect.apply(original, this, args) as IDBTransaction;
		} as IDBDatabase["transaction"];

		let result: Awaited<ReturnType<NonNullable<DurableLiveJournalStore["appendAcceptedLocalBatch"]>>>;
		try {
			result = await (
				batched.appendAcceptedLocalBatch as unknown as (input: {
					scope: typeof scope;
					rows: typeof chunk;
				}) => ReturnType<NonNullable<DurableLiveJournalStore["appendAcceptedLocalBatch"]>>
			)({
				rows: chunk,
				scope,
			});
		} finally {
			proto.transaction = original;
		}

		expect(readwriteTxns).toBe(1);
		expect(result.ok).toBe(true);
		if (!result.ok || !singlesImage.ok) return;
		expect(result.rows.map((r) => r.journalSequence)).toEqual([0, 1, 2, 3, 4]);
		expect(result.nativeImage.imageDigest).toBe(singlesImage.value.image.imageDigest);
	});

	it("rolls back atomically on conflicting row in write-behind batch without poisoning store", async () => {
		const material = anchorMaterial(0);
		const { scope } = material;
		const store = await openRoomJournal("atomic");
		expect((await store.installGenesis(material.install)).ok).toBe(true);
		expect(
			(
				await store.appendAccepted({
					author: "writer",
					authorSequence: 0,
					scope,
					sourceKind: "local-issued",
					vertexDigest: digestFor(1),
				})
			).ok
		).toBe(true);

		requireMethods(store, "readRetirementImage");
		const before = await store.readRetirementImage({ objectId: scope.objectId });
		const bad = await (
			store.appendAcceptedLocalBatch as unknown as (input: {
				scope: typeof scope;
				rows: readonly { author: string; authorSequence: number; vertexDigest: string }[];
			}) => ReturnType<NonNullable<DurableLiveJournalStore["appendAcceptedLocalBatch"]>>
		)({
			rows: [
				{ author: "writer", authorSequence: 1, vertexDigest: digestFor(2) },
				{ author: "writer", authorSequence: 0, vertexDigest: digestFor(99) },
			],
			scope,
		});
		expect(bad).toEqual({ kind: "evidence-conflict", ok: false });

		const after = await store.readRetirementImage({ objectId: scope.objectId });
		expect(before.ok && after.ok).toBe(true);
		if (before.ok && after.ok) expect(after.value.image.imageDigest).toBe(before.value.image.imageDigest);
	});
});
