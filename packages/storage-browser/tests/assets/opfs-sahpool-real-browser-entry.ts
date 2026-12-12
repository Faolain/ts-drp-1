import { detectOpfsSahpoolSupport } from "../../src/opfs-sqlite/index.js";

let nextId = 1;

class WorkerClient {
	readonly #worker: Worker;
	readonly #pending = new Map<number, { resolve(value: unknown): void; reject(err: Error): void }>();

	constructor() {
		this.#worker = new Worker("/worker.js", { type: "module" });
		this.#worker.addEventListener(
			"message",
			(
				event: MessageEvent<{ id: number; ok: boolean; result?: unknown; error?: { message: string; code?: string } }>
			) => {
				const entry = this.#pending.get(event.data.id);
				if (entry === undefined) return;
				this.#pending.delete(event.data.id);
				if (event.data.ok) {
					entry.resolve(event.data.result);
				} else {
					const err = new Error(event.data.error?.message ?? "Worker error");
					if (event.data.error?.code) Reflect.set(err, "code", event.data.error.code);
					entry.reject(err);
				}
			}
		);
		this.#worker.addEventListener("error", (event) => {
			for (const entry of this.#pending.values()) {
				entry.reject(new Error(event.message || "Worker script error"));
			}
			this.#pending.clear();
		});
	}

	call(payload: Record<string, unknown>): Promise<unknown> {
		const id = nextId++;
		return new Promise((resolve, reject) => {
			this.#pending.set(id, { resolve, reject });
			this.#worker.postMessage({ id, ...payload });
		});
	}

	terminate(): void {
		this.#worker.terminate();
	}
}

async function runSuite(runId: string): Promise<Record<string, unknown>> {
	const mainThread = {
		crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
		supported: detectOpfsSahpoolSupport(),
	};

	const room1 = `opfs-e2e-room-1-${runId}`;
	const room2 = `opfs-e2e-room-2-${runId}`;
	const objectId = `creator-e2e:${"a".repeat(32)}`;
	const author = "author-e2e-1";

	// 1. Worker A detects support, prepares 24-table DB, writes durable record, closes & terminates.
	const workerA = new WorkerClient();
	const workerDetect = await workerA.call({ op: "detect" });
	const writeResult = await workerA.call({
		op: "prepare-and-write",
		databaseName: room1,
		objectId,
		author,
	});
	workerA.terminate();

	// 2. Fresh Worker B reopens room1 AFTER Worker A terminated -> verifies durable persistence!
	const workerB = new WorkerClient();
	const persistResult = await workerB.call({
		op: "reopen-and-verify",
		databaseName: room1,
		objectId,
		author,
	});

	// 3. Worker B holds room1 open; Worker C attempts to open SAME room1 -> G12 OPFS_LOCK_CONTENTION!
	const holdB = await workerB.call({ op: "hold-open", databaseName: room1 });
	const workerC = new WorkerClient();
	const contentionResult = await workerC.call({ op: "try-open-contended", databaseName: room1 });
	workerC.terminate();

	// 4. While Worker B STILL holds room1 open, Worker D opens DISTINCT room2 -> succeeds cleanly!
	const workerD = new WorkerClient();
	const distinctRoomResult = await workerD.call({
		op: "prepare-and-write",
		databaseName: room2,
		objectId,
		author,
	});
	workerD.terminate();

	// 5. Release Worker B -> fresh Worker E reopens room1 cleanly!
	await workerB.call({ op: "release-held" });
	workerB.terminate();

	const workerE = new WorkerClient();
	const reopenAfterRelease = await workerE.call({
		op: "reopen-and-verify",
		databaseName: room1,
		objectId,
		author,
	});
	workerE.terminate();

	return {
		mainThread,
		workerDetect,
		writeResult,
		persistResult,
		holdB,
		contentionResult,
		distinctRoomResult,
		reopenAfterRelease,
	};
}

Reflect.set(globalThis, "opfsE2eRunSuite", runSuite);
Reflect.set(globalThis, "opfsE2eReady", true);
