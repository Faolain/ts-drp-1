import { expect, it, vi } from "vitest";

import { RICHTEXT_WORKER_CONTRACT } from "../examples/richtext-editor/src/richtext-worker-contract.js";
import { ARENA_WORKER_CONTRACT } from "../examples/threejs-arena/src/arena-worker-contract.js";
import {
	closeV3RoomOwners,
	createV3RoomShutdown,
	createV3RoomWorkerShutdown,
} from "../examples/v3-room/src/shutdown.js";
import type { RoomWorkerPort } from "../packages/room-worker/src/index.js";
import { createRoomWorkerClient } from "../packages/room-worker/src/page.js";
import { createRoomWorkerServer, defineRoomWorkerApp } from "../packages/room-worker/src/worker.js";

it.each([ARENA_WORKER_CONTRACT, RICHTEXT_WORKER_CONTRACT])(
	"$name sends the save refusal to the page before stopping the worker",
	async (contract) => {
		const { port1, port2 } = new MessageChannel();
		port1.start();
		port2.start();
		const events: string[] = [];
		const failure = new DOMException("v3 room could not confirm the final save", "QuotaExceededError");
		const app = defineRoomWorkerApp({
			contract,
			open: () => ({
				commands: {
					close: (): Promise<void> =>
						closeV3RoomOwners({ close: () => Promise.reject(failure) }, undefined, {
							close: (): Promise<void> => {
								events.push("head");
								return Promise.resolve();
							},
						}),
				},
				close: (): Promise<void> => {
					events.push("worker");
					return Promise.resolve();
				},
			}),
		});
		createRoomWorkerServer({ port: port2 as unknown as RoomWorkerPort, app });
		const worker = createRoomWorkerClient<{ [key: string]: () => Promise<void>; close(): Promise<void> }>({
			contract,
			port: port1 as unknown as RoomWorkerPort,
			init: {},
		});
		try {
			await worker.ready;
			const close = createV3RoomWorkerShutdown(worker, { release: () => events.push("identity") });
			const done = close();
			expect(close()).toBe(done);
			await expect(done).rejects.toMatchObject({ message: failure.message, name: failure.name });
			expect(close()).toBe(done);
			expect(worker.state).toBe("closed");
			expect(events).toEqual(["head", "worker", "identity"]);
		} finally {
			port1.close();
			port2.close();
		}
	}
);

it("joins every owner and stops the node even when both saving and cleanup fail", async () => {
	const save = new TypeError("save");
	const cleanup = new Error("migration");
	let release!: () => void;
	const pending = new Promise<void>((resolve) => {
		release = resolve;
	});
	const stop = vi.fn(() => Promise.resolve());
	const close = createV3RoomShutdown(
		() =>
			closeV3RoomOwners(
				{ close: () => Promise.reject(save) },
				{
					close: () => {
						throw cleanup;
					},
				},
				{ close: () => pending }
			),
		stop
	);
	const done = close();
	await new Promise((resolve) => setImmediate(resolve));
	expect(stop).not.toHaveBeenCalled();
	release();
	await expect(done).rejects.toMatchObject({ cause: save, errors: [save, cleanup] });
	expect(close()).toBe(done);
	expect(stop).toHaveBeenCalledTimes(1);
});
