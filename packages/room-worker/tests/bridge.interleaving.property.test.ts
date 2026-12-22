import {
	call,
	defineRoomWorkerContract,
	latest,
	RoomWorkerClosed,
	type RoomWorkerPort,
	send,
} from "@ts-drp/room-worker";
import { createRoomWorkerClient } from "@ts-drp/room-worker/page";
import { createRoomWorkerServer, defineRoomWorkerApp, type RoomWorkerContext } from "@ts-drp/room-worker/worker";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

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

// The room worker bridge (client.ts and server.ts, both real) under interleavings. The scheduler decides when each
// port message arrives (each direction stays FIFO, as a dedicated Worker's port is), when the app's open, commands and
// close finish, when a page hook answers and when the page's next frame runs. Properties are those of
// formal/room-worker-bridge.qnt: pageOrder, readYourWrites and lifecycleFifo; and the latest-value stream contract
// (newest wins, never backwards, nothing owed once the page has caught up).

const contract = defineRoomWorkerContract({
	name: "interleaved-room",
	version: 1,
	commands: { admit: call(), viaHook: call(), move: send() },
	streams: { projection: latest(), movement: latest({ pace: "message" }) },
	hooks: ["authority"],
});
interface Commands {
	admit(id: number): Promise<number>;
	viaHook(id: number): Promise<number>;
	move(id: number): void;
	[name: string]: (...args: never[]) => unknown;
}
/** What the page does next, after letting the scheduler run up to `pauses` of its other tasks more or less. */
type Step = Readonly<{ kind: "admit" | "viaHook" | "move" | "close"; pauses: number }>;

interface Bridge {
	readonly client: ReturnType<typeof createRoomWorkerClient<Commands>>;
	/** Commands in the order the room ran them. */
	readonly ran: number[];
	/** The newest value the worker emitted (the count of admitted commands). */
	emitted(): number;
	readonly closes: { count: number };
}

function connect(scheduler: InterleavingScheduler): Bridge {
	const boundary = (label: string): Promise<void> => scheduler.schedule(Promise.resolve(), label);
	const ran: number[] = [];
	const closes = { count: 0 };
	let admitted = 0;
	const app = defineRoomWorkerApp({
		contract,
		async open(context: RoomWorkerContext) {
			await boundary("app opens");
			const admit = async (id: number): Promise<number> => {
				ran.push(id);
				await boundary(`admit ${id}`); // the room's durable admission
				const value = ++admitted;
				context.emit("projection", value);
				context.emit("movement", value);
				return value;
			};
			return {
				commands: {
					admit,
					viaHook: async (id: number): Promise<number> => {
						ran.push(id);
						await context.hook("authority")?.(id);
						const value = ++admitted;
						context.emit("projection", value);
						return value;
					},
					move: (id: number): void => {
						ran.push(id);
						const value = ++admitted;
						context.emit("projection", value);
						context.emit("movement", value);
					},
				},
				close: async (): Promise<void> => {
					closes.count++;
					await boundary("app closes");
				},
			};
		},
	});
	type Listener = (event: MessageEvent) => void;
	const listeners = { page: new Set<Listener>(), worker: new Set<Listener>() };
	const port = (own: Set<Listener>, peer: Set<Listener>, name: string): RoomWorkerPort => {
		const post = scheduledChannel<unknown>(
			scheduler,
			(message) => `${name} ${String((message as { k: unknown }).k)}`,
			(data) => {
				for (const listener of [...peer]) listener({ data } as MessageEvent);
			}
		);
		return {
			postMessage: post,
			addEventListener: (_type: string, listener: Listener) => void own.add(listener),
			removeEventListener: (_type: string, listener: Listener) => void own.delete(listener),
		} as unknown as RoomWorkerPort;
	};
	createRoomWorkerServer({ port: port(listeners.worker, listeners.page, "worker>page"), app });
	const client = createRoomWorkerClient<Commands>({
		contract,
		port: port(listeners.page, listeners.worker, "page>worker"),
		init: null,
		frame: (callback) => void boundary("frame").then(callback),
		hooks: { authority: (id: number): Promise<void> => boundary(`page hook ${id}`) },
	});
	return { client, ran, emitted: () => admitted, closes };
}

