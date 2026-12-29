import type { V3RoomMigrationSource } from "@ts-drp/node/v3-room";
import type { Message } from "@ts-drp/types";
import { afterEach, expect, it } from "vitest";

import {
	openV3RoomMigrationSourceDelivery,
	openV3RoomSuccessorDelivery,
	type V3RoomSuccessorDelivery,
	type V3RoomSuccessorNode,
} from "../examples/v3-room/src/successor-delivery.js";

// A room that moved after a rollover: the move is a row of its last epoch, so a member still behind that epoch
// needs the last successor from the creator, whose page is already in the new room.
const OBJECT = "creator-peer:0123456789abcdef0123456789abcdef";
const OFFER = Object.freeze({
	exactCanonicalCutValueBytes: new Uint8Array([1]),
	exactCanonicalCommitQcBytes: new Uint8Array([2]),
	exactCanonicalTrustStateRecordBytes: new Uint8Array([3]),
	exactCanonicalSnapshotManifestBytes: new Uint8Array([4]),
});
const deliveries: V3RoomSuccessorDelivery[] = [];
afterEach(() => {
	for (const delivery of deliveries.splice(0)) delivery.close();
});

/** Two pages' nodes, joined in memory. */
function nodes(): [V3RoomSuccessorNode, V3RoomSuccessorNode] {
	const ids = ["creator-peer", "member-peer"];
	const queues = [0, 1].map(() => new Map<string, (message: Message) => void | Promise<void>>());
	const node = (index: number): V3RoomSuccessorNode => ({
		networkNode: {
			peerId: ids[index] as string,
			getAllPeers: () => [ids[1 - index] as string],
			sendMessage: (_peer, message): Promise<void> => {
				setTimeout(() => void queues[1 - index]?.get(message.objectId)?.(message), 1);
				return Promise.resolve();
			},
		},
		messageQueueManager: {
			subscribe: (id, handler) => void queues[index]?.set(id, handler),
			close: (id) => void queues[index]?.delete(id),
		},
	});
	return [node(0), node(1)];
}

function movedRoom(epoch: number, exported: () => Promise<typeof OFFER>): V3RoomMigrationSource {
	return {
		objectId: OBJECT,
		authority: () => (epoch === 0 ? null : ({ epoch } as ReturnType<V3RoomMigrationSource["authority"]>)),
		connectedPeers: () => [],
		currencyStatement: () => ({ objectId: OBJECT, epoch, anchorDigest: "a".repeat(64), frontiers: [] }),
		exportCreatorSuccessor: exported as V3RoomMigrationSource["exportCreatorSuccessor"],
	};
}

it("a member behind the moved room's last epoch gets that epoch, also when the first export failed", async () => {
	const [creatorNode, memberNode] = nodes();
	const errors: unknown[] = [];
	let exports = 0;
	const served = openV3RoomMigrationSourceDelivery(
		creatorNode,
		movedRoom(2, () => (++exports === 1 ? Promise.reject(new Error("busy")) : Promise.resolve(OFFER))),
		(error) => errors.push(error)
	);
	if (served === undefined) throw new Error("the moved room is not served");
	await expect.poll(() => errors.length).toBe(1);
	const member = openV3RoomSuccessorDelivery(memberNode, OBJECT, "member");
	deliveries.push(served, member);
	const installed: unknown[] = [];
	member.bind({
		authority: () => null,
		connectedPeers: () => ["creator-peer"],
		installCreatorSuccessor: (offer: unknown) => {
			installed.push(offer);
			return Promise.resolve();
		},
	} as unknown as Parameters<V3RoomSuccessorDelivery["bind"]>[0]);
	await expect.poll(() => installed.length, { timeout: 5_000 }).toBeGreaterThan(0);
	expect(installed[0]).toMatchObject({ offer: OFFER });
});

it("a room that moved in its first epoch has no successor to serve", () => {
	const [creatorNode] = nodes();
	expect(
		openV3RoomMigrationSourceDelivery(
			creatorNode,
			movedRoom(0, () => Promise.reject(new Error("no epoch was closed"))),
			() => undefined
		)
	).toBeUndefined();
});
