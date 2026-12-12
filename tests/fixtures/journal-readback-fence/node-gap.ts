import type { MessagePort } from "node:worker_threads";

import { gap, type GapKind } from "./cases.js";
import { createNodeDurableLiveJournalStore } from "../../../packages/storage-node/src/live-journal.js";

/** Shared flags: [0] go, [1] done (1 ok, 2 failed). */
export async function serve(
	input: Readonly<{ primaryFilename: string; flags: SharedArrayBuffer; kind: GapKind }>,
	port: MessagePort | null
): Promise<void> {
	const flags = new Int32Array(input.flags);
	const store = createNodeDurableLiveJournalStore({ primaryFilename: input.primaryFilename, initialization: "reopen" });
	port?.postMessage("ready");
	// Block this thread until the signal: a pending Atomics.waitAsync does not keep a worker's event loop alive.
	Atomics.wait(flags, 0, 0);
	try {
		await gap(store, input.kind);
		Atomics.store(flags, 1, 1);
	} catch (error) {
		port?.postMessage(String(error));
		Atomics.store(flags, 1, 2);
	} finally {
		Atomics.notify(flags, 1);
		await store.close();
	}
}
