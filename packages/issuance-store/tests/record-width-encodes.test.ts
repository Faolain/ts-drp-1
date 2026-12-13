import { describe, expect, it, vi } from "vitest";

import { countingCanonical } from "../../../tests/fixtures/perf-counts/counting-canonical.js";
import { issuanceSourceCustodyPlanResourceForSizing } from "../src/retirement.js";

// Track 49 item 5 (docs/realtime-latency/tracks/49-per-move-storage): the unsigned width helpers charge
// a record's unknown fields by their key widths and an empty known record by its own width. Both are
// constants of the field name and the codec, so a warm sizing call computes them without encoding.
// The new source-authority record (rule R, 19c50fe1) adds only such constant terms: once warm, it must
// add no canonical encode to issuanceSourceCustodyPlanResourceForSizing (5 sizing calls per Writer move).

const counts = vi.hoisted(() => ({ encode: 0 }));
vi.mock("@ts-drp/canonical", (importOriginal) =>
	countingCanonical(importOriginal, (key) => {
		if (key === "canonical.encode") counts.encode++;
	})
);

const scope = { objectId: "record-width-encodes", author: "writer" };
const base = {
	maxContextByteLength: 74_107,
	maxCompletionByteLength: 70_432,
	maxCompletionMemberByteLength: 512,
	maxExpiryByteLength: 1_024,
	maxNativeReadByteLength: 786_432,
	maxMemberFrontierByteLength: 4_096,
};

function encodesOf(run: () => unknown): number {
	run(); // warm: any one-time constant is computed here
	const before = counts.encode;
	run();
	return counts.encode - before;
}

describe("unsigned record widths: constant key and empty-record widths cost no encode (count-based)", () => {
	it("a new source-authority record adds no canonical encode to a warm custody sizing", () => {
		const without = encodesOf(() => issuanceSourceCustodyPlanResourceForSizing(scope, null, 4, base));
		const withAuthority = encodesOf(() =>
			issuanceSourceCustodyPlanResourceForSizing(scope, null, 4, { ...base, minSourceEpoch: 3 })
		);
		expect(withAuthority - without, "canonical encodes added by the new source-authority record").toBe(0);
	});
});
