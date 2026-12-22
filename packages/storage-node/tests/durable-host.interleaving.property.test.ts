import fc from "fast-check";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, test, vi } from "vitest";

import { anchorMaterial } from "../../../tests/fixtures/journal-anchor-read/material.js";
import {
	asHostTask,
	assertDistinctInterleavings,
	drainInterleaving,
	driveInterleaving,
	interleavingOrder,
	interleavingParameters,
	type InterleavingScheduler,
	scheduledChannel,
} from "../../test-utils/src/property-harness.js";
import { durableHostStatistics, openDurableJournalStore } from "../src/internal/durable-host/host.js";
import type { HostMessage, WorkerMessage } from "../src/internal/durable-host/protocol.js";
import type { createNodeDurableLiveJournalStore } from "../src/live-journal.js";

// The durable host under interleavings: the shipping JS-thread side (durable-host/host.ts), the shipping worker side
// (durable-host/worker.ts), its real journal store and SQLite files. Only node:worker_threads is replaced: both sides
// run in this thread, joined by a port whose messages arrive when the scheduler says, FIFO in each direction and each
// in a host task of its own, as a worker's port delivers them.
//
// Properties, from the models: durable-off-thread.qnt (singleHolder, exclusionHolds, noRoomBusy, ackedDurable,
// journalUnique) and durable-hold-mirror.qnt / durable-hold-snapshot.qnt (every read answered on the JS thread is what
// the frozen file holds; a check after release is refused).

type Journal = ReturnType<typeof createNodeDurableLiveJournalStore>;
type Store = Journal &
	Required<Pick<Journal, "readRetirementImage">> &
	Readonly<{
		readReplay(input: Readonly<{ scope: unknown; firstLimit: number }>): Promise<{
			readiness: Readonly<{ ok: boolean; ready?: boolean; rowCount?: number }>;
		}>;
	}>;

/** The replaced node:worker_threads: one worker, its port, and the scheduler that delivers messages (none: at once). */
const threads = vi.hoisted(() => ({
	workerData: undefined as unknown,
	toWorker: undefined as ((message: unknown) => void) | undefined,
	toHost: undefined as ((message: unknown) => void) | undefined,
	postToWorker: undefined as ((message: unknown) => void) | undefined,
	postToHost: undefined as ((message: unknown) => void) | undefined,
}));
vi.mock("node:worker_threads", async (original) => {
	const later = (receiver: "toWorker" | "toHost", message: unknown): void => {
		const copy = structuredClone(message);
		setImmediate(() => threads[receiver]?.(copy));
	};
	class InProcessWorker {
		private readonly early: unknown[] = [];
		constructor(_url: URL, options: Readonly<{ workerData: unknown }>) {
			threads.workerData = options.workerData;
			void import("../src/internal/durable-host/worker.js").then(() => {
				for (const message of this.early.splice(0)) later("toWorker", message);
			});
		}
		on(event: string, listener: (message: unknown) => void): this {
			if (event === "message") threads.toHost = listener;
			return this;
		}
		postMessage(message: unknown): void {
			if (threads.toWorker === undefined) this.early.push(message);
			else (threads.postToWorker ?? ((value): void => later("toWorker", value)))(message);
		}
		ref(): void {}
		unref(): void {}
	}
	return {
		...(await original<object>()),
		Worker: InProcessWorker,
		isMainThread: false,
		get workerData(): unknown {
			return threads.workerData;
		},
		parentPort: {
			on: (_event: string, listener: (message: unknown) => void): void => {
				threads.toWorker = listener;
			},
			postMessage: (message: unknown): void =>
				(threads.postToHost ?? ((value): void => later("toHost", value)))(message),
		},
	};
});

/**
 * Routes both directions of the port through a scheduler. "drop" messages follow garbage collection, so they arrive
 * with the next message instead of adding an order the seed does not decide.
 * @param scheduler - The run's scheduler.
 */
function schedulePort(scheduler: InterleavingScheduler): void {
	threads.postToWorker = scheduledChannel<unknown>(
		scheduler,
		(message) => `>${(message as HostMessage).t}`,
		(message) => threads.toWorker?.(message),
		(message) => (message as HostMessage).t === "drop"
	);
	threads.postToHost = scheduledChannel<unknown>(
		scheduler,
		(message) => `<${(message as WorkerMessage).t}`,
		(message) => threads.toHost?.(message)
	);
}
function unschedulePort(): void {
	threads.postToWorker = undefined;
	threads.postToHost = undefined;
}

let directory: string | undefined;
afterAll(async () => {
	if (directory !== undefined) await rm(directory, { recursive: true, force: true });
});

const material = anchorMaterial(0);
const selector = { objectId: material.scope.objectId };
type Flow = "hold" | "hold, no await on release" | "append" | "read";

function committedRows(filename: string): number {
	const raw = new DatabaseSync(filename, { readOnly: true });
	try {
		return Number((raw.prepare("SELECT count(*) AS n FROM accepted_entries").get() as { n: number }).n);
	} finally {
		raw.close();
	}
}

