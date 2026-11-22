import { encodeCanonical } from "@ts-drp/canonical";
import { describe, expect, it } from "vitest";

import { ISSUANCE_POTENTIAL_ENTRY_ALTERNATIVES, issuancePotentialEntryCharge } from "../src/retirement.js";

// The potential-row entry alternatives' constant widths equal a real encode of each alternative with its
// four source fields at their widest. The literal list below is this test's own copy: adding, removing
// or changing a field in the module's list fails the first assertion instead of drifting silently.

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

describe("potential-row entry alternatives: constant widths equal the codec's", () => {
	it("the module's alternatives are exactly this list (a new field fails here)", () => {
		expect(JSON.parse(JSON.stringify(ISSUANCE_POTENTIAL_ENTRY_ALTERNATIVES))).toEqual(EXPECTED);
	});

	it("each constant width is encodeCanonical(alternative + widest source fields).byteLength", () => {
		const { widths, width } = issuancePotentialEntryCharge();
		expect(widths).toHaveLength(EXPECTED.length);
		EXPECTED.forEach((alternative, index) =>
			expect(widths[index], `alternative ${String(index)}`).toBe(
				encodeCanonical({ ...alternative, ...widestSourceFields }).byteLength
			)
		);
		expect(width).toBe(Math.max(...EXPECTED.map((a) => encodeCanonical({ ...a, ...widestSourceFields }).byteLength)));
	});
});
