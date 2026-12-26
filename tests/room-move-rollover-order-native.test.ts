import { decodeCanonical } from "@ts-drp/canonical";
import { afterEach, expect, it } from "vitest";

import { expectedTargetObjectId } from "./fixtures/phase-3h/migration-rehearsal-fixture.js";
import { closeFixtures } from "./fixtures/track-m/room-retention-fixture.js";
import {
	type ReadinessHoldPeer,
	type ReadinessHoldRoom,
	readinessHoldRoom,
} from "./fixtures/track-x/readiness-hold-room.js";

// A room does one lifetime change at a time: a rehearsed move, an activated move and a rollover run in
// the order they were asked for, and a second rehearsal is refused while one is running. Grid is the
// application that moves rooms, so this runs the Grid application on the node SQLite host.

afterEach(async () => {
	expect(await closeFixtures()).toEqual([]);
});

type RehearsalInput = Parameters<ReadinessHoldPeer["room"]["rehearseMigration"]>[0];
type Receipt = Awaited<ReturnType<ReadinessHoldPeer["room"]["rehearseMigration"]>>;

const block = (id: string, x: number): Readonly<Record<string, unknown>> => ({
	action: "placeBlock",
	id,
	kind: "stone",
	x,
	y: 1,
});

async function moveTo(fixture: ReadinessHoldRoom, byte: number): Promise<RehearsalInput> {
	const rehearsalNonce = new Uint8Array(32).fill(byte);
	const targetCreatorInvite = await fixture.material(expectedTargetObjectId(fixture.objectId, rehearsalNonce));
	return Object.freeze({ rehearsalNonce, targetCreatorInvite });
}

const activationOf = (
	receipt: Receipt,
	move: RehearsalInput
): Parameters<ReadinessHoldPeer["room"]["activateMigration"]>[0] =>
	Object.freeze({
		exactCanonicalRecordBytes: receipt.exactCanonicalRecordBytes,
		recordVertexDigest: receipt.recordVertexDigest,
		targetCreatorInvite: move.targetCreatorInvite,
	});

const sourceAnchor = (receipt: Receipt): unknown =>
	Reflect.get(decodeCanonical(receipt.exactCanonicalRecordBytes) as object, "sourceAnchorDigest");

/** One point the creator passes: the test can stop the next caller there and let it go again. */
class Gate {
	#held: Readonly<{ gate: Promise<void>; reach(): void }> | undefined;

	async pass(): Promise<void> {
		const held = this.#held;
		this.#held = undefined;
		held?.reach();
		await held?.gate;
	}

	hold(): Readonly<{ reached: Promise<void>; release(): void }> {
		let reach = (): void => undefined;
		let release = (): void => undefined;
		const reached = new Promise<void>((resolve) => (reach = resolve));
		this.#held = Object.freeze({ gate: new Promise<void>((resolve) => (release = resolve)), reach });
		return Object.freeze({ reached, release: () => release() });
	}
}

/**
 * Opens the creator with a gate at its signer, which a move passes, and one at its external floor,
 * which a rollover passes.
 * @param fixture - The room fixture.
 * @returns The creator, both gates, and the order in which the observed work settled.
 */
async function openCreator(fixture: ReadinessHoldRoom): Promise<
	Readonly<{
		creator: ReadinessHoldPeer;
		floor: Gate;
		observe<Result>(name: string, work: Promise<Result>): Promise<PromiseSettledResult<Result>>;
		order: string[];
		signer: Gate;
	}>
> {
	const [floor, signer] = [new Gate(), new Gate()];
	const order: string[] = [];
	const creator = await fixture.open(0, {
		floor: { beforeReserve: () => floor.pass() },
		sign: async (digest, _request, sign) => {
			await signer.pass();
			return sign(digest);
		},
	});
	return Object.freeze({
		creator,
		floor,
		async observe<Result>(name: string, work: Promise<Result>): Promise<PromiseSettledResult<Result>> {
			const [settled] = await Promise.allSettled([work]);
			order.push(`${name} ${settled.status}`);
			return settled;
		},
		order,
		signer,
	});
}

/**
 * Gives work that does not wait its turn the time to overtake, then lets the held work go.
 * @param held - The held gate.
 * @param held.release - Opens the gate.
 * @param order - The settlement order, which must still be empty.
 */
async function nothingOvertakes(held: Readonly<{ release(): void }>, order: readonly string[]): Promise<void> {
	try {
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(order).toEqual([]);
	} finally {
		held.release();
	}
}

