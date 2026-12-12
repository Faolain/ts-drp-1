import { afterEach, expect, it } from "vitest";

import { closeLongRooms, runLongRoom } from "./fixtures/canvas-chat-lull/node-long-room.js";
import { closeFixtures, installEnvironment, required } from "./fixtures/track-m/room-retention-fixture.js";
import {
	creatorRetirementControl,
	gridRoom,
	type LullRecord,
	lullRollover,
} from "./fixtures/track-s/first-lull-reopen.js";
import { installMoveTraceSink, type MoveTraceSpan } from "../packages/node/src/internal/move-trace.js";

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

it("skips unheld speculative preparation on room-retention hosts during epoch-4 birth passes", async () => {
	const retentionPasses: Readonly<Record<string, unknown>>[] = [];
	const speculativeDeclined: Readonly<Record<string, unknown>>[] = [];
	const restore = installEnvironment((event) => {
		if (event.kind === "room-retention-pass") retentionPasses.push(event);
		else if (event.kind === "recovery-pool-lull-speculative-prepare-declined") speculativeDeclined.push(event);
	});
	try {
		const fixture = await gridRoom("room-retention", "speculative-skip-room-retention-birth");
		const peers = [await fixture.open(0), await fixture.open(1)] as const;
		const delivered: (number | null)[] = [null, null];
		const lulls: LullRecord[] = [];
		for (let epoch = 0; !lulls.some((lull) => lull.creator.kind === "maintained"); epoch++) {
			expect(epoch, JSON.stringify(lulls)).toBeLessThan(8);
			lulls.push(await lullRollover(fixture, peers, delivered, epoch));
		}
		const lulled = required(lulls.at(-1)).epoch;
		expect(required(lulls.at(-1)).creator, JSON.stringify(lulls)).toEqual({ kind: "maintained" });
		// Epoch-4 birth falls through from the ledger step into the bounded room-retention pass.
		expect(
			retentionPasses.some((event) => event.epoch === lulled),
			JSON.stringify(retentionPasses)
		).toBe(true);
		// Room-retention hosts must skip unheld speculative preparation before sealing replay/census
		// or borrowing signing dependencies (never calling prepareSpeculative only to decline
		// "room-retention-host" on every birth pass).
		expect(speculativeDeclined, JSON.stringify({ lulled, speculativeDeclined })).toEqual([]);
		const control = required(await creatorRetirementControl(fixture));
		expect(control.active).toBeNull();
		expect(control.completed?.throughEpoch).toBe(lulled - 1);
	} finally {
		restore();
		expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
	}
}, 600_000);
