/* eslint-disable @typescript-eslint/explicit-function-return-type -- Transparent fixture inference preserves the native capability signatures. */
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";

import {
	closeCreatorRooms,
	creatorRoom,
	directoryFor,
	LIMITS,
	openNodeArchive,
	rollover,
	type Scope,
	type Store,
} from "./fixtures/canvas-chat-lull/creator-archive-room.js";
import { refusalOf, ROLLING } from "./fixtures/rolling-archive/room.js";
import { createChatArchiveHistoryClient, loadOlderChatPage } from "../examples/chat/src/archive-history.js";
import { createBrowserArchiveStorage } from "../packages/storage-browser/src/archive.js";

// Someone reads old messages while the creator's room writes to the same archive: the write waits for the short read.
// On the browser store it was refused as ARCHIVE_BUSY instead, which failed a rollover and closed the room for good.

afterEach(closeCreatorRooms, 300_000);

const WRITES = ["reserveCapacity", "beginAppend", "writeArtifact", "prepareAppend", "commitPreparedAppend"] as const;

/** Opens a read just before every write the room makes while `active`, uses it during the write, and ends it. */
function readDuringWrites(store: Store, active: () => boolean, met: Set<string>): Store {
	const meeting = (name: string, write: () => Promise<unknown>) => async () => {
		if (!active()) return write();
		const { position } = await store.inspect();
		const read = await store.acquireRead(position);
		const writing = write();
		void writing.catch(() => undefined);
		await new Promise((resolve) => setTimeout(resolve, 20));
		if (position.size > 0) {
			const [entry] = await read.readIndexPage({
				afterLeafIndex: position.size === 1 ? null : position.size - 2,
				limit: 1,
			});
			expect(entry?.leafIndex).toBe(position.size - 1);
		}
		await read.release();
		met.add(name);
		return writing;
	};
	const methods = Object.fromEntries(
		[...WRITES, "trim" as const].map((name) => [
			name,
			(...input: unknown[]) =>
				meeting(name, () => (store[name] as (...values: unknown[]) => Promise<unknown>)(...input))(),
		])
	);
	return { ...store, ...methods } as Store;
}

const STORES = {
	browser: ({ objectId, pinnedGenesisAnchorDigest }: Scope) =>
		createBrowserArchiveStorage({
			databaseName: `reader-rollover-${objectId}-${Math.random()}`,
			initialization: "create",
			objectId,
			pinnedGenesisAnchorDigest,
			capacity: ROLLING.capacity,
			whenFull: ROLLING.whenFull,
		}),
	Node: undefined,
};

async function openRoom(kind: keyof typeof STORES, active: () => boolean, met: Set<string>) {
	const directory = directoryFor(`reader-${kind}`);
	const open = STORES[kind];
	const room = await creatorRoom(
		directory,
		{
			archive: async (scope) =>
				readDuringWrites(
					(await open?.(scope)) ?? openNodeArchive(directory, scope, ROLLING.capacity, ROLLING.whenFull),
					active,
					met
				),
		},
		ROLLING
	);
	/** The page's own "Load older", with a fresh client: the newest page. */
	const load = async () => {
		const transport = room.room.createArchiveSegmentTransport?.();
		if (transport === undefined) throw new TypeError("the room serves no archive");
		const history = createChatArchiveHistoryClient({
			objectId: room.scope().objectId,
			transport,
			limits: LIMITS,
			readMode: "content-only",
		});
		return loadOlderChatPage(history, room.room, { mayStillCome: () => true });
	};
	const loadNewest = async () => {
		const transport = room.room.createArchiveSegmentTransport?.();
		if (transport === undefined) throw new TypeError("the room serves no archive");
		const history = createChatArchiveHistoryClient({
			objectId: room.scope().objectId,
			transport,
			limits: LIMITS,
			readMode: "content-only",
		});
		const pinned = await history.bootstrapFromSession(room.room);
		return pinned.ok ? history.loadOlderPage() : pinned;
	};
	return { room, loadNewest, load };
}

describe.each(["browser", "Node"] as const)("a read of old messages on the %s archive", (kind) => {
	it("does not fail the rollover it meets, and old messages load after it", async () => {
		let adopting = false;
		const met = new Set<string>();
		const { room, loadNewest } = await openRoom(kind, () => adopting, met);
		await rollover(room.role, 0);
		await room.role.issue(1, 0);
		await room.role.seal(1);
		adopting = true;
		const failure = await refusalOf(room.role.adopt());
		adopting = false;
		expect(met.has("reserveCapacity")).toBe(true);
		const loaded = await loadNewest();
		expect({ failure: failure instanceof Error ? failure.message : failure, loaded }).toMatchObject({
			failure: undefined,
			loaded: { ok: true, leafIndex: 1 },
		});
		await rollover(room.role, 2);
		await room.close();
	}, 300_000);

	it("does not fail any message, close, adoption or deletion it meets", async () => {
		const met = new Set<string>();
		const { room, loadNewest } = await openRoom(kind, () => true, met);
		for (let epoch = 0; epoch < 3; epoch++) {
			await rollover(room.role, epoch);
			expect(await loadNewest()).toMatchObject({ ok: true, leafIndex: epoch });
		}
		expect([...met]).toEqual(expect.arrayContaining([...WRITES]));
		await room.close();
	}, 600_000);

	it("loads old messages asked for at any moment of a rollover, by many at once, and stops nobody", async () => {
		const { room, load } = await openRoom(kind, () => false, new Set());
		await rollover(room.role, 0);
		const outcomes: Awaited<ReturnType<typeof load>>[] = [];
		let rolling = true;
		const readers = Array.from({ length: 24 }, async () => {
			while (rolling) {
				outcomes.push(await load());
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
		});
		// Until enough reads ended while the room rolled over: how many fit into one depends on the machine.
		for (let epoch = 1; epoch < 4 || (outcomes.length <= 48 && epoch < 20); epoch++) await rollover(room.role, epoch);
		rolling = false;
		await Promise.all(readers);
		expect(outcomes.filter((outcome) => !outcome.ok)).toEqual([]);
		expect(outcomes.length).toBeGreaterThan(48);
		expect(room.room.historyStorage?.()).toEqual({ state: "ready" });
		await room.close();
	}, 600_000);
});
