/* eslint-disable @typescript-eslint/explicit-function-return-type -- Test doubles keep the inferred shapes of the owners they stand in for. */
import { afterEach, expect, it } from "vitest";

import * as rollover from "../examples/v3-room/src/rollover.js";

// Author order across a hand-back. A member places block "b-1" at (1, 0) and then at (2, 0); the room
// accepts both. The first placement's rows never reached the creator inside the settlement window, so
// the room gives that move back (settlementStatus().undelivered) for the application to offer again as a
// new move. Offering it again now would sign the OLDER placement after the newer one: every replica
// would converge on (1, 0), and the member's latest accepted placement (2, 0) would be lost although
// both calls succeeded. Seen in the browser Grid FPS run (browser-app-fps.pw.ts): member block ids end
// at an older placement in both replicas.
//
// The invariant: once the room has moved on, the member's last accepted operation for a block id is
// its newest placement of that id.

const policies = new Set<{ close(): void }>();
afterEach(() => {
	for (const policy of policies) policy.close();
	policies.clear();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The policy is built as Grid builds it (examples/grid/src/v3-zone.ts): a placement's identity is its block.
const blockIdentity = (operation: Readonly<Record<string, unknown>>) =>
	operation.action === "placeBlock" ? `placeBlock\u0000${String(operation.id)}` : undefined;

/**
 * A member's room. It accepts every move; once `giveBack` is called its settlement lists the given
 * operation (one durable hand-back record) until a move carrying that record is accepted.
 * @returns The room, its accepted moves, the hand-back, and its install.
 */
function memberRoom() {
	let epoch = 3;
	const accepted: { operation: Readonly<Record<string, unknown>>; handBack: unknown }[] = [];
	const declined: { sourceSequence: number; intent: number }[] = [];
	let listed:
		| { handBack: { sourceSequence: number; intent: number }; operation: Readonly<Record<string, unknown>> }
		| undefined;
	const room = {
		authority: () =>
			({ epoch }) as unknown as ReturnType<
				NonNullable<Parameters<rollover.V3RoomRolloverPolicy["bind"]>[0]>["authority"]
			>,
		issue: (
			operation: Readonly<Record<string, unknown>>,
			options?: { handBack?: { sourceSequence: number; intent: number } }
		) => {
			accepted.push({ operation, handBack: options?.handBack });
			if (
				listed !== undefined &&
				options?.handBack !== undefined &&
				options.handBack.sourceSequence === listed.handBack.sourceSequence &&
				options.handBack.intent === listed.handBack.intent
			)
				listed = undefined;
			return Promise.resolve();
		},
		// The room's decline of a given-back move (V3RoomSession.declineHandBack): drops an unconsumed record.
		declineHandBack: (handBack: { sourceSequence: number; intent: number }) => {
			const had =
				listed !== undefined &&
				handBack.sourceSequence === listed.handBack.sourceSequence &&
				handBack.intent === listed.handBack.intent;
			if (had) {
				declined.push(handBack);
				listed = undefined;
			}
			return Promise.resolve({ kind: had ? ("declined" as const) : ("absent" as const), handBack });
		},
		settlementStatus: () => ({
			epoch,
			unsettledEpochs: 0,
			window: 4,
			undelivered:
				listed === undefined
					? []
					: [
							{
								vertexDigest: "00".repeat(32),
								epoch: epoch - 4,
								handBack: listed.handBack,
								operations: [listed.operation],
							},
						],
			deferred: 0,
			awaitingFence: false,
		}),
		sealEpoch: () => Promise.reject(new Error("members never seal")),
		adoptCreatorSuccessor: () => Promise.reject(new Error("members never adopt")),
		exportCreatorSuccessor: () => Promise.reject(new Error("members never export")),
	};
	return {
		room,
		accepted,
		giveBack: (operation: Readonly<Record<string, unknown>>) =>
			(listed = { handBack: { sourceSequence: 7, intent: 0 }, operation }),
		listed: () => listed,
		declined,
		install: (next: number) => (epoch = next),
	};
}

it("a given-back move never lands after a newer accepted move of the same block id", async () => {
	const { room, accepted, giveBack, install } = memberRoom();
	const policy = (
		rollover.createV3RoomRolloverPolicy as (input: Record<string, unknown>) => rollover.V3RoomRolloverPolicy
	)({
		role: "member",
		budget: { movesPerAuthor: 7, idleMs: 10_000 },
		identity: blockIdentity,
	});
	policies.add(policy);
	policy.bind(room);
	const older = Object.freeze({ action: "placeBlock", id: "b-1", kind: "stone", x: 1, y: 0 });
	const newer = Object.freeze({ action: "placeBlock", id: "b-1", kind: "wood", x: 2, y: 0 });
	await policy.issue(older);
	await policy.issue(newer);
	// The older placement's rows never reached the creator inside the window: the room gives it back.
	giveBack(older);
	// The policy polls the settlement every second; then the room moves on, epoch by epoch.
	await sleep(1_500);
	for (let next = 4; next <= 6; next++) {
		install(next);
		await sleep(1_500);
	}
	const ofBlock = accepted.filter((move) => move.operation.id === "b-1").map((move) => move.operation);
	expect(ofBlock.at(-1), "the member's last accepted operation for b-1 is its newest placement").toEqual(newer);
}, 30_000);

it("a kept move never lands after a newer accepted move of the same block id", async () => {
	const { room, accepted, install } = memberRoom();
	// The room refuses the first placement up front (its undelivered moves fill the backlog); the policy
	// keeps it for a later epoch. The next placement of the same block is accepted.
	const issue = room.issue;
	let refusedOnce = false;
	room.issue = (operation, options) => {
		if (!refusedOnce) {
			refusedOnce = true;
			const refusal = new Error("v3 room local backlog is full: 64 of 64 own moves are not reaching the host");
			refusal.name = "V3RoomLocalBacklogFull";
			return Promise.reject(refusal);
		}
		return issue(operation, options);
	};
	const policy = (
		rollover.createV3RoomRolloverPolicy as (input: Record<string, unknown>) => rollover.V3RoomRolloverPolicy
	)({
		role: "member",
		budget: { movesPerAuthor: 7, idleMs: 10_000 },
		identity: blockIdentity,
	});
	policies.add(policy);
	policy.bind(room);
	const older = Object.freeze({ action: "placeBlock", id: "b-2", kind: "stone", x: 1, y: 0 });
	const newer = Object.freeze({ action: "placeBlock", id: "b-2", kind: "wood", x: 2, y: 0 });
	await expect(policy.issue(older)).rejects.toThrow(rollover.V3RoomNotReachingHost);
	await policy.issue(newer);
	for (let next = 4; next <= 6; next++) {
		install(next);
		await sleep(1_500);
	}
	const ofBlock = accepted.filter((move) => move.operation.id === "b-2").map((move) => move.operation);
	expect(ofBlock.at(-1), "the member's last accepted operation for b-2 is its newest placement").toEqual(newer);
}, 30_000);

it("a superseded kept or given-back move is accounted for (V3RoomKeptMoveSuperseded), never silently dropped", async () => {
	const { room, accepted, giveBack, install } = memberRoom();
	const issue = room.issue;
	let refusedOnce = false;
	room.issue = (operation, options) => {
		if (operation.id === "b-4" && !refusedOnce) {
			refusedOnce = true;
			const refusal = new Error("v3 room local backlog is full: 64 of 64 own moves are not reaching the host");
			refusal.name = "V3RoomLocalBacklogFull";
			return Promise.reject(refusal);
		}
		return issue(operation, options);
	};
	const reported: unknown[] = [];
	const policy = (
		rollover.createV3RoomRolloverPolicy as (input: Record<string, unknown>) => rollover.V3RoomRolloverPolicy
	)({
		role: "member",
		budget: { movesPerAuthor: 7, idleMs: 10_000 },
		identity: blockIdentity,
		hooks: { onError: (error: unknown) => reported.push(error) },
	});
	policies.add(policy);
	policy.bind(room);
	const givenOlder = Object.freeze({ action: "placeBlock", id: "b-3", kind: "stone", x: 1, y: 0 });
	const givenNewer = Object.freeze({ action: "placeBlock", id: "b-3", kind: "wood", x: 2, y: 0 });
	const keptOlder = Object.freeze({ action: "placeBlock", id: "b-4", kind: "stone", x: 3, y: 0 });
	const keptNewer = Object.freeze({ action: "placeBlock", id: "b-4", kind: "wood", x: 4, y: 0 });
	await policy.issue(givenOlder);
	await policy.issue(givenNewer);
	await expect(policy.issue(keptOlder)).rejects.toThrow(rollover.V3RoomNotReachingHost);
	await policy.issue(keptNewer);
	giveBack(givenOlder);
	await sleep(1_500);
	for (let next = 4; next <= 6; next++) {
		install(next);
		await sleep(1_500);
	}
	const superseded = reported.filter(
		(error): error is rollover.V3RoomKeptMoveSuperseded => error instanceof rollover.V3RoomKeptMoveSuperseded
	);
	expect(
		superseded.map((error) => ({ operation: error.operation, by: error.supersededBy, givenBack: error.givenBack })),
		"each superseded move is reported with the newer move that stands in its place"
	).toEqual(
		expect.arrayContaining([
			{ operation: givenOlder, by: givenNewer, givenBack: true },
			{ operation: keptOlder, by: keptNewer, givenBack: false },
		])
	);
	expect(superseded).toHaveLength(2);
	expect(policy.status().kept, "nothing is left kept").toEqual([]);
	for (const [id, newest] of [
		["b-3", givenNewer],
		["b-4", keptNewer],
	] as const)
		expect(
			accepted
				.filter((move) => move.operation.id === id)
				.map((move) => move.operation)
				.at(-1),
			`the author's final state for ${id} lands last`
		).toEqual(newest);
}, 30_000);

it("a superseded given-back move signs nothing: its record is declined and the newer move is signed once", async () => {
	const { room, accepted, giveBack, install, listed, declined } = memberRoom();
	let epoch = 3;
	const acceptedIn = new Map<Readonly<Record<string, unknown>>, number[]>();
	const issue = room.issue;
	room.issue = (operation, options) => {
		acceptedIn.set(operation, [...(acceptedIn.get(operation) ?? []), epoch]);
		return issue(operation, options);
	};
	const reported: unknown[] = [];
	const policy = (
		rollover.createV3RoomRolloverPolicy as (input: Record<string, unknown>) => rollover.V3RoomRolloverPolicy
	)({
		role: "member",
		// One kept re-offer per epoch: a superseded given-back move must not depend on it.
		budget: { movesPerAuthor: 1, idleMs: 10_000 },
		identity: blockIdentity,
		hooks: { onError: (error: unknown) => reported.push(error) },
	});
	policies.add(policy);
	policy.bind(room);
	const older = Object.freeze({ action: "placeBlock", id: "b-5", kind: "stone", x: 1, y: 0 });
	const newer = Object.freeze({ action: "placeBlock", id: "b-5", kind: "wood", x: 2, y: 0 });
	await policy.issue(older);
	await policy.issue(newer);
	giveBack(older);
	await sleep(1_500);
	for (let next = 4; next <= 6; next++) {
		epoch = next;
		install(next);
		await sleep(1_500);
	}
	expect(
		accepted.slice(2).map((move) => move.operation),
		"nothing is signed again: no older row after the newer one"
	).toEqual([]);
	expect(acceptedIn.get(older), "the given-back move: issued once, at 3").toEqual([3]);
	expect(acceptedIn.get(newer), "the newer move is signed once, at 3").toEqual([3]);
	expect(listed(), "the superseded record no longer holds a backlog slot").toBeUndefined();
	expect(declined, "the superseded record is declined").toEqual([{ sourceSequence: 7, intent: 0 }]);
	expect(
		reported.filter((error) => error instanceof rollover.V3RoomKeptMoveSuperseded),
		"the superseded given-back move is reported once"
	).toHaveLength(1);
	expect(policy.status().kept, "nothing is left kept").toEqual([]);
}, 30_000);

// A member's install holds its new moves (packages/node/src/v3-room.ts holdIssue) and, once it settles,
// issues them in logical-time order: the order the room was asked for them. A held move is accepted, but
// its issue() has not resolved yet. Seen in the browser Grid FPS run at 4x CPU on the own-move overlay
// (.logs/realtime-resume-2026-11-10/own-overlay-c5/diag4x-1-m16-trace.txt): m-16's newer placement was
// held by an install when its older given-back placement was offered again; the install signed the newer
// one, then the given-back one after it, and both replicas showed the older placement for ~3 minutes
// until the record was declined. A given-back move is older than every move asked in this session, so
// while a newer move of its identity is in flight it signs nothing; once those settle it is declined
// (superseded) if a newer move landed or is kept, else offered.
function holdingRoom() {
	const member = memberRoom();
	const issue = member.room.issue;
	const held: { operation: Readonly<Record<string, unknown>>; release(): void }[] = [];
	let holding = false;
	member.room.issue = (operation, options) => {
		if (!holding) return issue(operation, options);
		return new Promise<void>((resolve, reject) => {
			held.push({
				operation,
				release: () => {
					issue(operation, options).then(resolve, reject);
				},
			});
		});
	};
	return {
		...member,
		held,
		hold: () => (holding = true),
		// The install settles: its held moves are issued in the order they were asked for.
		release: () => {
			holding = false;
			for (const move of held.splice(0)) move.release();
		},
	};
}

const waitFor = async (condition: () => boolean, label: string, ms = 10_000) => {
	const started = Date.now();
	while (!condition()) {
		if (Date.now() - started > ms) throw new Error(`timed out waiting for ${label}`);
		await sleep(20);
	}
};

const supersededReports = (reported: unknown[]) =>
	reported
		.filter((error): error is rollover.V3RoomKeptMoveSuperseded => error instanceof rollover.V3RoomKeptMoveSuperseded)
		.map((error) => ({ operation: error.operation, by: error.supersededBy, givenBack: error.givenBack }));

it("a given-back move listed while a newer move of its block is held by an install signs nothing", async () => {
	const { room, accepted, giveBack, install, held, hold, release, listed, declined } = holdingRoom();
	const reported: unknown[] = [];
	const policy = (
		rollover.createV3RoomRolloverPolicy as (input: Record<string, unknown>) => rollover.V3RoomRolloverPolicy
	)({
		role: "member",
		budget: { movesPerAuthor: 7, idleMs: 10_000 },
		identity: blockIdentity,
		hooks: { onError: (error: unknown) => reported.push(error) },
	});
	policies.add(policy);
	policy.bind(room);
	const older = Object.freeze({ action: "placeBlock", id: "b-6", kind: "stone", x: 1, y: 0 });
	const newer = Object.freeze({ action: "placeBlock", id: "b-6", kind: "wood", x: 2, y: 0 });
	await policy.issue(older);
	// An install begins: the newer placement is accepted by the room and held until the install settles.
	hold();
	const newerIssued = policy.issue(newer);
	// Meanwhile the older placement's rows expire from the settlement window: the room gives it back, and
	// the policy handles it (one settlement poll and one kept poll, ~2 s) before the newer placement's
	// issue() has resolved.
	giveBack(older);
	await sleep(2_500);
	expect(
		held.map((move) => move.operation),
		"the given-back move signs nothing while a newer move of its block is in flight"
	).toEqual([newer]);
	expect(policy.status().kept, "the given-back move waits, still listed for the page").toContain(older);
	release();
	await newerIssued;
	for (let next = 4; next <= 6; next++) {
		install(next);
		await sleep(1_500);
	}
	expect(
		accepted.filter((move) => move.operation.id === "b-6").map((move) => move.operation),
		"nothing older is signed after the newer placement: each placement is signed once"
	).toEqual([older, newer]);
	expect(declined, "the superseded record is declined").toEqual([{ sourceSequence: 7, intent: 0 }]);
	expect(listed(), "the superseded record no longer holds a backlog slot").toBeUndefined();
	expect(supersededReports(reported), "the given-back move is reported superseded by the newer move, once").toEqual([
		{ operation: older, by: newer, givenBack: true },
	]);
	expect(policy.status().kept, "nothing is left kept").toEqual([]);
}, 30_000);

it("a newer move asked while a given-back move waits behind an in-flight move lands last; the given-back move signs nothing", async () => {
	const { room, accepted, giveBack, install, held, hold, release, listed, declined } = holdingRoom();
	const reported: unknown[] = [];
	const policy = (
		rollover.createV3RoomRolloverPolicy as (input: Record<string, unknown>) => rollover.V3RoomRolloverPolicy
	)({
		role: "member",
		budget: { movesPerAuthor: 7, idleMs: 10_000 },
		identity: blockIdentity,
		hooks: { onError: (error: unknown) => reported.push(error) },
	});
	policies.add(policy);
	policy.bind(room);
	const oldest = Object.freeze({ action: "placeBlock", id: "b-7", kind: "stone", x: 0, y: 0 });
	const older = Object.freeze({ action: "placeBlock", id: "b-7", kind: "wood", x: 1, y: 0 });
	const newest = Object.freeze({ action: "placeBlock", id: "b-7", kind: "glass", x: 2, y: 0 });
	await policy.issue(oldest);
	// An install begins and holds the next placement; the oldest placement is given back meanwhile.
	hold();
	const olderIssued = policy.issue(older);
	giveBack(oldest);
	await sleep(2_500);
	// The page places the block again while the given-back move still waits; the install holds it too.
	const newestIssued = policy.issue(newest);
	await waitFor(() => held.some((move) => move.operation === newest), "the newest placement held");
	expect(
		held.map((move) => move.operation),
		"the given-back move signs nothing while newer moves of its block are in flight"
	).toEqual([older, newest]);
	release();
	await Promise.all([olderIssued, newestIssued]);
	for (let next = 4; next <= 6; next++) {
		install(next);
		await sleep(1_500);
	}
	const ofBlock = accepted.filter((move) => move.operation.id === "b-7").map((move) => move.operation);
	expect(ofBlock.at(-1), "the member's last accepted operation for b-7 is its newest placement").toEqual(newest);
	expect(ofBlock, "nothing older is signed after a newer placement: each placement is signed once").toEqual([
		oldest,
		older,
		newest,
	]);
	expect(declined, "the superseded record is declined").toEqual([{ sourceSequence: 7, intent: 0 }]);
	expect(listed(), "the superseded record no longer holds a backlog slot").toBeUndefined();
	expect(
		supersededReports(reported),
		"the given-back move is reported superseded by the last accepted placement, once"
	).toEqual([{ operation: oldest, by: newest, givenBack: true }]);
	expect(policy.status().kept, "nothing is left kept").toEqual([]);
}, 30_000);

it("a kept move offered while a newer move of its block is held by an install signs nothing", async () => {
	const { room, accepted, install, held, hold, release } = holdingRoom();
	const issue = room.issue;
	let refusedOnce = false;
	room.issue = (operation, options) => {
		if (!refusedOnce) {
			refusedOnce = true;
			const refusal = new Error("v3 room local backlog is full: 64 of 64 own moves are not reaching the host");
			refusal.name = "V3RoomLocalBacklogFull";
			return Promise.reject(refusal);
		}
		return issue(operation, options);
	};
	const reported: unknown[] = [];
	const policy = (
		rollover.createV3RoomRolloverPolicy as (input: Record<string, unknown>) => rollover.V3RoomRolloverPolicy
	)({
		role: "member",
		budget: { movesPerAuthor: 7, idleMs: 10_000 },
		identity: blockIdentity,
		hooks: { onError: (error: unknown) => reported.push(error) },
	});
	policies.add(policy);
	policy.bind(room);
	const older = Object.freeze({ action: "placeBlock", id: "b-8", kind: "stone", x: 1, y: 0 });
	const newer = Object.freeze({ action: "placeBlock", id: "b-8", kind: "wood", x: 2, y: 0 });
	await expect(policy.issue(older)).rejects.toThrow(rollover.V3RoomNotReachingHost);
	// The room moves on and an install begins: the newer placement is held; the kept older placement is
	// handled (one kept poll) before the newer placement's issue() has resolved.
	install(4);
	hold();
	const newerIssued = policy.issue(newer);
	await sleep(2_500);
	expect(
		held.map((move) => move.operation),
		"the kept move signs nothing while a newer move of its block is in flight"
	).toEqual([newer]);
	expect(policy.status().kept, "the kept move waits, still listed for the page").toContain(older);
	release();
	await newerIssued;
	for (let next = 5; next <= 7; next++) {
		install(next);
		await sleep(1_500);
	}
	expect(
		accepted.filter((move) => move.operation.id === "b-8").map((move) => move.operation),
		"the older placement is never signed: only the newer one is"
	).toEqual([newer]);
	expect(supersededReports(reported), "the kept move is reported superseded by the newer move, once").toEqual([
		{ operation: older, by: newer, givenBack: false },
	]);
	expect(policy.status().kept, "nothing is left kept").toEqual([]);
}, 30_000);

// Two placements of a block, both refused up front (the member's backlog is full) and kept. Offered again,
// the older one would be signed and then overwritten by the newer one: every replica shows the older
// placement until the newer one lands, which waits for the member to reach the host again (epochs, when it
// is behind). The newer kept placement stands in its place: the older one is declined, typed.
const refusingRoom = (refusals: number) => {
	const member = memberRoom();
	const issue = member.room.issue;
	let refused = 0;
	member.room.issue = (operation, options) => {
		if (refused < refusals) {
			refused++;
			const refusal = new Error("v3 room local backlog is full: 64 of 64 own moves are not reaching the host");
			refusal.name = "V3RoomLocalBacklogFull";
			return Promise.reject(refusal);
		}
		return issue(operation, options);
	};
	return member;
};

it("an older kept placement overwritten before it was signed is declined (superseded by the newer kept one), never signed", async () => {
	const { room, accepted, install } = refusingRoom(2);
	const reported: unknown[] = [];
	const policy = (
		rollover.createV3RoomRolloverPolicy as (input: Record<string, unknown>) => rollover.V3RoomRolloverPolicy
	)({
		role: "member",
		budget: { movesPerAuthor: 7, idleMs: 10_000 },
		identity: blockIdentity,
		hooks: { onError: (error: unknown) => reported.push(error) },
	});
	policies.add(policy);
	policy.bind(room);
	const older = Object.freeze({ action: "placeBlock", id: "b-9", kind: "stone", x: 1, y: 0 });
	const newer = Object.freeze({ action: "placeBlock", id: "b-9", kind: "wood", x: 2, y: 0 });
	await expect(policy.issue(older)).rejects.toThrow(rollover.V3RoomNotReachingHost);
	await expect(policy.issue(newer)).rejects.toThrow(rollover.V3RoomNotReachingHost);
	expect(policy.status().kept).toEqual([older, newer]);
	for (let next = 4; next <= 6; next++) {
		install(next);
		await sleep(1_500);
	}
	expect(
		accepted.map((move) => move.operation),
		"only the newer placement is signed: the older one is never signed then overwritten"
	).toEqual([newer]);
	expect(supersededReports(reported), "the older kept placement exits typed, superseded by the newer one").toEqual([
		{ operation: older, by: newer, givenBack: false },
	]);
	expect(policy.status().kept, "nothing is left kept").toEqual([]);
}, 30_000);

it("without a declared identity (Canvas, Chat) no kept move is judged superseded: each is signed, in order", async () => {
	const { room, accepted, install } = refusingRoom(2);
	const reported: unknown[] = [];
	const policy = (
		rollover.createV3RoomRolloverPolicy as (input: Record<string, unknown>) => rollover.V3RoomRolloverPolicy
	)({
		role: "member",
		budget: { movesPerAuthor: 7, idleMs: 10_000 },
		hooks: { onError: (error: unknown) => reported.push(error) },
	});
	policies.add(policy);
	policy.bind(room);
	const first = Object.freeze({ action: "message", clientOperationId: "c-1", text: "one" });
	const second = Object.freeze({ action: "message", clientOperationId: "c-2", text: "two" });
	await expect(policy.issue(first)).rejects.toThrow(rollover.V3RoomNotReachingHost);
	await expect(policy.issue(second)).rejects.toThrow(rollover.V3RoomNotReachingHost);
	for (let next = 4; next <= 6; next++) {
		install(next);
		await sleep(1_500);
	}
	expect(
		accepted.map((move) => move.operation),
		"both kept moves are signed, in the order asked"
	).toEqual([first, second]);
	expect(supersededReports(reported), "nothing is judged superseded").toEqual([]);
	expect(policy.status().kept, "nothing is left kept").toEqual([]);
}, 30_000);
