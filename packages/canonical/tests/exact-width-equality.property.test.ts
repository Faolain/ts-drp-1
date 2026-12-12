// canonicalWidth, canonicalValuesEqual and encodeCanonicalSized against the encoder they stand in for (fix/minimum-encodes).
//
// canonicalWidth(v, L) must equal encodeCanonical(v, L).byteLength, and canonicalValuesEqual(a, b, L) must equal
// compareBytes(encodeCanonical(a, L), encodeCanonical(b, L)) === 0, with the SAME refusal (class and message)
// whenever the encoder refuses; encodeCanonicalSized(v, L) must equal encodeCanonical(v, L) byte for byte, or refuse alike. Both are pure functions of their inputs (no state, no cache): property tests over
// random and edge inputs are their equivalence proof, not a Quint model.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
	canonicalValuesEqual,
	canonicalWidth,
	compareBytes,
	decodeCanonical,
	encodeCanonical,
	encodeCanonicalSized,
	observeCanonicalCalls,
	type CanonicalLimits,
} from "../src/internal/codec.js";

type Outcome = { ok: unknown } | { error: string; message: string };
const outcome = (action: () => unknown): Outcome => {
	try {
		return { ok: action() };
	} catch (error) {
		return { error: (error as Error).constructor.name, message: (error as Error).message };
	}
};

const loneSurrogate = fc.integer({ min: 0xd800, max: 0xdfff }).map((code) => String.fromCharCode(code));
const text = fc.oneof(
	fc.string({ maxLength: 12 }),
	fc.string({ unit: "binary", maxLength: 40 }),
	fc.array(fc.oneof(fc.string({ maxLength: 3 }), loneSurrogate), { maxLength: 4 }).map((parts) => parts.join("")),
	fc.constantFrom("", "a", "é", "€", "😀", "x".repeat(130), "é".repeat(70))
);
const number = fc.oneof(
	fc.integer(),
	fc.double(),
	fc.constantFrom(
		0,
		-0,
		NaN,
		Infinity,
		-Infinity,
		2 ** 53 - 1,
		-(2 ** 53 - 1),
		2 ** 53,
		-(2 ** 53),
		2 ** 60,
		-(2 ** 60),
		0.5,
		-1e-300,
		63,
		64,
		-64,
		-65,
		8191,
		8192,
		-0x10000000000000,
		-0x10000000000001
	)
);
const bytes = fc.uint8Array({ maxLength: 140 });

/** Values in and around the canonical domain, including every refusal the encoder knows. */
const value = fc.letrec<{ value: unknown }>((tie) => ({
	value: fc.oneof(
		{ depthSize: "small", withCrossShrink: true },
		fc.constantFrom(null, true, false, undefined),
		number,
		text,
		bytes,
		fc.bigInt({ min: BigInt(-10), max: BigInt(10) }),
		fc.constantFrom(Symbol("s"), () => 1, new Date(0), /x/u, new ArrayBuffer(2), new DataView(new ArrayBuffer(2))),
		fc.array(fc.oneof(fc.double(), fc.constant(NaN)), { maxLength: 3 }).map((items) => Float32Array.from(items)),
		fc.array(fc.integer(), { maxLength: 3 }).map((items) => Int32Array.from(items)),
		fc.array(tie("value"), { maxLength: 4 }),
		fc.array(tie("value"), { maxLength: 4 }).map((items) => {
			const sparse = [...items];
			sparse.length += 1;
			return sparse;
		}),
		fc.dictionary(text, tie("value"), { maxKeys: 4 }),
		fc
			.dictionary(fc.string({ maxLength: 4 }), tie("value"), { maxKeys: 3 })
			.map((entries) => Object.assign(Object.create(null) as object, entries)),
		fc.array(fc.tuple(tie("value"), tie("value")), { maxLength: 3 }).map((entries) => new Map(entries)),
		fc.array(tie("value"), { maxLength: 3 }).map((items) => new Set(items)),
		fc
			.tuple(
				fc.dictionary(fc.string({ maxLength: 3 }), tie("value"), { maxKeys: 2 }),
				fc.string({ maxLength: 3 }),
				tie("value")
			)
			.map(([base, key, hidden]) => Object.defineProperty({ ...base }, key, { value: hidden, enumerable: false })),
		fc
			.tuple(fc.string({ maxLength: 3 }), tie("value"))
			.map(([key, item]) => Object.defineProperty({}, key, { get: () => item, enumerable: true })),
		tie("value").map((item) => ({ [Symbol("k")]: item })),
		tie("value").map(
			(item) =>
				new (class Box {
					public constructor(public readonly item: unknown) {}
				})(item)
		)
	),
})).value;

const limits = fc.oneof(
	fc.constant<Partial<CanonicalLimits>>({}),
	fc.record({
		maxBytes: fc.integer({ min: 1, max: 400 }),
		maxDepth: fc.integer({ min: 0, max: 6 }),
		maxItems: fc.integer({ min: 0, max: 5 }),
	})
);

