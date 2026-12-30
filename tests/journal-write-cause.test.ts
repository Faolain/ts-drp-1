import "fake-indexeddb/auto";
import type { DurableLiveJournalStore } from "@ts-drp/live-journal";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";

import { anchorMaterial } from "./fixtures/journal-anchor-read/material.js";
import { requiredValue } from "./fixtures/required-value.js";
import { createBrowserDurableLiveJournalStore } from "../packages/storage-browser/src/live-journal.js";
import { createNodeDurableLiveJournalStore } from "../packages/storage-node/src/live-journal.js";

afterEach(() => {
	vi.restoreAllMocks();
});

const operations = ["install", "append", "batch"] as const;

async function checkWrite(
	store: DurableLiveJournalStore,
	operation: (typeof operations)[number],
	refuse: () => Error
): Promise<void> {
	const { install, scope } = anchorMaterial();
	const row = { author: "writer", authorSequence: 0, vertexDigest: "a".repeat(64) };
	if (operation !== "install") expect((await store.installGenesis(install)).ok).toBe(true);
	const write = (): Promise<{ readonly ok: boolean }> => {
		if (operation === "install") return store.installGenesis(install);
		if (operation === "append") return store.appendAccepted({ ...row, scope, sourceKind: "local-issued" });
		return requiredValue(store.appendAcceptedLocalBatch).call(store, { rows: [row], scope });
	};

	const cause = refuse();
	const failure = await write();
	expect(failure).toEqual({ kind: "substrate-failure", ok: false });
	expect(Object.isFrozen(failure)).toBe(true);
	expect(Object.getOwnPropertyDescriptor(failure, "cause")?.value).toBe(cause);
	expect({ ...failure }).toEqual({ kind: "substrate-failure", ok: false });
	expect((await write()).ok).toBe(true);
}

it.each(operations)("SQLite keeps the full-disk error on a refused %s", async (operation) => {
	const directory = mkdtempSync(join(tmpdir(), "journal-write-"));
	const store = createNodeDurableLiveJournalStore({ primaryFilename: join(directory, "room.sqlite") });
	try {
		await checkWrite(store, operation, () => {
			const full = Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });
			vi.spyOn(DatabaseSync.prototype, "exec").mockImplementationOnce(() => {
				throw full;
			});
			return full;
		});
	} finally {
		await store.close();
		rmSync(directory, { force: true, recursive: true });
	}
});

it.each(operations)("IndexedDB keeps the quota error on a refused %s", async (operation) => {
	const store = await createBrowserDurableLiveJournalStore({ primaryDatabaseName: `journal-write-${operation}` });
	try {
		await checkWrite(store, operation, () => {
			const full = new DOMException("quota exhausted", "QuotaExceededError");
			vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementationOnce(() => {
				throw full;
			});
			return full;
		});
	} finally {
		await store.close();
	}
});

it("IndexedDB joins the abort and keeps the quota error from the failed write request", async () => {
	const store = await createBrowserDurableLiveJournalStore({ primaryDatabaseName: "journal-request-quota" });
	const { install } = anchorMaterial();
	const quota = new DOMException("quota exhausted", "QuotaExceededError");
	const add = IDBObjectStore.prototype.add;
	let aborted = false;
	try {
		// Duplicate the key to trigger a real request error and rollback in fake-indexeddb.
		// Substitute the quota error on that request before it bubbles to the transaction.
		vi.spyOn(IDBObjectStore.prototype, "add").mockImplementationOnce(function (this: IDBObjectStore, value) {
			add.call(this, value);
			const request = add.call(this, value);
			request.addEventListener("error", () => {
				Object.defineProperty(request, "error", { value: quota });
			});
			this.transaction.addEventListener("abort", () => {
				aborted = true;
			});
			return request;
		});
		const refusal = await store.installGenesis(install);
		expect(aborted).toBe(true);
		expect(refusal).toEqual({ kind: "substrate-failure", ok: false });
		expect(Object.getOwnPropertyDescriptor(refusal, "cause")?.value).toBe(quota);
		expect(await store.installGenesis(install)).toMatchObject({ idempotent: false, ok: true });
	} finally {
		await store.close();
	}
});

it("IndexedDB reports a transaction's quota failure over the cancelled request's AbortError", async () => {
	const store = await createBrowserDurableLiveJournalStore({ primaryDatabaseName: "journal-transaction-quota" });
	const { install } = anchorMaterial();
	const quota = new DOMException("quota exhausted", "QuotaExceededError");
	const add = IDBObjectStore.prototype.add;
	let cancellation: string | undefined;
	try {
		vi.spyOn(IDBObjectStore.prototype, "add").mockImplementationOnce(function (this: IDBObjectStore, value) {
			const pending = add.call(this, value);
			pending.addEventListener("error", () => {
				cancellation = pending.error?.name;
			});
			// Let fake-indexeddb cancel the pending write, then supply the reason for the transaction abort.
			this.transaction.abort();
			Object.defineProperty(this.transaction, "error", { value: quota });
			return pending;
		});
		const refusal = await store.installGenesis(install);
		expect(cancellation).toBe("AbortError");
		expect(refusal).toEqual({ kind: "substrate-failure", ok: false });
		expect(Object.getOwnPropertyDescriptor(refusal, "cause")?.value).toBe(quota);
		expect(await store.installGenesis(install)).toMatchObject({ idempotent: false, ok: true });
	} finally {
		await store.close();
	}
});
