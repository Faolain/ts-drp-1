import { afterEach, expect, it } from "vitest";

import {
	createV3RoomRolloverPolicy,
	V3RoomKeptMoveSuperseded,
	V3RoomNotReachingHost,
	type V3RoomRolloverPolicy,
	V3RoomSuccessorUnavailable,
} from "../examples/v3-room/src/rollover.js";

// The room moves to a new one while its policy keeps moves the old room refused. The new room's policy takes
// them over: each is kept there as any kept move is, and reaches the new room once, in order.

type Operation = Readonly<Record<string, unknown>>;
type Room = Parameters<V3RoomRolloverPolicy["bind"]>[0];
const policies = new Set<V3RoomRolloverPolicy>();
afterEach(() => {
	for (const policy of policies) policy.close();
	policies.clear();
});

const paint = (id: string, at = 0): Operation => ({ action: "paint", id, at });
const refusal = (message: string, name = "Error"): Error => Object.assign(new Error(message), { name });
const backlogFull = (): Error => refusal("the member's undelivered moves fill the backlog", "V3RoomLocalBacklogFull");
const diskFull = (): Error => refusal("the disk is full", "QuotaExceededError");

/**
 * A member's room that answers each offer with `answer`.
 * @param answer - Resolves to accept the offer, rejects to refuse it.
 * @returns The room, what it accepted, and a way to set its epoch.
 */
function memberRoom(answer: (operation: Operation) => Promise<void>): {
	room: Room;
	accepted: Operation[];
	install(epoch: number): void;
} {
	let epoch = 0;
	const accepted: Operation[] = [];
	const room = {
		authority: () => ({ epoch }),
		issue: async (operation: Operation) => {
			await answer(operation);
			accepted.push(operation);
		},
		settlementStatus: () => ({ epoch, unsettledEpochs: 0, window: 4, undelivered: [] }),
	} as unknown as Room;
	return { room, accepted, install: (next) => (epoch = next) };
}

function open(errors: unknown[] = [], kept?: ReturnType<V3RoomRolloverPolicy["handOver"]>): V3RoomRolloverPolicy {
	const policy = createV3RoomRolloverPolicy({
		role: "member",
		budget: { movesPerAuthor: 50, idleMs: 60_000 },
		identity: (operation) => String(operation.id),
		hooks: { onError: (error) => errors.push(error) },
		...(kept === undefined ? {} : { kept }),
	});
	policies.add(policy);
	return policy;
}

/**
 * A policy whose room refused these moves at its backlog bound.
 * @param moves - The moves, in the order the page asked for them.
 * @returns The policy and its room; the room accepts everything from now on.
 */
async function keeping(
	moves: readonly Operation[]
): Promise<{ policy: V3RoomRolloverPolicy } & ReturnType<typeof memberRoom>> {
	let answer = (): Promise<void> => Promise.reject(backlogFull());
	const old = memberRoom(() => answer());
	const policy = open();
	policy.bind(old.room);
	for (const move of moves) await expect(policy.issue(move)).rejects.toBeInstanceOf(V3RoomNotReachingHost);
	expect(policy.status().kept).toEqual(moves);
	answer = (): Promise<void> => Promise.resolve();
	return { policy, ...old };
}

it.each([
	["its disk is full", diskFull, "abc"],
	["it does not take the member's moves yet", backlogFull, "abc"],
	// As for any kept move: only the refused one waits for a later epoch.
	["it refuses one for another reason", (): Error => new TypeError("one-off"), "bca"],
])("kept moves reach the new room once when at first %s", async (_name, refuse, order) => {
	const moves = [paint("a"), paint("b"), paint("c")];
	const old = await keeping(moves);
	let refusals = 0;
	const next = memberRoom(() => (refusals++ === 0 ? Promise.reject(refuse()) : Promise.resolve()));
	const policy = open([], old.policy.handOver());
	policy.bind(next.room);
	await expect.poll(() => refusals, { timeout: 5_000 }).toBeGreaterThan(0);
	next.install(1);
	await expect.poll(() => next.accepted.length, { timeout: 5_000 }).toBe(3);
	expect(next.accepted.map(({ id }) => id).join("")).toBe(order);
	await expect.poll(() => policy.status().kept).toEqual([]);
	expect(old.accepted).toEqual([]);
});

