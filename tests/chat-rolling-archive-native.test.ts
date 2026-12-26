/* eslint-disable @typescript-eslint/explicit-function-return-type -- Transparent fixture inference preserves the native capability signatures. */
import "fake-indexeddb/auto";
import { afterEach, expect, it } from "vitest";

import {
	archivedMessages,
	type ArchivePolicy,
	CAPACITY,
	closeCreatorRooms,
	creatorRoom,
	directoryFor,
	LIMITS,
	openNodeArchive,
	readArchive,
	rollover,
	type Scope,
} from "./fixtures/canvas-chat-lull/creator-archive-room.js";
import { BUDGET, expectNewest, refusalOf, ROLLING } from "./fixtures/rolling-archive/room.js";
import {
	chatArchiveRetention,
	createChatArchiveHistoryClient,
	loadOlderChatPage,
} from "../examples/chat/src/archive-history.js";
import { createBrowserArchiveStorage } from "../packages/storage-browser/src/archive.js";

// A Chat creator's room far past the size its archive may have. Before, the archive kept everything until its
// limits were used up, and from then on the room refused every message for good.

afterEach(closeCreatorRooms, 300_000);

/** The same room when it may delete nothing, stopped by its own limit. */
const STUCK = { capacity: { ...ROLLING.capacity, maxTotalEncodedBytes: 45_000 }, chatFormat: "v7" as const };
const inspect = async (directory: string, room: Awaited<ReturnType<typeof creatorRoom>>, policy: ArchivePolicy) => {
	const store = openNodeArchive(directory, room.scope(), policy.capacity, policy.whenFull);
	const status = await store.inspect();
	await store.close();
	return status;
};
it("goes on far past its budget, through reopens, and keeps the newest messages", async () => {
	const directory = directoryFor("rolling");
	const EPOCHS = Number(process.env.ROLLING_ROOM_EPOCHS ?? 27);
	let room = await creatorRoom(directory, {}, ROLLING);
	for (let epoch = 0; epoch < EPOCHS; epoch++) {
		await rollover(room.role, epoch);
		if (epoch % 4 === 3) await room.role.lull();
		if (epoch % 9 !== 8) continue;
		await room.close();
		const status = await inspect(directory, room, ROLLING);
		expect(status.position.size).toBe(epoch + 1);
		expect(
			status.storedArtifactBytes + status.storedArtifactMetadataBytes + status.storedIndexMetadataBytes
		).toBeLessThan(BUDGET);
		room = await creatorRoom(directory, {}, ROLLING);
	}
	expect(room.room.historyStorage?.()).toEqual({ state: "ready" });
	await room.close();
	const read = await readArchive(directory, room.scope(), ROLLING);
	expectNewest(read, EPOCHS);
	expect(read.deleted).toBeGreaterThanOrEqual(8);
	expect(read.epochs.length).toBeGreaterThanOrEqual(3);
}, 1_800_000);

it("goes on far past its budget on the browser's archive store, through reopens and a clean-up over deleted epochs", async () => {
	const directory = directoryFor("rolling-browser");
	const { capacity, whenFull } = ROLLING;
	let created = false;
	const archive = async ({ objectId, pinnedGenesisAnchorDigest }: Scope) => {
		const store = await createBrowserArchiveStorage({
			databaseName: "rolling-room",
			initialization: created ? "reopen" : "create",
			objectId,
			pinnedGenesisAnchorDigest,
			capacity,
			whenFull,
		});
		created = true;
		return store;
	};
	const EPOCHS = 24;
	let room = await creatorRoom(directory, { archive }, ROLLING);
	for (let epoch = 0; epoch < EPOCHS; epoch++) {
		await rollover(room.role, epoch);
		if (epoch % 4 === 3) await room.role.lull();
		if (epoch % 12 !== 11) continue;
		await room.close();
		room = await creatorRoom(directory, { archive }, ROLLING);
	}
	await room.close();
	const store = await archive(room.scope());
	const read = await archivedMessages(store, room.scope().objectId);
	await store.close();
	expectNewest(read, EPOCHS);
	expect(read.deleted).toBeGreaterThanOrEqual(8);
}, 1_800_000);

