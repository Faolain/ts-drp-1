import { describe, expect, it } from "vitest";

import { createDomainHashStream } from "../src/domain-hash-stream.js";
import {
	canonicalValuesEqual,
	canonicalWidth,
	decodeCanonicalExactness,
	encodeCanonicalFragment,
	encodeCanonicalSized,
	getCanonicalEncodedFragmentBytes,
	scanCanonicalFields,
	scanCanonicalFieldSlices,
} from "../src/exact.js";
import {
	CanonicalDecodingError,
	CanonicalEncodingError,
	decodeCanonical,
	encodeCanonical,
	hashDomain,
} from "../src/index.js";
import * as reference from "./reference/codec-v1.js";

/** Deterministic xorshift32 PRNG for reproducible fuzzing. */
function rng(seed: number): () => number {
	let state = seed >>> 0 || 1;
	return () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) / 0x1_0000_0000;
	};
}

const KEYS = [
	"",
	"a",
	"x",
	"y",
	"id",
	"kind",
	"epoch",
	"phase",
	"author",
	"anchor",
	"objectId",
	"payload",
	"closedEpoch",
	"currentEpoch",
	"protocolMajor",
	"authorSequence",
	"settlementSource",
	"snapshotManifestDigest",
	"__proto__",
	"peer-ä",
	"peer-😀",
	"\ufeffkind",
	"k".repeat(130),
];

const STRINGS = [
	"",
	"a",
	"kind",
	"drp-hard-epoch-cut",
	"drp-seal-qc",
	"commit",
	"a".repeat(64),
	"b".repeat(127),
	"c".repeat(128),
	"d".repeat(260),
	"peer-ä",
	"日本語😀",
	"\ufeffbom",
	"\u0000",
];

function randomCanonicalValue(next: () => number, depth: number, primitiveLeavesOnly = false): unknown {
	const maxPick = depth > 3 ? (primitiveLeavesOnly ? 6 : 8) : primitiveLeavesOnly ? 10 : 14;
	const pick = Math.floor(next() * maxPick);
	switch (pick) {
		case 0:
			return null;
		case 1:
			return next() < 0.5;
		case 2:
			return Math.floor((next() - 0.5) * 2 ** Math.floor(next() * 52));
		case 3:
			return [
				0,
				1,
				-1,
				63,
				64,
				-64,
				-65,
				127,
				128,
				2 ** 31 - 1,
				-(2 ** 31),
				Number.MAX_SAFE_INTEGER,
				Number.MIN_SAFE_INTEGER,
			][Math.floor(next() * 13)];
		case 4:
			return (next() - 0.5) * 1e5 + 0.125;
		case 5:
			return STRINGS[Math.floor(next() * STRINGS.length)];
		case 6:
			if (primitiveLeavesOnly) {
				return Array.from({ length: Math.floor(next() * 5) }, () => randomCanonicalValue(next, depth + 1, true));
			}
			return Uint8Array.from({ length: Math.floor(next() * 96) }, () => Math.floor(next() * 256));
		case 7:
			if (primitiveLeavesOnly) {
				const obj: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
				const count = Math.floor(next() * 6);
				for (let i = 0; i < count; i++) {
					obj[KEYS[Math.floor(next() * (KEYS.length - 2))]] = randomCanonicalValue(next, depth + 1, true);
				}
				return obj;
			}
			return [
				Float32Array.of(0, 1.5, -2.25),
				Float64Array.of(0.5, -1e9),
				Int32Array.of(-7, 0, 42),
				Uint32Array.of(0, 0xffffffff),
			][Math.floor(next() * 4)];
		case 8:
		case 9: {
			const obj: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
			const count = Math.floor(next() * 7);
			for (let i = 0; i < count; i++) {
				const k = KEYS[Math.floor(next() * KEYS.length)];
				obj[k] = randomCanonicalValue(next, depth + 1, primitiveLeavesOnly);
			}
			return obj;
		}
		case 10:
			return Array.from({ length: Math.floor(next() * 5) }, () =>
				randomCanonicalValue(next, depth + 1, primitiveLeavesOnly)
			);
		case 11:
			return new Map(
				Array.from({ length: Math.floor(next() * 4) }, () => [
					randomCanonicalValue(next, depth + 2, primitiveLeavesOnly),
					randomCanonicalValue(next, depth + 1, primitiveLeavesOnly),
				])
			);
		default:
			return new Set(
				Array.from({ length: Math.floor(next() * 4) }, () => randomCanonicalValue(next, depth + 2, primitiveLeavesOnly))
			);
	}
}

