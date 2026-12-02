// The browser FPS gate's verdict (tests/browser-app-fps.pw.ts): every rule a run is held to, applied to the
// run's measured page reports. Pure, so a recorded summary can be judged again by the same code.

import type { PageReport, Role } from "./rollover-meter.js";
import type { FpsThresholds } from "./thresholds.js";
import { APP_MEMBER_ROLLOVER_ISSUE_BOUND_MS } from "../active-endurance/driver.js";

export interface Verdict {
	readonly passed: boolean;
	readonly failures: readonly string[];
	readonly checks: readonly Readonly<{ rule: string; value: number | null; limit: number; passed: boolean }>[];
}

/**
 * The gate's verdict for one run.
 * @param pages - Each page's frame, long-task and stall report.
 * @param thresholds - The engine's limits.
 * @param memberOverBound - Rollover windows whose worst member issue exceeded APP_MEMBER_ROLLOVER_ISSUE_BOUND_MS.
 * @param instrument - Measurement-validity failures, appended as they are.
 * @returns Every check with its value and limit, and the failures (failed checks, then the instrument's).
 */
export function evaluateGate(
	pages: Readonly<Record<Role, PageReport>>,
	thresholds: FpsThresholds,
	memberOverBound: number,
	instrument: readonly string[]
): Verdict {
	const checks: { rule: string; value: number | null; limit: number; passed: boolean }[] = [];
	const check = (rule: string, value: number | null, limit: number): void => {
		checks.push({ rule, value, limit, passed: value !== null && value <= limit });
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
	const failures = [
		...checks.filter((value) => !value.passed).map((value) => `${value.rule}: ${value.value} > ${value.limit}`),
		...instrument,
	];
	return { passed: failures.length === 0, failures, checks };
}
