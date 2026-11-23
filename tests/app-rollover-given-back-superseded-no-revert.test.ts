/* eslint-disable @typescript-eslint/explicit-function-return-type -- Test doubles keep the inferred shapes of the owners they stand in for. */
import { afterEach, expect, it } from "vitest";

import * as rollover from "../examples/v3-room/src/rollover.js";

// A superseded given-back move never brings an older placement back. A member places each block twice,
// and the room accepts both placements. The first placement's rows did not reach the creator inside the
// settlement window, so the room gives them back (settlementStatus().undelivered). The member is still
// behind ("not reaching the host"), which is when moves are given back at all.
//
// The given-back placement is older than the member's own newer accepted placement of the same block (the
// app's identity). Signed again, it lands after the newer placement: the block goes back to the older
// placement on the member's own screen, and on every replica once the row is admitted. The newer
// placement then has to be signed a second time to put it back. That second offer is a new move, so it
// waits for what the epoch's budget leaves and for the member to reach the host again. A member that
// falls behind is exactly the member that has given-back moves, so the newer placement can wait for many
// epochs, or for good. Seen in the Chromium Grid FPS gate at 4x CPU
// (.logs/realtime-resume-2026-11-10/permove-finish/runs/pmf/srcreuse-measure): 14-18
// V3RoomKeptMoveSuperseded per run, and member blocks at an older placement in both replicas after the run
// (missingInCreator / missingInMember, placementsRefused 0).
//
// The invariant: once a newer placement of a block is accepted, no older placement of that block is
// accepted after it. A superseded given-back move is accounted for (V3RoomKeptMoveSuperseded), and its
// record no longer holds a backlog slot.

