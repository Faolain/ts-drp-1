/* eslint-disable @typescript-eslint/explicit-function-return-type -- Native room helpers retain fixture types. */
// Part 5 of the app rollover policy suite (tests/fixtures/app-rollover-policy/native.ts): creator moves during the
// retried adoption's fence.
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

// Failed-close follow-on (census): browser Grid with the readiness fix, after a forced role-transfer
// failure, failed the retried adoption terminally ("v3 room settlement issue failed: ... creator
// issuance maintenance prefix sizing is unavailable: MAINTENANCE_POST_ADOPTION_CENSUS_UNAVAILABLE",
// diag 75cebd40: the census resolver's settlement preview was stale). The session's retry adopts
// without the policy's cut, so the app keeps issuing; each creator move allocates the room's next
// logical time as it passes the barriers, even when the adoption then holds it. The adoption's epoch
// fence sizes its post-adoption census with the room's settlement preview, which carries that clock,
// and re-checks it after host turns. A creator move made inside that window (held open here by the
// test seam at the first fence quote after the failure) must not fail the adoption.
it("grid with a writer: a creator move made while the retried adoption sizes its epoch fence leaves the adoption and the move accepted", async () => {
	// The successor fence clock each census preview saw, and the clock each fence was issued with.
	const previews: { key: string; at: number }[] = [];
	const fences = new Map<string, number>();
	const restore = await installEnvironment("node", (event) => {
		if (event.kind === "successor-settlement-preview")
			previews.push({
				key: `${String(event.author)}@${String(event.successorEpoch)}`,
				at: event.fenceLogicalTime as number,
			});
		if (event.kind === "author-fence-issued")
			fences.set(`${String(event.author)}@${String(event.epoch)}`, event.logicalTime as number);
	});
	const fault: RoleSourceFault = {
		skip: 2,
		fail: 1,
		refusal: { ok: false, kind: "ahe-rejected", cause: { owner: "ahe", reason: "SUBSTRATE_FAILURE" } },
		injected: [],
	};
	roleSourceFault.armed = fault;
	const seam = globalThis as { __creatorFenceQuoteHold?(epoch: number): Promise<void> };
	const heldEpochs: number[] = [];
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
				arm: (_start, room) => {
					fault.onFail = () => {
						// Only the first fence quote after the failure: the retried adoption's epoch fence.
						seam.__creatorFenceQuoteHold = (epoch) => {
							delete seam.__creatorFenceQuoteHold;
							heldEpochs.push(epoch);
							room.track(300_000, room.issue(300_000));
							return new Promise((resolve) => setTimeout(resolve, 500));
						};
					};
				},
			}
		);
		process.stdout.write(
			`FAILED_CLOSE_FENCE ${JSON.stringify({ injected: fault.injected, heldEpochs, errors: policy?.errors })}\n`
		);
		expect(fault.injected, "the fault fired in a close").toHaveLength(1);
		expect(heldEpochs, "the retried adoption's fence quote was held").toHaveLength(1);
		// No issued fence takes a clock below one previewed for it: the census charges the clock
		// at full width, and the fence takes the room's current (monotonic) clock.
		const compared = previews.filter((preview) => fences.has(preview.key));
		process.stdout.write(
			`FAILED_CLOSE_FENCE_CLOCKS ${JSON.stringify({
				previews: previews.length,
				compared: compared.length,
				below: compared.filter((preview) => (fences.get(preview.key) ?? 0) < preview.at),
			})}\n`
		);
		expect(compared.length, "previewed fences that were issued").toBeGreaterThan(0);
		for (const preview of compared)
			expect(fences.get(preview.key), `fence clock ${preview.key}`).toBeGreaterThanOrEqual(preview.at);
	} finally {
		roleSourceFault.armed = undefined;
		delete seam.__creatorFenceQuoteHold;
		restore();
	}
}, 1_200_000);

// The race behind "v3 author fence does not match the issuance lineage" (policy-native, 2 of ~13 whole-file runs at
// the overlay tip; caught in diag/pnf-fence-race-20261202 pnf4-diag-2). The retried adoption's settlement drain reads
// the author's next sequence for its fence before the fence takes its turn in the plane's issue queue, and the
// creator's own adoption does not hold its new moves. A creator move already in that queue (or entering it) commits
// first, at the sequence the fence read, and the fence is refused when it signs: the adoption fails terminally.
// Here the seam right after the drain's lineage read issues one creator move and lets it commit first. The fence must
// still be issued at its own sequence, and the adoption and the move accepted.
it("grid with a writer: a creator move that commits between the retried adoption's fence sequence read and its issue leaves the adoption and the move accepted", async () => {
	const restore = await installEnvironment("node", () => undefined);
	const fault: RoleSourceFault = {
		skip: 2,
		fail: 1,
		refusal: { ok: false, kind: "ahe-rejected", cause: { owner: "ahe", reason: "SUBSTRATE_FAILURE" } },
		injected: [],
	};
	roleSourceFault.armed = fault;
	const seam = globalThis as {
		__settlementFenceLineageRead?(read: Readonly<{ epoch: number | undefined; creator: boolean }>): Promise<void>;
	};
	const heldEpochs: (number | undefined)[] = [];
	let moveOutcome = "not made";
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
				arm: (_start, room) => {
					fault.onFail = () => {
						// Only the creator's first fence sequence read after the failure: the retried adoption's.
						seam.__settlementFenceLineageRead = async (read) => {
							if (!read.creator) return;
							delete seam.__settlementFenceLineageRead;
							heldEpochs.push(read.epoch);
							const move = room.issue(400_000);
							room.track(400_000, move);
							await Promise.race([
								move.then(
									() => void (moveOutcome = "accepted"),
									(error: unknown) => void (moveOutcome = error instanceof Error ? error.message : String(error))
								),
								new Promise((resolve) => setTimeout(resolve, 5_000)),
							]);
						};
					};
				},
			}
		);
		process.stdout.write(
			`FAILED_CLOSE_FENCE_RACE ${JSON.stringify({ injected: fault.injected, heldEpochs, moveOutcome, errors: policy?.errors })}\n`
		);
		expect(fault.injected, "the fault fired in a close").toHaveLength(1);
		expect(heldEpochs, "the retried adoption's fence sequence read was held").toHaveLength(1);
		expect(moveOutcome, "the creator move committed inside the window").toBe("accepted");
	} finally {
		roleSourceFault.armed = undefined;
		delete seam.__settlementFenceLineageRead;
		restore();
	}
}, 1_200_000);
