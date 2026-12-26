import { expect, it, vi } from "vitest";

import type { SqliteSyncDb } from "../src/opfs-sqlite/engine.js";
import { OpfsRoomDatabaseSession } from "../src/opfs-sqlite/room-database.js";

it("commits before giving the room worker a turn and never suspends an open transaction", async () => {
	const events: string[] = [];
	let deliver: (() => void) | undefined;
	class Channel {
		port1 = { onmessage: (): void => {} };
		port2 = {
			postMessage: (): void => {
				events.push("queued");
				deliver = (): void => this.port1.onmessage();
			},
		};
	}
	vi.stubGlobal("DedicatedWorkerGlobalScope", Channel);
	vi.stubGlobal("MessageChannel", Channel);
	const db = {
		backendKind: "opfs-sahpool",
		closed: false,
		exec: (sql: string): void => {
			events.push(sql);
		},
	} as unknown as SqliteSyncDb;
	const room = new OpfsRoomDatabaseSession("worker", db);
	try {
		const writing = room.runWrite(["ahe"], () => {
			expect(room.inTransaction).toBe(true);
			expect(room.readStep(() => 12)).toBe(12);
			room.onWriteCommit(() => events.push("published"));
			return 42;
		});
		const reading = room.readStep(() => 13);
		expect(room.inTransaction).toBe(false);
		expect(events).toEqual(["BEGIN IMMEDIATE", "COMMIT", "published", "queued"]);
		expect(reading).toBeInstanceOf(Promise);
		expect(() =>
			room.readStep(() => {
				throw new Error("read failed");
			})
		).toThrow("read failed");
		deliver?.();
		expect(await Promise.all([writing, reading])).toEqual([42, 13]);
		await expect(
			room.runWrite(["ahe"], () => {
				throw new Error("write failed");
			})
		).rejects.toThrow("write failed");
		expect(events.at(-1)).toBe("ROLLBACK");
	} finally {
		vi.unstubAllGlobals();
	}
});
