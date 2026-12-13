import { encodeCanonical } from "@ts-drp/canonical";
import { describe, expect, it } from "vitest";

import { assertSettlementPlanProgressTransition, copySettlementPlan } from "../src/contract.js";
import type { SettlementPlan } from "../src/types.js";

// Decision row 120: the settlement drain declines a displaced own row whose every move a newer own move
// of the same identity supersedes. ONE plan write turns its unreplaced rebase/transform entry `expire` with
// handedBack {fromIntent 0, reason "superseded"} and no hand-back record. The reason is a new value of a
// closed enumeration: a reader before the fix (9b6200cbc) refuses the plan (copySettlementPlan returns
// undefined), so a downgrade after such a write fails closed on first open (G16). The first case below
// fails at 9b6200cbc for exactly that reason.

const scope = { objectId: "settlement-superseded-decline", author: "writer" };
const digest = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
const rebase = { sourceSequence: 4, sourceDigest: digest(4), disposition: "rebase", replacementSequence: null };
const declined = { ...rebase, disposition: "expire", handedBack: { fromIntent: 0, reason: "superseded" } };
const plan = (entries: readonly unknown[], extra: Record<string, unknown> = {}): SettlementPlan =>
	({ scope, revision: 1, fenceSequence: 3, entries, ...extra }) as unknown as SettlementPlan;

describe("a source the drain declines as superseded", () => {
	it("reads back (a reader before the fix refuses it: fails closed, G16)", () => {
		const read = copySettlementPlan(plan([declined]), scope);
		expect(read, "the plan with a superseded decline is readable").toBeDefined();
		expect(read?.entries[0]?.handedBack).toEqual({ fromIntent: 0, reason: "superseded" });
	});

	it("is refused on a hand-back record: a declined move has no record", () => {
		const record = {
			reason: "superseded",
			sourceSequence: 4,
			sourceDigest: digest(4),
			sourceEpoch: 1,
			intent: 0,
			exactCanonicalOperationBytes: encodeCanonical({ action: "placeBlock", id: "m-1" }),
			reissueSequence: null,
		};
		expect(
			copySettlementPlan(
				plan([{ ...declined, handedBack: { fromIntent: 0, reason: "admission-rejected" } }], { handBacks: [record] }),
				scope
			)
		).toBeUndefined();
	});

	it("refuses an unknown reason (closed enumeration), as the reader before the fix refuses this one", () => {
		expect(
			copySettlementPlan(plan([{ ...declined, handedBack: { fromIntent: 0, reason: "superseded-v2" } }]), scope)
		).toBeUndefined();
	});

	it("is the one-way change of an unreplaced rebase entry, with no record", () => {
		const current = copySettlementPlan(plan([rebase]), scope);
		const next = copySettlementPlan({ ...plan([declined]), revision: 2 } as SettlementPlan, scope);
		expect(current).toBeDefined();
		expect(next).toBeDefined();
		if (current === undefined || next === undefined) throw new Error("Expected settlement plans");
		expect(() => assertSettlementPlanProgressTransition(current, next)).not.toThrow();
		// Never undone, and never changed to another reason.
		expect(() => assertSettlementPlanProgressTransition(next, { ...current, revision: 3 })).toThrow();
		const other = copySettlementPlan(
			{
				...plan([{ ...declined, handedBack: { fromIntent: 0, reason: "admission-rejected" } }]),
				revision: 3,
			} as SettlementPlan,
			scope
		);
		if (other === undefined) throw new Error("Expected alternative plan");
		expect(() => assertSettlementPlanProgressTransition(next, other)).toThrow();
	});

	it("never declines a replaced entry", () => {
		const replaced = copySettlementPlan(plan([{ ...rebase, replacementSequence: 7 }]), scope);
		const next = copySettlementPlan(
			{ ...plan([{ ...declined, replacementSequence: 7 }]), revision: 2 } as SettlementPlan,
			scope
		);
		expect(replaced).toBeDefined();
		// The contract itself refuses an expired entry that names a replacement.
		expect(next).toBeUndefined();
	});

	it("is charged within the widest hand-back reason (G22: the reserve's width is unchanged)", () => {
		expect(encodeCanonical("superseded").byteLength).toBeLessThan(
			encodeCanonical("application-state-limit").byteLength
		);
	});
});