function outcome(action: () => unknown): unknown {
	try {
		return { ok: action() };
	} catch (error) {
		const kind =
			error instanceof CanonicalDecodingError || error instanceof reference.CanonicalDecodingError
				? "decode"
				: error instanceof CanonicalEncodingError || error instanceof reference.CanonicalEncodingError
					? "encode"
					: (error as Error).constructor.name;
		return {
			error: kind,
			message: (error as Error).message,
			limit: (error as { resourceLimit?: string }).resourceLimit,
		};
	}
}

function projectFromDecoded(decoded: unknown, wantedKeys: readonly string[]): Record<string, unknown> | undefined {
	if (
		decoded === null ||
		typeof decoded !== "object" ||
		Array.isArray(decoded) ||
		ArrayBuffer.isView(decoded) ||
		decoded instanceof Map ||
		decoded instanceof Set
	) {
		return undefined;
	}
	const out = Object.create(null) as Record<string, unknown>;
	const rec = decoded as Record<string, unknown>;
	for (const k of wantedKeys) {
		if (Object.hasOwn(rec, k)) out[k] = rec[k];
	}
	return out;
}

const LIMITS = [{}, { maxDepth: 2 }, { maxItems: 5 }, { maxBytes: 48 }, { maxDepth: 0 }, { maxBytes: 2 }];

