import { describe, expect, it } from "vitest";

import {
	block,
	checkReopened,
	describeFailedSignature,
	describeImportantAction,
	describeSendAcrossFullDevice,
	openRoom,
} from "./fixtures/failed-save-room.js";
import { rooms } from "./fixtures/track-m/room-retention-fixture.js";

// See the fixture. Its OPFS cases are in failed-save-keeps-moves-opfs.test.ts: one process registers one kind of store.

describeImportantAction([
	["legacy-six-store", "issuance", "EIO"],
	["legacy-six-store", "journal", "EIO"],
	["legacy-six-store", "issuance", "ENOSPC"],
	["room-database", "room", "EIO"],
	["room-database", "room", "ENOSPC"],
]);
describeFailedSignature("room-database");
describeSendAcrossFullDevice("room-database");

describe("a background save that fails between its two stores is retried exactly", () => {
	it.each([
		["creator", "issuance"],
		["creator", "journal"],
		["member", "issuance"],
		["member", "journal"],
	] as const)(
		"%s, %s store",
		async (role, store) => {
			const opened = await openRoom(role, "legacy-six-store", "creator-trusted-settlement-v1");
			const { failures, peer, saved, timer } = opened;
			await peer.room.issue(block(1));
			await peer.room.issue(block(2));
			const commits = opened.refuse("EIO", store);
			timer.expire();
			await expect.poll(() => failures.length).toBe(1);
			expect(commits.refused()).toBeGreaterThan(0);
			await expect(peer.room.flushWriteBehind?.()).rejects.toThrow();
			commits.restore();
			const partly = await saved();
			await peer.room.flushWriteBehind?.();
			expect((await saved()).slice(0, partly.length), "a saved row is never written again").toEqual(partly);
			await peer.room.close();
			await checkReopened(opened, ["blk-1", "blk-2"]);
		},
		60_000
	);

	it("rejects close() while a store still refuses, and opens again with the move", async () => {
		const opened = await openRoom("member", "legacy-six-store", "creator-trusted-settlement-v1");
		await opened.peer.room.issue(block(1));
		const commits = opened.refuse("EIO", "journal");
		await expect(opened.peer.room.close()).rejects.toThrow(/final save/u);
		rooms.delete(opened.peer.room);
		commits.restore();
		await checkReopened(opened, ["blk-1"]);
	}, 60_000);
});

it.each(["creator", "member"] as const)(
	"close() waits for a save that starts while it waits for another one (%s)",
	async (role) => {
		const opened = await openRoom(role, "legacy-six-store", "creator-trusted-settlement-v1");
		const { failures, peer, timer } = opened;
		await peer.room.issue(block(1));
		const journal = opened.holdJournal();
		timer.expire();
		await expect.poll(() => journal.waiting()).toBe(1);
		// The save of this move starts when the first one ends, and fails.
		await peer.room.issue(block(2));
		const commits = opened.refuse("EIO", "issuance");
		const closed = peer.room.close().then(
			() => "closed",
			() => "refused"
		);
		rooms.delete(peer.room);
		journal.release();
		expect(await closed).toBe("refused");
		expect(failures.flatMap(({ operations }) => operations)).toEqual([block(2)]);
		commits.restore();
		await checkReopened(opened, ["blk-1"]);
	},
	60_000
);

it("refuses a move over the room's state limit before it signs the move's number", async () => {
	let signatures = 0;
	const sign: Parameters<typeof openRoom>[3] = (digest, _, genuine) => {
		signatures += 1;
		return genuine(digest);
	};
	const opened = await openRoom("creator", "room-database", "creator-trusted-settlement-v1", sign);
	const { room } = opened.peer;
	const before = signatures;
	const accepted: string[] = [];
	// The room's state holds 32,768 bytes, about ten of these blocks.
	const large = (ordinal: number): string => `blk-${ordinal}-`.padEnd(3_000, "x");
	const place = (ordinal: number, id: string): Promise<boolean> =>
		room.issue({ ...block(ordinal), id }).then(
			() => accepted.push(id) > 0,
			() => false
		);
	while (accepted.length < 20 && (await place(accepted.length, large(accepted.length))));
	expect(accepted.length).toBeGreaterThan(5);
	expect(accepted.length).toBeLessThan(20);
	expect(signatures - before).toBe(accepted.length);
	expect(await place(30, "blk-30")).toBe(true);
	await room.close();
	await checkReopened({ ...opened, settles: false }, accepted);
}, 60_000);