it("refuses a second rehearsal while one is running, and takes it afterwards", async () => {
	const fixture = await readinessHoldRoom();
	const { creator, observe, order, signer } = await openCreator(fixture);
	await creator.room.issue(block("before", 1));
	const [first, second] = [await moveTo(fixture, 0x31), await moveTo(fixture, 0x32)];
	const held = signer.hold();
	const running = observe("first", creator.room.rehearseMigration(first));
	await held.reached;
	const refused = observe("second", creator.room.rehearseMigration(second));
	try {
		await expect.poll(() => order).toEqual(["second rejected"]);
	} finally {
		held.release();
	}
	expect(await refused).toMatchObject({ reason: { message: "v3 room migration rehearsal is already active" } });
	await running;
	expect(order).toEqual(["second rejected", "first fulfilled"]);
	await expect(creator.room.rehearseMigration(second)).resolves.toMatchObject({ activated: false });
}, 180_000);

it("a rollover asked for during a rehearsal waits for it, and the rehearsed move is then out of date", async () => {
	const fixture = await readinessHoldRoom();
	const { creator, observe, order, signer } = await openCreator(fixture);
	await creator.room.issue(block("before", 1));
	const epochZeroAnchor = fixture.invite.pinnedGenesisAnchorDigest;
	const move = await moveTo(fixture, 0x33);
	expect(await creator.room.sealEpoch()).toMatchObject({ ok: true });
	const held = signer.hold();
	const rehearsal = observe("rehearsal", creator.room.rehearseMigration(move));
	await held.reached;
	const adoption = observe("adoption", creator.room.adoptCreatorSuccessor());
	await nothingOvertakes(held, order);
	const [rehearsed] = await Promise.all([rehearsal, adoption]);
	expect(order).toEqual(["rehearsal fulfilled", "adoption fulfilled"]);
	if (rehearsed.status !== "fulfilled") throw rehearsed.reason;
	expect(sourceAnchor(rehearsed.value)).toBe(epochZeroAnchor);
	expect(creator.room.authority()).toMatchObject({ epoch: 1 });
	await expect(creator.room.activateMigration(activationOf(rehearsed.value, move))).rejects.toThrow();
}, 180_000);

it("a rehearsal asked for during a rollover waits for it and rehearses the new epoch", async () => {
	const fixture = await readinessHoldRoom();
	const { creator, floor, observe, order } = await openCreator(fixture);
	await creator.room.issue(block("before", 1));
	const move = await moveTo(fixture, 0x34);
	expect(await creator.room.sealEpoch()).toMatchObject({ ok: true });
	const held = floor.hold();
	const adoption = observe("adoption", creator.room.adoptCreatorSuccessor());
	await held.reached;
	const rehearsal = observe("rehearsal", creator.room.rehearseMigration(move));
	await nothingOvertakes(held, order);
	const [, rehearsed] = await Promise.all([adoption, rehearsal]);
	expect(order).toEqual(["adoption fulfilled", "rehearsal fulfilled"]);
	if (rehearsed.status !== "fulfilled") throw rehearsed.reason;
	const authority = creator.room.authority();
	expect(authority).toMatchObject({ epoch: 1 });
	expect(sourceAnchor(rehearsed.value)).toBe(authority?.anchorDigest);
}, 180_000);

it("an activation asked for during a rollover waits for it and is then refused", async () => {
	const fixture = await readinessHoldRoom();
	const { creator, floor, observe, order } = await openCreator(fixture);
	await creator.room.issue(block("before", 1));
	const move = await moveTo(fixture, 0x35);
	const receipt = await creator.room.rehearseMigration(move);
	expect(await creator.room.sealEpoch()).toMatchObject({ ok: true });
	const held = floor.hold();
	const adoption = observe("adoption", creator.room.adoptCreatorSuccessor());
	await held.reached;
	const activation = observe("activation", creator.room.activateMigration(activationOf(receipt, move)));
	await nothingOvertakes(held, order);
	await Promise.all([adoption, activation]);
	expect(order).toEqual(["adoption fulfilled", "activation rejected"]);
	expect(creator.room.authority()).toMatchObject({ epoch: 1 });
	await creator.room.issue(block("after", 2));
}, 180_000);

it("a rollover asked for during an activation waits for the move", async () => {
	const fixture = await readinessHoldRoom();
	const { creator, observe, order, signer } = await openCreator(fixture);
	await creator.room.issue(block("before", 1));
	const move = await moveTo(fixture, 0x36);
	const receipt = await creator.room.rehearseMigration(move);
	const held = signer.hold();
	const activation = observe("activation", creator.room.activateMigration(activationOf(receipt, move)));
	await held.reached;
	const adoption = observe("adoption", creator.room.adoptCreatorSuccessor());
	await nothingOvertakes(held, order);
	const [activated] = await Promise.all([activation, adoption]);
	if (activated.status !== "fulfilled") throw activated.reason;
	// No epoch was sealed, so the rollover has nothing to install.
	expect(order).toEqual(["activation fulfilled", "adoption rejected"]);
}, 180_000);
