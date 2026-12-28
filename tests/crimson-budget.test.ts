import { expect, it } from "vitest";

import { budget, type Trace } from "./fixtures/crimson/budget.js";

function fixture(natural = false): Trace {
	const start = 1_000;
	const samples = Array.from({ length: 2 }, () => ({
		ready: Array.from({ length: 2050 * (natural ? 1 : 25) }, (_, i) => start + i * 16 + 50),
	}));
	const changes = Array.from({ length: natural ? 48 : 300 }, (_, index) => {
		const i = natural ? index : index + 1;
		const epoch = natural ? Number(i >= 38) : i;
		const due = start + (natural ? 1000 + i * 500 : i * 2600);
		const after = due + 499;
		const cell = { x: index % 24, z: Math.floor(index / 24), height: 1, style: index % 2 ? "amber" : "cyan" };
		return {
			i,
			epoch,
			due,
			cell,
			seat: index % 2,
			before: due,
			issued: due + 2,
			after,
			observed: [
				{ epoch, cell, blocks: i, at: due + 5 },
				{ epoch, cell, blocks: i, at: after },
			],
		};
	});
	return { start, tickMs: 16, samples, changes, natural };
}

it("accepts complete natural and forced traces and rejects a substituted short run", () => {
	expect(budget("natural", fixture(true)).failures).toEqual([]);
	expect(budget("forced", fixture()).failures).toEqual([]);
	expect(() => budget("forced", fixture(true))).toThrow();
});

it("counts a late last observation even if the other replica already confirmed", () => {
	const trace = fixture();
	const last = trace.changes[299];
	last.observed[1].at = last.after = trace.start + 820000;
	const report = budget("forced", trace);
	expect(report.pending).toBe(1);
	expect(report.failures).toContain("edits pending at end of play");
	last.after--;
	expect(() => budget("forced", trace)).toThrow("both replicas");
});

it("checks the slower writer, exact start-delay boundary and individual matches", () => {
	const trace = fixture();
	for (const edit of trace.changes) if (edit.seat === 1) edit.observed[1].at = ++edit.after;
	const first = trace.changes[0];
	first.before += 100;
	first.issued += 100;
	first.observed[0].at += 100;
	for (let i = 2050; i < 2200; i++) trace.samples[0].ready[i] += 0.1;
	const report = budget("forced", trace);
	expect(report.players[0].scheduled.p95).toBe(50);
	expect(report.failures).toEqual(["scheduled edit delay", "creator input match 2", "member confirmation"]);
});

it("rejects incomplete, nonfinite or misidentified evidence", () => {
	const trace = fixture(true);
	trace.samples[0].ready[0] = NaN;
	expect(() => budget("natural", trace)).toThrow();
	trace.samples[0].ready[0] = trace.start;
	trace.changes[16].observed.pop();
	expect(() => budget("natural", trace)).toThrow();
	trace.changes.pop();
	expect(() => budget("natural", trace)).toThrow();
});

it("rejects a 500 ms median even when the earlier middle sample was below the limit", () => {
	const trace = fixture(true);
	for (const edit of trace.changes.slice(24)) {
		edit.after += 2;
		edit.observed[1].at = edit.after;
	}
	const report = budget("natural", trace);
	expect(report.players[0].confirmed.p50).toBe(499);
	expect(report.players[0].medianMs).toBe(500);
	expect(report.failures).toEqual(["creator confirmation", "member confirmation"]);
});

it("rejects the wrong writer's cell and a rollback in one writer's view", () => {
	const trace = fixture(true);
	trace.changes[1].cell.style = "cyan";
	expect(() => budget("natural", trace)).toThrow("Unexpected marker");
	trace.changes[1].cell.style = "amber";
	trace.changes[45].epoch = 0;
	expect(() => budget("natural", trace)).toThrow("Writer epoch regressed");
});
