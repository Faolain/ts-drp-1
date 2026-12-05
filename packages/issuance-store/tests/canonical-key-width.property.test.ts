import { encodeCanonical } from "@ts-drp/canonical";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { canonicalEmptyRecordWidth, canonicalKeyWidth, isEmptyCanonicalRecord } from "../src/canonical-key-width.js";

// The memoized widths are byte-identical to the codec: a key's width is exactly
// encodeCanonical(key).byteLength on a first (encoding) and a repeated (memoized) call, for any key,
// including keys past the memo bound; the empty record's width is exactly encodeCanonical({}).

describe("canonical key and empty-record widths equal the codec's (property)", () => {
	it("canonicalKeyWidth(key) === encodeCanonical(key).byteLength, first and repeated calls", () => {
		fc.assert(
			fc.property(fc.array(fc.string({ unit: "binary", maxLength: 300 }), { maxLength: 40 }), (keys) => {
				for (const key of [...keys, ...keys]) expect(canonicalKeyWidth(key)).toBe(encodeCanonical(key).byteLength);
			}),
			{ numRuns: 400 }
		);
	});

	it("covers every width class of the key length varuint", () => {
		for (const length of [0, 1, 127, 128, 129, 16_383, 16_384, 70_000])
			for (const unit of ["a", "é", "\u{1F600}"]) {
				const key = unit.repeat(length);
				expect(canonicalKeyWidth(key)).toBe(encodeCanonical(key).byteLength);
				expect(canonicalKeyWidth(key)).toBe(encodeCanonical(key).byteLength);
			}
	});

	it("the empty record's width is the codec's, and only {}-equivalent records take it", () => {
		expect(canonicalEmptyRecordWidth()).toBe(encodeCanonical({}).byteLength);
		expect(canonicalEmptyRecordWidth()).toBe(encodeCanonical({}).byteLength);
		expect(isEmptyCanonicalRecord({})).toBe(true);
		expect(isEmptyCanonicalRecord({ a: 1 })).toBe(false);
		expect(isEmptyCanonicalRecord(Object.create(null) as object)).toBe(false);
		expect(isEmptyCanonicalRecord({ [Symbol("s")]: 1 })).toBe(false);
		expect(isEmptyCanonicalRecord(Object.defineProperty({}, "hidden", { value: 1, enumerable: false }))).toBe(false);
		expect(isEmptyCanonicalRecord([])).toBe(false);
	});
});
