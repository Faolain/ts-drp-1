import { encodeCanonical } from "@ts-drp/canonical";
import type { DetachedClosureCandidate } from "@ts-drp/control-plane";
import { digestBlob } from "@ts-drp/storage";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { createCreatorCanonicalSyntaxReader } from "../src/internal/creator-snapshot-data.js";
import { uniqueCreatorTransitionCandidate } from "../src/internal/creator-transition-advance.js";

// The recovery source opener now answers its six selections over one closure through one call-local syntax reader.
// Each selection through a shared reader must return exactly the candidate the reader-less selection returns, for any
// sequence of selections over the same closure, including candidate bytes rewritten in place between selections
// (readonly wrappers do not freeze Uint8Array contents) and malformed or non-record bytes.

const KINDS = [
	"drp-anchor-trust-state",
	"drp-hard-epoch-cut",
	"drp-seal-qc",
	"v3-live-generation-2",
	"drp-v3-latched-acl",
	"settlement",
];
const value = fc.oneof(
	{
		weight: 6,
		arbitrary: fc.record({
			kind: fc.constantFrom(...KINDS),
			epoch: fc.oneof(fc.integer({ min: 2, max: 4 }), fc.constant("3")),
			currentEpoch: fc.integer({ min: 2, max: 4 }),
			phase: fc.constantFrom("commit", "prepare", 1),
		}),
	},
	{ weight: 1, arbitrary: fc.oneof(fc.integer(), fc.string(), fc.array(fc.integer())) }
);
type Query = Readonly<{
	kind: string;
	epoch?: number;
	phase?: string;
	rewrite?: Readonly<{ index: number; with: unknown }>;
}>;
const query: fc.Arbitrary<Query> = fc.record(
	{
		kind: fc.constantFrom(...KINDS),
		epoch: fc.integer({ min: 2, max: 4 }),
		phase: fc.constantFrom("commit", "prepare"),
		rewrite: fc.record({ index: fc.nat(7), with: value }),
	},
	{ requiredKeys: ["kind"] }
);

function candidate(input: unknown, truncate: boolean): DetachedClosureCandidate {
	const encoded = encodeCanonical(input);
	const bytes = truncate ? encoded.slice(0, Math.max(0, encoded.byteLength - 1)) : encoded;
	const digest = digestBlob(bytes);
	if (!digest.ok) throw Error("SELECTION_SYNTAX_DIGEST");
	return Object.freeze({ bytes, ref: Object.freeze({ digest: digest.value, byteLength: bytes.byteLength }) });
}

describe("uniqueCreatorTransitionCandidate through one shared syntax reader", () => {
	it("selects exactly what the reader-less selection selects, across in-place rewrites", () => {
		fc.assert(
			fc.property(
				fc.array(fc.record({ value, truncate: fc.boolean() }), { minLength: 1, maxLength: 8 }),
				fc.array(query, { minLength: 1, maxLength: 8 }),
				(raw, queries) => {
					const candidates = raw.map((entry) => candidate(entry.value, entry.truncate && raw.length > 1));
					const syntax = createCreatorCanonicalSyntaxReader();
					for (const { kind, epoch, phase, rewrite } of queries) {
						// Same-length in-place rewrite of one candidate's bytes, when the new encoding fits.
						const target = rewrite === undefined ? undefined : candidates[rewrite.index % candidates.length];
						if (rewrite !== undefined && target !== undefined) {
							const next = encodeCanonical(rewrite.with);
							if (next.byteLength === target.bytes.byteLength) target.bytes.set(next);
						}
						const expected = uniqueCreatorTransitionCandidate(candidates, kind, epoch, phase);
						expect(uniqueCreatorTransitionCandidate(candidates, kind, epoch, phase, syntax)).toBe(expected);
					}
				}
			),
			{ numRuns: 1500 }
		);
	});
});
