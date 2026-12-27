import { expect, it } from "vitest";

import { createV3RoomRolloverPolicy, V3RoomMoveDeclined } from "../examples/v3-room/src/rollover.js";

// After a room moved, the new room lists the member's old moves that the old room can neither prove accepted
// nor never accepted (settlementStatus().unproven). They are not sent; the page is told once for each.

it("tells the page once about each move the old room cannot prove, and never offers it again", async () => {
	const operation = { action: "placeBlock", id: "stone", x: 1, y: 2 };
	const issued: unknown[] = [];
	const declined: V3RoomMoveDeclined[] = [];
	const policy = createV3RoomRolloverPolicy({
		role: "member",
		budget: { movesPerAuthor: 7, idleMs: 10_000 },
		hooks: { onDeclined: (move) => declined.push(move) },
	});
	try {
		policy.bind({
			authority: () => ({ epoch: 0 }),
			issue: (value: unknown) => {
				issued.push(value);
				return Promise.resolve();
			},
			settlementStatus: () => ({
				epoch: 0,
				unsettledEpochs: 0,
				window: 4,
				undelivered: [],
				deferred: 0,
				awaitingFence: false,
				unproven: [{ vertexDigest: "a".repeat(64), epoch: 3, operations: [operation] }],
			}),
			sealEpoch: () => Promise.reject(new Error("members never seal")),
			adoptCreatorSuccessor: () => Promise.reject(new Error("members never adopt")),
			exportCreatorSuccessor: () => Promise.reject(new Error("members never export")),
		} as unknown as Parameters<typeof policy.bind>[0]);
		await expect.poll(() => declined.length, { timeout: 5_000 }).toBe(1);
		// Several more status reads.
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect(declined).toHaveLength(1);
		expect(declined[0]).toBeInstanceOf(V3RoomMoveDeclined);
		expect(declined[0]).toMatchObject({ operation, epoch: 3, reason: "moved-unproven" });
		expect(declined[0]?.message).toMatch(/not sent again/u);
		expect(issued).toEqual([]);
	} finally {
		policy.close();
	}
});
