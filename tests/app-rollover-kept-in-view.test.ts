/* eslint-disable @typescript-eslint/explicit-function-return-type -- Test doubles keep the inferred shapes of the owners they stand in for. */
import type { V3RoomPendingLocalMove } from "@ts-drp/node/v3-room";
import { afterEach, expect, it } from "vitest";

import * as rollover from "../examples/v3-room/src/rollover.js";

// A move the policy refused for now and keeps (V3RoomNotReachingHost here) is not in the room, so only the
// policy can keep it on its author's screen: it hands the room its kept moves (setPendingLocalMoves) from the
// refusal until the room holds the move, a newer accepted one replaces it, or the policy moves to a new room.

const policies = new Set<rollover.V3RoomRolloverPolicy>();
afterEach(() => {
	for (const policy of policies) policy.close();
	policies.clear();
});

type Operation = Readonly<Record<string, unknown>>;
const paint = (id: string, x: number): Operation => Object.freeze({ kind: "paint", id, x });
const label = ({ operation, state }: V3RoomPendingLocalMove): string =>
	`${state === "issuing" ? "issuing " : ""}${String(operation.id)}@${String(operation.x)}`;

/** A room that refuses every move at the undelivered-move bound while `full`; its answers can be held. */
function boundedRoom() {
	let epoch = 3;
	let full = true;
	let hold: Promise<void> | undefined;
	const accepted: Operation[] = [];
	const shown: string[][] = [];
	const room = {
		authority: () =>
			({ epoch }) as unknown as ReturnType<
				NonNullable<Parameters<rollover.V3RoomRolloverPolicy["bind"]>[0]>["authority"]
			>,
		issue: async (operation: Operation) => {
			await hold;
			if (full)
				throw Object.assign(new Error("the undelivered moves are at the bound"), { name: "V3RoomLocalBacklogFull" });
			accepted.push(operation);
		},
		setPendingLocalMoves: (moves: readonly V3RoomPendingLocalMove[]) => void shown.push(moves.map(label)),
		settlementStatus: () => ({ epoch, unsettledEpochs: 0, window: 4, undelivered: [] }),
		sealEpoch: () => Promise.reject(new Error("members never seal")),
		adoptCreatorSuccessor: () => Promise.reject(new Error("members never adopt")),
		exportCreatorSuccessor: () => Promise.reject(new Error("members never export")),
	};
	return {
		room,
		accepted,
		shown,
		last: () => shown.at(-1) ?? [],
		install: (next: number) => (epoch = next),
		open: () => (full = false),
		holdUntil: (until: Promise<void> | undefined): void => {
			hold = until;
		},
	};
}

function memberPolicy(room: ReturnType<typeof boundedRoom>["room"], kept?: Promise<readonly Operation[]>) {
	const policy = (
		rollover.createV3RoomRolloverPolicy as (input: Record<string, unknown>) => rollover.V3RoomRolloverPolicy
	)({
		role: "member",
		budget: { movesPerAuthor: 7, idleMs: 10_000 },
		identity: (operation: Operation) => String(operation.id),
		hooks: {},
		...(kept === undefined ? {} : { kept }),
	});
	policies.add(policy);
	policy.bind(room);
	return policy;
}

async function until(done: () => boolean): Promise<void> {
	const deadline = performance.now() + 10_000;
	while (!done()) {
		if (performance.now() > deadline) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

it("moves refused as not reaching the host stay in the view until the room accepts each of them", async () => {
	const bounded = boundedRoom();
	const policy = memberPolicy(bounded.room);
	for (const move of [paint("a", 1), paint("b", 2)])
		await expect(policy.issue(move)).rejects.toBeInstanceOf(rollover.V3RoomNotReachingHost);
	expect(bounded.last()).toEqual(["a@1", "b@2"]);
	const listed = bounded.shown.length;
	bounded.open();
	bounded.install(4);
	await until(() => bounded.accepted.length === 2);
	await until(() => bounded.last().length === 0);
	// Listed until its own acceptance, one after the other: never both gone while one is still kept.
	const since = bounded.shown.slice(listed - 1).map((moves) => moves.filter((move) => !move.startsWith("issuing")));
	expect(since.filter((moves, index) => moves.join() !== since[index - 1]?.join())).toEqual([
		["a@1", "b@2"],
		["b@2"],
		[],
	]);
});

it("a newer move of the same cell takes the kept one's place when it is accepted, and not when it is refused", async () => {
	const bounded = boundedRoom();
	const policy = memberPolicy(bounded.room);
	await expect(policy.issue(paint("a", 1))).rejects.toBeInstanceOf(rollover.V3RoomNotReachingHost);
	let answer = (): void => undefined;
	bounded.holdUntil(new Promise((resolve) => (answer = resolve)));
	const issued = policy.issue(paint("a", 2));
	// While it is in flight the room is told which of the two is newer; only the kept one is shown.
	expect(bounded.last()).toEqual(["a@1", "issuing a@2"]);
	bounded.open();
	answer();
	await issued;
	expect(bounded.last()).toEqual([]);
	expect(bounded.shown.slice(-2).flat(), "the older one is never listed alone again").not.toContain("a@1");
	const refusing = boundedRoom();
	const other = memberPolicy(refusing.room);
	for (const move of [paint("a", 1), paint("a", 2)])
		await expect(other.issue(move)).rejects.toBeInstanceOf(rollover.V3RoomNotReachingHost);
	expect(refusing.last()).toEqual(["a@1", "a@2"]);
});

it("the kept moves of a room that moved are in the new room's view", async () => {
	const old = boundedRoom();
	const policy = memberPolicy(old.room);
	await expect(policy.issue(paint("a", 1))).rejects.toBeInstanceOf(rollover.V3RoomNotReachingHost);
	const target = boundedRoom();
	memberPolicy(target.room, policy.handOver());
	await until(() => target.shown.length > 0);
	expect(target.last()).toEqual(["a@1"]);
});
