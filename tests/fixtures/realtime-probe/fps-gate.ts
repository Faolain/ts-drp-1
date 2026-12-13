// The browser FPS gate's verdict (tests/browser-app-fps.pw.ts): every rule a run is held to, applied to the
// run's measured page reports. Pure, so a recorded summary can be judged again by the same code.

import type { PageReport, Role } from "./rollover-meter.js";
import { type FpsThresholds, RENDER_LATENCY_P95_BOUND_MS } from "./thresholds.js";
import { APP_MEMBER_ROLLOVER_ISSUE_BOUND_MS } from "../active-endurance/driver.js";

export interface Verdict {
	readonly passed: boolean;
	readonly failures: readonly string[];
	readonly checks: readonly Readonly<{ rule: string; value: number | null; limit: number; passed: boolean }>[];
}

/** Grid's block placement to remote render p95 per direction (ms); null where no sample was measured. */
export interface RemoteRenderP95 {
	/** M->C: member blocks rendered at the creator. */
	readonly memberToCreatorMs: number | null;
	/** C->M: creator blocks rendered at the member. */
	readonly creatorToMemberMs: number | null;
}

/**
 * Whether a run is held to RENDER_LATENCY_P95_BOUND_MS: Grid (the app that measures block placement to remote
 * render) at 1x Chromium. Throttled runs (BROWSER_FPS_CPU_THROTTLE > 1) and other engines report it only.
 * @param engine - Playwright browser name.
 * @param cpuThrottle - BROWSER_FPS_CPU_THROTTLE (1 is unthrottled).
 * @param app - Shipped app.
 * @returns True when the render latency rule applies.
 */
export function renderLatencyGated(engine: string, cpuThrottle: number, app: string): boolean {
	return engine === "chromium" && cpuThrottle === 1 && app === "grid";
}

/**
 * Reads the render latency p95 from Grid's app report (the summary's `app`); a missing direction, or one with no
 * samples, reads as null, which the gate fails.
 * @param appReport - The app driver's report.
 * @returns Each direction's p95, or null.
 */
export function remoteRenderP95(appReport: unknown): RemoteRenderP95 {
	const p95 = (direction: string): number | null => {
		const summary = (
			(appReport as { blockPlacementToRemoteRenderMs?: Record<string, unknown> } | null | undefined)
				?.blockPlacementToRemoteRenderMs as Record<string, { count?: unknown; p95?: unknown } | undefined> | undefined
		)?.[direction];
		const count = summary?.count;
		const value = summary?.p95;
		return typeof count === "number" && count > 0 && typeof value === "number" && Number.isFinite(value) ? value : null;
	};
	return { memberToCreatorMs: p95("memberBlocksAtCreator"), creatorToMemberMs: p95("creatorBlocksAtMember") };
}

/**
 * The gate's verdict for one run.
 * @param pages - Each page's frame, long-task and stall report.
 * @param thresholds - The engine's limits.
 * @param memberOverBound - Rollover windows whose worst member issue exceeded APP_MEMBER_ROLLOVER_ISSUE_BOUND_MS.
 * @param instrument - Measurement-validity failures, appended as they are.
 * @param render - The run's render latency p95, when renderLatencyGated holds for it; null where it does not apply.
 * @returns Every check with its value and limit, and the failures (failed checks, then the instrument's).
 */
export function evaluateGate(
	pages: Readonly<Record<Role, PageReport>>,
	thresholds: FpsThresholds,
	memberOverBound: number,
	instrument: readonly string[],
	render: RemoteRenderP95 | null
): Verdict {
	const checks: { rule: string; value: number | null; limit: number; passed: boolean }[] = [];
	const failed: string[] = [];
	const check = (
		rule: string,
		value: number | null,
		limit: number,
		failure: string = `${rule}: ${value} > ${limit}`
	): void => {
		const passed = value !== null && value <= limit;
		checks.push({ rule, value, limit, passed });
		if (!passed) failed.push(failure);
	};
	for (const role of ["creator", "member"] as const) {
		const page = pages[role];
		const inside = page.frames.inRolloverWindow;
		const outside = page.frames.outsideRolloverWindow;
		const per1000 = (count: number, total: number): number | null => (total === 0 ? null : (count * 1000) / total);
		check(`${role} frame p99 in rollover windows (ms)`, inside.p99, thresholds.frameP99InWindowMs);
		check(
			`${role} frames >100 ms per 1000 in rollover windows`,
			per1000(inside.over100, inside.count),
			thresholds.framesOver100InWindowPer1000
		);
		check(
			`${role} frames >50 ms per 1000 in rollover windows`,
			per1000(inside.over50, inside.count),
			thresholds.framesOver50InWindowPer1000
		);
		check(`${role} frame p99 outside rollover windows (ms)`, outside.p99, thresholds.frameP99OutsideMs);
		check(
			`${role} frames >100 ms per 1000 outside rollover windows`,
			per1000(outside.over100, outside.count),
			thresholds.framesOver100OutsidePer1000
		);
		if (page.longTasks.supported)
			check(
				`${role} longest long task in rollover windows (ms)`,
				page.longTasks.inRolloverWindow.longestMs,
				thresholds.longestLongTaskInWindowMs
			);
		check(
			`${role} longest heartbeat stall in rollover windows (ms)`,
			page.heartbeatStalls.inRolloverWindow.longestMs,
			thresholds.longestStallInWindowMs
		);
	}
	check(`member issues above ${APP_MEMBER_ROLLOVER_ISSUE_BOUND_MS} ms in a rollover window`, memberOverBound, 0);
	if (render !== null)
		for (const [rule, value] of [
			["M->C render p95", render.memberToCreatorMs],
			["C->M render p95", render.creatorToMemberMs],
		] as const)
			check(
				rule,
				value,
				RENDER_LATENCY_P95_BOUND_MS,
				value === null
					? `${rule} not measured (no samples); bound ${RENDER_LATENCY_P95_BOUND_MS} ms`
					: `${rule} ${Math.round(value)} ms > ${RENDER_LATENCY_P95_BOUND_MS} ms`
			);
	const failures = [...failed, ...instrument];
	return { passed: failures.length === 0, failures, checks };
}
