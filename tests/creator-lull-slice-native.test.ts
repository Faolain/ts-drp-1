import { existsSync } from "node:fs";
import { afterEach, expect, it } from "vitest";

import {
	type AppKind,
	closeLongRooms,
	type EpochRecord,
	type RecipientMode,
	runLongRoom,
} from "./fixtures/canvas-chat-lull/node-long-room.js";

// Track 50, residual (docs/realtime-latency/tracks/50-turnover-off-close/DESIGN.md): the per-close
// lull holds the event loop. Grid continued play at 19c8e14c4 lost a baseline receive window
// (19 movement receives in 1 s against more than 25) when a policy rollover landed just before
// it: the creator's lull, started after that adoption, ran inside the window in tasks of 25 to
// 80 ms and one of 265 ms (CPU profile: chains of native SQLite reads and their decoding, each
// resolved in the same task because Node's SQLite answers synchronously).
//
// Profile M: movement at 20 to 30 Hz. A host task longer than half a 30 Hz tick (16 ms) delays
// a tick by more than half its period, so no lull may hold a task that long.
//
// Driven on the default Node SQLite host with each shipped composition, unmodified, through
// genuine seal, adoption, export, install and both roles' lulls (tests/fixtures/canvas-chat-lull/).
// Counted per maintained lull: host tasks (gaps between turns of a setImmediate chain that runs
// throughout the lull) longer than the bound, and, where the background lane reports them, its own
// slices longer than the bound.
//
// The databases live on tmpfs where the host has one (/dev/shm). Every commit is one indivisible
// native call, and its fsync takes as long as the host disk takes: on the test boxes a 4 KiB WAL
// commit at synchronous=FULL measured p99 10 to 66 ms in isolation. That is a property of the
// disk, not of how the lull schedules its work, which is what this bound is about.

const EPOCHS = 8;
// From here every lull of both roles maintains the pool (the first maintained lull runs by epoch 4
// on these compositions). Earlier epochs are reported, not asserted.
const MATURE_FROM = 5;
const TASK_BOUND_MS = 16;

afterEach(async () => {
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

const roles = ["creator", "recipient"] as const;

const summaryOf = (epochs: readonly EpochRecord[]): string =>
	JSON.stringify(
		epochs.map((record) => ({
			epoch: record.epoch,
			lulls: record.lulls,
			ms: [Math.round(record.latency.creatorLull), Math.round(record.latency.recipientLull)],
			tasks: record.lullTasks,
		}))
	);

it.each<[AppKind, RecipientMode]>([
	["canvas", "receive-only"],
	["chat", "writer"],
])(
	"the shipped %s room's lulls (with a %s recipient) hold no host task longer than half a 30 Hz tick",
	async (app, recipient) => {
		const run = await runLongRoom(
			{ app, host: "node", recipient, bound: "shipped", epochs: EPOCHS, moves: 2, lullMoves: 0 },
			{ probeLulls: true, ...(existsSync("/dev/shm") ? { root: "/dev/shm" } : {}) }
		);
		const summary = summaryOf(run.epochs);
		console.log("CREATOR_LULL_SLICE", app, summary);
		expect(run.epochs, summary).toHaveLength(EPOCHS);
		const measured = run.epochs.flatMap((record) =>
			record.epoch < MATURE_FROM
				? []
				: roles.flatMap((role) => {
						const tasks = record.lullTasks?.[role];
						return record.lulls[role] === "maintained" && tasks !== undefined
							? [{ epoch: record.epoch, role, ...tasks }]
							: [];
					})
		);
		// Not vacuous: every mature creator lull maintained the pool and was measured, with the probe
		// turning throughout.
		expect(
			measured.filter((lull) => lull.role === "creator").length,
			summary
		).toBeGreaterThanOrEqual(EPOCHS - MATURE_FROM + 1);
		expect(
			measured.filter((lull) => lull.turns < 10).map((lull) => lull.epoch),
			summary
		).toEqual([]);
		expect(
			measured
				.filter((lull) => lull.tasksOver16 !== 0 || (lull.slicesOverBound ?? 0) !== 0)
				.map((lull) => ({
					epoch: lull.epoch,
					role: lull.role,
					over: lull.tasksOver16,
					longest: Math.round(lull.longestTaskMs),
					slices: lull.slicesOverBound,
				})),
			`lulls that held a host task over ${TASK_BOUND_MS} ms: ${summary}`
		).toEqual([]);
	},
	1_800_000
);
