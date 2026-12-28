import { deepStrictEqual, ok } from "node:assert/strict";

import { latency, tickMs, ticks } from "./driver.js";

type Cell = { x: number; z: number; height: number; style: string };
type Edit = {
	i: number;
	seat: number;
	cell: Cell;
	epoch: number;
	due: number;
	before: number;
	issued: number;
	observed: { at: number; epoch: number; blocks?: number; cell?: Cell }[];
	after: number;
};
export interface Trace {
	start: number;
	tickMs: number;
	natural?: boolean;
	changes: Edit[];
	samples: { ready: number[] }[];
}

type Stats = ReturnType<typeof latency>;
interface Report {
	mode: "natural" | "forced";
	edits: number;
	pending: number;
	lag: Stats;
	players: { role: string; scheduled: Stats; confirmed: Stats; medianMs: number; issue: Stats }[];
	failures: string[];
}

/**
 * Evaluate both writers separately using the original schedule, even if the
 * harness had to drain a queue after play. The Playwright result is still
 * required for state, input and native render verification.
 * @param mode - Explicit scenario so a short trace cannot satisfy endurance.
 * @param trace - Parsed fresh.json or input-timing.json from a completed run.
 * @returns Numeric results plus every missed timing target.
 */
export function budget(mode: "natural" | "forced", trace: Trace): Report {
	const { start, changes, samples } = trace;
	const natural = mode === "natural";
	const rounds = natural ? 1 : 25;
	const end = start + ticks * tickMs * rounds;
	ok(Number.isFinite(start) && trace.tickMs === tickMs && (trace.natural ?? false) === natural, "Unexpected recording");
	ok(changes.length === (natural ? 48 : 300) && samples.length === 2, "Incomplete session");
	for (const [index, edit] of changes.entries()) {
		const { i, seat, epoch, cell, before, due, issued, observed, after } = edit;
		ok(i === (natural ? index : index + 1) && seat === index % 2, "Missing or reordered placement");
		ok(cell.x === index % 24 && cell.z === Math.floor(index / 24), "Unexpected placement");
		ok(
			Number.isInteger(cell.height) && cell.height >= 1 && cell.height <= 4 && cell.style === (seat ? "amber" : "cyan"),
			"Unexpected marker"
		);
		ok(due === start + (natural ? 1000 + index * 500 : i * 2600), "Schedule changed");
		ok([before, issued, after].every(Number.isFinite) && due <= before && before <= issued, "Invalid issue interval");
		ok(observed.length === 2 && Number.isSafeInteger(epoch) && epoch >= 0, "Missing replica or epoch");
		if (index >= 2) ok(changes[index - 2].epoch <= epoch, "Writer epoch regressed");
		for (const hit of observed) {
			ok(Number.isSafeInteger(hit.epoch) && hit.epoch >= 0, "Invalid observation epoch");
			ok(Number.isFinite(hit.at) && hit.at >= before, "Invalid observation time");
			if (natural) deepStrictEqual(hit.cell, cell);
			else ok(epoch === i && hit.epoch === i && hit.blocks === i && hit.at >= issued, "Unconfirmed checkpoint");
		}
		ok(after === Math.max(issued, ...observed.map((hit) => hit.at)), "Confirmation must include both replicas");
	}
	const failures: string[] = [];
	const pending = changes.filter((edit) => edit.after >= end).length;
	const lag = latency(changes.map((edit) => edit.before - edit.due));
	if (pending) failures.push("edits pending at end of play");
	if (lag.max >= 100) failures.push("scheduled edit delay");
	const players = samples.map(({ ready }, seat) => {
		const role = seat === 0 ? "creator" : "member";
		const mine = changes.filter((edit) => edit.seat === seat);
		if (natural) ok(mine[0].epoch === 0 && mine[mine.length - 1].epoch > 0, "Missing natural rollover");
		const durations = mine.map((edit) => edit.after - edit.before).sort((a, b) => a - b);
		// Each scenario has an even number of edits per player. Preserve the
		// historical nearest-rank p50 too, which is the lower middle sample.
		const middle = durations.length / 2;
		const medianMs = (durations[middle - 1] + durations[middle]) / 2;
		if (medianMs >= 500) failures.push(role + " confirmation");
		ok(ready.length === rounds * ticks && ready.every(Number.isFinite), "Incomplete browser timing");
		const ages = ready.map((at, i) => at - start - i * tickMs);
		ok(
			ages.every((age) => age >= 0),
			"Premature tick"
		);
		const scheduled = latency(ages);
		for (let round = 0; round < rounds; round++) {
			const { p95, p99, max } = latency(ages.slice(round * ticks, (round + 1) * ticks));
			if (p95 > 50 || p99 > 100 || max > 200) failures.push(role + " input match " + (round + 1));
		}
		return {
			role,
			scheduled,
			confirmed: latency(durations),
			medianMs,
			issue: latency(mine.map((edit) => edit.issued - edit.before)),
		};
	});
	return { mode, edits: changes.length, pending, lag, players, failures };
}