describe("scanCanonicalFields differential and fuzz parity vs decodeCanonical", () => {
	it("matches decodeCanonical results and exact error refusals across 3,000 random valid/malformed/limit cases", () => {
		for (let seed = 1; seed <= 3000; seed++) {
			const next = rng(seed * 2654435761);
			const value = randomCanonicalValue(next, 0);
			let bytes: Uint8Array;
			try {
				bytes = reference.encodeCanonical(value);
			} catch {
				continue;
			}
			const wantedCount = Math.floor(next() * 6);
			const wanted: string[] = [];
			for (let i = 0; i < wantedCount; i++) {
				wanted.push(KEYS[Math.floor(next() * KEYS.length)]);
			}
			if (seed % 17 === 0) wanted.push("\ud800"); // Unpaired surrogate wanted key must be safely ignored.
			const frozenWanted = Object.freeze(wanted);

			const variants = [bytes, bytes.subarray(0, Math.floor(next() * bytes.length)), Uint8Array.of(...bytes, 0x00)];
			const mutated = bytes.slice();
			for (let flips = 0; flips < 2 && mutated.length > 0; flips++) {
				mutated[Math.floor(next() * mutated.length)] = Math.floor(next() * 256);
			}
			variants.push(mutated);

			for (const [vIndex, variant] of variants.entries()) {
				const limits = LIMITS[(seed + vIndex) % LIMITS.length];
				const expected = outcome(() => projectFromDecoded(reference.decodeCanonical(variant, limits), frozenWanted));
				const actual = outcome(() => scanCanonicalFields(variant, frozenWanted, { limits, earlyExit: false }));
				expect(actual, `seed=${seed} variant=${vIndex}`).toEqual(expected);

				// On valid inputs (no decode error), earlyExit:true MUST match projected fields identically
				// unless a non-canonical leading-BOM key collides with a wanted key.
				if (vIndex === 0 && "ok" in (expected as object)) {
					const hasBomKey =
						value !== null &&
						typeof value === "object" &&
						!Array.isArray(value) &&
						Object.keys(value).some((k) => k.startsWith("\ufeff"));
					if (!hasBomKey) {
						const early = outcome(() => scanCanonicalFields(variant, frozenWanted, { limits, earlyExit: true }));
						expect(early, `earlyExit seed=${seed}`).toEqual(expected);
					}
				}
			}
		}
	});

	it("handles malformed edge encodings identically to decodeCanonical", () => {
		const malformedHex = [
			"0801030000", // non-string object key
			"080205016203000501610302", // out-of-order object keys
			"080205016103000501610302", // duplicate object keys
			"08010503eda08000", // invalid UTF-8 key (surrogate)
			"08010502c0af00", // overlong UTF-8 key
			"08010504f490808000", // > U+10FFFF UTF-8 key
			"08010501610503eda080", // invalid UTF-8 skipped value
			"0801050161048000000000000000", // -0 float in skipped value
			"0801050161043ff0000000000000", // safe integral float in skipped value
			"08010501610b0180000000", // float32 -0 in skipped value
			"08010501610c017ff0000000000000", // float64 inf in skipped value
			"08010501610a02050162050161", // out-of-order set in skipped value
			"080105016109020501620005016100", // out-of-order map in skipped value
			"0801050161038000", // non-minimal varuint in skipped value
			"080105016100ff", // trailing byte
		];
		const wanted = Object.freeze(["kind", "epoch"]);
		for (const hex of malformedHex) {
			const pairs = hex.match(/../gu);
			if (pairs === null) throw new Error("Invalid hex fixture");
			const bytes = Uint8Array.from(pairs, (b) => Number.parseInt(b, 16));
			expect(
				outcome(() => scanCanonicalFields(bytes, wanted)),
				hex
			).toEqual(outcome(() => projectFromDecoded(reference.decodeCanonical(bytes), wanted)));
		}
	});

	it("earlyExit stops before decoding large trailing subtrees and matches metadata accurately", () => {
		const payload = {
			blocks: Array.from({ length: 200 }, (_, i) => ({
				id: `b-${i}`,
				kind: "stone",
				x: i % 24,
				y: Math.floor(i / 24),
			})),
		};
		const validBytes = encodeCanonical({
			kind: "drp-hard-epoch-cut",
			epoch: 19,
			phase: "commit",
			payload,
			snapshotManifestDigest: "a".repeat(64),
		});
		const meta = scanCanonicalFields(validBytes, Object.freeze(["kind", "epoch", "phase"]), { earlyExit: true });
		expect(meta).toEqual({ kind: "drp-hard-epoch-cut", epoch: 19, phase: "commit" });
		expect(Object.getPrototypeOf(meta)).toBeNull();

		// Corrupt the very last byte inside `payload`/`snapshotManifestDigest`:
		// earlyExit:false MUST catch it; earlyExit:true exits after `"phase"` without touching trailing bytes.
		const tamperedTail = validBytes.slice();
		tamperedTail[tamperedTail.length - 1] = 0xff;
		expect(() => scanCanonicalFields(tamperedTail, ["kind", "epoch", "phase"], { earlyExit: false })).toThrow(
			CanonicalDecodingError
		);
		expect(scanCanonicalFields(tamperedTail, ["kind", "epoch", "phase"], { earlyExit: true })).toEqual({
			kind: "drp-hard-epoch-cut",
			epoch: 19,
			phase: "commit",
		});
	});

	it("validates skipped integer widths, minimality, limits and inexact values like a full decode", () => {
		const cases = [
			encodeCanonical({ value: [0, -64, 64, 2 ** 27, 2 ** 48 - 1, -(2 ** 48), 2 ** 48, Number.MAX_SAFE_INTEGER] }),
			encodeCanonical({ value: "\uFEFFmessage" }),
			encodeCanonical({ value: new Map([[1, new Set([true, false])]]) }),
		];
		// One string key "a", followed by a truncated or non-minimal integer of each width.
		for (let width = 1; width <= 10; width++) {
			const bytes = Uint8Array.of(8, 1, 5, 1, 97, 3, ...new Array<number>(width).fill(0x80));
			cases.push(bytes, Uint8Array.of(...bytes, 0));
		}
		const unsafe = encodeCanonical({ value: Number.MAX_SAFE_INTEGER });
		unsafe[unsafe.length - 8] |= 1; // The next zigzag value maps to -2^53.
		cases.push(unsafe);
		for (const bytes of cases) {
			for (const limits of LIMITS) {
				expect(outcome(() => scanCanonicalFieldSlices(bytes, [], [], limits)?.exact)).toEqual(
					outcome(() => decodeCanonicalExactness(bytes, limits).exact)
				);
			}
		}
	});

	it("scanCanonicalFieldSlices extracts exact canonical field bytes without re-encoding", () => {
		const appState = {
			blocks: Array.from({ length: 50 }, (_, i) => ({ id: `blk-${i}`, x: i, y: i * 2 })),
			version: 3,
		};
		const snapshotPayload = {
			kind: "drp-snapshot-payload",
			blueprintDigest: "c".repeat(64),
			application: appState,
			extra: [1, 2, 3],
		};
		const payloadBytes = encodeCanonical(snapshotPayload);
		const scanned = scanCanonicalFieldSlices(payloadBytes, ["kind", "blueprintDigest"], ["application"]);
		expect(scanned).toBeDefined();
		if (scanned === undefined) throw new Error("Expected field slices");
		expect(scanned.exact).toBe(true);
		expect(scanned.fields).toEqual({
			kind: "drp-snapshot-payload",
			blueprintDigest: "c".repeat(64),
		});
		expect(scanned.slices.application).toBeDefined();
		expect(scanned.slices.application.exact).toBe(true);
		expect(scanned.slices.application.bytes).toEqual(encodeCanonical(appState));
		expect(scanned.slices.application.maxDepth).toBe(3);
	});
});

