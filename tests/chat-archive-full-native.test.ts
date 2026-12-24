/* eslint-disable @typescript-eslint/explicit-function-return-type -- Transparent fixture inference preserves the native capability signatures. */
import { afterEach, expect, it, vi } from "vitest";

import {
	closeCreatorRooms,
	creatorRoom,
	directoryFor,
	openMember,
	rollover,
	type Store,
} from "./fixtures/canvas-chat-lull/creator-archive-room.js";
import { refusalOf, ROLLING } from "./fixtures/rolling-archive/room.js";
import { shippingChatRefusalClearedByRollover, shippingChatRolloverBudget } from "../examples/chat/src/rollover.js";
import { createV3RoomRolloverPolicy, V3RoomStorageFull } from "../examples/v3-room/src/rollover.js";
import {
	createV3RoomSuccessorDelivery,
	type V3RoomSuccessorChannel,
} from "../examples/v3-room/src/successor-delivery.js";

// A creator whose disk is full: everyone is told, nothing is lost, and the room goes on by itself afterwards.

afterEach(closeCreatorRooms, 300_000);

/** A store whose disk is full on demand, as both shipped stores report it. */
function fullDisk() {
	const disk = { reserve: false, append: false };
	const full = () =>
		Promise.reject(Object.assign(new Error("ARCHIVE_DISK_FULL"), { name: "ArchiveError", code: "ARCHIVE_DISK_FULL" }));
	return {
		disk,
		wrap: (store: Store): Store => ({
			...store,
			reserveCapacity: (input) => (disk.reserve ? full() : store.reserveCapacity(input)),
			beginAppend: (input) => (disk.append ? full() : store.beginAppend(input)),
		}),
	};
}

it.each(["same process", "after a reopen"])(
	"a room whose last close failed on a full disk finishes it by itself once there is room (%s)",
	async (when) => {
		const directory = directoryFor("close-failed");
		const { disk, wrap } = fullDisk();
		let room = await creatorRoom(directory, { wrap }, ROLLING);
		for (let epoch = 0; epoch < 3; epoch++) await rollover(room.role, epoch);
		await room.role.issue(3, 0);
		await room.role.issue(3, 1);
		disk.append = true;
		expect(await refusalOf(room.role.seal(3))).toBeDefined();
		expect(room.room.historyStorage?.()).toEqual({ state: "full", reason: "device-storage" });
		if (when === "after a reopen") {
			await room.close();
			room = await creatorRoom(directory, { wrap }, ROLLING);
			// The disk is still full, so the epoch that could not be closed still cannot.
			expect(await refusalOf(room.role.seal(3))).toBeDefined();
		}
		const policy = createV3RoomRolloverPolicy({
			role: "creator",
			budget: shippingChatRolloverBudget({ objectId: room.scope().objectId, shares: true, version: 7 }),
		});
		policy.bind(room.room);
		const text = { action: "message", clientOperationId: "m-0-4-9", displayTimeMs: 1_791_662_500_000, text: "later" };
		// Said at once, not after the two minutes a move waits for an ordinary close.
		await vi.waitFor(() => expect(room.room.historyStorage?.().state).toBe("full"), 30_000);
		const started = performance.now();
		expect(await refusalOf(policy.issue(text))).toMatchObject({ name: "V3RoomStorageFull", where: "here" });
		expect(performance.now() - started).toBeLessThan(10_000);
		disk.append = false;
		await vi.waitFor(() => expect(room.room.authority()?.epoch).toBe(4), { timeout: 60_000, interval: 100 });
		expect(room.room.historyStorage?.()).toEqual({ state: "ready" });
		await policy.issue(text);
		policy.close();
		await room.close();
	},
	600_000
);

/** A creator's and a member's successor channel, connected to each other. */
function channels() {
	const listeners = { creator: new Set<(sender: string, bytes: Uint8Array) => void>(), member: new Set<never>() };
	const side = (self: "creator" | "member", other: "creator" | "member"): V3RoomSuccessorChannel => ({
		localPeerId: self,
		peers: () => [other],
		send: async (_peer, bytes) => {
			await Promise.resolve();
			for (const listener of listeners[other] as Set<(sender: string, bytes: Uint8Array) => void>)
				listener(self, bytes);
		},
		listen: (listener) => {
			(listeners[self] as Set<typeof listener>).add(listener);
			return () => (listeners[self] as Set<typeof listener>).delete(listener);
		},
		onPeerConnected: () => () => undefined,
		close: () => undefined,
	});
	return { creator: side("creator", "member"), member: side("member", "creator") };
}

it("a member sees that the creator cannot save messages, keeps its text, and sees it end", async () => {
	const { disk, wrap } = fullDisk();
	const creator = await creatorRoom(directoryFor("creator"), { wrap }, { ...ROLLING, writer: true });
	const member = await openMember(directoryFor("member"));
	const link = channels();
	const { objectId } = creator.scope();
	const shown: string[] = [];
	const deliveries = {
		creator: createV3RoomSuccessorDelivery({
			role: "creator",
			objectId,
			channel: link.creator,
			creatorPeer: "creator",
		}),
		member: createV3RoomSuccessorDelivery({
			role: "member",
			objectId,
			channel: link.member,
			creatorPeer: "creator",
			hooks: { onCreatorStorage: (status) => shown.push(status.state) },
		}),
	};
	deliveries.creator.bind(creator.room);
	deliveries.member.bind(member.room);
	const policy = createV3RoomRolloverPolicy({
		role: "member",
		budget: shippingChatRolloverBudget({ objectId, shares: true, version: 7 }),
		hooks: {
			clearedByRollover: shippingChatRefusalClearedByRollover,
			creatorStorageFull: () => deliveries.member.creatorStorage().state === "full",
		},
	});
	policy.bind(member.room);
	await member.role.issue(0, 0);
	const rows = await member.role.published(null);
	// The member's message reaches a creator that cannot save it: held there, and the member is told.
	disk.reserve = true;
	const before = (await creator.role.accepted(0)).length;
	creator.role.inject(rows, 1);
	await vi.waitFor(() => expect(shown).toEqual(["full"]), 30_000);
	expect((await creator.role.accepted(0)).length).toBe(before);
	const next = { action: "message", clientOperationId: "m-1-0-7", displayTimeMs: 1_791_662_500_000, text: "next" };
	const refused = await refusalOf(policy.issue(next));
	expect(refused).toBeInstanceOf(V3RoomStorageFull);
	expect(refused).toMatchObject({ where: "creator", operation: next });
	expect(await member.role.published(null), "nothing was signed for it").toHaveLength(rows.length);
	// There is room again: the creator notices by itself, takes the message it held, and the notice ends.
	disk.reserve = false;
	await vi.waitFor(() => expect(shown).toEqual(["full", "ready"]), 30_000);
	await vi.waitFor(async () => expect((await creator.role.accepted(0)).length).toBeGreaterThan(before), 30_000);
	await policy.issue(next);
	expect((await member.role.published(null)).length).toBeGreaterThan(rows.length);
	policy.close();
	for (const delivery of Object.values(deliveries)) delivery.close();
	await member.close();
	await creator.close();
}, 600_000);