const nest = (depth: number, leaf: unknown, kind: "array" | "object"): unknown => {
	let node = leaf;
	for (let index = 0; index < depth; index++) node = kind === "array" ? [node] : { k: node };
	return node;
};

describe("canonicalWidth: the encoder's length and refusals", () => {
	it("random values and limits", () => {
		fc.assert(
			fc.property(value, limits, (input, configured) => {
				const expected = outcome(() => encodeCanonical(input, configured).byteLength);
				expect(outcome(() => canonicalWidth(input, configured))).toEqual(expected);
			}),
			{ numRuns: 4000 }
		);
	});
	it("depth, byte and item boundaries", () => {
		for (const kind of ["array", "object"] as const)
			for (let depth = 10; depth <= 18; depth++)
				for (const maxDepth of [12, 14, 15, 16, 128]) {
					const input = nest(depth, "leaf", kind);
					expect(outcome(() => canonicalWidth(input, { maxDepth }))).toEqual(
						outcome(() => encodeCanonical(input, { maxDepth }).byteLength)
					);
				}
		for (const input of [["x".repeat(100)], { a: new Uint8Array(200) }, "é".repeat(64), [1, 2, 3, 4]]) {
			const exact = encodeCanonical(input).byteLength;
			for (const maxBytes of [exact - 1, exact, exact + 1, 50, 1])
				for (const maxItems of [3, 4, 100])
					expect(outcome(() => canonicalWidth(input, { maxBytes, maxItems }))).toEqual(
						outcome(() => encodeCanonical(input, { maxBytes, maxItems }).byteLength)
					);
		}
		const cyclic: unknown[] = [];
		cyclic.push(cyclic);
		expect(outcome(() => canonicalWidth(cyclic))).toEqual(outcome(() => encodeCanonical(cyclic).byteLength));
		const shared = { a: 1 };
		expect(canonicalWidth([shared, shared])).toBe(encodeCanonical([shared, shared]).byteLength);
	});
	it("is not an encode", () => {
		let encodes = 0;
		observeCanonicalCalls((kind) => {
			if (kind === "encode") encodes++;
		});
		try {
			canonicalWidth({ a: [1, "b", new Uint8Array(3)], c: { d: null } });
		} finally {
			observeCanonicalCalls(undefined);
		}
		expect(encodes).toBe(0);
	});
});

const equalOutcome = (left: unknown, right: unknown, configured: Partial<CanonicalLimits>): Outcome =>
	outcome(() => compareBytes(encodeCanonical(left, configured), encodeCanonical(right, configured)) === 0);

describe("canonicalValuesEqual: byte equality of two encodings, with the encoder's refusals", () => {
	it("random pairs", () => {
		fc.assert(
			fc.property(value, value, limits, (left, right, configured) => {
				expect(outcome(() => canonicalValuesEqual(left, right, configured))).toEqual(
					equalOutcome(left, right, configured)
				);
			}),
			{ numRuns: 3000 }
		);
	});
	it("a value against itself, its canonical round trip and a one-place change", () => {
		fc.assert(
			fc.property(value, limits, fc.nat(), (input, configured, pick) => {
				expect(outcome(() => canonicalValuesEqual(input, input, configured))).toEqual(
					equalOutcome(input, input, configured)
				);
				let copy: unknown;
				try {
					copy = decodeCanonical(encodeCanonical(input));
				} catch {
					return;
				}
				expect(outcome(() => canonicalValuesEqual(input, copy, configured))).toEqual(
					equalOutcome(input, copy, configured)
				);
				expect(outcome(() => canonicalValuesEqual(copy, input, configured))).toEqual(
					equalOutcome(copy, input, configured)
				);
				const changed =
					Array.isArray(copy) && copy.length > 0
						? copy.map((item, index) => (index === pick % copy.length ? [item] : item))
						: copy !== null && typeof copy === "object" && !(copy instanceof Uint8Array) && Object.keys(copy).length > 0
							? { ...copy, [Object.keys(copy)[pick % Object.keys(copy).length]]: "changed" }
							: [copy];
				expect(outcome(() => canonicalValuesEqual(input, changed, configured))).toEqual(
					equalOutcome(input, changed, configured)
				);
			}),
			{ numRuns: 3000 }
		);
	});
	it("normalizations and near misses", () => {
		const cases: [unknown, unknown][] = [
			[0, -0],
			[1, 1.0],
			[[0], [-0]],
			[
				{ a: 1, b: 2 },
				{ b: 2, a: 1 },
			],
			[{ a: 1 }, { a: 1, b: undefined }],
			[new Uint8Array([1, 2]), new Uint8Array([1, 2])],
			[new Uint8Array([1, 2]), [1, 2]],
			["1", 1],
			[null, false],
			[[], {}],
			[{ a: [] }, { a: {} }],
			[Object.assign(Object.create(null) as object, { a: 1 }), { a: 1 }],
			[["a", "b"], ["ab"]],
			[2 ** 53, 2 ** 53],
			[NaN, NaN],
			["\ud800", "\ud800"],
			[
				[1, NaN],
				[2, 3],
			],
			[
				[2, 3],
				[1, NaN],
			],
			[new Map([[1, 2]]), new Map([[1, 2]])],
			[Buffer.from([1]), new Uint8Array([1])],
			[nest(70, 1, "array"), nest(70, 1, "array")],
		];
		for (const [left, right] of cases)
			for (const configured of [{}, { maxBytes: 4 }, { maxDepth: 1 }, { maxItems: 1 }])
				expect(outcome(() => canonicalValuesEqual(left, right, configured))).toEqual(
					equalOutcome(left, right, configured)
				);
	});
	it("encodes nothing when both sides are plain data", () => {
		let encodes = 0;
		observeCanonicalCalls((kind) => {
			if (kind === "encode") encodes++;
		});
		try {
			expect(canonicalValuesEqual(["room", 3, "ab"], ["room", 3, "ab"])).toBe(true);
			expect(
				canonicalValuesEqual(
					{ objectId: "o", epoch: 2, digest: new Uint8Array(32) },
					{ epoch: 2, objectId: "o", digest: new Uint8Array(32) }
				)
			).toBe(true);
			expect(canonicalValuesEqual(["room", 3], ["room", 4])).toBe(false);
		} finally {
			observeCanonicalCalls(undefined);
		}
		expect(encodes).toBe(0);
	});
});