describe("CanonicalEncodedFragment splicing differential, fuzz, and resource-limit parity", () => {
	it("splices branded fragments byte-identically across 2,000 random nested structures", () => {
		for (let seed = 1; seed <= 2000; seed++) {
			const next = rng(seed * 99991);
			const inner = randomCanonicalValue(next, 1, true);
			const refInnerBytes = reference.encodeCanonical(inner);
			const frag =
				seed % 2 === 0
					? encodeCanonicalFragment(inner)
					: ((): { value: unknown; bytes: Uint8Array; exact: boolean } => {
							const dec = decodeCanonicalExactness(refInnerBytes, undefined, { freeze: true });
							return { value: dec.value, bytes: refInnerBytes, exact: dec.exact };
						})();

			const isExact = decodeCanonicalExactness(refInnerBytes).exact;
			if (!isExact) {
				// Non-exact inputs (e.g., leading-BOM strings) must NEVER be branded!
				expect(getCanonicalEncodedFragmentBytes(frag.value)).toBeUndefined();
				continue;
			}
			if (inner !== null && typeof inner === "object") {
				expect(getCanonicalEncodedFragmentBytes(frag.value)).toEqual(refInnerBytes);
			}

			// Embed the branded fragment at various depths and in repeated DAG positions.
			const outer = {
				kind: "wrapper",
				a: frag.value,
				list: [frag.value, seed, { nested: frag.value }],
				z: seed,
			};
			const refOuter = {
				kind: "wrapper",
				a: inner,
				list: [inner, seed, { nested: inner }],
				z: seed,
			};
			const expectedBytes = reference.encodeCanonical(refOuter);
			expect(encodeCanonical(outer), `encodeCanonical seed=${seed}`).toEqual(expectedBytes);
			expect(encodeCanonicalSized(outer), `encodeCanonicalSized seed=${seed}`).toEqual(expectedBytes);
			expect(canonicalWidth(outer), `canonicalWidth seed=${seed}`).toBe(expectedBytes.byteLength);
			expect(canonicalValuesEqual(frag.value, inner), `canonicalValuesEqual seed=${seed}`).toBe(true);
		}
	});

	it("strictly enforces depth, item, and byte resource limits when splicing branded fragments", () => {
		const deepFrag = encodeCanonicalFragment({ a: { b: [1, 2, 3, 4, 5], longStr: "x".repeat(40) } });
		expect(deepFrag.maxDepth).toBe(3);
		expect(deepFrag.maxCollectionItems).toBe(5);
		expect(deepFrag.maxStringBytes).toBe(40);

		const parent = { wrap: deepFrag.value }; // depth of deepFrag inside parent is 1 -> total depth 4
		const unbrandedParent = { wrap: { a: { b: [1, 2, 3, 4, 5], longStr: "x".repeat(40) } } };

		const edgeLimits = [
			{ maxDepth: 4 }, // exact pass
			{ maxDepth: 3 }, // depth fail inside fragment
			{ maxDepth: 1 }, // depth fail at key
			{ maxItems: 5 }, // exact pass
			{ maxItems: 4 }, // item fail inside fragment
			{ maxBytes: 40 }, // total byte fail
			{ maxBytes: 39 }, // string byte limit fail ("string exceeds byte limit"!)
			{ maxBytes: 10 }, // string byte limit fail
		];

		for (const limits of edgeLimits) {
			const expected = outcome(() => reference.encodeCanonical(unbrandedParent, limits));
			expect(
				outcome(() => encodeCanonical(parent, limits)),
				JSON.stringify(limits)
			).toEqual(expected);
			expect(
				outcome(() => encodeCanonicalSized(parent, limits)),
				JSON.stringify(limits)
			).toEqual(expected);
			expect(
				outcome(() => canonicalWidth(parent, limits)),
				`width ${JSON.stringify(limits)}`
			).toEqual("ok" in (expected as object) ? { ok: (expected as { ok: Uint8Array }).ok.byteLength } : expected);
		}
	});

	it("never brands mutable leaves (Uint8Array, Map, Set, TypedArray) so post-mutation never produces stale bytes", () => {
		const buf = Uint8Array.of(1, 2, 3);
		const withBytes = Object.freeze({ buf });
		const frag = encodeCanonicalFragment(withBytes);
		expect(getCanonicalEncodedFragmentBytes(frag.value)).toBeUndefined();
		buf[0] = 99;
		expect(encodeCanonical(withBytes)).toEqual(reference.encodeCanonical({ buf: Uint8Array.of(99, 2, 3) }));

		const decodedWithBytes = decodeCanonicalExactness(encodeCanonical({ buf }), undefined, { freeze: true });
		expect(getCanonicalEncodedFragmentBytes(decodedWithBytes.value)).toBeUndefined();
	});
});

