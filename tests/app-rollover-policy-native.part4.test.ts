/* eslint-disable @typescript-eslint/explicit-function-return-type -- Native room helpers retain fixture types. */
// Part 4 of the app rollover policy suite (tests/fixtures/app-rollover-policy/native.ts): creator moves across a
// failed close and a close-pending refusal.
import { expect, it, vi } from "vitest";

import { playPastCeiling } from "./fixtures/app-rollover-policy/native.js";
import { installEnvironment } from "./fixtures/track-m-apps/app-long-room.js";
import type * as RollbackData from "../packages/node/src/internal/creator-closed-rollback-data.js";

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
	onFail?(): void;
};
const roleSourceFault: { armed?: RoleSourceFault } = {};
vi.mock("../packages/node/src/internal/creator-closed-rollback-data.js", async (importOriginal) => {
	const original = await importOriginal<typeof RollbackData>();
	return {
		...original,
		acquireCreatorForwardPromotionSource: (async (
			...args: Parameters<typeof original.acquireCreatorForwardPromotionSource>
		) => {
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

// The same failed close with creator moves still coming (browser Grid places a block every 400 ms
// and moves every 100 ms through the policy; sg5-pub-4, sg5b-pub-5 and sf1-base-2 each stopped play
// on a placement refused with "creator issuance maintenance authority is unavailable" about a second
// after such a close). A burst of creator moves spans the failure, the session's retry (250 ms
// later) and its adoption; every move must be accepted.
it.each([
	["SUBSTRATE_FAILURE", { ok: false, kind: "ahe-rejected", cause: { owner: "ahe", reason: "SUBSTRATE_FAILURE" } }, 25],
	["internal-invariant", { ok: false, kind: "internal-invariant" }, 10],
] as const)(
	"grid with a writer: creator moves that overlap a failed close (%s) and its retry are all accepted",
	async (_name, refusal, everyMs) => {
		const restore = await installEnvironment("node", () => undefined);
		const fault: RoleSourceFault = { skip: 2, fail: 1, refusal, injected: [], delayMs: 30 };
		roleSourceFault.armed = fault;
		try {
			const policy = await playPastCeiling(
				"grid",
				"writer",
				Number(process.env.FAILED_CLOSE_MOVES ?? 60),
				undefined,
				undefined,
				/role transfer source failed|promotion source failed/u,
				{ count: Number(process.env.FAILED_CLOSE_BURST ?? 60), everyMs, arm: (start) => (fault.onFail = start) }
			);
			process.stdout.write(
				`FAILED_CLOSE_FAULT ${JSON.stringify({ injected: fault.injected, errors: policy?.errors })}\n`
			);
			expect(fault.injected, "the fault fired in a close").toHaveLength(1);
		} finally {
			roleSourceFault.armed = undefined;
			restore();
		}
	},
	1_200_000
);

// The play-stopping follow-on, pinned (browser diag dd250ea4, fcd1 4/4: "creator issuance
// maintenance authority is unavailable [jobs=1,pending=false,kind=local-issuance]" in the epoch the
// retry adopted). After a failed close the session's own retry seals and adopts without the policy,
// whose moves wait only across its own rollover. A creator move made right after the failure is
// refused close-pending and waits for the epoch; it is offered again as soon as the retried
// adoption exposes the successor, while that adoption's ordinary readiness job still holds the
// creator's maintenance consumer (held open here by the test seam for 3 s). It must be accepted.
it("grid with a writer: a creator move refused close-pending and offered again while the retried adoption prepares readiness is accepted", async () => {
	const restore = await installEnvironment("node", () => undefined);
	const fault: RoleSourceFault = {
		skip: 2,
		fail: 1,
		refusal: { ok: false, kind: "ahe-rejected", cause: { owner: "ahe", reason: "SUBSTRATE_FAILURE" } },
		injected: [],
	};
	roleSourceFault.armed = fault;
	const seam = globalThis as { __creatorOrdinaryReadinessHold?(epoch: number): Promise<void> };
	const heldEpochs: number[] = [];
	let firstOffer = "not made";
	try {
		const policy = await playPastCeiling(
			"grid",
			"writer",
			Number(process.env.FAILED_CLOSE_MOVES ?? 60),
			undefined,
			undefined,
			/role transfer source failed|promotion source failed/u,
			{
				count: 0,
				everyMs: 0,
				// The policy's own re-offer, made straight to the room: natively the policy's next
				// rollover joins the slower retry and its cut would hold the move, which the browser's
				// faster retry does not.
				arm: (_start, room) => {
					const ordinal = 200_000;
					fault.onFail = () => {
						// Once the failed close set its close-pending gate: the first offer is refused.
						setTimeout(() => {
							room.issue(ordinal).then(
								() => (firstOffer = "accepted"),
								(error: unknown) => (firstOffer = error instanceof Error ? error.message : String(error))
							);
						}, 50);
						// Only the first readiness after the failure: the retried close's adoption. The
						// move is offered again inside it, with the successor exposed.
						seam.__creatorOrdinaryReadinessHold = (epoch) => {
							delete seam.__creatorOrdinaryReadinessHold;
							heldEpochs.push(epoch);
							room.track(ordinal, room.issue(ordinal));
							return new Promise((resolve) => setTimeout(resolve, 3_000));
						};
					};
				},
			}
		);
		process.stdout.write(
			`FAILED_CLOSE_FAULT ${JSON.stringify({ injected: fault.injected, heldEpochs, firstOffer, errors: policy?.errors })}\n`
		);
		expect(fault.injected, "the fault fired in a close").toHaveLength(1);
		expect(firstOffer, "the first offer met the close-pending gate").toMatch(/close-pending/u);
		expect(heldEpochs, "the retried adoption's readiness was held").toHaveLength(1);
	} finally {
		roleSourceFault.armed = undefined;
		delete seam.__creatorOrdinaryReadinessHold;
		restore();
	}
}, 1_200_000);