it("kept moves are offered in the new room's first epoch, once its session is bound", async () => {
	const moves = [paint("a"), paint("b")];
	const old = await keeping(moves);
	const next = memberRoom(() => Promise.resolve());
	const errors: unknown[] = [];
	const policy = open(errors, old.policy.handOver());
	await expect.poll(() => policy.status().kept).toEqual(moves);
	await new Promise((resolve) => setTimeout(resolve, 1_000));
	expect(errors).toEqual([]);
	policy.bind(next.room);
	await expect.poll(() => next.accepted, { timeout: 5_000 }).toEqual(moves);
});

it.each([true, false])(
	"a kept move in flight when the room moves is sent once (taken by the old room: %s)",
	async (taken) => {
		const moves = [paint("a"), paint("b")];
		let offered = false;
		let settle!: () => void;
		const held = new Promise<void>((resolve, reject) => {
			settle = taken ? resolve : (): void => reject(new TypeError("v3 room terminal source cannot issue operations"));
		});
		let refusing = true;
		const source = memberRoom(() => {
			if (refusing) return Promise.reject(backlogFull());
			offered = true;
			return held;
		});
		const first = open();
		first.bind(source.room);
		for (const move of moves) await first.issue(move).catch(() => undefined);
		refusing = false;
		source.install(1);
		await expect.poll(() => offered, { timeout: 5_000 }).toBe(true);
		const next = memberRoom(() => Promise.resolve());
		const policy = open([], first.handOver());
		policy.bind(next.room);
		settle();
		await expect.poll(() => next.accepted, { timeout: 5_000 }).toEqual(taken ? [moves[1]] : moves);
		expect(source.accepted).toEqual(taken ? [moves[0]] : []);
	}
);

it("a move asked for in the new room stands before an older kept one of the same thing", async () => {
	const old = await keeping([paint("a", 1), paint("b", 1)]);
	const next = memberRoom(() => Promise.resolve());
	const errors: unknown[] = [];
	const policy = open(errors, old.policy.handOver());
	policy.bind(next.room);
	await policy.issue(paint("a", 2));
	await expect.poll(() => next.accepted, { timeout: 5_000 }).toEqual([paint("a", 2), paint("b", 1)]);
	expect(errors.map((error) => error instanceof V3RoomKeptMoveSuperseded)).toEqual([true]);
});

it("kept moves follow a second move of the room, also one the old room took a newer one of", async () => {
	const old = await keeping([paint("a", 1), paint("b", 1)]);
	await old.policy.issue(paint("a", 2));
	const between = open([], old.policy.handOver());
	const next = memberRoom(() => Promise.resolve());
	const policy = open([], between.handOver());
	policy.bind(next.room);
	await expect.poll(() => next.accepted, { timeout: 5_000 }).toEqual([paint("b", 1)]);
	expect(old.accepted).toEqual([paint("a", 2)]);
});

it("a move waiting for the old room's next epoch when the room moves is kept in the new one", async () => {
	const source = memberRoom(() => Promise.reject(new Error("MAINTENANCE_PROOF_CAPACITY")));
	const first = open();
	first.bind(source.room);
	const waiting = first.issue(paint("a"));
	await expect.poll(() => first.waiting()).toBe(1);
	const next = memberRoom(() => Promise.resolve());
	const policy = open([], first.handOver());
	policy.bind(next.room);
	await expect(waiting).rejects.toBeInstanceOf(V3RoomSuccessorUnavailable);
	await expect.poll(() => next.accepted, { timeout: 5_000 }).toEqual([paint("a")]);
});
