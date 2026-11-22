import type * as Canonical from "@ts-drp/canonical";
import { describe, expect, it, vi } from "vitest";

import { issuanceSourceCustodyPlanResourceForSizing } from "../src/retirement.js";

// Track 49 item 5: a potential custody row is charged at the widest of four fixed entry alternatives
// (manual review, frontier expiry, refused-replay hand-back, replaced-source transform). Their widths
// are codec constants, so a warm sizing call must not encode them (5 sizing calls per Writer move).

const recorder = vi.hoisted(() => ({ on: false, alternatives: 0 }));
vi.mock("@ts-drp/canonical", async (importOriginal) => {
	const original = await importOriginal<typeof Canonical>();
	return {
		...original,
		encodeCanonical: (...args: Parameters<typeof original.encodeCanonical>): Uint8Array => {
			const value = args[0] as Record<string, unknown> | null;
			if (
				recorder.on &&
				typeof value === "object" &&
				value !== null &&
				Object.hasOwn(value, "disposition") &&
				Object.hasOwn(value, "replacementSequence") &&
				!Object.hasOwn(value, "sourceSequence")
			)
				recorder.alternatives++;
			return original.encodeCanonical(...args);
		},
	};
});

const scope = { objectId: "potential-entry-encodes", author: "writer" };
const geometry = {
	maxContextByteLength: 74_107,
	maxCompletionByteLength: 70_432,
	maxCompletionMemberByteLength: 512,
	maxExpiryByteLength: 1_024,
	maxNativeReadByteLength: 786_432,
	maxMemberFrontierByteLength: 4_096,
};

describe("potential custody rows: the entry alternatives' widths are constants (count-based)", () => {
	it("a warm sizing call encodes none of the four potential-row entry alternatives", () => {
		issuanceSourceCustodyPlanResourceForSizing(scope, null, 4, geometry); // warm
		recorder.on = true;
		recorder.alternatives = 0;
		issuanceSourceCustodyPlanResourceForSizing(scope, null, 4, geometry);
		recorder.on = false;
		expect(recorder.alternatives, "potential-row entry alternatives encoded by a warm sizing call").toBe(0);
	});
});
