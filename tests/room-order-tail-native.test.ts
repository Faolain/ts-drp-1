import { afterEach, expect, it } from "vitest";

import { closeFixtures, required } from "./fixtures/track-m/room-retention-fixture.js";
import { readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";
import {
	installRoomOrderWorkSink,
	roomOrderTailFaults,
	type RoomOrderWorkKind,
} from "../packages/node/src/internal/room-order-work.js";

// P3 (docs/realtime-latency/README.md row 184): the room carries its ordered accepted vertices and their rows across
// moves and takes only the appended tail from the plane, instead of re-ordering, re-validating, re-expanding and
// re-comparing the whole epoch on every move. The per-move order work must stay flat as the epoch grows.
//
// Track X's settlement room on the Node SQLite host (Grid zone application, the creator and one Writer, manual
// delivery), as in tests/projection-fold-room-native.test.ts. The room's order work is counted through the test
// sink in packages/node/src/internal/room-order-work.ts (items, summed over both peers, per move).

const MOVES = Number(process.env.P3_ORDER_MOVES ?? 32);
const WARM = 4;
const WINDOW = 4;
type Work = Record<RoomOrderWorkKind, number>;
const KINDS: readonly RoomOrderWorkKind[] = [
	"ordered",
	"validated",
	"copied",
	"expanded",
	"compared",
	"tail",
	"rebuilt",
	"crossChecked",
	"diverged",
];
const zero = (): Work => Object.fromEntries(KINDS.map((kind) => [kind, 0])) as Work;
// Every note of the current test, across all moves (a refused move ends play before its row is pushed).
let totals = zero();
// The work that scales with the epoch when the room re-orders it (tail, rebuilt and crossChecked are events).
const orderWork = (work: Work): number => work.ordered + work.validated + work.copied + work.expanded + work.compared;

let priorDebug: string | undefined;
afterEach(async () => {
	installRoomOrderWorkSink(undefined);
	roomOrderTailFaults.tailOnly = false;
	if (priorDebug === undefined) delete process.env.TS_DRP_DEBUG_PROJECTION_FOLD;
	else process.env.TS_DRP_DEBUG_PROJECTION_FOLD = priorDebug;
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

/**
 * Plays moves and returns each move's order work. In-order moves alternate issuer; a concurrent round has both
 * peers issue before either receives, so one peer's received vertex ranks before its own carried last vertex.
 * @param moves - How many rounds.
 * @param concurrent - Whether every round is concurrent.
 * @returns Per-round work.
 */
async function play(moves: number, concurrent = false): Promise<Work[]> {
	totals = zero();
	const perMove: Work[] = [];
	let current = zero();
	installRoomOrderWorkSink((kind, items) => {
		current[kind] += items;
		totals[kind] += items;
	});
	const fixture = await readinessHoldRoom({});
	const creator = await fixture.open(0);
	const writer = await fixture.open(1);
	const peers = [creator, writer] as const;
	const delivered: (number | null)[] = [null, null];
	const send = async (index: number): Promise<void> => {
		const rows = await fixture.publishedAfter(index, delivered[index] ?? null);
		await required(peers[1 - index]).receive(rows, index);
		delivered[index] = required(rows.at(-1)).commit.authorSequence;
	};
	const issue = (index: number, ordinal: number): Promise<unknown> =>
		required(peers[index]).room.issue({
			action: "placeBlock",
			id: `block-${index}-${ordinal}`,
			kind: "stone",
			x: ordinal,
			y: index,
		});
	for (let ordinal = 0; ordinal < moves; ordinal++) {
		current = zero();
		if (concurrent) {
			await issue(0, ordinal);
			await issue(1, ordinal);
			await send(0);
			await send(1);
		} else {
			const index = ordinal % 2;
			await issue(index, ordinal >> 1);
			await send(index);
		}
		perMove.push(current);
	}
	return perMove;
}

const mean = (rows: readonly Work[]): number => rows.reduce((total, work) => total + orderWork(work), 0) / rows.length;

it("an in-order move's order work stays flat as the epoch grows", async () => {
	priorDebug = process.env.TS_DRP_DEBUG_PROJECTION_FOLD;
	delete process.env.TS_DRP_DEBUG_PROJECTION_FOLD;
	const perMove = await play(MOVES);
	console.log(`P3_ORDER_WORK ${JSON.stringify(perMove.map((work) => ({ total: orderWork(work), ...work })))}`);
	const early = perMove.slice(WARM, WARM + WINDOW);
	const late = perMove.slice(-WINDOW);
	// Each steady move is staged once on the issuer and once on the receiver; each stage takes its one new vertex
	// from the plane's inserted log (copied 1, validated 1) and expands its one row: a few items per move.
	for (const [offset, work] of perMove.slice(WARM).entries()) {
		const label = `move ${WARM + offset}: ${JSON.stringify(work)}`;
		expect(orderWork(work), label).toBeLessThanOrEqual(12);
		expect(work.tail, label).toBe(2);
		expect(work.rebuilt, label).toBe(0);
		expect(work.diverged, label).toBe(0);
	}
	expect(mean(late), `early ${mean(early)} late ${mean(late)}`).toBe(mean(early));
}, 600_000);

it("in debug mode every carried tail is cross-checked against the full ordering", async () => {
	priorDebug = process.env.TS_DRP_DEBUG_PROJECTION_FOLD;
	process.env.TS_DRP_DEBUG_PROJECTION_FOLD = "1";
	const perMove = await play(12);
	for (const [offset, work] of perMove.slice(WARM).entries()) {
		const label = `move ${WARM + offset}: ${JSON.stringify(work)}`;
		expect(work.tail, label).toBe(2);
		expect(work.crossChecked, label).toBe(2);
	}
}, 600_000);

it("a received vertex that ranks before the carried last vertex rebuilds the full ordering", async () => {
	priorDebug = process.env.TS_DRP_DEBUG_PROJECTION_FOLD;
	process.env.TS_DRP_DEBUG_PROJECTION_FOLD = "1";
	const perMove = await play(10, true);
	console.log(`P3_ORDER_CONCURRENT ${JSON.stringify(perMove)}`);
	// Each concurrent round: one peer's received vertex keys before its own (a full rebuild), the other's after.
	for (const [offset, work] of perMove.slice(2).entries()) {
		const label = `round ${2 + offset}: ${JSON.stringify(work)}`;
		expect(work.rebuilt, label).toBeGreaterThanOrEqual(1);
		expect(work.tail, label).toBeGreaterThanOrEqual(2);
	}
}, 600_000);

it("in debug mode a carried order that appends a vertex ranked before its tail refuses the move", async () => {
	priorDebug = process.env.TS_DRP_DEBUG_PROJECTION_FOLD;
	process.env.TS_DRP_DEBUG_PROJECTION_FOLD = "1";
	roomOrderTailFaults.tailOnly = true;
	// The receiving peer's cross-check throws inside its admitted-vertex sink, so the move is never admitted there and
	// the delivery fails; the sink's diverged note names why.
	await expect(play(6, true)).rejects.toThrow();
	expect(totals.diverged, JSON.stringify(totals)).toBeGreaterThanOrEqual(1);
}, 600_000);
