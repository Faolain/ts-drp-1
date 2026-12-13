import { afterEach, expect, it } from "vitest";

import { closeLongRooms, type EpochRecord, runLongRoom } from "./fixtures/canvas-chat-lull/node-long-room.js";

// Decision row 122 (numbered after per-move-work's 121; renumber at merge): every lull step that
// continues ends with the readiness capture the lull's last step already runs, so a move admitted
// between two steps of a maintained lull is quoted from a prepared source (the incremental
// finishing program) instead of the exact cold forecast.
//
// Found in the per-move trace (recovery-role-memo, Grid, Node SQLite, 4 rollovers): in an epoch whose
// prior cut carried recovery roles, every creator quote made during the maintained lull cost
// 400-1000 ms at 1x (0.6-1.8 s at 4x) against 20-45 ms in other epochs, and it was all CPU. The lull
// detaches the ordinary source at its start and only its last step re-captures it with readiness,
// so each quote between steps declined the incremental path (window-source-unprepared) and paid the
// exact forecast: a fresh proof acquisition (recovery-role certificate, closed data, census) plus
// the complete prospective maintenance composition, every time.
//
// The assertion counts quote paths (proof events), never wall time: in each mature epoch whose lull
// admitted moves while it ran, at least one admission takes the prepared path, and the lull window
// holds fewer exact cold charges than admissions. Before the fix every in-lull admission was exact.
//
// A prepared source is a hint, never authority: every quote acquires a fresh proof whose native reads
// are compared with the source byte for byte inside the held reservation (G10, G11), so an admission
// after an in-lull append while a drain is active still takes the exact path (the drain check).
//
// Driven on the default Node SQLite host with the shipped Chat composition, a Writer recipient,
// genuine seal, adoption, export, install and both roles' lulls (tests/fixtures/canvas-chat-lull/).

const EPOCHS = 6;
// From here the bounded pool is mature and every creator lull maintains it with several steps.
const MATURE_FROM = 4;

afterEach(async () => {
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

const count = (record: EpochRecord, kind: string): number => record.windows.lull.kinds[kind] ?? 0;

it("a move admitted between the steps of a maintained lull is quoted from a prepared source, not the exact forecast", async () => {
	const run = await runLongRoom({
		app: "chat",
		host: "node",
		recipient: "writer",
		bound: "shipped",
		epochs: EPOCHS,
		moves: 2,
		lullMoves: 2,
		lullLocalAfter: "delivery",
	});
	const summary = JSON.stringify(
		run.epochs.map((record) => ({
			epoch: record.epoch,
			lull: record.lulls.creator,
			entered: record.lullIngress?.entered,
			admitted: record.lullIngress?.allAdmitted,
			stepsAfterDelivery: record.lullIngress?.lullStepsAfterDelivery,
			prepared: count(record, "ordinary-incremental-hit"),
			exact: count(record, "creator-issuance-maintenance-book"),
			steps: count(record, "recovery-pool-lull-step"),
		}))
	);
	console.log("CREATOR_LULL_STEP_READINESS", summary);
	expect(run.epochs, summary).toHaveLength(EPOCHS);
	// Not vacuous: mature lulls maintained, and moves arrived while a step still had steps after it.
	const raced = run.epochs.filter(
		(record) =>
			record.epoch >= MATURE_FROM &&
			record.lulls.creator === "maintained" &&
			record.lullIngress?.entered === true &&
			record.lullIngress.allAdmitted &&
			record.lullIngress.lullStepsAfterDelivery > 0
	);
	expect(raced.length, summary).toBeGreaterThan(0);
	for (const record of raced) {
		// Every delivered row and the creator's own move were quoted inside this lull.
		const admissions = (record.lullIngress?.delivered ?? 0) + 1;
		const prepared = count(record, "ordinary-incremental-hit");
		const exact = count(record, "creator-issuance-maintenance-book");
		expect(prepared, `epoch ${record.epoch} ${summary}`).toBeGreaterThanOrEqual(1);
		expect(exact, `epoch ${record.epoch} ${summary}`).toBeLessThan(admissions);
	}
}, 600_000);
