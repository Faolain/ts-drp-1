import { afterEach, expect, it } from "vitest";

import { closeLongRooms, type EpochRecord, runLongRoom } from "./fixtures/canvas-chat-lull/node-long-room.js";

// Grid continued play (app mode, 100 epochs, the per-merge gate) at cand/int7-c5: the first creator
// close after the persisted reopen turned the recovery pool over inside itself, every run, with
// `resume: true` and nothing else (5 generations, 2 of 4 recovery scopes): the close's own
// resume rule, not pool pressure (.logs/realtime-resume-2026-11-10/contplay-bisect/).
//
// The lull before the reopen completed a turnover at its boundary. The token that tells the
// close "this process's lull already consumed that completion" is process local (Track 50,
// G10), so the reopened session's first close meets a completed control at its boundary with
// no token and reruns the original reconciliation inline. Track 50 moved the pool turnover to
// one lull right after each adoption or install; nothing scheduled one after a reopen.
//
// Driven on the default Node SQLite host with the shipped Canvas composition and the scheduled
// lull at its default (on), through genuine seal, adoption, export, install, both roles' lulls
// and a persisted reopen of both roles (tests/fixtures/canvas-chat-lull/).

const EPOCHS = 8;
// After this epoch's lulls both roles close and reopen from their persisted stores. The pool is
// mature by then (the first maintained lull runs at epoch 4 at the latest).
const REOPEN_AFTER = 6;

afterEach(async () => {
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

const inlineTurnovers = (record: EpochRecord): number =>
	record.windows.seal.kinds["creator-close-inline-turnover"] ?? 0;

it("the creator's first close after a persisted reopen runs no pool turnover inside itself", async () => {
	const run = await runLongRoom(
		{
			app: "canvas",
			host: "node",
			recipient: "receive-only",
			bound: "shipped",
			epochs: EPOCHS,
			moves: 2,
			lullMoves: 0,
			reopenAfter: REOPEN_AFTER,
		},
		{
			// Both sessions open as the shipped pages and continued play's app mode do, with the SDK's
			// default per-epoch scheduled lull (Track Z, row 101), besides the driver's explicit lulls.
			scheduledLull: true,
		}
	);
	const summary = JSON.stringify(
		run.epochs.map((record) => ({
			epoch: record.epoch,
			lull: record.lulls.creator,
			inline: inlineTurnovers(record),
			sealRetirement: record.windows.seal.retirementSelections,
			lullRetirement: record.windows.lull.retirementSelections,
			seal: Math.round(record.latency.seal),
			reopened: record.reopened === undefined ? undefined : true,
		}))
	);
	console.log("CREATOR_LULL_REOPEN", summary);
	expect(run.epochs, summary).toHaveLength(EPOCHS);
	const reopened = run.epochs.find((record) => record.epoch === REOPEN_AFTER);
	// Not vacuous: both roles reopened, and the lull right before the reopen turned the pool over
	// at its own boundary (so the reopened session meets that completed control).
	expect(reopened?.reopened?.state, summary).toBe(true);
	expect(reopened?.lulls.creator, summary).toBe("maintained");
	expect(reopened?.windows.lull.retirementSelections ?? 0, summary).toBeGreaterThan(0);
	// And no close before it turned the mature pool over inline, so the one after is the reopen's.
	expect(
		run.epochs
			.filter((record) => record.epoch >= 5 && record.epoch <= REOPEN_AFTER && inlineTurnovers(record) !== 0)
			.map((record) => record.epoch),
		summary
	).toEqual([]);
	expect(
		run.epochs
			.filter((record) => record.epoch > REOPEN_AFTER && inlineTurnovers(record) !== 0)
			.map((record) => record.epoch),
		`closes after the reopen that turned the pool over inline: ${summary}`
	).toEqual([]);
}, 1_800_000);
