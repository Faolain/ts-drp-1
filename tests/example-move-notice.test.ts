import { afterEach, expect, it, vi } from "vitest";

import {
	createV3RoomMoveProblems,
	V3_ROOM_MOVE_WAIT_NOTICE_MS,
	v3RoomMoveNotice,
} from "../examples/v3-room/src/move-notice.js";
import { createV3RoomRolloverPolicy } from "../examples/v3-room/src/rollover.js";
import { V3RoomHandBackRefused, V3RoomMovesUnsaved } from "../packages/node/src/v3-room.js";

afterEach(() => vi.useRealTimers());

const words = {
	describe: ({ x, y }: Readonly<Record<string, unknown>>): string => `block at (${String(x)}, ${String(y)})`,
	whenUnsaved: "Reload the page to continue.",
};
const block = (x: number): Readonly<Record<string, unknown>> => ({ action: "placeBlock", id: `b${x}`, x, y: 2 });

it("names a given-back move that the room refuses for good", async () => {
	let snapshots = 0;
	const problems = createV3RoomMoveProblems(() => (snapshots += 1));
	const handBack = { sourceSequence: 4, intent: 0 };
	let listed = [{ handBack, operations: [block(1)] }];
	const policy = createV3RoomRolloverPolicy({
		role: "member",
		budget: { movesPerAuthor: 7, idleMs: 10_000 },
		hooks: { onDeclined: problems.declined },
	});
	try {
		policy.bind({
			authority: () => ({ epoch: 3 }),
			issue: () =>
				Promise.reject(new V3RoomHandBackRefused(handBack, "application-state-limit", "the room's state is full")),
			declineHandBack: () => {
				listed = [];
				return Promise.resolve();
			},
			settlementStatus: () => ({
				epoch: 3,
				unsettledEpochs: 0,
				window: 4,
				undelivered: listed,
				deferred: 0,
				awaitingFence: false,
				unproven: [],
			}),
		} as unknown as Parameters<typeof policy.bind>[0]);
		await expect.poll(() => problems.list().length, { timeout: 10_000 }).toBe(1);
		expect(snapshots).toBe(1);
		// The list crosses the room worker as snapshot data.
		expect(v3RoomMoveNotice(structuredClone(problems.list()), words)).toBe(
			"Refused, because this room is full: block at (1, 2)."
		);
	} finally {
		policy.close();
	}
});

it("shows a move while its call waits, and not one that settles in time", async () => {
	vi.useFakeTimers();
	const shown: string[] = [];
	const problems = createV3RoomMoveProblems(() => shown.push(v3RoomMoveNotice(problems.list(), words)));
	await problems.watch(block(1), Promise.resolve());
	let refuse!: (error: Error) => void;
	const issued = problems.watch(block(2), new Promise<void>((_, reject) => (refuse = reject)));
	await vi.advanceTimersByTimeAsync(V3_ROOM_MOVE_WAIT_NOTICE_MS);
	expect(shown).toEqual(["Still waiting for the room to confirm: block at (2, 2)."]);
	refuse(new Error("the room gave up"));
	await expect(issued).rejects.toThrow("the room gave up");
	expect(shown.at(-1)).toBe("");
	expect(problems.list()).toEqual([]);
});

it("names the moves a failed save affects, and stays small", () => {
	const problems = createV3RoomMoveProblems(() => undefined);
	problems.unsaved(new V3RoomMovesUnsaved([block(1), block(1)], 0, "save-failed"));
	expect(v3RoomMoveNotice(problems.list(), words)).toBe(
		"This device could not save your latest changes, and they may be missing later: block at (1, 2). Reload the page to continue."
	);
	problems.clear();
	problems.unsaved(
		new V3RoomMovesUnsaved(
			Array.from({ length: 100 }, (_, x) => block(x)),
			0,
			"device-storage"
		)
	);
	expect(problems.list()).toHaveLength(32);
	expect(v3RoomMoveNotice(problems.list(), words)).toMatch(
		/no storage left .*: block at \(97, 2\), block at \(98, 2\), block at \(99, 2\) and others\. Free some space\./u
	);
	expect(v3RoomMoveNotice([], words)).toBe("");
});

it("does not show a call from before a clear", async () => {
	vi.useFakeTimers();
	const problems = createV3RoomMoveProblems(() => undefined);
	void problems.watch(block(1), new Promise(() => undefined));
	problems.clear();
	await vi.advanceTimersByTimeAsync(V3_ROOM_MOVE_WAIT_NOTICE_MS);
	expect(problems.list()).toEqual([]);
});

it("keeps every kind of problem when another kind has many", async () => {
	vi.useFakeTimers();
	const problems = createV3RoomMoveProblems(() => undefined);
	problems.unsaved(new V3RoomMovesUnsaved([block(1)], 0, "save-failed"));
	let settle!: () => void;
	void problems.watch(block(2), new Promise(() => undefined));
	const many = new Promise<void>((resolve) => (settle = resolve));
	for (let x = 0; x < 40; x += 1) void problems.watch(block(x), many);
	await vi.advanceTimersByTimeAsync(V3_ROOM_MOVE_WAIT_NOTICE_MS);
	settle();
	await vi.advanceTimersByTimeAsync(0);
	expect(problems.list().map(({ operation, reason }) => [operation.x, reason])).toEqual([
		[1, "save-failed"],
		[2, "waiting"],
	]);
});
