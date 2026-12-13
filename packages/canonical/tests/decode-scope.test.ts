import { afterEach, describe, expect, it } from "vitest";

import { openCanonicalDecodeScope } from "../src/decode-scope.js";
import { decodeCanonicalExactness } from "../src/exact.js";
import { decodeCanonical, encodeCanonical } from "../src/index.js";
import { observeCanonicalCalls } from "../src/instrumentation.js";

// The exact-byte decode scope (Track 50 T1): while a scope is open, a default-limits decode of bytes the
// open scopes already parsed returns a private copy of that parse. Parsing only: the value equals a
// fresh decode, every caller gets its own copy, failures are never retained, other limits always
// parse, and closing the last scope drops every entry.
const closers: (() => void)[] = [];
afterEach(() => {
	for (const close of closers.splice(0)) close();
	observeCanonicalCalls(undefined);
});

function open(): () => void {
	const close = openCanonicalDecodeScope();
	closers.push(close);
	return close;
}

function counted(): { readonly parses: number[] } {
	const parses: number[] = [];
	observeCanonicalCalls((kind, byteLength) => {
		if (kind === "decode") parses.push(byteLength);
	});
	return { parses };
}

const sample = (): Uint8Array =>
	encodeCanonical({
		kind: "generation",
		epoch: 7,
		bytes: new Uint8Array(96).fill(3),
		list: [1, "two", new Uint8Array([4, 5])],
		map: new Map<unknown, unknown>([["k", new Set([1, 2])]]),
		floats: new Float64Array([1.5, 2.5]),
	});

describe("canonical decode scope", () => {
	it("parses each exact byte string once while open and returns values equal to a fresh decode", () => {
		const bytes = sample();
		const fresh = decodeCanonical(bytes);
		const { parses } = counted();
		open();
		const first = decodeCanonical(bytes);
		const second = decodeCanonical(new Uint8Array(bytes));
		const exact = decodeCanonicalExactness(bytes);
		expect(parses).toEqual([bytes.byteLength]);
		expect(first).toEqual(fresh);
		expect(second).toEqual(fresh);
		expect(exact).toEqual(decodeCanonicalExactness(bytes.slice()));
		expect(Object.getPrototypeOf(second)).toBe(null);
	});

	it("gives every caller its own copy: mutating one result never reaches another", () => {
		const bytes = sample();
		open();
		const first = decodeCanonical(bytes) as Record<string, unknown>;
		(first.bytes as Uint8Array)[0] = 99;
		(first.list as unknown[]).push("extra");
		((first.map as Map<string, Set<number>>).get("k") as Set<number>).add(9);
		first.epoch = 8;
		const second = decodeCanonical(bytes) as Record<string, unknown>;
		expect(second).toEqual(decodeCanonical(bytes.slice()));
		expect((second.bytes as Uint8Array)[0]).toBe(3);
		expect(second.epoch).toBe(7);
	});

	it("compares exact bytes: a caller mutating its input after a parse only misses", () => {
		const bytes = sample();
		const { parses } = counted();
		open();
		decodeCanonical(bytes);
		const other = encodeCanonical({ ...(decodeCanonical(bytes.slice()) as object), epoch: 9 });
		expect(other.byteLength).toBe(bytes.byteLength);
		bytes.set(other);
		expect((decodeCanonical(bytes) as { epoch: number }).epoch).toBe(9);
		// The original parse, then the mutated bytes' own (the copy of the original bytes was a hit).
		expect(parses.length).toBe(2);
	});

	it("never retains a failure, and serves other limits only when they admit the parse's footprint", () => {
		const bytes = sample();
		const broken = new Uint8Array([...bytes, 0]);
		const refusing = [{ maxDepth: 1 }, { maxItems: 3 }, { maxBytes: 8 }];
		const ordinary = refusing.map((limits) => {
			try {
				decodeCanonical(bytes, limits);
			} catch (error) {
				return (error as Error).message;
			}
			return undefined;
		});
		expect(ordinary.every((message) => typeof message === "string")).toBe(true);
		const { parses } = counted();
		open();
		expect(() => decodeCanonical(broken)).toThrow("trailing bytes");
		expect(() => decodeCanonical(broken)).toThrow("trailing bytes");
		expect(parses.length).toBe(2);
		const fresh = decodeCanonical(bytes);
		expect(parses.length).toBe(3);
		// Limits that refuse the parse's depth, items or size fail exactly as the ordinary decode.
		for (const [index, limits] of refusing.entries())
			expect(() => decodeCanonical(bytes, limits)).toThrow(ordinary[index]);
		// Limits that admit it take the scope's parse.
		const before = parses.length;
		expect(decodeCanonical(bytes, { maxDepth: 3, maxItems: 1000, maxBytes: 4096 })).toEqual(fresh);
		expect(decodeCanonicalExactness(bytes, { maxDepth: 3 })).toEqual(decodeCanonicalExactness(bytes));
		expect(parses.length).toBe(before);
	});

	it("parses under the caller's own limits when it holds no parse of the bytes", () => {
		const bytes = sample();
		open();
		expect(() => decodeCanonical(bytes, { maxDepth: 1 })).toThrow();
		expect(decodeCanonical(bytes, { maxDepth: 3 })).toEqual(decodeCanonical(bytes.slice()));
	});

	it("serves small inputs and hardened carriers by their exact contents", () => {
		const small = encodeCanonical({ a: 1 });
		expect(small.byteLength).toBeLessThan(64);
		const { parses } = counted();
		open();
		expect(decodeCanonical(small)).toEqual(decodeCanonical(small.slice()));
		// A carrier whose own view properties are overridden is read by its intrinsic contents, as the
		// ordinary decode reads it.
		const hardened = sample();
		Object.defineProperty(hardened, "byteLength", { value: 3 });
		expect(decodeCanonical(hardened)).toEqual(decodeCanonical(sample()));
		expect(parses.length).toBe(2);
	});

	it("drops every entry when the last open scope closes, never before", () => {
		const bytes = sample();
		const { parses } = counted();
		const outer = open();
		const inner = open();
		decodeCanonical(bytes);
		inner();
		inner();
		decodeCanonical(bytes);
		expect(parses.length).toBe(1);
		outer();
		decodeCanonical(bytes);
		expect(parses.length).toBe(2);
		decodeCanonical(bytes);
		expect(parses.length).toBe(3);
	});
});
