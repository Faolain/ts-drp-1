import { compareBytes, decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { createCreatorCanonicalSyntaxReader } from "../src/internal/creator-snapshot-data.js";

// The creator syntax reader now skips its canonical-record re-encode when the entry's single decode proves
// default-limit canonicality. For any sequence of reads through one reader, over inputs that include exact
// records, non-exact decodable records (a leading BOM string, an unsafe integral float), malformed bytes and
// in-place rewrites between reads, canonicalSelection and record must answer exactly what the original rule
// (decode, whole-object check, re-encode and compare bytes) answers on the bytes as they are at that read.

function original(bytes: Uint8Array): Readonly<Record<string, unknown>> | undefined {
	try {
		const value = decodeCanonical(bytes);
		return value !== null &&
			typeof value === "object" &&
			!Array.isArray(value) &&
			compareBytes(encodeCanonical(value), bytes) === 0
			? (value as Readonly<Record<string, unknown>>)
			: undefined;
	} catch {
		return undefined;
	}
}
const selection = (record: Readonly<Record<string, unknown>> | undefined): unknown =>
	record === undefined
		? undefined
		: {
				kind: typeof record.kind === "string" ? record.kind : undefined,
				epoch: typeof record.epoch === "number" ? record.epoch : undefined,
				currentEpoch: typeof record.currentEpoch === "number" ? record.currentEpoch : undefined,
				phase: typeof record.phase === "string" ? record.phase : undefined,
				currentAclDigest: typeof record.currentAclDigest === "string" ? record.currentAclDigest : undefined,
			};

const leaf = fc.oneof(
	fc.constant(null),
	fc.boolean(),
	fc.integer({ min: -1_000_000, max: 1_000_000 }),
	fc.double({ noNaN: true, noDefaultInfinity: true }).filter((value) => !Number.isInteger(value)),
	fc.string({ maxLength: 6 }),
	fc.uint8Array({ maxLength: 6 })
);
const { tree } = fc.letrec((tie) => ({
	tree: fc.oneof(
		{ depthSize: "small", withCrossShrink: true },
		leaf,
		fc.array(tie("tree"), { maxLength: 3 }),
		fc.dictionary(fc.string({ minLength: 1, maxLength: 4 }), tie("tree"), { maxKeys: 3 })
	),
}));
const record = fc.record(
	{
		kind: fc.constantFrom("drp-hard-epoch-cut", "drp-seal-qc", "drp-anchor-trust-state"),
		epoch: fc.nat(6),
		currentEpoch: fc.nat(6),
		phase: fc.constantFrom("commit", "prepare"),
		currentAclDigest: fc.constantFrom("acl", "other"),
		body: tree,
	},
	{ requiredKeys: ["kind"] }
);

/** Replaces the first occurrence of `from` in `bytes` with `to` (same or different length). */
function splice(bytes: Uint8Array, from: readonly number[], to: readonly number[]): Uint8Array | undefined {
	for (let index = 0; index + from.length <= bytes.length; index++)
		if (from.every((byte, offset) => bytes[index + offset] === byte))
			return new Uint8Array([...bytes.subarray(0, index), ...to, ...bytes.subarray(index + from.length)]);
	return undefined;
}
const FLOAT_ONE_HALF = [0x3f, 0xf8, 0, 0, 0, 0, 0, 0];
const FLOAT_TWO_POW_60 = [0x43, 0xb0, 0, 0, 0, 0, 0, 0];

type Shape = "exact" | "bom" | "unsafe-float" | "truncated" | "flipped" | "array";
const input = fc.record({
	value: record,
	shape: fc.oneof(
		{ weight: 6, arbitrary: fc.constant<Shape>("exact") },
		{ weight: 2, arbitrary: fc.constant<Shape>("bom") },
		{ weight: 2, arbitrary: fc.constant<Shape>("unsafe-float") },
		{ weight: 1, arbitrary: fc.constantFrom<Shape>("truncated", "flipped", "array") }
	),
	flip: fc.nat(),
});
function build({ value, shape, flip }: { value: unknown; shape: Shape; flip: number }): Uint8Array {
	const marked = { ...(value as object), note: "x", f: 1.5 };
	const bytes = encodeCanonical(shape === "array" ? [marked] : marked);
	if (shape === "bom") return splice(bytes, [0x01, 0x78], [0x04, 0xef, 0xbb, 0xbf, 0x78]) ?? bytes;
	if (shape === "unsafe-float") return splice(bytes, FLOAT_ONE_HALF, FLOAT_TWO_POW_60) ?? bytes;
	if (shape === "truncated") return bytes.slice(0, Math.max(0, bytes.length - 1 - (flip % 4)));
	if (shape === "flipped") {
		const copy = new Uint8Array(bytes);
		copy[flip % copy.length] = (copy[flip % copy.length] as number) ^ (1 << flip % 8);
		return copy;
	}
	return bytes;
}

describe("creator syntax reader: exactness-skipped re-encode answers the original rule", () => {
	it("canonicalSelection and record match decode + re-encode-compare on the current bytes, read after read", () => {
		const seen = { accepted: 0, refusedDecodable: 0, rewritten: 0 };
		fc.assert(
			fc.property(
				fc.array(input, { minLength: 1, maxLength: 5 }),
				fc.array(
					fc.record({
						index: fc.nat(),
						read: fc.constantFrom("canonicalSelection", "record"),
						rewrite: fc.option(input, { freq: 4 }),
					}),
					{ minLength: 1, maxLength: 12 }
				),
				(inputs, steps) => {
					const buffers = inputs.map(build);
					const reader = createCreatorCanonicalSyntaxReader();
					for (const step of steps) {
						const target = buffers[step.index % buffers.length] as Uint8Array;
						if (step.rewrite !== null) {
							const next = build(step.rewrite);
							// In place, as a mutable candidate wrapper can be rewritten between reads.
							if (next.length === target.length && compareBytes(next, target) !== 0) {
								target.set(next);
								seen.rewritten++;
							}
						}
						const expected = original(target);
						if (expected !== undefined) seen.accepted++;
						else {
							try {
								decodeCanonical(target);
								seen.refusedDecodable++;
							} catch {
								// malformed: refused by both
							}
						}
						if (step.read === "record") expect(reader.record(target)).toEqual(expected);
						else expect(reader.canonicalSelection(target)).toEqual(selection(expected));
					}
				}
			),
			{ numRuns: 1500 }
		);
		// Not vacuous: accepted reads, refused decodable (non-exact) reads and in-place rewrites all occur.
		expect(seen.accepted).toBeGreaterThan(2000);
		expect(seen.refusedDecodable).toBeGreaterThan(500);
		expect(seen.rewritten).toBeGreaterThan(50);
	});
});
