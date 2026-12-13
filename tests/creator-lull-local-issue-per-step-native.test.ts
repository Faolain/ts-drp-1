import { afterEach, expect, it } from "vitest";

import { closeLongRooms, type EpochRecord, runLongRoom } from "./fixtures/canvas-chat-lull/node-long-room.js";

// Decision row 118 (amended): the creator's own move, issued while its recovery-pool lull runs,
// waits for the lull step in flight only and is issued before the lull's next step, as a
// received move is. It never waits for the whole lull.
//
// Found in the endurance app gate (m78, cand/int7-c5c f19e7eae0): the creator's move issued about
// 5 s after a rollover took 1.6-2.0 s (grid p99 1.6-1.7 s against 166-204 ms at c3 ec7d04fb). It
// was issued inside the creator's post-adoption lull and waited at the room's issue barrier, which
// the lull held across every step, until the lull ended
// (.logs/realtime-resume-2026-11-10/issue-tail/RESUME.md). Row 118 admits the Writer's rows at each
// step boundary, so a player who answers them now moves mid-lull; before it the rows themselves
// waited for the lull's end.
//
// Driven on the default Node SQLite host with the shipped Chat composition, a Writer recipient,
// genuine seal, adoption, export, install and both roles' lulls (tests/fixtures/canvas-chat-lull/).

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
			remoteSteps: record.lullIngress?.remoteStepsBeforeAdmission,
			localDuring: record.lullIngress?.localIssuedDuringLull,
			stepsAfterLocal: record.lullIngress?.lullStepsAfterLocalIssue,
			localSteps: record.lullIngress?.localStepsBeforeAdmission,
			localAfterLull: record.lullIngress?.localSettledAfterLull,
			localMs: record.lullIngress === undefined ? null : Math.round(record.lullIngress.localIssueMs),
			order: record.lullIngress?.order,
		}))
	);

const runWith = async (
	lullLocalAfter: "delivery" | "remote"
): Promise<{ epochs: readonly EpochRecord[]; summary: string }> => {
	const run = await runLongRoom({
		app: "chat",
		host: "node",
		recipient: "writer",
		bound: "shipped",
		epochs: EPOCHS,
		moves: 2,
		lullMoves: 2,
		lullLocalAfter,
	});
	const summary = summaryOf(run.epochs);
	expect(run.epochs, summary).toHaveLength(EPOCHS);
	for (const record of run.epochs) {
		const ingress = record.lullIngress;
		if (ingress === undefined) continue;
		// G23: every delivered row and the creator's own move were admitted, the rows in delivery order.
		expect([ingress.allAdmitted, ingress.fifo], summary).toEqual([true, true]);
	}
	return { epochs: run.epochs, summary };
};

it("the creator's own move issued while a lull step runs is issued before the lull's next step", async () => {
	const { epochs, summary } = await runWith("delivery");
	console.log("CREATOR_LULL_LOCAL_ISSUE_DELIVERY", summary);
	// Not vacuous: on mature epochs the move was issued inside a step of a lull that still had
	// maintenance steps to run after it.
	const raced = epochs.filter(
		(record) =>
			record.epoch >= MATURE_FROM &&
			record.lullIngress?.entered === true &&
			record.lullIngress.localIssuedDuringLull &&
			record.lullIngress.lullStepsAfterLocalIssue > 0
	);
	expect(raced.length, summary).toBeGreaterThanOrEqual(2);
	// It waited for the step in flight only: no further step started before it was issued.
	expect(
		raced
			.filter((record) => record.lullIngress?.localStepsBeforeAdmission !== 0)
			.map((record) => ({ epoch: record.epoch, steps: record.lullIngress?.localStepsBeforeAdmission })),
		`own moves that waited behind later lull steps: ${summary}`
	).toEqual([]);
}, 1_800_000);

it("the creator's move answering the Writer's admitted rows mid-lull does not wait for the lull's end", async () => {
	const { epochs, summary } = await runWith("remote");
	console.log("CREATOR_LULL_LOCAL_ISSUE_REMOTE", summary);
	// The endurance driver's order: the creator moves once the Writer's rows were admitted, which row
	// 118 does at a step boundary, mid-lull. Not vacuous: at least two later steps followed the move.
	const raced = epochs.filter(
		(record) =>
			record.epoch >= MATURE_FROM &&
			record.lullIngress?.localIssuedDuringLull === true &&
			record.lullIngress.lullStepsAfterLocalIssue >= 2
	);
	expect(raced.length, summary).toBeGreaterThanOrEqual(2);
	// It is issued at the latest in the gap before the second of those steps: before the lull ends,
	// having waited for at most the one step it may have just missed.
	expect(
		raced
			.filter(
				(record) =>
					record.lullIngress?.localSettledAfterLull !== false || (record.lullIngress.localStepsBeforeAdmission ?? 0) > 1
			)
			.map((record) => ({
				epoch: record.epoch,
				steps: record.lullIngress?.localStepsBeforeAdmission,
				afterLull: record.lullIngress?.localSettledAfterLull,
			})),
		`own moves that waited for the whole lull: ${summary}`
	).toEqual([]);
}, 1_800_000);
