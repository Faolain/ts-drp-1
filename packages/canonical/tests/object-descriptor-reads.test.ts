import { afterEach, describe, expect, it, vi } from "vitest";

import * as reference from "./reference/codec-v1.js";
import * as current from "../src/internal/codec.js";

/**
 * How the encoders read a plain object's own properties.
 *
 * Both encoders (the single-pass writer behind encodeCanonical and the capture traversal) used to
 * build a full descriptor table per object with Object.getOwnPropertyDescriptors and then list it
 * with Object.keys/entries: about 0.8 us of the ~1 us a small plain object costs to encode. The
 * observable contract is narrower: one [[OwnPropertyKeys]], one [[GetOwnProperty]] per key in that
 * order before any value is traversed, then the string keys in the order an ordinary object would
 * enumerate them. The property test pins that contract (bytes, errors and every Proxy trap, in
 * order) against the frozen v1 codec.
 */

function rng(seed: number): () => number {
	let state = seed >>> 0 || 1;
	return () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) / 0x1_0000_0000;
	};
}

function outcome(action: () => unknown): unknown {
	try {
		return { ok: action() };
	} catch (error) {
		const name =
			error instanceof current.CanonicalEncodingError || error instanceof reference.CanonicalEncodingError
				? "encode"
				: (error as Error).constructor.name;
		return { error: name, message: (error as Error).message };
	}
}

afterEach(() => vi.restoreAllMocks());

describe("encoders read plain-object properties without a descriptor table (count-based)", () => {
	const objects = Array.from({ length: 64 }, (_, index) => ({
		id: index,
		kind: "move",
		at: [index, index + 1],
		peer: "p" + index,
	}));

	/** Descriptor tables built by one encode (the limits check may build one per call, never per object). */
	function tables(encode: (value: unknown) => Uint8Array, value: unknown): { bytes: Uint8Array; calls: number } {
		const spy = vi.spyOn(Object, "getOwnPropertyDescriptors");
		try {
			const bytes = encode(value);
			return { bytes, calls: spy.mock.calls.length };
		} finally {
			spy.mockRestore();
		}
	}

	it("encodeCanonical builds no Object.getOwnPropertyDescriptors table per plain object (64 objects)", () => {
		const encode = (value: unknown): Uint8Array<ArrayBufferLike> => current.encodeCanonical(value);
		const empty = tables(encode, []),
			full = tables(encode, objects);
		expect(full.bytes).toEqual(reference.encodeCanonical(objects));
		expect(full.calls - empty.calls, "descriptor tables built for 64 plain objects").toBe(0);
	});

	it("the capture encoder builds no Object.getOwnPropertyDescriptors table per plain object (64 objects)", () => {
		const capture = current.createCanonicalEncodingCapture();
		const encode = (value: unknown): Uint8Array<ArrayBufferLike> => capture.encode(value, {});
		const empty = tables(encode, []),
			full = tables(encode, objects);
		capture.release();
		expect(full.bytes).toEqual(reference.encodeCanonical(objects));
		expect(full.calls - empty.calls, "descriptor tables built by the capture traversal for 64 plain objects").toBe(0);
	});
});

/** Keys chosen around the ordinary-object enumeration rule: canonical array indices (below 2^32 - 1)
 * enumerate first in ascending order, everything else (including "01", "-1", "4294967295") in
 * creation order. Lone surrogates and "__proto__" exercise the key checks. */
const KEYS = [
	"b",
	"a",
	"0",
	"1",
	"2",
	"10",
	"9",
	"01",
	"-1",
	"1.5",
	"4294967294",
	"4294967295",
	"4294967296",
	"9007199254740991",
	"__proto__",
	"kind",
	"\ud800",
	"z",
];
const SYMBOLS = [Symbol("s1"), Symbol.iterator];

interface Spec {
	keys: (string | symbol)[];
	secondKeys: (string | symbol)[];
	descriptors: Map<string | symbol, PropertyDescriptor | undefined>;
	proto: object | null;
}

function shuffled<T>(next: () => number, items: readonly T[]): T[] {
	const copy = [...items];
	for (let index = copy.length - 1; index > 0; index--) {
		const swap = Math.floor(next() * (index + 1));
		[copy[index], copy[swap]] = [copy[swap], copy[index]];
	}
	return copy;
}

function randomLeaf(next: () => number): unknown {
	const pick = Math.floor(next() * 7);
	return [null, true, 7, -0.5, "s", undefined, Uint8Array.of(1, 2)][pick];
}