async function run(scheduler: InterleavingScheduler, steps: readonly Step[]): Promise<string[]> {
	const { client, ran, emitted, closes } = connect(scheduler);
	const problems: string[] = [];
	const seen: Record<"projection" | "movement", number> = { projection: 0, movement: 0 };
	let closed = false;
	for (const stream of ["projection", "movement"] as const)
		client.on(stream, (value) => {
			if (closed) problems.push(`lifecycleFifo: ${stream} ${String(value)} arrived after the close resolved`);
			if ((value as number) < seen[stream])
				problems.push(`latest: ${stream} went back from ${seen[stream]} to ${String(value)}`);
			seen[stream] = value as number;
		});
	const posted: number[] = [];
	const flows: Promise<void>[] = [];
	let closing = false;
	const page = async (): Promise<void> => {
		for (const [id, { kind: step, pauses }] of steps.entries()) {
			for (let pause = 0; pause < pauses; pause++) await scheduler.schedule(Promise.resolve(), "page pauses");
			if (step === "close") {
				closing = true;
				flows.push(client.close().then(() => void (closed = true)));
			} else if (closing) {
				// The page stopped accepting commands at its own close call, in this task.
				if (step === "move") expect(() => client.send("move", id)).toThrow(RoomWorkerClosed);
				else await expect(client.call(step, id)).rejects.toBeInstanceOf(RoomWorkerClosed);
			} else if (step === "move") {
				posted.push(id);
				client.send("move", id);
			} else {
				posted.push(id);
				flows.push(
					client.call(step, id).then(
						(value) => {
							if (seen.projection < value)
								problems.push(`readYourWrites: call ${id} admitted ${value}, the page has ${seen.projection}`);
						},
						(error: unknown) => {
							if (!closing || !(error instanceof RoomWorkerClosed)) problems.push(`call ${id}: ${String(error)}`);
						}
					)
				);
			}
		}
		await Promise.all(flows);
	};
	await driveInterleaving(scheduler, page());
	if (closing) {
		// What was posted before the worker saw the close ran, in order; a close while opening drops the page's queue.
		if (ran.some((id, index) => id !== posted[index]))
			problems.push(`pageOrder: ran ${ran.join()} of ${posted.join()}`);
		if (closes.count !== 1) problems.push(`the room was closed ${closes.count} times`);
	}
	// Whatever is still in flight arrives: frames, credits and the values they release.
	await drainInterleaving(scheduler);
	if (!closing) {
		if (ran.join() !== posted.join()) problems.push(`pageOrder: ran ${ran.join()}, posted ${posted.join()}`);
		if (posted.length > 0 && client.latest("projection") !== emitted())
			problems.push(`latest: the page kept ${String(client.latest("projection"))} of ${emitted()}`);
	}
	return problems;
}

describe("the room worker bridge in every message order", () => {
	it("keeps the page's order, shows a call's own effect before its result, and settles every call", async () => {
		const orders = new Set<string>();
		let closedRuns = 0;
		await fc.assert(
			fc.asyncProperty(
				fc.scheduler({ act: asHostTask }),
				fc.array(
					fc.record({
						kind: fc.oneof(
							{ weight: 9, arbitrary: fc.constantFrom<Step["kind"][]>("admit", "viaHook", "move", "move") },
							{ weight: 1, arbitrary: fc.constant<Step["kind"]>("close") }
						),
						pauses: fc.nat({ max: 6 }),
					}),
					{ minLength: 2, maxLength: 7 }
				),
				async (scheduler, steps) => {
					expect(await run(scheduler, steps)).toEqual([]);
					orders.add(interleavingOrder(scheduler));
					if (steps.some(({ kind }) => kind === "close")) closedRuns++;
				}
			),
			interleavingParameters(0x5c4ed003, 80)
		);
		assertDistinctInterleavings(orders, 60);
		expect(closedRuns).toBeGreaterThan(0);
	}, 30_000);
});
