/* eslint-disable @typescript-eslint/explicit-function-return-type -- Native room helpers retain fixture types. */
// Part 3 of the app rollover policy suite (tests/fixtures/app-rollover-policy/native.ts): a creator close that
// fails at its role-transfer source is retried.
import { expect, it, vi } from "vitest";
import { installEnvironment } from "./fixtures/track-m-apps/app-long-room.js";
import { playPastCeiling } from "./fixtures/app-rollover-policy/native.js";

// Fault injection at the creator close's role-transfer source (failed-close follow-ons): while
// armed, the sealed source acquisitions after `skip` more return the given primary refusal, as
// browser Grid's close did ("creator recovery role transfer source failed: ...SUBSTRATE_FAILURE" or
// "...internal-invariant"). Unarmed, it is the real acquisition.
// `onFail` runs as the refusal is returned (after `delayMs`), so a test can put concurrent work
// across the failed close.
type RoleSourceFault = {
	skip: number;
	fail: number;
	refusal: Readonly<Record<string, unknown>>;
	injected: number[];
	delayMs?: number;
	onFail?: () => void;
};
const roleSourceFault: { armed?: RoleSourceFault } = {};
vi.mock("../packages/node/src/internal/creator-closed-rollback-data.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../packages/node/src/internal/creator-closed-rollback-data.js")>();
	return {
		...original,
		acquireCreatorForwardPromotionSource: (async (...args: Parameters<typeof original.acquireCreatorForwardPromotionSource>) => {
			const fault = roleSourceFault.armed;
			if (fault !== undefined && args[2]?.sealed === true && fault.fail > 0) {
				if (fault.skip > 0) fault.skip--;
				else {
					fault.fail--;
					fault.injected.push(args[1]);
					fault.onFail?.();
					if (fault.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, fault.delayMs));
					return Object.freeze({ ...fault.refusal });
				}
			}
			return original.acquireCreatorForwardPromotionSource(...args);
		}) as typeof original.acquireCreatorForwardPromotionSource,
	};
});


// Failed-close follow-ons (browser Grid sg3/sg5, .logs/realtime-resume-2026-11-10/netreuse): one
// creator close fails at its role-transfer source. The session's own interrupted-close retry must
// then seal and adopt, and the room must continue with nothing lost: every later move of both roles
// is accepted (no "creator issuance maintenance authority is unavailable", no
// MAINTENANCE_POST_ADOPTION_CENSUS_UNAVAILABLE, no "creator recovery dependency hold unavailable"),
// later closes succeed, and both roles converge on every accepted move. The only tolerated policy
// error is the injected close failure itself.
it.each([
	["SUBSTRATE_FAILURE", { ok: false, kind: "ahe-rejected", cause: { owner: "ahe", reason: "SUBSTRATE_FAILURE" } }],
	["internal-invariant", { ok: false, kind: "internal-invariant" }],
] as const)(
	"grid with a writer: a creator close that fails at its role-transfer source (%s) is retried, and play continues with no move lost",
	async (_name, refusal) => {
		const restore = await installEnvironment("node", () => undefined);
		// Two sealed acquisitions pass (the first closes), the next one fails once.
		const fault: RoleSourceFault = { skip: 2, fail: 1, refusal, injected: [] };
		roleSourceFault.armed = fault;
		try {
			const policy = await playPastCeiling(
				"grid",
				"writer",
				Number(process.env.FAILED_CLOSE_MOVES ?? 100),
				undefined,
				undefined,
				/role transfer source failed|promotion source failed/u
			);
			process.stdout.write(`FAILED_CLOSE_FAULT ${JSON.stringify({ injected: fault.injected, errors: policy?.errors })}\n`);
			expect(fault.injected, "the fault fired in a close").toHaveLength(1);
			expect(policy?.rollovers ?? 0).toBeGreaterThanOrEqual(3);
		} finally {
			roleSourceFault.armed = undefined;
			restore();
		}
	},
	1_200_000
);
