import type { DurableLiveJournalStore } from "@ts-drp/live-journal";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { anchorMaterial } from "../../../tests/fixtures/journal-anchor-read/material.js";
import { journalOwnAppendImageCounts } from "../src/internal/journal-own-append-image.js";
import { createNodeDurableLiveJournalStore } from "../src/live-journal.js";

// Track 2e SB5 (Owner #35, decision row 214):
// Write-behind batch append (`appendAcceptedLocalBatch` without mandatory `expectedNativeImage`) +
// own-append retirement image memo derivation (`deriveOwnAppendBatch`):
//   1. Commits N signed own rows atomically in 1 `synchronous=FULL` SQLite transaction without
//      requiring a pre-fetched source checkpoint (`expectedNativeImage`), producing the exact same
//      canonical retirement image digest and rows as sequential `appendAccepted`.
//   2. Derives and adopts the post-batch retirement image into the connection memo under exact
//      `(total_changes, data_version, schema_version)` revision brackets (incrementing
//      `journalOwnAppendImageCounts().derived`) so post-flush reads hit the memo with 0 extra scans.
//   3. Fails atomically on an invalid/conflicting row in the batch (0 rows committed, store healthy).

const stores: DurableLiveJournalStore[] = [];
const directories: string[] = [];

afterEach(async () => {
	await Promise.allSettled(stores.splice(0).map((store) => store.close()));
	for (const directory of directories.splice(0)) rmSync(directory, { force: true, recursive: true });
});

function openStore(label: string): DurableLiveJournalStore {
	const directory = mkdtempSync(join(tmpdir(), `sb5-journal-batch-${label}-`));
	directories.push(directory);
	const store = createNodeDurableLiveJournalStore({ primaryFilename: join(directory, "journal.sqlite") });
	stores.push(store);
	return store;
}

const digestFor = (ordinal: number): string => ordinal.toString(16).padStart(2, "0").repeat(32);

describe("SB5: Node SQLite live-journal write-behind batch append + revision-bracketed memo derivation", () => {
	it("commits N own rows atomically in 1 txn without expectedNativeImage, matches sequential image digest, and derives memo in O(N)", async () => {
		const material = anchorMaterial(0);
		const { scope } = material;
		const batched = openStore("batched");
		const singles = openStore("singles");

		expect((await batched.installGenesis(material.install)).ok).toBe(true);
		expect((await singles.installGenesis(material.install)).ok).toBe(true);

		// Seed 2 initial rows on both stores.
		for (let seq = 0; seq < 2; seq += 1) {
			const row = {
				author: "writer",
				authorSequence: seq,
				scope,
				sourceKind: "local-issued" as const,
				vertexDigest: digestFor(seq + 1),
			};
			expect((await batched.appendAccepted(row)).ok).toBe(true);
			expect((await singles.appendAccepted(row)).ok).toBe(true);
		}

		// Warm the retirement image memo on `batched`.
		const preImage = await required(batched.readRetirementImage).call(batched, { objectId: scope.objectId });
		expect(preImage.ok).toBe(true);

		const chunk = Array.from({ length: 6 }, (_, i) => ({
			author: "writer",
			authorSequence: 2 + i,
			vertexDigest: digestFor(10 + i),
		}));

		// Sequential reference on `singles`.
		for (const row of chunk) {
			const res = await singles.appendAccepted({ ...row, scope, sourceKind: "local-issued" });
			expect(res.ok).toBe(true);
		}
		const singlesImage = await required(singles.readRetirementImage).call(singles, { objectId: scope.objectId });
		expect(singlesImage.ok).toBe(true);

		// Write-behind batch flush on `batched` WITHOUT `expectedNativeImage`: MUST commit in 1 txn and derive memo!
		const derivedBefore = journalOwnAppendImageCounts().derived;
		const originalExec = DatabaseSync.prototype.exec;
		let writeTxns = 0;
		DatabaseSync.prototype.exec = function (sql: string): void {
			if (sql.startsWith("BEGIN IMMEDIATE")) writeTxns += 1;
			return originalExec.call(this, sql);
		};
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
			DatabaseSync.prototype.exec = originalExec;
		}

		expect(writeTxns).toBe(1);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.rows.map((r) => r.journalSequence)).toEqual([2, 3, 4, 5, 6, 7]);
		expect(journalOwnAppendImageCounts().derived).toBeGreaterThan(derivedBefore);

		const batchedImage = await required(batched.readRetirementImage).call(batched, { objectId: scope.objectId });
		expect(batchedImage.ok).toBe(true);
		if (!batchedImage.ok || !singlesImage.ok) return;
		expect(batchedImage.value.image.imageDigest).toBe(singlesImage.value.image.imageDigest);
		expect(result.nativeImage.imageDigest).toBe(singlesImage.value.image.imageDigest);
	});

	it("rolls back atomically when any row in a write-behind batch conflicts, leaving store healthy", async () => {
		const material = anchorMaterial(0);
		const { scope } = material;
		const store = openStore("atomic-rollback");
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

		const before = await required(store.readRetirementImage).call(store, { objectId: scope.objectId });
		expect(before.ok).toBe(true);

		// Batch contains valid seq 1, then conflicting seq 0 (already journaled with different digest), then seq 2.
		const bad = await (
			store.appendAcceptedLocalBatch as unknown as (input: {
				scope: typeof scope;
				rows: readonly { author: string; authorSequence: number; vertexDigest: string }[];
			}) => ReturnType<NonNullable<DurableLiveJournalStore["appendAcceptedLocalBatch"]>>
		)({
			rows: [
				{ author: "writer", authorSequence: 1, vertexDigest: digestFor(2) },
				{ author: "writer", authorSequence: 0, vertexDigest: digestFor(99) },
				{ author: "writer", authorSequence: 2, vertexDigest: digestFor(3) },
			],
			scope,
		});
		expect(bad).toEqual({ kind: "evidence-conflict", ok: false });

		const afterBad = await required(store.readRetirementImage).call(store, { objectId: scope.objectId });
		expect(afterBad.ok).toBe(true);
		if (!before.ok || !afterBad.ok) return;
		expect(afterBad.value.image.imageDigest).toBe(before.value.image.imageDigest);

		// Subsequent valid write-behind batch succeeds cleanly!
		const good = await (
			store.appendAcceptedLocalBatch as unknown as (input: {
				scope: typeof scope;
				rows: readonly { author: string; authorSequence: number; vertexDigest: string }[];
			}) => ReturnType<NonNullable<DurableLiveJournalStore["appendAcceptedLocalBatch"]>>
		)({
			rows: [
				{ author: "writer", authorSequence: 1, vertexDigest: digestFor(2) },
				{ author: "writer", authorSequence: 2, vertexDigest: digestFor(3) },
			],
			scope,
		});
		expect(good.ok).toBe(true);
		if (good.ok) expect(good.rows.map((r) => r.journalSequence)).toEqual([1, 2]);
	});
});

function required<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error("expected fixture value is missing");
	return value;
}
