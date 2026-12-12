// The browser FPS gate's render-latency rule (owner-approved 2026-12-02): at 1x Chromium, Grid's M->C and C->M
// block placement to remote render p95 must each be at most RENDER_LATENCY_P95_BOUND_MS, and a direction with no
// measured sample fails rather than passes.
import { describe, expect, it } from "vitest";

import { evaluateGate, remoteRenderP95, renderLatencyGated } from "./fixtures/realtime-probe/fps-gate.js";
import type { PageReport } from "./fixtures/realtime-probe/rollover-meter.js";
import { fpsThresholds, RENDER_LATENCY_P95_BOUND_MS } from "./fixtures/realtime-probe/thresholds.js";

const frames = { count: 1_000, p50: 9, p95: 10, p99: 12, max: 20, over50: 0, over100: 0, meanMs: 9, resolution: "" };
const tasks = { count: 0, totalMs: 0, longestMs: 0 };
/** A page report inside every frame, long-task and stall limit. */
const healthyPage = {
	frames: { all: frames, inRolloverWindow: frames, outsideRolloverWindow: frames },
	longTasks: { supported: true, inRolloverWindow: tasks, outsideRolloverWindow: tasks },
	heartbeatStalls: { inRolloverWindow: tasks, outsideRolloverWindow: tasks, qualification: "" },
} as unknown as PageReport;
const pages = { creator: healthyPage, member: healthyPage };
const chromium = fpsThresholds("chromium", "grid");

interface Histogram {
	readonly count: number;
	readonly p50: number | null;
	readonly p95: number | null;
	readonly p99: number | null;
	readonly max: number | null;
}
const histogram = (count: number, p95: number | null): Histogram => ({ count, p50: p95, p95, p99: p95, max: p95 });
/**
 * Grid's app report as the summary records it (summary.app).
 * @param memberToCreator - Member blocks rendered at the creator.
 * @param creatorToMember - Creator blocks rendered at the member.
 * @returns The report's render latency section.
 */
const gridReport = (memberToCreator: Histogram, creatorToMember: Histogram): Readonly<Record<string, unknown>> => ({
	blockPlacementToRemoteRenderMs: { memberBlocksAtCreator: memberToCreator, creatorBlocksAtMember: creatorToMember },
});

describe("browser FPS gate: render latency", () => {
	it("is bounded at 5 s", () => {
		expect(RENDER_LATENCY_P95_BOUND_MS).toBe(5_000);
	});

	it("applies to Grid at 1x Chromium only", () => {
		expect(renderLatencyGated("chromium", 1, "grid")).toBe(true);
		expect(renderLatencyGated("chromium", 4, "grid")).toBe(false);
		expect(renderLatencyGated("firefox", 1, "grid")).toBe(false);
		expect(renderLatencyGated("chromium", 1, "canvas")).toBe(false);
		expect(renderLatencyGated("chromium", 1, "chat")).toBe(false);
	});

	it("passes when both directions' p95 are within the bound (the bound itself included)", () => {
		const render = remoteRenderP95(gridReport(histogram(400, 3_900), histogram(400, 5_000)));
		const verdict = evaluateGate(pages, chromium, 0, [], render);
		expect(verdict.failures).toEqual([]);
		expect(verdict.passed).toBe(true);
		expect(verdict.checks.filter((check) => check.rule.includes("render p95")).map((check) => check.value)).toEqual([
			3_900, 5_000,
		]);
	});

	it("fails M->C above the bound and names the metric and values", () => {
		const render = remoteRenderP95(gridReport(histogram(400, 6_200), histogram(400, 2_600)));
		const verdict = evaluateGate(pages, chromium, 0, [], render);
		expect(verdict.passed).toBe(false);
		expect(verdict.failures).toEqual(["M->C render p95 6200 ms > 5000 ms"]);
	});

	it("fails C->M above the bound, rounding the recorded value", () => {
		const render = remoteRenderP95(gridReport(histogram(400, 1_900), histogram(400, 54_700.73)));
		const verdict = evaluateGate(pages, chromium, 0, [], render);
		expect(verdict.passed).toBe(false);
		expect(verdict.failures).toEqual(["C->M render p95 54701 ms > 5000 ms"]);
	});

	it("fails a direction with no samples instead of passing it", () => {
		const render = remoteRenderP95(gridReport(histogram(0, null), histogram(400, 2_600)));
		const verdict = evaluateGate(pages, chromium, 0, [], render);
		expect(verdict.passed).toBe(false);
		expect(verdict.failures).toEqual(["M->C render p95 not measured (no samples); bound 5000 ms"]);
	});

	it("fails both directions when the report carries no render latency at all", () => {
		const verdict = evaluateGate(pages, chromium, 0, [], remoteRenderP95({}));
		expect(verdict.passed).toBe(false);
		expect(verdict.failures).toEqual([
			"M->C render p95 not measured (no samples); bound 5000 ms",
			"C->M render p95 not measured (no samples); bound 5000 ms",
		]);
	});

	it("keeps the existing rules and their order: member issues first, then render, then the instrument", () => {
		const render = remoteRenderP95(gridReport(histogram(400, 6_200), histogram(400, 2_600)));
		const verdict = evaluateGate(pages, chromium, 3, ["conservation failed"], render);
		expect(verdict.failures).toEqual([
			"member issues above 5000 ms in a rollover window: 3 > 0",
			"M->C render p95 6200 ms > 5000 ms",
			"conservation failed",
		]);
	});

	it("adds no render rule where it does not apply", () => {
		const verdict = evaluateGate(pages, chromium, 0, [], null);
		expect(verdict.passed).toBe(true);
		expect(verdict.checks.some((check) => check.rule.includes("render"))).toBe(false);
	});
});