describe("encodeCanonicalSized: the encoder's bytes and refusals in one exact buffer", () => {
	const sized = (input: unknown, configured: Partial<CanonicalLimits>): Outcome =>
		outcome(() => Array.from(encodeCanonicalSized(input, configured)));
	const reference = (input: unknown, configured: Partial<CanonicalLimits>): Outcome =>
		outcome(() => Array.from(encodeCanonical(input, configured)));
	it("random values and limits", () => {
		fc.assert(
			fc.property(value, limits, (input, configured) => {
				expect(sized(input, configured)).toEqual(reference(input, configured));
			}),
			{ numRuns: 4000 }
		);
	});
	it("key order, unicode and long keys, nesting, trailing scalars and boundaries", () => {
		const cases: unknown[] = [
			{
				signature: new Uint8Array(64),
				authorSequence: 7,
				canonicalPreimageBytes: new Uint8Array(70_000),
				digest: new Uint8Array(32),
				author: "a",
				objectId: "o",
			},
			{
				"b": 1,
				"a": 2,
				"10": 3,
				"2": 4,
				"aa": 5,
				"é": 6,
				["k".repeat(200)]: 7,
				"😀": 8,
				"z": -0,
				"y": 2 ** 53 - 1,
				"x": -(2 ** 53 - 1),
				"w": 0.5,
			},
			[{ z: [{ y: 1, x: 2 }], a: null }, [], {}, "", new Uint8Array(0), -0x10000000000001],
			Object.assign(Object.create(null) as object, { b: [1], a: { d: 1, c: 2 } }),
			Object.defineProperty({ b: 1, a: 2 }, "hidden", { value: 3, enumerable: false }),
			{
				m: new Map<unknown, unknown>([
					[{ b: 1, a: 2 }, [3]],
					["k", { d: 1, c: 2 }],
				]),
				s: new Set([{ b: 1, a: 1 }, 2]),
				f: Float64Array.of(1.5),
			},
			{ a: 1, tail: 2 ** 40 },
			[1, 2, 3, 2 ** 52],
			nest(16, { b: 1, a: 2 }, "object"),
			nest(16, [1], "array"),
		];
		for (const input of cases)
			for (const configured of [
				{},
				{ maxDepth: 14 },
				{ maxDepth: 2 },
				{ maxItems: 3 },
				{ maxBytes: 100 },
				{ maxBytes: 70_200 },
			])
				expect(sized(input, configured)).toEqual(reference(input, configured));
	});
	it("returns an owned exact buffer and counts as one encode", () => {
		let encodes = 0;
		observeCanonicalCalls((kind) => {
			if (kind === "encode") encodes++;
		});
		let bytes: Uint8Array;
		try {
			bytes = encodeCanonicalSized({ z: 1, a: new Uint8Array(200_000), m: "x" });
		} finally {
			observeCanonicalCalls(undefined);
		}
		expect(encodes).toBe(1);
		expect(bytes.byteOffset).toBe(0);
		expect(bytes.buffer.byteLength).toBe(bytes.byteLength);
		expect(Array.from(bytes)).toEqual(Array.from(encodeCanonical({ z: 1, a: new Uint8Array(200_000), m: "x" })));
	});
});
