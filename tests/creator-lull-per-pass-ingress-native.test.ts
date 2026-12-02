import { afterEach, expect, it } from "vitest";

import { closeLongRooms, type EpochRecord, runLongRoom } from "./fixtures/canvas-chat-lull/node-long-room.js";

// Decision row 118: the creator's lull runs each bounded step (the ledger decision, then each
// maintenance pass) in a readiness boundary of its own. A move that arrives while a step runs
// queues FIFO behind that step only (G23: nothing dropped, provenance rechecked at admission)
// and is admitted before the next step's boundary enters, never behind the whole lull.
//
// Found in Grid continued play (app mode) at cand/int7-c5: the Writer's replayed moves reached
// the creator at the Writer's install and waited 3 to 7 s for the creator's whole post-adoption
// lull (one boundary for ledger + 4 passes + capture), twice per transition
// (.logs/realtime-resume-2026-11-10/settle-b/NOTES.md).
//
// Driven on the default Node SQLite host with the shipped Chat composition, a Writer recipient,
// genuine seal, adoption, export, install and both roles' lulls (tests/fixtures/canvas-chat-lull/).
// The Writer's rows reach the creator's ingress at the lull's first retirement selection, so a
// pass is in flight.

const EPOCHS = 8;
// From here the bounded pool is mature and every creator lull maintains it with several passes.
const MATURE_FROM = 4;

afterEach(async () => {
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

const summaryOf = (epochs: readonly EpochRecord[]): string =>
	JSON.stringify(
		epochs.map((record) => ({
			epoch: record.epoch,
			lull: record.lulls.creator,
			lullMs: Math.round(record.latency.creatorLull),
			entered: record.lullIngress?.entered,
			pending: record.lullIngress?.pendingAtDelivery,
			stepsAfterDelivery: record.lullIngress?.lullStepsAfterDelivery,
			stepsBeforeAdmission: record.lullIngress?.remoteStepsBeforeAdmission,
			afterLull: record.lullIngress?.remoteSettledAfterLull,
			admitMs: record.lullIngress?.remoteAdmitMs === null ? null : Math.round(record.lullIngress?.remoteAdmitMs ?? 0),
			order: record.lullIngress?.order,
			...(record.sealRace === undefined
				? {}
				: {
						race: record.sealRace.lull,
						clean: record.sealRace.cleanStepKinds,
						inline: record.sealRace.sealInlineTurnovers,
					}),
		}))
	);

it("a Writer's move arriving at the creator mid-lull is admitted at the next pass boundary, not at the lull's end", async () => {
	const run = await runLongRoom({
		app: "chat",
		host: "node",
		recipient: "writer",
		bound: "shipped",
		epochs: EPOCHS,
		moves: 2,
		lullMoves: 2,
	});
	const summary = summaryOf(run.epochs);
	console.log("CREATOR_LULL_PER_PASS_INGRESS", summary);
	expect(run.epochs, summary).toHaveLength(EPOCHS);
	for (const record of run.epochs) {
		const ingress = record.lullIngress;
		if (ingress === undefined) continue;
		// G23: every delivered row and the creator's own move were admitted, in delivery order.
		expect([ingress.allAdmitted, ingress.fifo], summary).toEqual([true, true]);
	}
	// Not vacuous: on mature epochs the rows reached the creator inside a pass of a lull that still
	// had maintenance steps to run after it.
	const raced = run.epochs.filter(
		(record) =>
			record.epoch >= MATURE_FROM &&
			record.lullIngress?.entered === true &&
			record.lullIngress.pendingAtDelivery &&
			record.lullIngress.lullStepsAfterDelivery > 0
	);
	expect(raced.length, summary).toBeGreaterThanOrEqual(2);
	// The bounded wait: no further maintenance step started before the rows were admitted.
	expect(
		raced
			.filter((record) => record.lullIngress?.remoteStepsBeforeAdmission !== 0)
			.map((record) => ({ epoch: record.epoch, steps: record.lullIngress?.remoteStepsBeforeAdmission })),
		`rows that waited behind later lull steps: ${summary}`
	).toEqual([]);
}, 1_800_000);

it("a seal requested inside the creator's per-pass lull still gets in at a pass boundary", async () => {
	const run = await runLongRoom({
		app: "canvas",
		host: "node",
		recipient: "receive-only",
		bound: "shipped",
		epochs: EPOCHS,
		moves: 2,
		lullMoves: 0,
		lullEvery: 2,
		lullRacesSeal: true,
	});
	const summary = summaryOf(run.epochs);
	console.log("CREATOR_LULL_PER_PASS_SEAL", summary);
	expect(run.epochs, summary).toHaveLength(EPOCHS);
	const raced = run.epochs.filter(
		(record) =>
			record.epoch >= MATURE_FROM &&
			record.sealRace !== undefined &&
			record.sealRace.entered &&
			record.sealRace.pendingAtRequest
	);
	expect(raced.length, summary).toBeGreaterThanOrEqual(1);
	// The waiting seal stops the lull at the first pass boundary where its close is clean: it waits
	// for no step its close does not need, and that close turns nothing over (Track 50).
	expect(
		raced
			.filter((record) => record.sealRace?.cleanStepsAfterRequest !== 0)
			.map((record) => ({ epoch: record.epoch, steps: record.sealRace?.cleanStepKinds })),
		`seals that waited behind lull work their close did not need: ${summary}`
	).toEqual([]);
	expect(
		raced
			.filter((record) => record.sealRace?.sealInlineTurnovers !== 0 || record.sealRace.sealSelections !== 0)
			.map((record) => record.epoch),
		`raced seals that turned the pool over inline: ${summary}`
	).toEqual([]);
}, 1_800_000);