it("Load older walks back to the oldest kept page and then says that older ones are no longer kept", async () => {
	const directory = directoryFor("older");
	const room = await creatorRoom(directory, {}, ROLLING);
	for (let epoch = 0; epoch < 24; epoch++) await rollover(room.role, epoch);
	const transport = room.room.createArchiveSegmentTransport?.();
	if (transport === undefined) throw new TypeError("the room serves no archive");
	const history = createChatArchiveHistoryClient({
		objectId: room.scope().objectId,
		transport,
		limits: LIMITS,
		readMode: "content-only",
	});
	expect(await history.bootstrapFromSession(room.room)).toMatchObject({ ok: true });
	let pages = 0;
	let last = await history.loadOlderPage();
	for (; last.ok; last = await history.loadOlderPage()) pages++;
	expect(pages).toBeGreaterThanOrEqual(3);
	expect(pages).toBeLessThan(24);
	expect(last).toMatchObject({ ok: false, code: "ARCHIVE_NO_LONGER_KEPT" });
	expect(await history.loadPageForOrdinal(0)).toMatchObject({ ok: false, code: "ARCHIVE_NO_LONGER_KEPT" });
	const newest = history.inspect().pin?.lastArchivedOrdinal ?? -1;
	expect(await history.loadPageForOrdinal(newest)).toMatchObject({ ok: true });
	await room.close();
}, 900_000);

it("Load older reaches the oldest kept page although the room goes on and deletes after every click", async () => {
	const room = await creatorRoom(directoryFor("older-moving"), {}, ROLLING);
	let epoch = 0;
	for (; epoch < 16; epoch++) await rollover(room.role, epoch);
	const transport = room.room.createArchiveSegmentTransport?.();
	if (transport === undefined) throw new TypeError("the room serves no archive");
	const served: number[] = [];
	const history = createChatArchiveHistoryClient({
		objectId: room.scope().objectId,
		transport: {
			getManifest: (input) => transport.getManifest(input),
			getSegment: async (request) => {
				const answer = await transport.getSegment(request);
				if (answer.status === "ok") served.push(request.leafIndex);
				return answer;
			},
		},
		limits: LIMITS,
		readMode: "content-only",
	});
	const click = () => loadOlderChatPage(history, room.room, { mayStillCome: () => true });
	let clicks = 0;
	let last = await click();
	for (; last.ok && clicks < 12; clicks++) {
		await rollover(room.role, epoch++);
		last = await click();
	}
	expect(last).toMatchObject({ ok: false, code: "ARCHIVE_NO_LONGER_KEPT" });
	expect(clicks).toBeGreaterThan(1);
	// Every page once: the walk from the newest at the start, and the page added before each click.
	expect(new Set(served).size).toBe(served.length);
	const oldest = Math.min(...served);
	expect(served.length).toBe(epoch - oldest);
	expect(history.inspect().loadedLeafIndices.at(-1)).toBe(epoch - 1);
	await room.close();
}, 900_000);

it("a room that its archive had stopped goes on once the archive may delete", async () => {
	const directory = directoryFor("stuck");
	let room = await creatorRoom(directory, {}, STUCK);
	let epoch = 0;
	while ((await refusalOf(room.role.issue(epoch, 0))) === undefined) {
		await room.role.issue(epoch, 1);
		await room.role.seal(epoch);
		await room.role.adopt();
		epoch++;
	}
	expect(epoch).toBeGreaterThan(3);
	expect(room.room.historyStorage?.()).toEqual({ state: "full", reason: "history-limit" });
	await room.close();
	room = await creatorRoom(directory, {}, ROLLING);
	for (let turn = 0; turn < 16; turn++, epoch++) await rollover(room.role, epoch);
	await room.close();
	expectNewest(await readArchive(directory, room.scope(), ROLLING), epoch);
}, 900_000);

it("the shipped Chat policy deletes by default, keeps everything on request, and its limits fit together", () => {
	const standard = chatArchiveRetention();
	expect(standard).toMatchObject({ whenFull: "delete-oldest", capacity: { maxTotalEncodedBytes: 134_217_728 } });
	// The smallest artifact a store can be charged for still reaches the byte budget first.
	expect(standard.capacity.maxArtifacts * 64).toBeGreaterThanOrEqual(standard.capacity.maxTotalEncodedBytes);
	expect(standard.capacity).toMatchObject({ ...CAPACITY, maxArtifacts: standard.capacity.maxArtifacts });
	expect(chatArchiveRetention({ keep: "everything" })).toMatchObject({
		whenFull: "refuse",
		capacity: { maxTotalEncodedBytes: Number.MAX_SAFE_INTEGER, maxArtifacts: Number.MAX_SAFE_INTEGER },
	});
});
