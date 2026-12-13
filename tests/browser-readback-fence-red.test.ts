import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";

import { appendCurrent, CASES, FENCED, gap, seed } from "./fixtures/journal-readback-fence/cases.js";
import { createBrowserDurableLiveJournalStore } from "../packages/storage-browser/src/live-journal.js";

// The IndexedDB journal runs each mutation's writer transaction and its post-write readback as two native
// transactions with an `await` between them. A fence commit and a drain of the same scope can land in that gap
// (room retention runs beside appends in the same page). The readback then found the drained shape (a kept
// header whose next sequence is above zero, and no rows), which full-prefix validation calls mixed, so the store
// poisoned itself. The writer's in-transaction check refuses a fenced scope as `retirement-fenced`; the readback
// now reads the fence in its own transaction and gives the same answer. Deterministic: the writer transaction's
// terminal event is held until the fence and drain have committed, which is exactly the native gap. Fake
// IndexedDB is mechanism evidence, not native browser evidence (G28).

type Store = Awaited<ReturnType<typeof createBrowserDurableLiveJournalStore>>;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// Holds the terminal events of the next readwrite transaction until `inject` has run to completion. The native
// transaction itself commits or aborts on its own; only the adapter's continuation after it waits.
let armed: (() => Promise<void>) | undefined;
const nativeTransaction = IDBDatabase.prototype.transaction;
IDBDatabase.prototype.transaction = function (
	this: IDBDatabase,
	...args: Parameters<IDBDatabase["transaction"]>
): IDBTransaction {
	const transaction = nativeTransaction.apply(this, args);
	if (armed === undefined || args[1] !== "readwrite") return transaction;
	const inject = armed;
	armed = undefined;
	let held: Promise<void> | undefined;
	const listen = transaction.addEventListener.bind(transaction);
	transaction.addEventListener = ((
		type: string,
		listener: EventListenerOrEventListenerObject,
		options?: AddEventListenerOptions
	) => {
		if (type !== "complete" && type !== "abort") return listen(type, listener, options);
		listen(
			type,
			(event: Event) => {
				held ??= inject();
				void held.then(() =>
					typeof listener === "function" ? listener.call(transaction, event) : listener.handleEvent(event)
				);
			},
			options
		);
	}) as IDBTransaction["addEventListener"];
	return transaction;
};

let databases = 0;
async function seeded(): Promise<Store> {
	const store = await createBrowserDurableLiveJournalStore({
		primaryDatabaseName: `readback-fence-${process.pid}-${++databases}`,
	});
	cleanups.push(() => store.close());
	await seed(store);
	return store;
}

describe("IndexedDB journal: a fence and drain between a mutation's writer and its readback", () => {
	it.each(CASES)(
		"%s reports retirement-fenced, as its in-transaction check does, and the store stays usable",
		async (_label, kind, make) => {
			const store = await seeded();
			const mutate = await make(store);
			let injected = false;
			armed = async (): Promise<void> => {
				await gap(store, kind);
				injected = true;
			};
			const outcome = await mutate();
			armed = undefined;
			expect(injected).toBe(true);
			expect({ ok: outcome.ok, kind: outcome.kind }).toEqual(FENCED);
			// The same mutation, issued afresh against the current journal (a batch re-reads its expected image),
			// now meets the fence inside its writer transaction: the same answer.
			const retried = await (await make(store))();
			expect({ ok: retried.ok, kind: retried.kind }).toEqual(FENCED);
			// Not poisoned: the open scope still takes entries.
			expect((await appendCurrent(store, 30)).ok).toBe(true);
		}
	);

	// Control: without the gap the same mutations never poison, so the poison above is the gap's.
	it.each(CASES)("%s without the gap does not poison the store", async (_label, _kind, make) => {
		const store = await seeded();
		const outcome = await (await make(store))();
		expect(outcome.kind).not.toBe("store-poisoned");
		expect((await appendCurrent(store, 30)).ok).toBe(true);
	});
});
