import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";

import { createNodeDurableLiveJournalStore } from "../packages/storage-node/src/live-journal.js";
import { appendCurrent, CASES, FENCED, seed } from "./fixtures/journal-readback-fence/cases.js";

// The SQLite journal commits a mutation's writer transaction and then reads it back in a second transaction.
// In-process nothing runs between the two (the adapter is synchronous), but another connection to the same
// journal file can commit there: SQLite releases its locks at COMMIT, and the readback's data_version bracket
// spans only the readback itself. A fence commit and a drain of the scope from that other connection left the
// readback the drained shape (kept header, next sequence above zero, no rows), which full-prefix validation calls
// mixed, so the store poisoned itself. The readback now reads the fence in its own transaction and answers
// retirement-fenced, as the writer's in-transaction check does. Deterministic: the writer's COMMIT/ROLLBACK
// return is held (Atomics.wait) while a worker thread's own store runs the gap to completion.

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// After the next writer (BEGIN IMMEDIATE) ends, run `inject` before the adapter continues.
let armed: (() => void) | undefined;
let writer = false;
const nativeExec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string): void {
	if (armed !== undefined && sql === "BEGIN IMMEDIATE") writer = true;
	const result = nativeExec.call(this, sql);
	if (armed !== undefined && writer && (sql === "COMMIT" || sql === "ROLLBACK")) {
		const inject = armed;
		armed = undefined;
		writer = false;
		inject();
	}
	return result;
};

describe("SQLite journal: another connection's fence and drain between a mutation's writer and its readback", () => {
	it.each(CASES)(
		"%s reports retirement-fenced, as its in-transaction check does, and the store stays usable",
		async (_label, kind, make) => {
			const directory = mkdtempSync(join(tmpdir(), "readback-fence-"));
			cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
			const primaryFilename = join(directory, "journal.sqlite");
			const store = createNodeDurableLiveJournalStore({ primaryFilename });
			cleanups.push(() => store.close());
			await seed(store);
			const mutate = await make(store);
			const flags = new Int32Array(new SharedArrayBuffer(8));
			const messages: string[] = [];
			const worker = new Worker(new URL("./fixtures/journal-readback-fence/node-gap-worker.mjs", import.meta.url), {
				workerData: { primaryFilename, flags: flags.buffer, kind },
			});
			cleanups.push(async () => {
				await worker.terminate();
			});
			await new Promise<void>((resolve, reject) => {
				worker.on("message", (message: string) => {
					if (message === "ready") resolve();
					else messages.push(message);
				});
				worker.once("error", reject);
			});
			armed = (): void => {
				Atomics.store(flags, 0, 1);
				Atomics.notify(flags, 0);
				Atomics.wait(flags, 1, 0, 30_000);
			};
			const outcome = await mutate();
			armed = undefined;
			writer = false;
			expect({ gap: Atomics.load(flags, 1), messages }).toEqual({ gap: 1, messages: [] });
			expect({ ok: outcome.ok, kind: outcome.kind }).toEqual(FENCED);
			// The same mutation, issued afresh against the current journal (a batch re-reads its expected image),
			// now meets the fence inside its writer transaction: the same answer.
			const retried = await (await make(store))();
			expect({ ok: retried.ok, kind: retried.kind }).toEqual(FENCED);
			expect((await appendCurrent(store, 30)).ok).toBe(true);
		}
	);
});