const policies = new Set<{ close(): void }>();
afterEach(() => {
	for (const policy of policies) policy.close();
	policies.clear();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The policy is built as Grid builds it (examples/grid/src/v3-zone.ts): a placement's identity is its block.
const blockIdentity = (operation: Readonly<Record<string, unknown>>) =>
	operation.action === "placeBlock" ? `placeBlock\u0000${String(operation.id)}` : undefined;

type HandBack = { sourceSequence: number; intent: number };

/**
 * A member's room that accepts every move. Its settlement lists the given-back records until a move
 * carrying a record is accepted or the record is declined, and reports the member as behind while
 * `behind` is set.
 * @returns The room and its controls.
 */
function memberRoom() {
	const state = { epoch: 3, behind: true };
	const accepted: { operation: Readonly<Record<string, unknown>>; handBack: HandBack | undefined }[] = [];
	const listed = new Map<string, { handBack: HandBack; operations: Readonly<Record<string, unknown>>[] }>();
	const declined: HandBack[] = [];
	const key = (handBack: HandBack) => `${handBack.sourceSequence}:${handBack.intent}`;
	const room = {
		authority: () =>
			({ epoch: state.epoch }) as unknown as ReturnType<
				NonNullable<Parameters<rollover.V3RoomRolloverPolicy["bind"]>[0]>["authority"]
			>,
		issue: (operation: Readonly<Record<string, unknown>>, options?: { handBack?: HandBack }) => {
			accepted.push({ operation, handBack: options?.handBack });
			if (options?.handBack !== undefined) listed.delete(key(options.handBack));
			return Promise.resolve();
		},
		declineHandBack: (handBack: HandBack) => {
			const had = listed.delete(key(handBack));
			if (had) declined.push(handBack);
			return Promise.resolve({ kind: had ? ("declined" as const) : ("absent" as const), handBack });
		},
		settlementStatus: () => ({
			epoch: state.epoch,
			// Behind: two unsettled epochs of a four-epoch window (V3_ROOM_NOT_REACHING_HOST_MARGIN 2).
			unsettledEpochs: state.behind ? 2 : 0,
			window: 4,
			undelivered: [...listed.values()].map((given) => ({
				vertexDigest: "00".repeat(32),
				epoch: state.epoch - 4,
				handBack: given.handBack,
				operations: given.operations,
			})),
			deferred: 0,
			awaitingFence: false,
		}),
		sealEpoch: () => Promise.reject(new Error("members never seal")),
		adoptCreatorSuccessor: () => Promise.reject(new Error("members never adopt")),
		exportCreatorSuccessor: () => Promise.reject(new Error("members never export")),
	};
	return {
		room,
		state,
		accepted,
		listed,
		declined,
		giveBack: (sourceSequence: number, operation: Readonly<Record<string, unknown>>) =>
			listed.set(`${sourceSequence}:0`, { handBack: { sourceSequence, intent: 0 }, operations: [operation] }),
	};
}

function memberPolicy(reported: unknown[]) {
	const policy = (
		rollover.createV3RoomRolloverPolicy as (input: Record<string, unknown>) => rollover.V3RoomRolloverPolicy
	)({
		role: "member",
		// Grid's budget (examples/grid/src/rollover.ts GRID_ROLLOVER_BUDGET).
		budget: { movesPerAuthor: 7, idleMs: 30_000 },
		identity: blockIdentity,
		hooks: { onError: (error: unknown) => reported.push(error) },
	});
	policies.add(policy);
	return policy;
}

const placement = (block: number, x: number) =>
	Object.freeze({ action: "placeBlock", id: `b-${block}`, kind: x === 1 ? "stone" : "wood", x, y: block });

/**
 * Every block whose newest accepted placement was followed by an accepted older placement of it.
 * @param accepted - The room's accepted moves, in order.
 * @returns The reverted blocks with the order of their accepted placements.
 */
function reverts(accepted: readonly { operation: Readonly<Record<string, unknown>> }[]) {
	const out: string[] = [];
	const newest = new Map<string, number>();
	for (const { operation } of accepted) {
		const id = String(operation.id);
		const x = Number(operation.x);
		const prior = newest.get(id);
		if (prior !== undefined && x < prior) out.push(`${id}: (${prior}) then (${x})`);
		newest.set(id, Math.max(prior ?? x, x));
	}
	return out;
}

it("a superseded given-back move is never signed after the newer placement of its block, even for a moment", async () => {
	const { room, state, accepted, listed, declined, giveBack } = memberRoom();
	const reported: unknown[] = [];
	const policy = memberPolicy(reported);
	policy.bind(room);
	// Each block placed at x = 1 and then at x = 2: the x = 2 placement is the author's newest.
	for (let block = 0; block < 3; block++) {
		await policy.issue(placement(block, 1));
		await policy.issue(placement(block, 2));
	}
	state.epoch = 4;
	for (let block = 0; block < 3; block++) giveBack(10 + block, placement(block, 1));
	await sleep(3_000);
	expect(reverts(accepted), "no block is signed back to an older placement").toEqual([]);
	expect(listed.size, "no superseded record is left holding a backlog slot").toBe(0);
	expect(declined.map((handBack) => handBack.sourceSequence).sort()).toEqual([10, 11, 12]);
	const superseded = reported.filter(
		(error): error is rollover.V3RoomKeptMoveSuperseded => error instanceof rollover.V3RoomKeptMoveSuperseded
	);
	expect(
		superseded.map((error) => ({ operation: error.operation, by: error.supersededBy, givenBack: error.givenBack })),
		"each superseded given-back move is accounted for with the newer placement that stands in its place"
	).toEqual([0, 1, 2].map((block) => ({ operation: placement(block, 1), by: placement(block, 2), givenBack: true })));
	expect(policy.status().kept, "nothing is left kept").toEqual([]);
}, 30_000);

it("while the member is behind, a block never stays on an older placement across epochs", async () => {
	const { room, state, accepted, giveBack } = memberRoom();
	const reported: unknown[] = [];
	const policy = memberPolicy(reported);
	policy.bind(room);
	// Seven blocks, each placed twice and accepted; all seven first placements are given back while the
	// member is behind. Seven is Grid's per-author budget, the kept re-offers an epoch leaves room for.
	for (let block = 0; block < 7; block++) {
		await policy.issue(placement(block, 1));
		await policy.issue(placement(block, 2));
	}
	const lastOf = () => {
		const last = new Map<string, number>();
		for (const { operation } of accepted) last.set(String(operation.id), Number(operation.x));
		return last;
	};
	for (let block = 0; block < 7; block++) giveBack(20 + block, placement(block, 1));
	// The member stays behind for three installs.
	for (let next = 4; next <= 6; next++) {
		state.epoch = next;
		await sleep(2_500);
		const older = [...lastOf()].filter(([, x]) => x !== 2).map(([id]) => id);
		expect(older, `at epoch ${next}, every block is on its newest placement on the member's own replica`).toEqual([]);
	}
	expect(policy.status().kept, "nothing is left kept").toEqual([]);
}, 30_000);

it("after a reload, the room's supersededBy declines a superseded given-back move and signs nothing", async () => {
	const { room, accepted, listed, declined } = memberRoom();
	// A reloaded page: this policy has no history; only the room's durable listing names the newer move.
	const older = placement(0, 1);
	const newer = placement(0, 2);
	const status = room.settlementStatus;
	room.settlementStatus = () => {
		const current = status();
		return {
			...current,
			undelivered: current.undelivered.map((given) => ({
				...given,
				supersededBy: { authorSequence: 9, operation: newer },
			})),
		};
	};
	listed.set("8:0", { handBack: { sourceSequence: 8, intent: 0 }, operations: [older] });
	const reported: unknown[] = [];
	const policy = memberPolicy(reported);
	policy.bind(room);
	await sleep(3_000);
	expect(accepted, "nothing is signed: the newer move is carried by its own row").toEqual([]);
	expect(declined).toEqual([{ sourceSequence: 8, intent: 0 }]);
	expect(listed.size).toBe(0);
	expect(reported.filter((error) => error instanceof rollover.V3RoomKeptMoveSuperseded)).toHaveLength(1);
	expect(policy.status().kept).toEqual([]);
}, 30_000);

it("after a reload, a supersededBy that carries the move itself is no supersession: the move is offered with its record", async () => {
	const { room, accepted, listed, declined } = memberRoom();
	const older = placement(0, 1);
	const status = room.settlementStatus;
	// A stale carrier row of the same move (track 46 known issue): the same operation, a later sequence.
	room.settlementStatus = () => {
		const current = status();
		return {
			...current,
			undelivered: current.undelivered.map((given) => ({
				...given,
				supersededBy: { authorSequence: 9, operation: { ...older } },
			})),
		};
	};
	listed.set("8:0", { handBack: { sourceSequence: 8, intent: 0 }, operations: [older] });
	const reported: unknown[] = [];
	const policy = memberPolicy(reported);
	policy.bind(room);
	await sleep(3_000);
	expect(declined, "the move is never declined").toEqual([]);
	expect(
		accepted.map((move) => ({ operation: move.operation, handBack: move.handBack })),
		"offered once, with its record"
	).toEqual([{ operation: older, handBack: { sourceSequence: 8, intent: 0 } }]);
	expect(reported.filter((error) => error instanceof rollover.V3RoomKeptMoveSuperseded)).toEqual([]);
}, 30_000);
