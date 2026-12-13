import { afterEach, expect, it } from "vitest";

import { closeFixtures, required } from "./fixtures/track-m/room-retention-fixture.js";
import { readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";

// P1 (docs/realtime-latency/README.md row 181, docs/realtime-latency/tracks/51-p1-projection-fold): a room whose
// application declares `foldAcceptedOperations` folds each in-order move into the projection it holds, so the
// operations it hands the application per move stay constant as the epoch grows. Before P1 every admitted move
// re-projected the epoch's base over every current-epoch operation: move k handed the application k operations
// on each peer.
//
// Track X's settlement room on the Node SQLite host (Grid zone application, the creator and one Writer, manual
// delivery). One application object serves both peers; it is wrapped only to count what the room hands it. Every
// fold is cross-checked against the full projection (TS_DRP_DEBUG_PROJECTION_FOLD=1), and a fold that disagrees
// with it refuses the move.

const MOVES = Number(process.env.P1_FOLD_MOVES ?? 24);
const WARM = 4;

type Calls = { full: number; fullOperations: number; fold: number; foldOperations: number };
const zero = (): Calls => ({ full: 0, fullOperations: 0, fold: 0, foldOperations: 0 });

let priorDebug: string | undefined;
afterEach(async () => {
	if (priorDebug === undefined) delete process.env.TS_DRP_DEBUG_PROJECTION_FOLD;
	else process.env.TS_DRP_DEBUG_PROJECTION_FOLD = priorDebug;
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

type Zone = Parameters<NonNullable<Parameters<typeof readinessHoldRoom>[0]>["wrapApplication"] & object>[0];

/**
 * Counts every projection and fold the room asks of the application, optionally corrupting fold results.
 * @param counter - Receives the counts of the current move.
 * @param corrupt - Whether a fold answers the projection it was given (dropping the new operations).
 * @returns The wrapper the fixture applies to every peer's application.
 */
function counting(counter: () => Calls, corrupt = false): (zone: Zone) => Zone {
	return (zone): Zone => {
		const fold = Reflect.get(zone, "foldAcceptedOperations") as
			| ((input: { projection: unknown; operations: readonly unknown[] }) => unknown)
			| undefined;
		return Object.freeze({
			...zone,
			projectAcceptedOperations: (input: Parameters<Zone["projectAcceptedOperations"]>[0]) => {
				counter().full++;
				counter().fullOperations += input.currentEpochOperations.length;
				return zone.projectAcceptedOperations(input);
			},
			...(fold === undefined
				? {}
				: {
						foldAcceptedOperations: (input: { projection: unknown; operations: readonly unknown[] }): unknown => {
							counter().fold++;
							counter().foldOperations += input.operations.length;
							const folded = Reflect.apply(fold, zone, [input]);
							return corrupt ? input.projection : folded;
						},
					}),
		}) as Zone;
	};
}

async function play(moves: number, corrupt = false): Promise<Calls[]> {
	const perMove: Calls[] = [];
	let current = zero();
	const fixture = await readinessHoldRoom({ wrapApplication: counting(() => current, corrupt) });
	const creator = await fixture.open(0);
	const writer = await fixture.open(1);
	const peers = [creator, writer] as const;
	const delivered: (number | null)[] = [null, null];
	for (let ordinal = 0; ordinal < moves; ordinal++) {
		current = zero();
		const index = ordinal % 2;
		await required(peers[index]).room.issue({
			action: "placeBlock",
			id: `block-${index}-${ordinal >> 1}`,
			kind: "stone",
			x: ordinal,
			y: index,
		});
		const rows = await fixture.publishedAfter(index, delivered[index] ?? null);
		await required(peers[1 - index]).receive(rows, index);
		delivered[index] = required(rows.at(-1)).commit.authorSequence;
		perMove.push(current);
	}
	return perMove;
}

it("folds each in-order move: the operations handed to the application per move do not grow with the epoch", async () => {
	priorDebug = process.env.TS_DRP_DEBUG_PROJECTION_FOLD;
	process.env.TS_DRP_DEBUG_PROJECTION_FOLD = "1";
	const perMove = await play(MOVES);
	console.log(`P1_FOLD_ROOM ${JSON.stringify(perMove)}`);
	const steady = perMove.slice(WARM);
	// Each move is staged once on the issuer and once on the receiver: one fold step of its one new row each.
	// (Debug mode adds a full cross-check projection per fold; it is measured separately below.)
	for (const [offset, calls] of steady.entries()) {
		const label = `move ${WARM + offset}: ${JSON.stringify(calls)}`;
		expect(calls.fold, label).toBe(2);
		expect(calls.foldOperations, label).toBe(2);
		expect(calls.full, label).toBe(calls.fold);
	}
}, 600_000);

it("with the debug cross-check off, a steady move hands the application only its new rows", async () => {
	priorDebug = process.env.TS_DRP_DEBUG_PROJECTION_FOLD;
	delete process.env.TS_DRP_DEBUG_PROJECTION_FOLD;
	const perMove = await play(12);
	console.log(`P1_FOLD_ROOM_NODEBUG ${JSON.stringify(perMove)}`);
	for (const [offset, calls] of perMove.slice(WARM).entries())
		expect(calls, `move ${WARM + offset}`).toEqual({ full: 0, fullOperations: 0, fold: 2, foldOperations: 2 });
}, 600_000);

it("in debug mode a fold that disagrees with the full projection refuses the move", async () => {
	priorDebug = process.env.TS_DRP_DEBUG_PROJECTION_FOLD;
	process.env.TS_DRP_DEBUG_PROJECTION_FOLD = "1";
	await expect(play(8, true)).rejects.toThrow(/projection fold diverged/u);
}, 600_000);
