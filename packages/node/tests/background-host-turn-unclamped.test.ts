import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";

import * as cooperativeWork from "../src/internal/cooperative-work.js";

// Decision row 285: a background walk's host turn is the next host task, never a clamped timer.
// Before it every turn was setTimeout(0): at least 1 ms on Node (4 ms nested in a browser), so a turn
// with nothing else ready left the thread idle. A creator lull step takes ~45 turns, and the creator's
// own move made during the step waits for all of it (row 118): about a quarter of a 230 ms step at 1x
// was idle (.logs/realtime-resume-2026-11-10/rc-holds, long-room repro rb-lr1).
// Model: packages/node/formal/background-host-turn-unclamped.qnt.

const { backgroundCheckpoint, readBackgroundLaneCounts, runInBackgroundLane, yieldToHost } = cooperativeWork;

const TURNS = 40;
// Busy time per slice: past the 4 ms slice, so every checkpoint takes a turn.
const SLICE_MS = 5;
// Measure time waiting in the event loop. Wall time between slices also includes GC,
// coverage instrumentation and time the runner spends descheduled. A clamped timer
// still leaves the loop idle for about 1 ms per turn.
const IDLE_BOUND_MS = 10;

function busy(ms: number): void {
	const until = performance.now() + ms;
	while (performance.now() < until);
}

describe("background host turns are unclamped", () => {
	it("a background walk with nothing else ready never idles at its slice turns", async () => {
		const before = readBackgroundLaneCounts().sliceTurns;
		const idle = await runInBackgroundLane(async () => {
			const started = performance.eventLoopUtilization();
			for (let index = 0; index < TURNS; index++) {
				busy(SLICE_MS);
				const turn = backgroundCheckpoint();
				if (turn !== undefined) await turn;
			}
			return performance.eventLoopUtilization(started).idle;
		});
		const turns = readBackgroundLaneCounts().sliceTurns - before;
		// Not vacuous: every slice ended in a turn.
		expect(turns).toBeGreaterThanOrEqual(TURNS - 1);
		expect(idle, `idle over ${turns} slice turns`).toBeLessThan(IDLE_BOUND_MS);
	});

	it("a walk's host turns (yieldToHost) never idle when nothing else is ready", async () => {
		const idle = await runInBackgroundLane(async () => {
			const before = readBackgroundLaneCounts().backgroundTurns;
			const started = performance.eventLoopUtilization();
			for (let index = 0; index < TURNS; index++) await yieldToHost();
			const elapsed = performance.eventLoopUtilization(started);
			expect(readBackgroundLaneCounts().backgroundTurns - before).toBe(TURNS);
			return elapsed.idle;
		});
		expect(idle, `idle over ${TURNS} host turns`).toBeLessThan(IDLE_BOUND_MS);
	});

	it("every timer that is due still runs before the walk's next slice", async () => {
		const missed: number[] = [];
		await runInBackgroundLane(async () => {
			for (let index = 0; index < 10; index++) {
				let ran = false;
				setTimeout(() => {
					ran = true;
				}, 0);
				// The timer is due (Node clamps it to 1 ms) before the slice ends.
				busy(SLICE_MS);
				const turn = backgroundCheckpoint();
				if (turn !== undefined) await turn;
				if (!ran) missed.push(index);
			}
		});
		expect(missed, "slices that started while a due timer still waited").toEqual([]);
	});

	it("a deferred background turn still resumes in a host task of its own once the foreground releases", async () => {
		const release = cooperativeWork.beginForegroundWork();
		let resumed = false;
		const turn = runInBackgroundLane(() => {
			resumed = true;
			return Promise.resolve();
		});
		await yieldToHost();
		expect(resumed).toBe(false);
		release();
		// The release wakes it into the next host task, not synchronously inside this one.
		expect(resumed).toBe(false);
		await turn;
		expect(resumed).toBe(true);
	});
});
