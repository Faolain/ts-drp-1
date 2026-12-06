import { afterEach, expect, it } from "vitest";

import { installMoveTraceSink, type MoveTraceSpan } from "../packages/node/src/internal/move-trace.js";
import { closeLongRooms, runLongRoom } from "./fixtures/canvas-chat-lull/node-long-room.js";

// Vertical Slice G (Track 3b — Row 286 Option 1, Slice 1): Speculative Lull Prepare Outside Hold
// + Exact-Revision Commit Inside Hold (`packages/node/formal/maintenance-speculative-prepare-commit.qnt`).
//
// 1. During a creator lull step's preparation phase (read + authenticate + classify + retirement
//    planning), local moves are NOT held behind `poolMaintenanceBarrier`: `closed-retirement-selection`
//    runs outside any `room.lull.local-hold` span, and the held duration is strictly the short commit
//    window rather than the full step duration.
// 2. When an intervening write (local move or admitted remote ingress) mutates a watched owner
//    between speculative prepare and held commit, the speculative commit aborts with zero stale
//    writes (`recovery-pool-lull-speculative-abort`) and falls back cleanly to a full held step
//    inside the same boundary, converging to identical durable state (including persisted reopen).

const EPOCHS = 6;
const MATURE_FROM = 4;

afterEach(async () => {
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

it("runs lull step preparation outside the local-issue hold and commits speculatively when clean", async () => {
	const lullSpans: MoveTraceSpan[] = [];
	const holdSpans: MoveTraceSpan[] = [];
	const selections: Array<{ epoch: number; t: number }> = [];
	const speculativeCommits: Array<{ epoch: number; t: number }> = [];
	const previousSink = installMoveTraceSink({
		span(span) {
			if (span.name === "room.lull") lullSpans.push(span);
			else if (span.name === "room.lull.local-hold") holdSpans.push(span);
		},
		bind() {},
	});
	try {
		const run = await runLongRoom(
			{
				app: "chat",
				host: "node",
				recipient: "writer",
				bound: "shipped",
				epochs: EPOCHS,
				moves: 2,
				lullMoves: 0,
			},
			{
				onEvent(role, event) {
					if (role !== "creator") return;
					const epoch = Number(event.epoch ?? -1);
					if (event.kind === "closed-retirement-selection") selections.push({ epoch, t: performance.now() });
					else if (event.kind === "recovery-pool-lull-speculative-commit")
						speculativeCommits.push({ epoch, t: performance.now() });
				},
			}
		);
		expect(run.epochs).toHaveLength(EPOCHS);
		const mature = run.epochs.filter((record) => record.epoch >= MATURE_FROM && record.lulls.creator === "maintained");
		expect(mature.length).toBeGreaterThanOrEqual(2);

		// Mature lulls must commit speculatively after preparing outside the hold.
		const matureCommits = speculativeCommits.filter((entry) => entry.epoch >= MATURE_FROM);
		const matureSelections = selections.filter((entry) => entry.epoch >= MATURE_FROM);
		const selectionsOutsideHold = matureSelections.filter(
			(selection) => !holdSpans.some((hold) => selection.t >= hold.start && selection.t <= hold.end)
		);
		// Measure hold fraction for each mature lull (excluding trivial non-maintained lulls).
		const matureLullSpans = lullSpans.filter((span) => span.args?.result === "maintained");
		const holdFractions = matureLullSpans.map((lull) => {
			const lullMs = lull.end - lull.start;
			const heldMs = holdSpans
				.filter((hold) => hold.start >= lull.start - 1 && hold.end <= lull.end + 1)
				.reduce((sum, hold) => sum + (hold.end - hold.start), 0);
			return { lullMs: Math.round(lullMs), heldMs: Math.round(heldMs), fraction: Number((heldMs / lullMs).toFixed(3)) };
		});
		const summary = JSON.stringify({
			matureEpochs: mature.map((record) => record.epoch),
			matureCommitCount: matureCommits.length,
			matureSelectionCount: matureSelections.length,
			selectionsOutsideHold: selectionsOutsideHold.length,
			holdFractions,
		});
		console.log("SPECULATIVE_LULL_CLEAN", summary);

		expect(matureCommits.length, summary).toBeGreaterThanOrEqual(mature.length * 2);
		expect(selectionsOutsideHold.length, summary).toBeGreaterThanOrEqual(mature.length * 2);
		expect(matureLullSpans.length, summary).toBeGreaterThanOrEqual(mature.length);
		for (const item of holdFractions) {
			// Preparation runs outside room.lull.local-hold, so the hold covers strictly less than 85% of the lull.
			expect(item.fraction, summary).toBeLessThan(0.85);
		}
	} finally {
		installMoveTraceSink(previousSink);
	}
}, 600_000);

it("aborts with zero stale writes on an intervening write between prepare and commit and falls back cleanly", async () => {
	const aborts: Array<{ epoch: number; reason: unknown }> = [];
	const commits: Array<{ epoch: number }> = [];
	const previousDebug = process.env.TS_DRP_DEBUG_SPECULATIVE_STEP;
	process.env.TS_DRP_DEBUG_SPECULATIVE_STEP = "1";
	try {
		const run = await runLongRoom(
			{
				app: "chat",
				host: "node",
				recipient: "writer",
				bound: "shipped",
				epochs: EPOCHS,
				moves: 2,
				lullMoves: 2,
				lullLocalAfter: "delivery",
				reopenAfter: EPOCHS,
			},
			{
				onEvent(role, event) {
					if (role !== "creator") return;
					const epoch = Number(event.epoch ?? -1);
					if (event.kind === "recovery-pool-lull-speculative-abort") aborts.push({ epoch, reason: event.reason });
					else if (event.kind === "recovery-pool-lull-speculative-commit") commits.push({ epoch });
				},
			}
		);
		expect(run.epochs).toHaveLength(EPOCHS);
		for (const record of run.epochs) {
			const ingress = record.lullIngress;
			if (ingress === undefined) continue;
			expect([ingress.allAdmitted, ingress.fifo]).toEqual([true, true]);
		}
		const matureAborts = aborts.filter((entry) => entry.epoch >= MATURE_FROM);
		const matureCommits = commits.filter((entry) => entry.epoch >= MATURE_FROM);
		const summary = JSON.stringify({
			matureAborts,
			matureCommitCount: matureCommits.length,
			localMs: run.epochs
				.filter((record) => record.epoch >= MATURE_FROM)
				.map((record) => ({
					epoch: record.epoch,
					localMs: Math.round(record.lullIngress?.localIssueMs ?? -1),
					lullMs: Math.round(record.latency.creatorLull),
				})),
		});
		console.log("SPECULATIVE_LULL_FALLBACK", summary);
		// Intervening moves delivered right at Pass 1's unheld selection mutate watched owners before
		// Pass 1's held commit: speculative commit must abort with zero stale writes and fall back
		// cleanly, while subsequent clean passes commit speculatively.
		expect(matureAborts.length, summary).toBeGreaterThanOrEqual(2);
		expect(matureCommits.length, summary).toBeGreaterThanOrEqual(4);
	} finally {
		if (previousDebug === undefined) delete process.env.TS_DRP_DEBUG_SPECULATIVE_STEP;
		else process.env.TS_DRP_DEBUG_SPECULATIVE_STEP = previousDebug;
	}
}, 600_000);
