import { encodeCanonical } from "@ts-drp/canonical";
import { describe, expect, it } from "vitest";

import { lastPotentialEntryCharge } from "../src/potential-entry-width.js";
import { issuanceSourceCustodyPlanResourceForSizing } from "../src/retirement.js";

// The potential-row entry alternatives' constant widths equal a real encode of each alternative with its
// four source fields at their widest. The literal list below is this test's own copy: adding, removing
// or changing a field in retirement.ts's list fails the first assertion instead of drifting silently.
// Neither is public: the charge production sizing computed is read through the internal module's seam.

const WIDEST_REASON = ["application-state-limit", "admission-rejected", "transient-exhausted"].reduce(
	(widest, reason) => (encodeCanonical(reason).byteLength > encodeCanonical(widest).byteLength ? reason : widest)
);
const EXPECTED = [
	{ disposition: "manual-review", replacementSequence: null },
	{ disposition: "expire", replacementSequence: null, sourceResolutionKind: "frontier" },
	{
		disposition: "expire",
		replacementSequence: null,
		handedBack: { fromIntent: Number.MAX_SAFE_INTEGER, reason: WIDEST_REASON },
	},
	{
		disposition: "transform",
		replacementSequence: Number.MAX_SAFE_INTEGER,
		sourceResolutionKind: "replacement",
		sourceResolutionScope: "replaced-source",
	},
];
const widestSourceFields = {
	sourceSequence: Number.MAX_SAFE_INTEGER,
	sourceDigest: new Uint8Array(32).fill(0xff),
	sourceContextDigest: new Uint8Array(32).fill(0xff),
	sourceResolutionDigest: new Uint8Array(32).fill(0xff),
};

const geometry = {
	maxContextByteLength: 74_107,
	maxCompletionByteLength: 70_432,
	maxCompletionMemberByteLength: 512,
	maxExpiryByteLength: 1_024,
	maxNativeReadByteLength: 786_432,
	maxMemberFrontierByteLength: 4_096,
};
function sized(): NonNullable<ReturnType<typeof lastPotentialEntryCharge>> {
	issuanceSourceCustodyPlanResourceForSizing(
		{ objectId: "potential-entry-widths", author: "writer" },
		null,
		4,
		geometry
	);
	const last = lastPotentialEntryCharge();
	if (last === undefined) throw new Error("sizing computed no potential-row entry charge");
	return last;
}

describe("potential-row entry alternatives: constant widths equal the codec's", () => {
	it("the alternatives sizing charges are exactly this list (a new field fails here)", () => {
		expect(JSON.parse(JSON.stringify(sized().alternatives))).toEqual(EXPECTED);
	});

	it("each constant width is encodeCanonical(alternative + widest source fields).byteLength", () => {
		const { widths, width } = sized().charge;
		expect(widths).toHaveLength(EXPECTED.length);
		EXPECTED.forEach((alternative, index) =>
			expect(widths[index], `alternative ${String(index)}`).toBe(
				encodeCanonical({ ...alternative, ...widestSourceFields }).byteLength
			)
		);
		expect(width).toBe(Math.max(...EXPECTED.map((a) => encodeCanonical({ ...a, ...widestSourceFields }).byteLength)));
	});
});