async function run(
	store: Store,
	file: string,
	scheduler: InterleavingScheduler,
	flows: readonly Flow[]
): Promise<string[]> {
	const problems: string[] = [];
	const step = (label: string): Promise<void> => scheduler.schedule(Promise.resolve(), label);
	let holders = 0,
		posted = 0,
		acknowledged = 0;
	const sequences: number[] = [];

	const rows = async (): Promise<number> => {
		const { readiness } = await store.readReplay({ scope: material.scope, firstLimit: 128 });
		if (!readiness.ok || readiness.ready !== true || readiness.rowCount === undefined)
			throw new Error(`replay refused: ${JSON.stringify(readiness)}`);
		return readiness.rowCount;
	};
	const image = async (): Promise<Readonly<{ imageDigest: string; rowCount: number }>> => {
		const answer = await store.readRetirementImage(selector);
		if (!answer.ok) throw new Error(`image refused: ${JSON.stringify(answer)}`);
		return answer.value.image;
	};
	const hold = async (name: string, awaitRelease: boolean): Promise<void> => {
		await step(`${name} starts`);
		const lease = await store.acquireNativeReadReservation(selector);
		if (++holders !== 1) problems.push(`singleHolder: ${name} acquired while ${holders - 1} held`);
		const frozen = committedRows(file);
		const first = await image();
		if (first.rowCount !== frozen) problems.push(`snapshot: ${name} read an image of ${first.rowCount} rows`);
		for (let read = 0; read < 2; read++) {
			await step(`${name} reads`);
			await lease.check();
			const answered = await rows();
			if (answered !== frozen) problems.push(`snapshot: ${name} read ${answered} rows, the hold froze ${frozen}`);
			if ((await image()).imageDigest !== first.imageDigest)
				problems.push(`snapshot: ${name} read another image inside its hold`);
			if (committedRows(file) !== frozen) problems.push(`exclusionHolds: a write committed inside ${name}`);
		}
		holders--;
		const releasing = lease.release();
		const late = lease.check().then(
			() => "answered",
			(error: unknown) => (error as Error).message
		);
		if (awaitRelease) await releasing;
		if ((await late) !== "NATIVE_READ_RESERVATION_RELEASED") problems.push(`${name}: a released check ${await late}`);
		await releasing;
	};
	const append = async (name: string): Promise<void> => {
		await step(`${name} starts`);
		const authorSequence = posted++;
		const result = await store.appendAccepted({
			scope: material.scope,
			sourceKind: "local-issued",
			author: "creator",
			authorSequence,
			vertexDigest: authorSequence.toString(16).padStart(64, "0"),
		});
		if (!result.ok) throw new Error(`append refused: ${JSON.stringify(result)}`);
		acknowledged++;
		sequences.push(result.journalSequence);
		if (committedRows(file) < acknowledged) problems.push(`ackedDurable: ${name} acknowledged before its commit`);
		// Its own row is in the next image it reads, whatever an earlier hold's snapshot answered.
		const atLeast = acknowledged;
		const seen = (await image()).rowCount;
		if (seen < atLeast) problems.push(`currency: ${name} read back ${seen} rows of ${atLeast} acknowledged`);
	};
	const read = async (name: string): Promise<void> => {
		for (let turn = 0; turn < 2; turn++) {
			await step(`${name} reads`);
			const atLeast = acknowledged;
			const answered = turn === 0 ? await rows() : (await image()).rowCount;
			if (answered < atLeast || answered > posted)
				problems.push(`currency: ${name} read ${answered} rows, ${atLeast} acknowledged and ${posted} posted`);
		}
	};
	await driveInterleaving(
		scheduler,
		Promise.all(
			flows.map((flow, index) => {
				const name = `${flow.split(",")[0]} ${index}`;
				const running = flow === "append" ? append(name) : flow === "read" ? read(name) : hold(name, flow === "hold");
				// noRoomBusy: no flow of the room is refused because another one is running.
				return running.catch((error: unknown) => void problems.push(`${name}: ${(error as Error).message}`));
			})
		)
	);
	await drainInterleaving(scheduler);
	if (committedRows(file) !== posted) problems.push(`${committedRows(file)} rows of ${posted} appends`);
	if (new Set(sequences).size !== posted) problems.push(`journalUnique: journal sequences ${sequences.join()}`);
	return problems;
}

describe("the durable host in every message order", () => {
	test("holds exclude and freeze, no flow is refused, and an acknowledged append is durable", async () => {
		const root = (directory ??= await mkdtemp(join(tmpdir(), "ts-drp-durable-interleaving-")));
		const orders = new Set<string>();
		let runs = 0;
		await fc.assert(
			fc.asyncProperty(
				fc.scheduler({ act: asHostTask }),
				fc.array(fc.constantFrom<Flow[]>("hold", "hold, no await on release", "append", "append", "read"), {
					minLength: 3,
					maxLength: 6,
				}),
				async (scheduler, flows) => {
					const primaryFilename = join(root, `run-${runs++}.sqlite`);
					const store = await openDurableJournalStore<Store>({ primaryFilename });
					const installed = await store.installGenesis(material.install);
					if (!installed.ok) throw new Error("genesis refused");
					schedulePort(scheduler);
					try {
						const file = `${primaryFilename}.drp-live-journal-v1.sqlite`;
						expect(await run(store, file, scheduler, flows)).toEqual([]);
						orders.add(interleavingOrder(scheduler));
					} finally {
						unschedulePort();
						await store.close();
					}
				}
			),
			interleavingParameters(0x5c4ed004, 20)
		);
		assertDistinctInterleavings(orders, 18);
		// Not vacuous: holds answered checks, images and reads on the JS thread, from their grants and snapshots.
		const { localChecks, localImages, localReads } = await durableHostStatistics();
		expect(Math.min(localChecks, localImages, localReads)).toBeGreaterThan(0);
	}, 60_000);
});
