import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { fixture, receiptFor } from "../../../tests/fixtures/snapshot-recovery-owner/contract.js";
import { createNodeSnapshotQuarantineStore } from "../src/snapshot-transfer.js";

/**
 * Track 49 slice 1. Creator admission reads the snapshot store three ways per move: the retirement
 * admission image (3), the recovery role inventory (3) and the recovery status (2). Each is a pure read of
 * the snapshot file in its own read transaction: 8 of the creator's 52 read transactions per Writer move
 * at cand/int7-c3 49a20afe (snapshot-transfer.ts runTransaction via :754).
 *
 * Counts, not time: a read whose connection revision (total_changes, data_version, schema_version)
 * equals the revision at which a read transaction produced the remembered result is answered from a
 * private copy of it, with no transaction. Any other revision runs the original transaction.
 */

type Store = ReturnType<typeof createNodeSnapshotQuarantineStore> & {
	readRetirementAdmissionImage(input: Readonly<{ objectId: string }>): Promise<unknown>;
	captureRecoveryRoleInventory(input: unknown, options?: unknown): Promise<Readonly<Record<string, unknown>>>;
	recoveryStatus(options?: unknown): Promise<unknown>;
};

const directories: string[] = [];
const stores: Store[] = [];
afterEach(async () => {
	for (const store of stores.splice(0)) await store.close();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function open(primaryFilename: string, initialization: "create" | "reopen" = "create"): Store {
	const store = createNodeSnapshotQuarantineStore({ primaryFilename, initialization }) as Store;
	stores.push(store);
	return store;
}

function file(): string {
	const directory = mkdtempSync(join(tmpdir(), "ts-drp-snapshot-read-revision-"));
	directories.push(directory);
	return join(directory, "primary.sqlite");
}

async function retain(store: Store, objectId: string): Promise<void> {
	const selected = fixture(objectId);
	const scope = await store.openScope(selected.declaration);
	await scope.complete(await receiptFor(scope as never, selected));
	await (scope as unknown as { retainForRecovery(): Promise<unknown> }).retainForRecovery();
}

/** The three reads, with the role inventory's per-call custody token left out of the comparison. */
async function reads(store: Store, objectId: string): Promise<unknown> {
	const { custody: _custody, ...inventory } = await store.captureRecoveryRoleInventory({ objectId });
	return {
		image: await store.readRetirementAdmissionImage({ objectId }),
		inventory,
		status: await store.recoveryStatus(),
	};
}

/** Counts explicit READ transactions (plain BEGIN) on any connection until restored. */
function countReadTransactions(): { count(): number; restore(): void } {
	const original = DatabaseSync.prototype.exec;
	let begins = 0;
	DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string): void {
		if (/^\s*BEGIN(?:\s+DEFERRED)?\s*;?\s*$/iu.test(sql)) begins++;
		Reflect.apply(original, this, [sql]);
	};
	return { count: () => begins, restore: () => { DatabaseSync.prototype.exec = original; } };
}

describe("snapshot store reads proven by an unchanged revision open no transaction", () => {
	it("4 rounds of the three admission reads of an unchanged store open no read transaction (count-based)", async () => {
		const store = open(file());
		await retain(store, "slice-one");
		const first = await reads(store, "slice-one");
		const counter = countReadTransactions();
		try {
			for (let round = 0; round < 4; round++) expect(await reads(store, "slice-one")).toEqual(first);
			expect(counter.count(), "read transactions opened by 4 rounds of 3 reads, unchanged store").toBe(0);
		} finally {
			counter.restore();
		}
	});

	it("a commit by another connection is seen: the next reads equal a freshly opened store's", async () => {
		const filename = file();
		const store = open(filename);
		await retain(store, "slice-one");
		const before = await reads(store, "slice-one");
		const other = open(filename, "reopen");
		await retain(other, "slice-two");
		await retain(other, "slice-one-b");
		const after = await reads(store, "slice-one");
		const oracle = await reads(open(filename, "reopen"), "slice-one");
		expect(after).toEqual(oracle);
		const otherObject = await reads(store, "slice-two");
		expect(otherObject).toEqual(await reads(open(filename, "reopen"), "slice-two"));
		expect(otherObject).not.toEqual(before);
	});

	it("the store's own commit is seen: the next reads equal a freshly opened store's", async () => {
		const filename = file();
		const store = open(filename);
		const empty = await reads(store, "slice-one");
		await retain(store, "slice-one");
		const after = await reads(store, "slice-one");
		expect(after).not.toEqual(empty);
		expect(after).toEqual(await reads(open(filename, "reopen"), "slice-one"));
	});

	it("every answer is a private copy: altering one never changes the next", async () => {
		const store = open(file());
		await retain(store, "slice-one");
		const first = (await store.readRetirementAdmissionImage({ objectId: "slice-one" })) as Record<string, unknown>;
		const snapshot = structuredClone(first);
		try { Reflect.set(first, "image", "caller-mutated"); } catch { /* frozen is fine */ }
		expect(await store.readRetirementAdmissionImage({ objectId: "slice-one" })).toEqual(snapshot);
	});
});