describe("native node:crypto SHA-256 parity vs @noble/hashes/sha2", () => {
	it("produces byte-identical genuine Uint8Array digests across boundaries (0 B .. 128 KiB), multi-part splits, and streams", () => {
		const next = rng(0x5a256);
		const sizes = [0, 1, 31, 63, 64, 65, 255, 492, 511, 512, 513, 1024, 4096, 16384, 65536, 131072];

		for (const size of sizes) {
			const data = Uint8Array.from({ length: size }, () => Math.floor(next() * 256));
			const domain = `ts-drp/sha256-parity/v1/${size}`;
			const expected = reference.hashDomain(domain, data);
			const actual = hashDomain(domain, data);
			expect(actual, `hashDomain size=${size}`).toEqual(expected);
			expect(Object.getPrototypeOf(actual), `genuine Uint8Array size=${size}`).toBe(Uint8Array.prototype);

			// Also test unaligned subarray view!
			const padded = new Uint8Array(size + 3);
			padded.set(data, 3);
			const unaligned = padded.subarray(3);
			const actualUnaligned = hashDomain(domain + "/unaligned", unaligned);
			expect(actualUnaligned, `unaligned size=${size}`).toEqual(reference.hashDomain(domain + "/unaligned", data));
			expect(Object.getPrototypeOf(actualUnaligned)).toBe(Uint8Array.prototype);

			// Test createDomainHashStream chunked across 3 pieces.
			const stream = createDomainHashStream(domain, size);
			const c1 = Math.floor(size / 3);
			const c2 = Math.floor((size * 2) / 3);
			stream.update(data.subarray(0, c1));
			stream.update(data.subarray(c1, c2));
			stream.update(data.subarray(c2));
			const streamed = stream.digest();
			expect(streamed, `stream size=${size}`).toEqual(expected);
			expect(Object.getPrototypeOf(streamed), `stream genuine Uint8Array size=${size}`).toBe(Uint8Array.prototype);
		}

		// Multi-part combinations crossing the 512 B threshold.
		const multiCases: Uint8Array[][] = [
			[new Uint8Array(256).fill(1), new Uint8Array(256).fill(2)],
			[new Uint8Array(511).fill(3), Uint8Array.of(4)],
			[Uint8Array.of(), new Uint8Array(512).fill(5), Uint8Array.of()],
			Array.from({ length: 12 }, (_, i) => Uint8Array.from({ length: 100 + i * 37 }, (_, j) => (i + j) & 0xff)),
		];
		for (const [idx, parts] of multiCases.entries()) {
			const expected = reference.hashDomain(`ts-drp/multi/${idx}`, ...parts);
			const actual = hashDomain(`ts-drp/multi/${idx}`, ...parts);
			expect(actual, `multi ${idx}`).toEqual(expected);
			expect(Object.getPrototypeOf(actual)).toBe(Uint8Array.prototype);
		}
	});

	it("preserves encoder per-collection maxItems semantics in encodeCanonicalFragment", () => {
		// Encoder limits individual collections (1 key fits maxItems: 1), while decoder counts cumulative items (3 > 1).
		const expectedBytes = encodeCanonical({ a: 1 }, { maxItems: 1 });
		const fragment = encodeCanonicalFragment({ a: 1 }, { maxItems: 1 });
		expect(fragment.bytes).toEqual(expectedBytes);
		expect(encodeCanonical(fragment.value, { maxItems: 1 })).toEqual(expectedBytes);
	});

	it("isolates decodeCanonical, decodeCanonicalExactness, and scanners from caller-overridden Uint8Array methods", () => {
		const raw = encodeCanonical({ kind: "drp-vertex", payload: Uint8Array.of(1, 2, 3, 4), epoch: 7 });
		let customSliceCalls = 0;
		let customSubarrayCalls = 0;
		const poisoned = new Uint8Array(raw);
		Object.defineProperty(poisoned, "slice", {
			value: () => {
				customSliceCalls++;
				return Uint8Array.of(99, 99, 99, 99);
			},
		});
		Object.defineProperty(poisoned, "subarray", {
			value: () => {
				customSubarrayCalls++;
				return Uint8Array.of(88, 88, 88, 88);
			},
		});

		const decoded = decodeCanonical(poisoned) as Record<string, unknown>;
		expect(decoded.payload).toEqual(Uint8Array.of(1, 2, 3, 4));
		const exact = decodeCanonicalExactness(poisoned);
		expect(exact.exact).toBe(true);
		expect((exact.value as Record<string, unknown>).payload).toEqual(Uint8Array.of(1, 2, 3, 4));
		const scanned = scanCanonicalFields(poisoned, ["kind", "payload"]);
		expect(scanned?.kind).toBe("drp-vertex");
		expect(scanned?.payload).toEqual(Uint8Array.of(1, 2, 3, 4));
		const sliced = scanCanonicalFieldSlices(poisoned, ["kind"], ["payload"]);
		expect(sliced?.fields.kind).toBe("drp-vertex");
		expect(sliced?.slices.payload?.bytes).toEqual(encodeCanonical(Uint8Array.of(1, 2, 3, 4)));
		expect(customSliceCalls).toBe(0);
		expect(customSubarrayCalls).toBe(0);
	});

	it("does not partially freeze nested containers when decodeCanonicalExactness({ freeze: true }) rejects an ineligible sibling", () => {
		// Plain nested container `a` precedes ineligible typed-array field `b`.
		const bytes = encodeCanonical({ a: { nested: [1, 2, 3] }, b: Uint8Array.of(9, 8, 7) });
		const decoded = decodeCanonicalExactness(bytes, undefined, { freeze: true });
		expect(decoded.exact).toBe(true);
		const obj = decoded.value as { a: { nested: number[] }; b: Uint8Array };
		expect(Object.isFrozen(obj)).toBe(false);
		expect(Object.isFrozen(obj.a)).toBe(false);
		expect(Object.isFrozen(obj.a.nested)).toBe(false);
		expect(getCanonicalEncodedFragmentBytes(obj)).toBeUndefined();
	});
});
