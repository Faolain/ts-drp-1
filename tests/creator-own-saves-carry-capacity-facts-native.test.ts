import type { Message } from "@ts-drp/types";
import { afterEach, expect, it } from "vitest";

import { closeFixtures } from "./fixtures/track-m/room-retention-fixture.js";
import { readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";
import { controlSaveTimer, eventually } from "./fixtures/track-x/save-timers.js";

// For each member move, the creator proves that the room can still be maintained. It keeps the facts of that proof for
// the next one. A save of the creator's own moves used to drop them, so the next member move captured everything again,
// at a cost that grows with the room (creator-own-saves-capacity-facts.qnt).

afterEach(async () => {
	Reflect.deleteProperty(globalThis, "__warmProofEvent");
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

const placeBlock = (id: `${string}-blk-${number}`, x: number): Readonly<Record<string, unknown>> =>
	Object.freeze({ action: "placeBlock", id, kind: "stone", x, y: 0 });

it.each(["legacy-six-store", "room-database"] as const)(
	"a saved creator move causes no new capture for the next member move (%s)",
	async (storageLayout) => {
		const fixture = await readinessHoldRoom({
			parameters: { authorSequenceBlocks: 1 } as never,
			storageLayout,
			wrapApplication: (zone) =>
				Object.freeze({ ...zone, writeBehindOperationActions: Object.freeze(["placeBlock"]) }) as typeof zone,
		});
		const sent: Message[] = [];
		const creator = await fixture.open(0);
		const member = await fixture.open(1, {
			onNetwork: (networkNode) => {
				const publish = networkNode.publishMessage.bind(networkNode);
				networkNode.publishMessage = (topic, message): ReturnType<typeof publish> => {
					sent.push(message);
					return publish(topic, message);
				};
			},
		});
		creator.inject(await fixture.publishedAfter(1, null), 1);
		member.inject(await fixture.publishedAfter(0, null), 0);
		const blocks = (): number => creator.room.projection().blocks.length;
		const events: Record<string, unknown>[] = [];
		Reflect.set(globalThis, "__warmProofEvent", (event: Record<string, unknown>) => events.push(event));
		// The creator saves only when a member move arrives.
		controlSaveTimer("scheduleWriteBehindFlush");
		let expected = blocks();
		const memberMove = async (ordinal: number): Promise<Record<string, unknown>[]> => {
			sent.length = 0;
			await member.room.issue(placeBlock(`member-blk-${ordinal}`, ordinal) as never);
			events.length = 0;
			for (const message of sent) creator.deliver(message);
			expected++;
			await eventually("the member's move reaches the creator", () => blocks() === expected);
			return [...events];
		};
		const captures = (seen: readonly Record<string, unknown>[]): number =>
			seen.filter(({ kind }) => kind === "ordinary-incremental-source-prime").length;
		const hits = (seen: readonly Record<string, unknown>[]): number =>
			seen.filter(({ kind }) => kind === "ordinary-incremental-hit").length;

		// The creator's first own move also reserves its first block of 64 sequences. No own row describes that, so the
		// member move after it captures again.
		await creator.room.issue(placeBlock("creator-blk-63", 95) as never);
		expected++;
		await memberMove(0);
		const withoutSave = await memberMove(1);
		const afterSave: Record<string, unknown>[][] = [];
		for (const [round, ownMoves] of [1, 3, 1].entries()) {
			for (let index = 0; index < ownMoves; index++) {
				await creator.room.issue(placeBlock(`creator-blk-${round * 8 + index}`, 32 + round * 8 + index) as never);
				expected++;
			}
			afterSave.push(await memberMove(2 + round));
		}
		if (process.env.FACTS_PRINT === "1") console.info("FACTS", JSON.stringify([withoutSave, ...afterSave], null, 1));
		expect(captures(withoutSave), "control: without a save, the facts are used again").toBe(0);
		expect(hits(withoutSave)).toBe(1);
		expect(afterSave.map(captures)).toEqual([0, 0, 0]);
		expect(afterSave.map(hits)).toEqual([1, 1, 1]);
	},
	120_000
);
