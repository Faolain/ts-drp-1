/* eslint-disable @typescript-eslint/explicit-function-return-type -- Test helpers: inferred fixture shapes. */
import { afterEach, expect, it } from "vitest";

import type { LongRoomOptions } from "./fixtures/canvas-chat-lull/long-room-driver.js";
import { openTrackZRoom, type ProofEvent, type TrackZRoom } from "./fixtures/track-z/default-room.js";

// RED first: a member's settled lull leaves the next install nothing to turn over, also once the
// bounded recovery window is full.
//
// cand/int7-c4 (7e16ee27) regresses the Chromium browser gate: from the member's epoch 7 on, every
// install runs the full received turnover ("ran") although the member's scheduled lull at the same
// epoch settled (c4-rr diag, .logs/realtime-resume-2026-11-10/c4-rr). The install skips only when
// the lull's boundary is current AND no unprotected closed journal scope sits at or below the
// received window edge (receivedWindowEdgeScopeRetained; edge = epoch + 1 - maxObjectGenerations,
// >= 1 from epoch 7). Before f8d0acf6 the lull's first pass kept the member's own rows of the
// drained scope as issuance holes, so the lull ran a second pass to release them; that pass also
// retired the empty edge header the first pass had unprotected. f8d0acf6 releases the rows in the
// first pass (correctly), the lull settles after one pass, the edge header stays, and the install
// turns over to retire it: install p95 4-5 s vs 2.2-2.4 s, member issues above 5 s, render p95 57 s.
//
// The browser default host (the room database with retention and the scheduled lull, on
// fake-indexeddb): the Node host runs no scheduled recipient lull, so it has no settled lull here.
//
// What must hold: an install whose epoch's lull settled (`recipient-lull-turnover-settle`,
// settled: true) reports `reconciled`, never `ran`. The run covers epochs 7..10 (edge 1..4).
// The lull's settled predicate and the install's skip are then the same owner
// (receivedWindowEdgeScopeRetained), so a lull that cannot clear the edge is unsettled and the
// install's turnover (the backstop) runs, observed as `recipient-lull-edge-unsettled`.

const EPOCHS = 11;
const EDGE_FROM = 7;

const rooms = new Set<TrackZRoom>();
afterEach(async () => {
	const failures = await Promise.all([...rooms].map((room) => room.close()));
	rooms.clear();
	expect(failures.flat()).toEqual([]);
}, 300_000);

const options: LongRoomOptions = {
	app: "chat",
	host: "room",
	recipient: "writer",
	bound: "shipped",
	epochs: 0,
	moves: 2,
	lullMoves: 0,
};

type Row = Readonly<{ epoch: number; lull: string | null; settle: readonly unknown[]; install: readonly string[] }>;

it("a member's install after its settled lull does not turn over, also at the full recovery window (browser default, chat writer)", async () => {
	const room = await openTrackZRoom(options, "default");
	rooms.add(room);
	const events = room.events.recipient;
	const delivered: [number | null, number | null] = [null, null];
	const flush = async (from: 0 | 1) => {
		const source = from === 0 ? room.creator : room.recipient;
		const rows = await source.published(delivered[from]);
		const last = rows.at(-1);
		if (last === undefined) return;
		await (from === 0 ? room.recipient : room.creator).receive(rows);
		delivered[from] = last.authorSequence;
	};
	const ofEpoch = (from: number, kind: string, epoch: number) =>
		events.slice(from).filter((event) => event.kind === kind && Number(event.epoch) === epoch);
	const rows: Row[] = [];
	let lullMark = 0;
	for (let epoch = 0; epoch < EPOCHS; epoch++) {
		// The member's scheduled lull at its current epoch (after its install) finishes first.
		let lull: ProofEvent | undefined;
		if (epoch > 0)
			for (let wait = 0; wait < 1_200 && lull === undefined; wait++) {
				lull = ofEpoch(lullMark, "recovery-pool-lull", epoch)[0];
				if (lull === undefined) await new Promise((resolve) => setTimeout(resolve, 50));
			}
		const settle = ofEpoch(lullMark, "recipient-lull-turnover-settle", epoch).map((event) => event.settled);
		for (let ordinal = 0; ordinal < options.moves; ordinal++) {
			await room.creator.issue(epoch, ordinal);
			await flush(0);
			await room.recipient.issue(epoch, ordinal);
			await flush(1);
		}
		await new Promise((resolve) => setTimeout(resolve, 300));
		await room.creator.seal(epoch);
		await room.creator.adopt();
		const exported = await room.creator.exportOffer();
		const mark = events.length;
		await room.recipient.install(exported.offer);
		expect(await room.recipient.authorityEpoch()).toBe(epoch + 1);
		rows.push({
			epoch,
			lull: lull === undefined ? null : String(lull.result),
			settle,
			install: ofEpoch(mark, "recipient-received-turnover", epoch).map((event) => String(event.outcome)),
		});
		lullMark = mark;
	}
	const unsettled = events.filter((event) => event.kind === "recipient-lull-edge-unsettled");
	process.stdout.write(`LULL_SETTLES_WINDOW_EDGE ${JSON.stringify({ rows, unsettled })}\n`);
	const settledRows = rows.filter((row) => row.settle.includes(true));
	const atEdge = settledRows.filter((row) => row.epoch >= EDGE_FROM);
	expect(
		atEdge.map((row) => row.epoch),
		"the member's lull settled at every epoch of the full window"
	).toEqual([7, 8, 9, 10]);
	expect(
		settledRows.filter((row) => row.install.includes("ran")).map((row) => `e${row.epoch}: ${JSON.stringify(row)}`),
		"installs that turned over after their epoch's lull settled"
	).toEqual([]);
	expect(
		settledRows.map((row) => row.install),
		"every install after a settled lull reports reconciled"
	).toEqual(settledRows.map(() => ["reconciled"]));
	expect(unsettled, "no lull ended with the window edge retained").toEqual([]);
}, 1_800_000);
