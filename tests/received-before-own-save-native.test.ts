import type { Message } from "@ts-drp/types";
import { afterEach, expect, it } from "vitest";

import { closeFixtures } from "./fixtures/track-m/room-retention-fixture.js";
import { readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";
import { controlSaveTimer, eventually } from "./fixtures/track-x/save-timers.js";

// A member's change goes out before it is saved. When somebody's answer to it came back first, that answer was saved
// before the change it builds on, and the member's room could not be opened again.

afterEach(async () => {
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

const placeBlock = (id: `${string}-blk-${number}`, x: number): Readonly<Record<string, unknown>> =>
	Object.freeze({ action: "placeBlock", id, kind: "stone", x, y: 0 });

it("a member's room opens again after an answer to a change that was not saved yet", async () => {
	const fixture = await readinessHoldRoom({
		writers: 1,
		parameters: { authorSequenceBlocks: 1 } as never,
		wrapApplication: (zone) =>
			Object.freeze({ ...zone, writeBehindOperationActions: Object.freeze(["placeBlock"]) }) as typeof zone,
	});
	const sent: Record<"creator" | "member", Message[]> = { creator: [], member: [] };
	const open = (peer: number, role: keyof typeof sent): ReturnType<typeof fixture.open> =>
		fixture.open(peer, {
			onNetwork: (networkNode) => {
				const publish = networkNode.publishMessage.bind(networkNode);
				networkNode.publishMessage = (topic, message): ReturnType<typeof publish> => {
					sent[role].push(message);
					return publish(topic, message);
				};
			},
		});
	const creator = await open(0, "creator");
	const member = await open(1, "member");
	const blocks = (peer: typeof member): string[] =>
		peer.room
			.projection()
			.blocks.map(({ id }) => id)
			.sort();
	creator.inject(await fixture.publishedAfter(1, null), 1);
	member.inject(await fixture.publishedAfter(0, null), 0);

	// From here on the member saves nothing in the background.
	controlSaveTimer("scheduleWriteBehindFlush");
	sent.creator.length = 0;
	sent.member.length = 0;
	await member.room.issue(placeBlock("member-blk-0", 0) as never);
	for (const message of sent.member) creator.deliver(message);
	await eventually("the change reaches the creator", () => blocks(creator).length === 1);
	await creator.room.issue(placeBlock("creator-blk-0", 1) as never);
	for (const message of sent.creator) member.deliver(message);
	await eventually("the answer reaches the member", () => blocks(member).length === 2);

	await member.room.close();
	const reopened = await fixture.open(1, { reopen: true });
	expect(blocks(reopened)).toEqual(["creator-blk-0", "member-blk-0"]);
}, 60_000);