/** A random object as an observable Proxy, or as an ordinary object with the same properties. */
function randomObject(next: () => number, depth: number, log: string[], label: string): object {
	const keys = shuffled(next, KEYS).slice(0, Math.floor(next() * 7));
	const descriptors = new Map<string | symbol, PropertyDescriptor | undefined>();
	for (const [index, key] of keys.entries()) {
		const roll = next();
		const value =
			depth < 3 && next() < 0.35 ? randomObject(next, depth + 1, log, `${label}.${index}`) : randomLeaf(next);
		descriptors.set(
			key,
			roll < 0.06
				? undefined
				: roll < 0.12
					? { get: (): number => 1, enumerable: true, configurable: true }
					: { value, writable: true, enumerable: roll > 0.2, configurable: true }
		);
	}
	const proxied = next() < 0.6;
	if (!proxied) {
		const object: Record<string, unknown> = next() < 0.3 ? (Object.create(null) as Record<string, unknown>) : {};
		for (const [key, descriptor] of descriptors)
			if (descriptor !== undefined) Object.defineProperty(object, key, descriptor);
		return object;
	}
	// The symbol check sees the first [[OwnPropertyKeys]]; later ones may add symbols, which the
	// descriptor walk must still visit (and then ignore) exactly as the v1 table build did.
	const secondKeys = next() < 0.3 ? shuffled(next, [...keys, SYMBOLS[Math.floor(next() * 2)]]) : keys;
	for (const key of secondKeys)
		if (typeof key === "symbol")
			descriptors.set(key, { value: 1, writable: true, enumerable: true, configurable: true });
	const spec: Spec = { keys, secondKeys, descriptors, proto: next() < 0.8 ? Object.prototype : null };
	let ownKeysCalls = 0;
	return new Proxy(
		{},
		{
			ownKeys(): (string | symbol)[] {
				log.push(`${label}:ownKeys`);
				return ownKeysCalls++ === 0 ? [...spec.keys] : [...spec.secondKeys];
			},
			getOwnPropertyDescriptor(_target, key): PropertyDescriptor | undefined {
				log.push(`${label}:gopd:${String(key)}`);
				const descriptor = spec.descriptors.get(key);
				return descriptor === undefined ? undefined : { ...descriptor };
			},
			getPrototypeOf(): object | null {
				log.push(`${label}:proto`);
				return spec.proto;
			},
			get(target, key, receiver): unknown {
				log.push(`${label}:get:${String(key)}`);
				return Reflect.get(target, key, receiver) as unknown;
			},
			has(target, key): boolean {
				log.push(`${label}:has:${String(key)}`);
				return Reflect.has(target, key);
			},
		}
	);
}

function observed(seed: number, encode: (value: unknown) => Uint8Array, withPrototypeReads = true): unknown {
	const next = rng(seed);
	const log: string[] = [];
	const value =
		next() < 0.5 ? randomObject(next, 0, log, "r") : [randomObject(next, 0, log, "x"), randomObject(next, 0, log, "y")];
	const result = outcome(() => encode(value));
	return { result, log: withPrototypeReads ? log : log.filter((entry) => !entry.endsWith(":proto")) };
}

describe("encoders observe plain objects exactly like the frozen v1 codec (property test)", () => {
	it("bytes, errors and every Proxy trap, in order, match v1 for random objects and Proxies", () => {
		for (let seed = 1; seed <= 3000; seed++) {
			const expected = observed(seed, (value) => reference.encodeCanonical(value));
			expect(
				observed(seed, (value) => current.encodeCanonical(value)),
				`encodeCanonical seed ${seed}`
			).toEqual(expected);
			// The capture traversal also tests every value against its own capture handles first (one
			// more prototype read per object than v1, by design); every other trap must match v1.
			const capture = current.createCanonicalEncodingCapture();
			expect(
				observed(seed, (value) => capture.encode(value, {}), false),
				`capture seed ${seed}`
			).toEqual(observed(seed, (value) => reference.encodeCanonical(value), false));
			capture.release();
		}
	});

	it("enumerates canonical array-index keys first, ascending, whatever order a Proxy lists them in", () => {
		const log: string[] = [];
		const value = new Proxy(
			{},
			{
				ownKeys(): string[] {
					return ["b", "4294967295", "10", "a", "2", "01", "4294967294", "0"];
				},
				getOwnPropertyDescriptor(_target, key): PropertyDescriptor {
					return { value: { k: String(key) }, writable: true, enumerable: true, configurable: true };
				},
			}
		);
		const nested = (key: string): object =>
			new Proxy(
				{},
				{
					ownKeys(): never[] {
						log.push(key);
						return [];
					},
				}
			);
		const traced = new Proxy(
			{},
			{
				ownKeys(): string[] {
					return ["b", "4294967295", "10", "a", "2", "01", "4294967294", "0"];
				},
				getOwnPropertyDescriptor(_target, key): PropertyDescriptor {
					return { value: nested(String(key)), writable: true, enumerable: true, configurable: true };
				},
			}
		);
		expect(current.encodeCanonical(value)).toEqual(reference.encodeCanonical(value));
		current.encodeCanonical(traced);
		// Each nested value's own symbol check and key read are both [[OwnPropertyKeys]].
		const order = ["0", "2", "10", "4294967294", "b", "4294967295", "a", "01"];
		expect(log).toEqual(order.flatMap((key) => [key, key]));
	});
});
