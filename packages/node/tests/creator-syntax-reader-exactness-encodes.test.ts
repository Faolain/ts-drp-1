import { encodeCanonical } from "@ts-drp/canonical";
import { observeCanonicalCalls } from "@ts-drp/canonical/instrumentation";
import { afterEach, describe, expect, it } from "vitest";

import { createCreatorCanonicalSyntaxReader } from "../src/internal/creator-snapshot-data.js";

// The creator syntax reader's canonical-record reads (canonicalSelection, record, snapshot) check each captured
// entry once by re-encoding its decoded value and comparing bytes. The module's own whole-record reader
// (canonicalCreatorDataRecord) skips that re-encode when its single decode proves default-limit canonicality
// (decodeCanonicalExactness). Count-based: canonical-record reads of N distinct exact records through one reader
// encode nothing, and a record whose decode does not prove exactness (a leading BOM string) still runs the
// original re-encode-and-compare once.

afterEach(() => observeCanonicalCalls(undefined));

function counted<T>(run: () => T): Readonly<{ value: T; encodes: number; decodes: number }> {
	let encodes = 0,
		decodes = 0;
	observeCanonicalCalls((kind) => {
		if (kind === "encode") encodes++;
		else decodes++;
	});
	try {
		return { value: run(), encodes, decodes };
	} finally {
		observeCanonicalCalls(undefined);
	}
}

describe("creator syntax reader: canonical-record reads of exact records", () => {
	it("N distinct exact records through canonicalSelection and record decode N times and encode none", () => {
		const records = Array.from({ length: 6 }, (_, index) => ({
			kind: index % 2 === 0 ? "drp-hard-epoch-cut" : "drp-seal-qc",
			epoch: index,
			phase: "commit",
			payload: new Uint8Array([index, 1, 2, 3]),
			nested: { values: [index, "x"], flag: true },
		}));
		const bytes = records.map((record) => encodeCanonical(record));
		const reader = createCreatorCanonicalSyntaxReader();
		const { value, encodes, decodes } = counted(() =>
			bytes.map((item) => [reader.canonicalSelection(item), reader.record(item)] as const)
		);
		expect(value.map(([selection]) => selection?.epoch)).toEqual([0, 1, 2, 3, 4, 5]);
		expect(value.map(([, record]) => record?.kind)).toEqual(records.map((record) => record.kind));
		expect(decodes).toBe(bytes.length);
		// Before: one re-encode per distinct entry (6).
		expect(encodes).toBe(0);
	});

	it("a record whose decode does not prove exactness still runs the re-encode comparison once, and is refused", () => {
		const canonical = encodeCanonical({ kind: "drp-hard-epoch-cut", note: "x" });
		// Splice a leading BOM into the string "x": decoding strips it, so the value re-encodes without it.
		const marker = canonical.lastIndexOf(0x78);
		const length = canonical[marker - 1] as number;
		const bom = new Uint8Array([
			...canonical.subarray(0, marker - 1),
			length + 3,
			0xef,
			0xbb,
			0xbf,
			...canonical.subarray(marker),
		]);
		const reader = createCreatorCanonicalSyntaxReader();
		const { value, encodes } = counted(() => [reader.canonicalSelection(bom), reader.record(bom)]);
		expect(value).toEqual([undefined, undefined]);
		expect(encodes).toBe(1);
	});
});
