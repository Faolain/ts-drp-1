import { sha256 } from "@noble/hashes/sha2";

const TAG = Object.freeze({
	NULL: 0x00,
	FALSE: 0x01,
	TRUE: 0x02,
	INTEGER: 0x03,
	FLOAT64: 0x04,
	STRING: 0x05,
	BYTES: 0x06,
	ARRAY: 0x07,
	OBJECT: 0x08,
	MAP: 0x09,
	SET: 0x0a,
	FLOAT32_ARRAY: 0x0b,
	FLOAT64_ARRAY: 0x0c,
	INT32_ARRAY: 0x0d,
	UINT32_ARRAY: 0x0e,
});

export interface CanonicalLimits {
	maxBytes: number;
	maxDepth: number;
	maxItems: number;
}

const DEFAULT_LIMITS: Readonly<CanonicalLimits> = Object.freeze({
	maxDepth: 128,
	maxItems: 1_000_000,
	maxBytes: 256 * 1024 * 1024,
});

function resolveLimits(limits?: Partial<CanonicalLimits>): Readonly<CanonicalLimits> {
	if (limits === undefined || limits === DEFAULT_LIMITS) return DEFAULT_LIMITS;
	for (const _ in limits) return { ...DEFAULT_LIMITS, ...limits };
	return DEFAULT_LIMITS;
}
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const intrinsicTextDecoder = TextDecoder;
const textEncoder = new TextEncoder();
const SharedArrayBufferConstructor = typeof SharedArrayBuffer === "function" ? SharedArrayBuffer : undefined;
const MEMO_VIEW_OVERRIDES = ["buffer", "byteLength", "byteOffset", "length"];

/** Only ordinary unshared views: exotic or instrumented carriers keep the original path. */
function plainMemoView(part: unknown): part is Uint8Array {
	return (
		part instanceof Uint8Array &&
		Object.getPrototypeOf(part) === Uint8Array.prototype &&
		!Object.hasOwn(part, "buffer") &&
		!Object.hasOwn(part, "byteLength") &&
		!Object.hasOwn(part, "byteOffset") &&
		!Object.hasOwn(part, "length") &&
		!(SharedArrayBufferConstructor !== undefined && part.buffer instanceof SharedArrayBufferConstructor)
	);
}

// Body copies use the intrinsic length, as the frozen tree encoder's `new Uint8Array(value)` did.
const lengthGetter = Object.getOwnPropertyDescriptor(
	Object.getPrototypeOf(Uint8Array.prototype) as object,
	"byteLength"
)?.get;
if (lengthGetter === undefined) throw new TypeError("Missing typed-array byteLength getter");
const typedArrayByteLength = lengthGetter;
const DRP_ERROR_BRAND = Symbol.for("@ts-drp/errors/DRPError");

/** A value cannot be represented by the frozen canonical codec. */
export class CanonicalEncodingError extends TypeError {
	readonly [DRP_ERROR_BRAND] = true;
	readonly code = "CANONICAL_ENCODING";
}

/** Bytes are malformed or use a non-canonical representation. */
export class CanonicalDecodingError extends TypeError {
	readonly [DRP_ERROR_BRAND] = true;
	readonly code = "CANONICAL_DECODING";
	declare readonly resourceLimit?: "bytes" | "depth" | "items";

	/**
	 * Preserves ordinary malformed-byte errors while labelling resource exhaustion.
	 * @param message - Decoder failure detail.
	 * @param resourceLimit - Exact exhausted resource, absent for malformed bytes.
	 */
	public constructor(message?: string, resourceLimit?: "bytes" | "depth" | "items") {
		super(message);
		if (resourceLimit !== undefined) this.resourceLimit = resourceLimit;
	}
}

/**
 * Compares byte strings lexicographically by unsigned byte value.
 * @param left - Left-hand byte string.
 * @param right - Right-hand byte string.
 * @returns A negative value, zero, or a positive value according to the ordering.
 */
export function compareBytes(left: Uint8Array, right: Uint8Array): number {
	const length = Math.min(left.byteLength, right.byteLength);
	let start = 0;
	// Long equal prefixes dominate; skip them a word at a time on ordinary
	// aligned views. The first differing word is then ordered byte by byte.
	if (
		length >= 64 &&
		(left.byteOffset & 3) === 0 &&
		(right.byteOffset & 3) === 0 &&
		plainMemoView(left) &&
		plainMemoView(right)
	) {
		const words = length >>> 2;
		const a = new Int32Array(left.buffer, left.byteOffset, words);
		const b = new Int32Array(right.buffer, right.byteOffset, words);
		while (start < words && a[start] === b[start]) start++;
		start <<= 2;
	}
	for (let index = start; index < length; index++) {
		const leftByte = left[index] as number;
		const rightByte = right[index] as number;
		if (leftByte !== rightByte) return leftByte < rightByte ? -1 : 1;
	}
	return left.byteLength === right.byteLength ? 0 : left.byteLength < right.byteLength ? -1 : 1;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
	return compareBytes(left, right) === 0;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
	const output = new Uint8Array(parts.reduce((length, part) => length + part.byteLength, 0));
	let offset = 0;
	for (const part of parts) {
		output.set(part, offset);
		offset += part.byteLength;
	}
	return output;
}

type EncodedValue = Uint8Array | Readonly<{ byteLength: number; parts: readonly EncodedValue[] }>;

interface CapturedEncoding {
	readonly encoded: EncodedValue;
	readonly maxDepth: number;
	readonly limits: Readonly<CanonicalLimits>;
}
interface EncodingCaptureTraversal {
	readonly fragments: WeakMap<object, CapturedEncoding>;
	maxDepth: number;
}
class CapturedCanonicalValue {
	public constructor(public readonly byteLength: number) {
		Object.freeze(this);
	}
}
Object.freeze(CapturedCanonicalValue.prototype);
Object.freeze(CapturedCanonicalValue);

/** Caller values are traversed once. Leaves already own their byte snapshots;
 * container assembly records order/length without copying every descendant. */
function encodedParts(parts: readonly EncodedValue[]): EncodedValue {
	let byteLength = 0;
	for (const part of parts) byteLength += part.byteLength;
	return { byteLength, parts };
}

function writeEncoded(value: EncodedValue, output: Uint8Array, offset: number): number {
	if (value instanceof Uint8Array) {
		output.set(value, offset);
		return offset + value.byteLength;
	}
	for (const part of value.parts) offset = writeEncoded(part, output, offset);
	return offset;
}

/** Sorting requires complete key/item bytes at the original traversal point.
 * Other containers are flattened only at the public encoder's final output. */
function flattenEncoded(value: EncodedValue): Uint8Array {
	if (value instanceof Uint8Array) return value;
	const output = new Uint8Array(value.byteLength);
	writeEncoded(value, output, 0);
	return output;
}

function assertWellFormedString(value: string): void {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = value.charCodeAt(index + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) {
				throw new CanonicalEncodingError("string contains an unpaired surrogate");
			}
			index++;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			throw new CanonicalEncodingError("string contains an unpaired surrogate");
		}
	}
}

function encodeVarUint(input: number | bigint): Uint8Array {
	if (typeof input === "number" && Number.isSafeInteger(input) && input >= 0) {
		// Exact Number arithmetic for every safe integer: identical bytes, no BigInt.
		let count = 1;
		for (let rest = input; rest >= 0x80; rest = Math.floor(rest / 0x80)) count++;
		const output = new Uint8Array(count);
		let value = input;
		for (let index = 0; index < count - 1; index++) {
			output[index] = value % 0x80 | 0x80;
			value = Math.floor(value / 0x80);
		}
		output[count - 1] = value;
		return output;
	}
	let value = typeof input === "bigint" ? input : BigInt(input);
	if (value < BigInt(0)) throw new CanonicalEncodingError("varuint cannot be negative");
	const output: number[] = [];
	do {
		let byte = Number(value & BigInt(0x7f));
		value >>= BigInt(7);
		if (value !== BigInt(0)) byte |= 0x80;
		output.push(byte);
	} while (value !== BigInt(0));
	return Uint8Array.from(output);
}

function zigZagEncode(value: number): bigint {
	const integer = BigInt(value);
	return integer >= BigInt(0) ? integer << BigInt(1) : (-integer << BigInt(1)) - BigInt(1);
}

function float64Bytes(value: number): Uint8Array {
	const bytes = new Uint8Array(8);
	new DataView(bytes.buffer).setFloat64(0, value, false);
	return bytes;
}

function typedArrayBytes(
	length: number,
	bytesPerElement: number,
	write: (view: DataView, index: number) => void
): Uint8Array {
	const bytes = new Uint8Array(length * bytesPerElement);
	const view = new DataView(bytes.buffer);
	for (let index = 0; index < length; index++) write(view, index);
	return bytes;
}

function isPlainObject(value: object): boolean {
	const prototype: object | null = Object.getPrototypeOf(value) as object | null;
	return prototype === Object.prototype || prototype === null;
}

/**
 * A property key as a canonical array index.
 *
 * @param key - An own string key.
 * @returns The index (decimal, no leading zero, below 2^32 - 1), else -1.
 */
function arrayIndex(key: string): number {
	const length = key.length;
	if (length === 0 || length > 10) return -1;
	const first = key.charCodeAt(0);
	if (first < 48 || first > 57 || (first === 48 && length > 1)) return -1;
	let index = first - 48;
	for (let position = 1; position < length; position++) {
		const code = key.charCodeAt(position);
		if (code < 48 || code > 57) return -1;
		index = index * 10 + code - 48;
	}
	return index < 4_294_967_295 ? index : -1;
}

/** A plain object's own string-keyed property, as one encoder step reads it. */
interface OwnProperty {
	readonly key: string;
	readonly descriptor: PropertyDescriptor;
}

/**
 * Reads a plain object's own properties exactly as `Object.keys(Object.getOwnPropertyDescriptors(value))`
 * observes them, without building the descriptor table (most of a small object's encode cost):
 * one [[OwnPropertyKeys]], then one [[GetOwnProperty]] per key (symbols included) in that order,
 * all before any value is traversed. The string keys whose descriptor exists come back in the order an
 * ordinary object enumerates them: canonical array indices ascending, then the rest in key order.
 * An ordinary object's own keys already are in that order; only a Proxy's list can need the re-sort.
 *
 * @param value - A plain object (already checked).
 * @returns Its own string-keyed properties, in enumeration order.
 */
const EMPTY_OWN_PROPERTIES: readonly OwnProperty[] = Object.freeze([]);

function ownProperties(value: object): readonly OwnProperty[] {
	const ownKeys = Reflect.ownKeys(value);
	if (ownKeys.length === 0) return EMPTY_OWN_PROPERTIES;
	const properties: OwnProperty[] = [];
	let ordered = true;
	let named = false;
	let lastIndex = -1;
	for (let i = 0; i < ownKeys.length; i++) {
		const key = ownKeys[i];
		const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
		if (typeof key !== "string" || descriptor === undefined) continue;
		properties.push({ key, descriptor });
		if (!ordered) continue;
		const index = arrayIndex(key);
		if (index < 0) named = true;
		else if (named || index < lastIndex) ordered = false;
		else lastIndex = index;
	}
	if (ordered) return properties;
	const indices: OwnProperty[] = [];
	const rest: OwnProperty[] = [];
	for (let i = 0; i < properties.length; i++) {
		const prop = properties[i];
		if (arrayIndex(prop.key) >= 0) indices.push(prop);
		else rest.push(prop);
	}
	indices.sort((left, right) => arrayIndex(left.key) - arrayIndex(right.key));
	for (let i = 0; i < rest.length; i++) indices.push(rest[i]);
	return indices;
}

function encodeInternal(
	value: unknown,
	active: Set<object>,
	depth: number,
	limits: Readonly<CanonicalLimits>,
	capture?: EncodingCaptureTraversal
): EncodedValue {
	if (depth > limits.maxDepth) throw new CanonicalEncodingError("canonical value exceeds maximum nesting depth");
	if (capture !== undefined) {
		capture.maxDepth = Math.max(capture.maxDepth, depth);
		if (value instanceof CapturedCanonicalValue) {
			const original = capture.fragments.get(value);
			if (original === undefined) throw new CanonicalEncodingError("foreign or released canonical capture");
			// Captures are syntax/data only. Reuse cannot relax any original child
			// item/string/byte rule; the ORIGINAL parent traversal and final byte
			// check still run. Depth is checked at this exact insertion point.
			if (!(limits.maxItems >= original.limits.maxItems && limits.maxBytes >= original.limits.maxBytes))
				throw new CanonicalEncodingError("canonical capture requires dominating byte and item limits");
			if (depth + original.maxDepth > limits.maxDepth)
				throw new CanonicalEncodingError("canonical value exceeds maximum nesting depth");
			capture.maxDepth = Math.max(capture.maxDepth, depth + original.maxDepth);
			return original.encoded;
		}
	}
	if (value === null) return Uint8Array.of(TAG.NULL);
	if (value === false) return Uint8Array.of(TAG.FALSE);
	if (value === true) return Uint8Array.of(TAG.TRUE);

	if (typeof value === "string") {
		assertWellFormedString(value);
		const bytes = textEncoder.encode(value);
		if (bytes.byteLength > limits.maxBytes) throw new CanonicalEncodingError("string exceeds byte limit");
		return encodedParts([Uint8Array.of(TAG.STRING), encodeVarUint(bytes.byteLength), bytes]);
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) {
			throw new CanonicalEncodingError("NaN and Infinity are outside the canonical domain");
		}
		const normalized = Object.is(value, -0) ? 0 : value;
		if (Number.isInteger(normalized)) {
			if (!Number.isSafeInteger(normalized)) {
				throw new CanonicalEncodingError("integer must be within JavaScript's safe range");
			}
			// Exact in Number arithmetic in the same range as the single-pass writer.
			const zigZag =
				normalized >= 0 ? normalized * 2 : normalized >= -0x10000000000000 ? -normalized * 2 - 1 : undefined;
			return encodedParts([Uint8Array.of(TAG.INTEGER), encodeVarUint(zigZag ?? zigZagEncode(normalized))]);
		}
		return encodedParts([Uint8Array.of(TAG.FLOAT64), float64Bytes(normalized)]);
	}
	if (typeof value !== "object") {
		throw new CanonicalEncodingError(`${typeof value} is outside the canonical domain`);
	}
	if (active.has(value)) throw new CanonicalEncodingError("cyclic values are outside the canonical domain");
	active.add(value);

	try {
		if (value instanceof Uint8Array) {
			return encodedParts([Uint8Array.of(TAG.BYTES), encodeVarUint(value.byteLength), new Uint8Array(value)]);
		}
		if (value instanceof Float32Array) {
			for (const item of value) {
				if (!Number.isFinite(item)) {
					throw new CanonicalEncodingError("typed arrays cannot contain NaN or Infinity");
				}
			}
			const bytes = typedArrayBytes(value.length, 4, (view, index) => {
				const item = value[index] as number;
				view.setFloat32(index * 4, Object.is(item, -0) ? 0 : item, false);
			});
			return encodedParts([Uint8Array.of(TAG.FLOAT32_ARRAY), encodeVarUint(value.length), bytes]);
		}
		if (value instanceof Float64Array) {
			for (const item of value) {
				if (!Number.isFinite(item)) {
					throw new CanonicalEncodingError("typed arrays cannot contain NaN or Infinity");
				}
			}
			const bytes = typedArrayBytes(value.length, 8, (view, index) => {
				const item = value[index] as number;
				view.setFloat64(index * 8, Object.is(item, -0) ? 0 : item, false);
			});
			return encodedParts([Uint8Array.of(TAG.FLOAT64_ARRAY), encodeVarUint(value.length), bytes]);
		}
		if (value instanceof Int32Array) {
			const bytes = typedArrayBytes(value.length, 4, (view, index) => {
				view.setInt32(index * 4, value[index] as number, false);
			});
			return encodedParts([Uint8Array.of(TAG.INT32_ARRAY), encodeVarUint(value.length), bytes]);
		}
		if (value instanceof Uint32Array) {
			const bytes = typedArrayBytes(value.length, 4, (view, index) => {
				view.setUint32(index * 4, value[index] as number, false);
			});
			return encodedParts([Uint8Array.of(TAG.UINT32_ARRAY), encodeVarUint(value.length), bytes]);
		}
		if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Date || value instanceof RegExp) {
			throw new CanonicalEncodingError("value requires an explicit protocol codec");
		}
		if (Array.isArray(value)) {
			if (value.length > limits.maxItems) throw new CanonicalEncodingError("array exceeds item limit");
			const parts: EncodedValue[] = [Uint8Array.of(TAG.ARRAY), encodeVarUint(value.length)];
			for (let index = 0; index < value.length; index++) {
				if (!Object.hasOwn(value, index)) {
					throw new CanonicalEncodingError("sparse arrays are outside the canonical domain");
				}
				parts.push(encodeInternal(value[index], active, depth + 1, limits, capture));
			}
			return encodedParts(parts);
		}
		if (value instanceof Map) {
			if (value.size > limits.maxItems) throw new CanonicalEncodingError("map exceeds item limit");
			const entries: { keyBytes: Uint8Array; valueBytes: EncodedValue }[] = [];
			for (const [key, item] of value.entries()) {
				entries.push({
					keyBytes: flattenEncoded(encodeInternal(key, active, depth + 1, limits, capture)),
					valueBytes: encodeInternal(item, active, depth + 1, limits, capture),
				});
			}
			entries.sort((left, right) => compareBytes(left.keyBytes, right.keyBytes));
			for (let index = 1; index < entries.length; index++) {
				const previous = entries[index - 1];
				const current = entries[index];
				if (previous !== undefined && current !== undefined && bytesEqual(previous.keyBytes, current.keyBytes)) {
					throw new CanonicalEncodingError("map contains duplicate canonical keys");
				}
			}
			return encodedParts([
				Uint8Array.of(TAG.MAP),
				encodeVarUint(entries.length),
				...entries.flatMap(({ keyBytes, valueBytes }) => [keyBytes, valueBytes]),
			]);
		}
		if (value instanceof Set) {
			if (value.size > limits.maxItems) throw new CanonicalEncodingError("set exceeds item limit");
			const items = [...value].map((item) => flattenEncoded(encodeInternal(item, active, depth + 1, limits, capture)));
			items.sort(compareBytes);
			for (let index = 1; index < items.length; index++) {
				const previous = items[index - 1];
				const current = items[index];
				if (previous !== undefined && current !== undefined && bytesEqual(previous, current)) {
					throw new CanonicalEncodingError("set contains duplicate canonical values");
				}
			}
			return encodedParts([Uint8Array.of(TAG.SET), encodeVarUint(items.length), ...items]);
		}
		if (!isPlainObject(value)) {
			throw new CanonicalEncodingError("class instances require an explicit snapshot codec");
		}

		if (Object.getOwnPropertySymbols(value).length !== 0) {
			throw new CanonicalEncodingError("symbol keys are outside the canonical domain");
		}
		const entries: { keyBytes: Uint8Array; valueBytes: EncodedValue }[] = [];
		for (const { key, descriptor } of ownProperties(value)) {
			if (!descriptor.enumerable) continue;
			if (!Object.hasOwn(descriptor, "value")) {
				throw new CanonicalEncodingError(`accessor property ${key} is outside the canonical domain`);
			}
			assertWellFormedString(key);
			entries.push({
				keyBytes: flattenEncoded(encodeInternal(key, active, depth + 1, limits, capture)),
				valueBytes: encodeInternal(descriptor.value, active, depth + 1, limits, capture),
			});
		}
		entries.sort((left, right) => compareBytes(left.keyBytes, right.keyBytes));
		return encodedParts([
			Uint8Array.of(TAG.OBJECT),
			encodeVarUint(entries.length),
			...entries.flatMap(({ keyBytes, valueBytes }) => [keyBytes, valueBytes]),
		]);
	} finally {
		active.delete(value);
	}
}

/** Growable output of the single-pass encoder. Writers are pooled per
 * (re)entrant call; encoded bytes are always copied out before release. */
class ByteWriter {
	public buffer: Uint8Array;
	private _view: DataView | undefined;
	public offset = 0;

	public constructor(capacity: number) {
		this.buffer = new Uint8Array(capacity);
	}

	public get view(): DataView {
		return this._view ?? (this._view = new DataView(this.buffer.buffer));
	}

	public reserve(length: number): void {
		const needed = this.offset + length;
		if (needed <= this.buffer.byteLength) return;
		let capacity = this.buffer.byteLength * 2;
		while (capacity < needed) capacity *= 2;
		const next = new Uint8Array(capacity);
		next.set(this.buffer.subarray(0, this.offset));
		this.buffer = next;
		this._view = undefined;
	}

	public byte(value: number): void {
		if (this.offset === this.buffer.byteLength) this.reserve(1);
		this.buffer[this.offset++] = value;
	}

	/** Exact for every non-negative integer a double represents exactly. */
	public varUint(value: number): void {
		if (value < 0x80) {
			if (this.offset === this.buffer.byteLength) this.reserve(1);
			this.buffer[this.offset++] = value;
			return;
		}
		this.reserve(10);
		const buffer = this.buffer;
		let offset = this.offset;
		while (value > 0x7fffffff) {
			buffer[offset++] = value % 0x80 | 0x80;
			value = Math.floor(value / 0x80);
		}
		while (value >= 0x80) {
			buffer[offset++] = (value & 0x7f) | 0x80;
			value >>>= 7;
		}
		buffer[offset++] = value;
		this.offset = offset;
	}

	public bytes(value: Uint8Array): void {
		const len = value.byteLength;
		if (this.offset + len > this.buffer.byteLength) this.reserve(len);
		if (len <= 24) {
			const buf = this.buffer;
			let off = this.offset;
			for (let i = 0; i < len; i++) buf[off++] = value[i];
			this.offset = off;
			return;
		}
		this.buffer.set(value, this.offset);
		this.offset += len;
	}

	/** Copies a caller-owned view without consulting its (possibly own) `byteLength` property. */
	public foreignBytes(value: Uint8Array): void {
		const length = Reflect.apply(typedArrayByteLength, value, []) as number;
		this.reserve(length);
		this.buffer.set(value, this.offset);
		this.offset += length;
	}
}

const WRITER_POOL: ByteWriter[] = [];
const POOLED_WRITER_MAX_BYTES = 1 << 20;
const ACTIVE_SET_POOL: Set<object>[] = [];
/** Pooled flat offset triples (keyStart, keyEnd, end) for zero-alloc sorting of objects/maps/sets. */
const SMALL_OFFSETS_POOL: Int32Array[] = [];
const FLAT_OFFSETS_POOL: number[][] = [];
const OWN_KEYS_POOL: string[][] = [];
const OWN_VALUES_POOL: unknown[][] = [];
const ACCESSOR_SENTINEL = Symbol("accessor");

/**
 * WeakMap-branded immutable canonical byte fragments for deeply frozen primitive-leaf plain objects/arrays.
 * Spliced via `writer.bytes(fragment.bytes)` while still strictly enforcing depth, item, and byte limits.
 */
interface CanonicalFragmentRecord {
	readonly bytes: Uint8Array;
	readonly maxDepth: number;
	readonly maxCollectionItems: number;
	readonly maxStringBytes: number;
}
const CANONICAL_FRAGMENTS = new WeakMap<object, CanonicalFragmentRecord>();
let hasCanonicalFragments = false;

/** Encoded object keys are a small schema vocabulary; their exact canonical
 * STRING bytes (tag, one-byte length, UTF-8) are immutable and reused. */
const KEY_CACHE = new Map<string, Uint8Array>();
const KEY_CACHE_LIMIT = 8192;

/** Direct-mapped reverse key cache for decoding hot object schema keys with zero allocations. */
interface DecodedKeyEntry {
	readonly bytes: Uint8Array;
	readonly key: string;
}
const KEY_DECODE_TABLE_SIZE = 1024;
const KEY_DECODE_TABLE_MASK = KEY_DECODE_TABLE_SIZE - 1;
const KEY_DECODE_TABLE: (DecodedKeyEntry | undefined)[] = new Array<DecodedKeyEntry | undefined>(KEY_DECODE_TABLE_SIZE);

function keyBytesEqual(tableBytes: Uint8Array, bytes: Uint8Array, start: number, len: number): boolean {
	if (tableBytes.byteLength !== len) return false;
	for (let i = 0; i < len; i++) {
		if (tableBytes[i] !== bytes[start + i]) return false;
	}
	return true;
}

function cachedEncodedKeyBytes(key: string): Uint8Array | undefined {
	const cached = KEY_CACHE.get(key);
	if (cached !== undefined) return cached;
	const length = key.length;
	if (length > 127) return undefined;
	let byteLength = length;
	let ascii = true;
	for (let index = 0; index < length; index++) {
		const code = key.charCodeAt(index);
		if (code < 0x80) continue;
		ascii = false;
		if (code < 0x800) byteLength += 1;
		else if (code >= 0xd800 && code <= 0xdbff) {
			const next = key.charCodeAt(index + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return undefined;
			index++;
			byteLength += 2;
		} else if (code >= 0xdc00 && code <= 0xdfff) return undefined;
		else byteLength += 2;
	}
	if (byteLength >= 0x80) return undefined;
	const out = new Uint8Array(2 + byteLength);
	out[0] = TAG.STRING;
	out[1] = byteLength;
	if (ascii) {
		for (let i = 0; i < length; i++) out[2 + i] = key.charCodeAt(i);
	} else {
		textEncoder.encodeInto(key, out.subarray(2));
	}
	if (KEY_CACHE.size >= KEY_CACHE_LIMIT) KEY_CACHE.clear();
	KEY_CACHE.set(key, out);
	return out;
}

function writeUtf8(writer: ByteWriter, value: string, byteLength: number, ascii: boolean): void {
	writer.reserve(byteLength);
	const buffer = writer.buffer;
	let offset = writer.offset;
	if (byteLength > 64) {
		offset += textEncoder.encodeInto(value, buffer.subarray(offset, offset + byteLength)).written;
	} else if (ascii) {
		for (let index = 0; index < value.length; index++) buffer[offset++] = value.charCodeAt(index);
	} else {
		for (let index = 0; index < value.length; index++) {
			const code = value.charCodeAt(index);
			if (code < 0x80) buffer[offset++] = code;
			else if (code < 0x800) {
				buffer[offset++] = 0xc0 | (code >> 6);
				buffer[offset++] = 0x80 | (code & 0x3f);
			} else if (code >= 0xd800 && code <= 0xdbff) {
				const point = ((code - 0xd800) << 10) + (value.charCodeAt(++index) - 0xdc00) + 0x10000;
				buffer[offset++] = 0xf0 | (point >> 18);
				buffer[offset++] = 0x80 | ((point >> 12) & 0x3f);
				buffer[offset++] = 0x80 | ((point >> 6) & 0x3f);
				buffer[offset++] = 0x80 | (point & 0x3f);
			} else {
				buffer[offset++] = 0xe0 | (code >> 12);
				buffer[offset++] = 0x80 | ((code >> 6) & 0x3f);
				buffer[offset++] = 0x80 | (code & 0x3f);
			}
		}
	}
	if (offset !== writer.offset + byteLength) throw new CanonicalEncodingError("string encoding length changed");
	writer.offset = offset;
}

/** Single-pass speculative ASCII write for <= 127-char strings (hits every 64-byte hex digest
 * and schema string in one scan with zero extra function calls); non-ASCII falls back seamlessly. */
function writeString(writer: ByteWriter, value: string, limits: Readonly<CanonicalLimits>): void {
	const length = value.length;
	if (length < 0x80 && length <= limits.maxBytes) {
		const needed = 2 + length;
		if (writer.offset + needed > writer.buffer.byteLength) writer.reserve(needed);
		const buffer = writer.buffer;
		const start = writer.offset;
		buffer[start] = TAG.STRING;
		buffer[start + 1] = length;
		let offset = start + 2;
		let index = 0;
		for (; index < length; index++) {
			const code = value.charCodeAt(index);
			if (code >= 0x80) break;
			buffer[offset++] = code;
		}
		if (index === length) {
			writer.offset = offset;
			return;
		}
		// Non-ASCII character encountered at `index`: complete scan from `index` without rescanning prefix.
		let byteLength = length;
		for (; index < length; index++) {
			const code = value.charCodeAt(index);
			if (code < 0x80) continue;
			if (code < 0x800) byteLength += 1;
			else if (code >= 0xd800 && code <= 0xdbff) {
				const next = value.charCodeAt(index + 1);
				if (!(next >= 0xdc00 && next <= 0xdfff))
					throw new CanonicalEncodingError("string contains an unpaired surrogate");
				index++;
				byteLength += 2;
			} else if (code >= 0xdc00 && code <= 0xdfff) {
				throw new CanonicalEncodingError("string contains an unpaired surrogate");
			} else byteLength += 2;
		}
		if (byteLength > limits.maxBytes) throw new CanonicalEncodingError("string exceeds byte limit");
		writer.byte(TAG.STRING);
		writer.varUint(byteLength);
		writeUtf8(writer, value, byteLength, false);
		return;
	}
	let byteLength = length;
	let ascii = true;
	for (let index = 0; index < length; index++) {
		const code = value.charCodeAt(index);
		if (code < 0x80) continue;
		ascii = false;
		if (code < 0x800) byteLength += 1;
		else if (code >= 0xd800 && code <= 0xdbff) {
			const next = value.charCodeAt(index + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff))
				throw new CanonicalEncodingError("string contains an unpaired surrogate");
			index++;
			byteLength += 2;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			throw new CanonicalEncodingError("string contains an unpaired surrogate");
		} else byteLength += 2;
	}
	if (byteLength > limits.maxBytes) throw new CanonicalEncodingError("string exceeds byte limit");
	writer.byte(TAG.STRING);
	writer.varUint(byteLength);
	writeUtf8(writer, value, byteLength, ascii);
}

/** Object keys: identical checks and order to encoding the key as a value at
 * `depth` after the caller's well-formedness check, with exact-byte reuse. */
function writeKey(writer: ByteWriter, key: string, depth: number, limits: Readonly<CanonicalLimits>): void {
	const cached = KEY_CACHE.get(key);
	if (cached !== undefined) {
		if (depth > limits.maxDepth) throw new CanonicalEncodingError("canonical value exceeds maximum nesting depth");
		if (cached.byteLength - 2 > limits.maxBytes) throw new CanonicalEncodingError("string exceeds byte limit");
		writer.bytes(cached);
		return;
	}
	assertWellFormedString(key);
	if (depth > limits.maxDepth) throw new CanonicalEncodingError("canonical value exceeds maximum nesting depth");
	const start = writer.offset;
	writeString(writer, key, limits);
	// Only one-byte lengths: the cached bytes then carry their UTF-8 length.
	if (writer.offset - start <= 129 && writer.buffer[start + 1] < 0x80) {
		if (KEY_CACHE.size >= KEY_CACHE_LIMIT) KEY_CACHE.clear();
		KEY_CACHE.set(key, writer.buffer.slice(start, writer.offset));
	}
}

function writeInteger(writer: ByteWriter, value: number): void {
	writer.byte(TAG.INTEGER);
	if (value >= 0) writer.varUint(value * 2);
	else if (value >= -0x10000000000000) writer.varUint(-value * 2 - 1);
	else {
		let encoded = zigZagEncode(value);
		writer.reserve(10);
		do {
			let byte = Number(encoded & BigInt(0x7f));
			encoded >>= BigInt(7);
			if (encoded !== BigInt(0)) byte |= 0x80;
			writer.buffer[writer.offset++] = byte;
		} while (encoded !== BigInt(0));
	}
}

interface SortedEntry {
	readonly keyStart: number;
	readonly keyEnd: number;
	readonly end: number;
}

function compareRanges(
	buffer: Uint8Array,
	leftStart: number,
	leftEnd: number,
	rightStart: number,
	rightEnd: number
): number {
	const leftLength = leftEnd - leftStart;
	const rightLength = rightEnd - rightStart;
	const length = leftLength < rightLength ? leftLength : rightLength;
	for (let index = 0; index < length; index++) {
		const leftByte = buffer[leftStart + index];
		const rightByte = buffer[rightStart + index];
		if (leftByte !== rightByte) return leftByte < rightByte ? -1 : 1;
	}
	return leftLength === rightLength ? 0 : leftLength < rightLength ? -1 : 1;
}

/** Flat-offset zero-alloc sorter for objects, maps, and sets: uses insertion sort for
 * <= 16 entries (zero object or closure allocations) and skips copyWithin when already sorted. */
function finishSortedFlat(
	writer: ByteWriter,
	regionStart: number,
	tag: number,
	offsets: number[],
	duplicate: string | undefined,
	contentStart = regionStart
): void {
	const buffer = writer.buffer;
	const count = offsets.length / 3;
	let sorted = true;
	for (let i = 1; i < count; i++) {
		const p = (i - 1) * 3;
		const c = i * 3;
		if (compareRanges(buffer, offsets[p], offsets[p + 1], offsets[c], offsets[c + 1]) >= 0) {
			sorted = false;
			break;
		}
	}
	if (!sorted) {
		if (count <= 16) {
			// In-place insertion sort on flat triples: zero heap allocations.
			for (let i = 1; i < count; i++) {
				const c = i * 3;
				const ks = offsets[c];
				const ke = offsets[c + 1];
				const ee = offsets[c + 2];
				let j = i - 1;
				while (j >= 0) {
					const p = j * 3;
					if (compareRanges(buffer, offsets[p], offsets[p + 1], ks, ke) <= 0) break;
					offsets[p + 3] = offsets[p];
					offsets[p + 4] = offsets[p + 1];
					offsets[p + 5] = offsets[p + 2];
					j--;
				}
				const dst = (j + 1) * 3;
				offsets[dst] = ks;
				offsets[dst + 1] = ke;
				offsets[dst + 2] = ee;
			}
		} else {
			const entries: SortedEntry[] = new Array<SortedEntry>(count);
			for (let i = 0; i < count; i++) {
				const p = i * 3;
				entries[i] = { keyStart: offsets[p], keyEnd: offsets[p + 1], end: offsets[p + 2] };
			}
			entries.sort((left, right) => compareRanges(buffer, left.keyStart, left.keyEnd, right.keyStart, right.keyEnd));
			for (let i = 0; i < count; i++) {
				const e = entries[i];
				const p = i * 3;
				offsets[p] = e.keyStart;
				offsets[p + 1] = e.keyEnd;
				offsets[p + 2] = e.end;
			}
		}
		if (duplicate !== undefined) {
			for (let i = 1; i < count; i++) {
				const p = (i - 1) * 3;
				const c = i * 3;
				if (compareRanges(buffer, offsets[p], offsets[p + 1], offsets[c], offsets[c + 1]) === 0) {
					throw new CanonicalEncodingError(duplicate);
				}
			}
		}
	}
	const regionEnd = writer.offset;
	if (contentStart > regionStart) {
		if (sorted) return;
		const contentLength = regionEnd - contentStart;
		writer.reserve(contentLength);
		const output = writer.buffer;
		const scratch = regionEnd;
		output.copyWithin(scratch, contentStart, regionEnd);
		let offset = contentStart;
		for (let i = 0; i < count; i++) {
			const p = i * 3;
			const ks = offsets[p];
			const ee = offsets[p + 2];
			output.copyWithin(offset, scratch + ks - contentStart, scratch + ee - contentStart);
			offset += ee - ks;
		}
		return;
	}
	const regionLength = regionEnd - regionStart;
	const headerLength = 1 + varUintWidth(count);
	writer.reserve(sorted ? headerLength : headerLength + regionLength);
	const output = writer.buffer;
	const scratch = regionEnd + headerLength;
	if (sorted) output.copyWithin(regionStart + headerLength, regionStart, regionEnd);
	else output.copyWithin(scratch, regionStart, regionEnd);
	output[regionStart] = tag;
	if (count < 0x80) {
		output[regionStart + 1] = count;
	} else {
		let value = count;
		for (let index = regionStart + 1; index < regionStart + headerLength - 1; index++) {
			output[index] = value % 0x80 | 0x80;
			value = Math.floor(value / 0x80);
		}
		output[regionStart + headerLength - 1] = value;
	}
	if (!sorted) {
		let offset = regionStart + headerLength;
		for (let i = 0; i < count; i++) {
			const p = i * 3;
			const ks = offsets[p];
			const ee = offsets[p + 2];
			output.copyWithin(offset, scratch + ks - regionStart, scratch + ee - regionStart);
			offset += ee - ks;
		}
	}
	writer.offset = regionEnd + headerLength;
}

/**
 * Reads a plain object's enumerable own string properties into pooled parallel arrays
 * (zero `{ key, descriptor }` wrapper allocations), observing the exact same `Reflect.ownKeys`
 * and `Reflect.getOwnPropertyDescriptor` traps and array-index enumeration order as v1.
 */
const SMALL_KEY_BUF: (Uint8Array | undefined)[] = new Array<Uint8Array | undefined>(16);
const SMALL_VAL_BUF: unknown[] = new Array<unknown>(16);

function smallKeyAt(index: number): Uint8Array {
	const key = SMALL_KEY_BUF[index];
	if (key === undefined) throw new TypeError("Missing buffered canonical key");
	return key;
}

function compareKeyBytesFast(a: Uint8Array, b: Uint8Array): number {
	// Both are canonical 1-byte-length TAG.STRING encodings: [0x05, len, ...utf8].
	// Byte 1 is the UTF-8 byte length (< 128), so shorter keys ALWAYS sort strictly first!
	const lenA = a[1];
	const lenB = b[1];
	if (lenA !== lenB) return lenA < lenB ? -1 : 1;
	for (let i = 2; i < lenA + 2; i++) {
		const ba = a[i];
		const bb = b[i];
		if (ba !== bb) return ba < bb ? -1 : 1;
	}
	return 0;
}

function writePrimitiveDirect(writer: ByteWriter, value: unknown, limits: Readonly<CanonicalLimits>): void {
	if (value === null) return writer.byte(TAG.NULL);
	if (value === false) return writer.byte(TAG.FALSE);
	if (value === true) return writer.byte(TAG.TRUE);
	if (typeof value === "string") return writeString(writer, value, limits);
	const num = value as number;
	const normalized = num === 0 ? 0 : num;
	if (Number.isInteger(normalized)) return writeInteger(writer, normalized);
	writer.byte(TAG.FLOAT64);
	writer.reserve(8);
	writer.view.setFloat64(writer.offset, normalized, false);
	writer.offset += 8;
}

function writePlainObject(
	writer: ByteWriter,
	value: object,
	active: Set<object>,
	depth: number,
	limits: Readonly<CanonicalLimits>
): void {
	if (Object.getOwnPropertySymbols(value).length !== 0) {
		throw new CanonicalEncodingError("symbol keys are outside the canonical domain");
	}
	const ownKeys = Reflect.ownKeys(value);
	const ownLen = ownKeys.length;
	if (ownLen === 0) {
		writer.byte(TAG.OBJECT);
		writer.byte(0);
		return;
	}
	// Ultra-fast zero-copyWithin path for <= 16-key plain objects with cached keys & simple primitive values.
	// Note: limits.maxBytes >= 381 guarantees no <= 127-char string can trigger "string exceeds byte limit",
	// so every string can only fail with "string contains an unpaired surrogate" regardless of sort order.
	if (ownLen <= 16 && depth + 1 <= limits.maxDepth && limits.maxBytes >= 381) {
		let count = 0;
		let allFast = true;
		let ordered = true;
		let named = false;
		let lastIndex = -1;
		const keys: string[] = [];
		const vals: unknown[] = [];
		for (let i = 0; i < ownLen; i++) {
			const key = ownKeys[i];
			const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
			if (typeof key !== "string" || descriptor === undefined) continue;
			if (ordered) {
				const first = key.length > 0 ? key.charCodeAt(0) : -1;
				if (first >= 48 && first <= 57) {
					const idx = arrayIndex(key);
					if (idx < 0) named = true;
					else if (named || idx < lastIndex) ordered = false;
					else lastIndex = idx;
				} else {
					named = true;
				}
			}
			if (!descriptor.enumerable) continue;
			const rawVal = descriptor.value;
			const hasVal = rawVal !== undefined || Object.hasOwn(descriptor, "value");
			const v = hasVal ? rawVal : ACCESSOR_SENTINEL;
			keys.push(key);
			vals.push(v);
			if (allFast) {
				if (!hasVal) {
					allFast = false;
				} else if (v === null || typeof v === "boolean") {
					// always valid
				} else if (typeof v === "number") {
					if (!Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v))) allFast = false;
				} else if (typeof v === "string") {
					if (v.length > 127) allFast = false;
				} else {
					allFast = false;
				}
			}
		}
		count = keys.length;
		if (count === 0) {
			writer.byte(TAG.OBJECT);
			writer.byte(0);
			return;
		}
		if (allFast && ordered) {
			let keyOk = true;
			let filled = 0;
			for (let i = 0; i < count; i++) {
				const kb = cachedEncodedKeyBytes(keys[i]);
				if (kb === undefined) {
					keyOk = false;
					break;
				}
				let pos = filled;
				while (pos > 0 && compareKeyBytesFast(smallKeyAt(pos - 1), kb) > 0) {
					SMALL_KEY_BUF[pos] = SMALL_KEY_BUF[pos - 1];
					SMALL_VAL_BUF[pos] = SMALL_VAL_BUF[pos - 1];
					pos--;
				}
				SMALL_KEY_BUF[pos] = kb;
				SMALL_VAL_BUF[pos] = vals[i];
				filled++;
			}
			if (keyOk) {
				try {
					writer.byte(TAG.OBJECT);
					writer.byte(count);
					for (let i = 0; i < count; i++) {
						writer.bytes(smallKeyAt(i));
						writePrimitiveDirect(writer, SMALL_VAL_BUF[i], limits);
					}
				} finally {
					for (let i = 0; i < count; i++) {
						SMALL_KEY_BUF[i] = undefined;
						SMALL_VAL_BUF[i] = undefined;
					}
				}
				return;
			}
			for (let i = 0; i < filled; i++) {
				SMALL_KEY_BUF[i] = undefined;
				SMALL_VAL_BUF[i] = undefined;
			}
		}
		if (!ordered && count > 1) reorderArrayIndexKeys(keys, vals);
		writePlainObjectEntries(writer, keys, vals, active, depth, limits);
		return;
	}
	writePlainObjectGeneral(writer, value, ownKeys, active, depth, limits);
}

function reorderArrayIndexKeys(keysOut: string[], valuesOut: unknown[]): void {
	const count = keysOut.length;
	const idxKeys: string[] = [];
	const idxVals: unknown[] = [];
	const namedKeys: string[] = [];
	const namedVals: unknown[] = [];
	for (let i = 0; i < count; i++) {
		const k = keysOut[i];
		if (arrayIndex(k) >= 0) {
			idxKeys.push(k);
			idxVals.push(valuesOut[i]);
		} else {
			namedKeys.push(k);
			namedVals.push(valuesOut[i]);
		}
	}
	if (idxKeys.length > 1) {
		const order = Array.from({ length: idxKeys.length }, (_, i) => i);
		order.sort((a, b) => arrayIndex(idxKeys[a]) - arrayIndex(idxKeys[b]));
		keysOut.length = 0;
		valuesOut.length = 0;
		for (let i = 0; i < order.length; i++) {
			const o = order[i];
			keysOut.push(idxKeys[o]);
			valuesOut.push(idxVals[o]);
		}
	} else {
		keysOut.length = 0;
		valuesOut.length = 0;
		for (let i = 0; i < idxKeys.length; i++) {
			keysOut.push(idxKeys[i]);
			valuesOut.push(idxVals[i]);
		}
	}
	for (let i = 0; i < namedKeys.length; i++) {
		keysOut.push(namedKeys[i]);
		valuesOut.push(namedVals[i]);
	}
}

/** Packed Int32Array fast sorter for <= 16-key plain objects (zero HOLEY array deopts,
 * zero duplicate-key check needed, prewritten header, skips copyWithin when already sorted). */
function finishSortedSmallObject(writer: ByteWriter, contentStart: number, offsets: Int32Array, count: number): void {
	const buffer = writer.buffer;
	let sorted = true;
	for (let i = 1; i < count; i++) {
		const p = (i - 1) * 3;
		const c = i * 3;
		if (compareRanges(buffer, offsets[p], offsets[p + 1], offsets[c], offsets[c + 1]) >= 0) {
			sorted = false;
			break;
		}
	}
	if (sorted) return;
	for (let i = 1; i < count; i++) {
		const c = i * 3;
		const ks = offsets[c];
		const ke = offsets[c + 1];
		const ee = offsets[c + 2];
		let j = i - 1;
		while (j >= 0) {
			const p = j * 3;
			if (compareRanges(buffer, offsets[p], offsets[p + 1], ks, ke) <= 0) break;
			offsets[p + 3] = offsets[p];
			offsets[p + 4] = offsets[p + 1];
			offsets[p + 5] = offsets[p + 2];
			j--;
		}
		const dst = (j + 1) * 3;
		offsets[dst] = ks;
		offsets[dst + 1] = ke;
		offsets[dst + 2] = ee;
	}
	const regionEnd = writer.offset;
	const contentLength = regionEnd - contentStart;
	writer.reserve(contentLength);
	const output = writer.buffer;
	const scratch = regionEnd;
	output.copyWithin(scratch, contentStart, regionEnd);
	let offset = contentStart;
	for (let i = 0; i < count; i++) {
		const p = i * 3;
		const ks = offsets[p];
		const ee = offsets[p + 2];
		output.copyWithin(offset, scratch + ks - contentStart, scratch + ee - contentStart);
		offset += ee - ks;
	}
}

function writePlainObjectEntries(
	writer: ByteWriter,
	keys: string[],
	vals: unknown[],
	active: Set<object>,
	depth: number,
	limits: Readonly<CanonicalLimits>
): void {
	const count = keys.length;
	if (count === 0) {
		writer.byte(TAG.OBJECT);
		writer.byte(0);
		return;
	}
	if (count <= 16) {
		writer.byte(TAG.OBJECT);
		writer.byte(count);
		const contentStart = writer.offset;
		const offsets = SMALL_OFFSETS_POOL.pop() ?? new Int32Array(48);
		try {
			for (let i = 0; i < count; i++) {
				const key = keys[i];
				const v = vals[i];
				if (v === ACCESSOR_SENTINEL) {
					throw new CanonicalEncodingError(`accessor property ${key} is outside the canonical domain`);
				}
				const p = i * 3;
				const keyStart = writer.offset;
				writeKey(writer, key, depth + 1, limits);
				const keyEnd = writer.offset;
				writeValue(writer, v, active, depth + 1, limits);
				offsets[p] = keyStart;
				offsets[p + 1] = keyEnd;
				offsets[p + 2] = writer.offset;
			}
			finishSortedSmallObject(writer, contentStart, offsets, count);
		} finally {
			if (SMALL_OFFSETS_POOL.length < 16) SMALL_OFFSETS_POOL.push(offsets);
		}
		return;
	}
	const regionStart = writer.offset;
	writer.byte(TAG.OBJECT);
	writer.varUint(count);
	const contentStart = writer.offset;
	const offsets = FLAT_OFFSETS_POOL.pop() ?? [];
	try {
		for (let i = 0; i < count; i++) {
			const key = keys[i];
			const v = vals[i];
			if (v === ACCESSOR_SENTINEL) {
				throw new CanonicalEncodingError(`accessor property ${key} is outside the canonical domain`);
			}
			const keyStart = writer.offset;
			writeKey(writer, key, depth + 1, limits);
			const keyEnd = writer.offset;
			writeValue(writer, v, active, depth + 1, limits);
			offsets.push(keyStart, keyEnd, writer.offset);
		}
		finishSortedFlat(writer, regionStart, TAG.OBJECT, offsets, undefined, contentStart);
	} finally {
		offsets.length = 0;
		if (FLAT_OFFSETS_POOL.length < 16) FLAT_OFFSETS_POOL.push(offsets);
	}
}

function writePlainObjectGeneral(
	writer: ByteWriter,
	value: object,
	ownKeys: (string | symbol)[],
	active: Set<object>,
	depth: number,
	limits: Readonly<CanonicalLimits>
): void {
	const keys = OWN_KEYS_POOL.pop() ?? [];
	const vals = OWN_VALUES_POOL.pop() ?? [];
	try {
		readOwnEnumerableProperties(value, ownKeys, keys, vals);
		writePlainObjectEntries(writer, keys, vals, active, depth, limits);
	} finally {
		keys.length = 0;
		vals.length = 0;
		if (OWN_KEYS_POOL.length < 16) OWN_KEYS_POOL.push(keys);
		if (OWN_VALUES_POOL.length < 16) OWN_VALUES_POOL.push(vals);
	}
}

function readOwnEnumerableProperties(
	value: object,
	ownKeys: (string | symbol)[],
	keysOut: string[],
	valuesOut: unknown[]
): void {
	const len = ownKeys.length;
	if (len === 0) return;
	let ordered = true;
	let named = false;
	let lastIndex = -1;
	for (let i = 0; i < len; i++) {
		const key = ownKeys[i];
		const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
		if (typeof key !== "string" || descriptor === undefined) continue;
		if (ordered) {
			const first = key.length > 0 ? key.charCodeAt(0) : -1;
			if (first >= 48 && first <= 57) {
				const index = arrayIndex(key);
				if (index < 0) named = true;
				else if (named || index < lastIndex) ordered = false;
				else lastIndex = index;
			} else {
				named = true;
			}
		}
		if (!descriptor.enumerable) continue;
		keysOut.push(key);
		valuesOut.push(Object.hasOwn(descriptor, "value") ? descriptor.value : ACCESSOR_SENTINEL);
	}
	if (!ordered && keysOut.length > 1) reorderArrayIndexKeys(keysOut, valuesOut);
}

/** The single-pass equivalent of `encodeInternal` without capture: identical
 * bytes, validation, traversal/trap order and error precedence. */
function writeValue(
	writer: ByteWriter,
	value: unknown,
	active: Set<object>,
	depth: number,
	limits: Readonly<CanonicalLimits>
): void {
	if (depth > limits.maxDepth) throw new CanonicalEncodingError("canonical value exceeds maximum nesting depth");
	if (value === null) return writer.byte(TAG.NULL);
	if (value === false) return writer.byte(TAG.FALSE);
	if (value === true) return writer.byte(TAG.TRUE);
	if (typeof value === "string") return writeString(writer, value, limits);
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new CanonicalEncodingError("NaN and Infinity are outside the canonical domain");
		const normalized = value === 0 ? 0 : value;
		if (Number.isInteger(normalized)) {
			if (!Number.isSafeInteger(normalized))
				throw new CanonicalEncodingError("integer must be within JavaScript's safe range");
			return writeInteger(writer, normalized);
		}
		writer.byte(TAG.FLOAT64);
		writer.reserve(8);
		writer.view.setFloat64(writer.offset, normalized, false);
		writer.offset += 8;
		return;
	}
	if (typeof value !== "object") throw new CanonicalEncodingError(`${typeof value} is outside the canonical domain`);
	if (hasCanonicalFragments) {
		const fragment = CANONICAL_FRAGMENTS.get(value);
		if (
			fragment !== undefined &&
			depth + fragment.maxDepth <= limits.maxDepth &&
			fragment.maxCollectionItems <= limits.maxItems &&
			fragment.maxStringBytes <= limits.maxBytes
		) {
			writer.bytes(fragment.bytes);
			return;
		}
	}
	if (active.has(value)) throw new CanonicalEncodingError("cyclic values are outside the canonical domain");
	active.add(value);
	try {
		if (value instanceof Uint8Array) {
			writer.byte(TAG.BYTES);
			writer.varUint(value.byteLength);
			writer.foreignBytes(value);
			return;
		}
		if (value instanceof Float32Array) {
			for (const item of value) {
				if (!Number.isFinite(item)) throw new CanonicalEncodingError("typed arrays cannot contain NaN or Infinity");
			}
			// Read `length` exactly twice (body, then header) like the frozen encoder.
			const length = value.length,
				headerLength = value.length;
			writer.byte(TAG.FLOAT32_ARRAY);
			writer.varUint(headerLength);
			writer.reserve(length * 4);
			for (let index = 0; index < length; index++) {
				const item = value[index] as number;
				writer.view.setFloat32(writer.offset, item === 0 ? 0 : item, false);
				writer.offset += 4;
			}
			return;
		}
		if (value instanceof Float64Array) {
			for (const item of value) {
				if (!Number.isFinite(item)) throw new CanonicalEncodingError("typed arrays cannot contain NaN or Infinity");
			}
			const length = value.length,
				headerLength = value.length;
			writer.byte(TAG.FLOAT64_ARRAY);
			writer.varUint(headerLength);
			writer.reserve(length * 8);
			for (let index = 0; index < length; index++) {
				const item = value[index] as number;
				writer.view.setFloat64(writer.offset, item === 0 ? 0 : item, false);
				writer.offset += 8;
			}
			return;
		}
		if (value instanceof Int32Array || value instanceof Uint32Array) {
			const signed = value instanceof Int32Array;
			const length = value.length,
				headerLength = value.length;
			writer.byte(signed ? TAG.INT32_ARRAY : TAG.UINT32_ARRAY);
			writer.varUint(headerLength);
			writer.reserve(length * 4);
			for (let index = 0; index < length; index++) {
				if (signed) writer.view.setInt32(writer.offset, value[index] as number, false);
				else writer.view.setUint32(writer.offset, value[index] as number, false);
				writer.offset += 4;
			}
			return;
		}
		if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Date || value instanceof RegExp) {
			throw new CanonicalEncodingError("value requires an explicit protocol codec");
		}
		if (Array.isArray(value)) {
			if (value.length > limits.maxItems) throw new CanonicalEncodingError("array exceeds item limit");
			writer.byte(TAG.ARRAY);
			writer.varUint(value.length);
			for (let index = 0; index < value.length; index++) {
				if (!Object.hasOwn(value, index)) {
					throw new CanonicalEncodingError("sparse arrays are outside the canonical domain");
				}
				writeValue(writer, value[index], active, depth + 1, limits);
			}
			return;
		}
		if (value instanceof Map) {
			if (value.size > limits.maxItems) throw new CanonicalEncodingError("map exceeds item limit");
			const regionStart = writer.offset;
			const offsets = FLAT_OFFSETS_POOL.pop() ?? [];
			try {
				for (const [key, item] of value.entries()) {
					const keyStart = writer.offset;
					writeValue(writer, key, active, depth + 1, limits);
					const keyEnd = writer.offset;
					writeValue(writer, item, active, depth + 1, limits);
					offsets.push(keyStart, keyEnd, writer.offset);
				}
				finishSortedFlat(writer, regionStart, TAG.MAP, offsets, "map contains duplicate canonical keys");
			} finally {
				offsets.length = 0;
				if (FLAT_OFFSETS_POOL.length < 16) FLAT_OFFSETS_POOL.push(offsets);
			}
			return;
		}
		if (value instanceof Set) {
			if (value.size > limits.maxItems) throw new CanonicalEncodingError("set exceeds item limit");
			const members = [...value];
			const regionStart = writer.offset;
			const offsets = FLAT_OFFSETS_POOL.pop() ?? [];
			try {
				for (let i = 0; i < members.length; i++) {
					const keyStart = writer.offset;
					writeValue(writer, members[i], active, depth + 1, limits);
					offsets.push(keyStart, writer.offset, writer.offset);
				}
				finishSortedFlat(writer, regionStart, TAG.SET, offsets, "set contains duplicate canonical values");
			} finally {
				offsets.length = 0;
				if (FLAT_OFFSETS_POOL.length < 16) FLAT_OFFSETS_POOL.push(offsets);
			}
			return;
		}
		if (!isPlainObject(value)) {
			throw new CanonicalEncodingError("class instances require an explicit snapshot codec");
		}
		writePlainObject(writer, value, active, depth, limits);
		return;
	} finally {
		active.delete(value);
	}
}

/**
 * Observer (measurement only) of one public encode/decode call. `bytes` is the call's exact canonical bytes (the decode
 * input, or the encoder's output) as a view that is valid only during the call: an observer that keeps
 * anything copies it, and never writes to it.
 */
export type CanonicalCallObserver = (kind: "encode" | "decode", byteLength: number, bytes: Uint8Array) => void;

/* Measurement seam: unset unless a count-based cost test installs it. The hot path only compares
 * this module binding with undefined; no counter, no property lookup, and the encoder's output never
 * depends on it. */
let callObserver: CanonicalCallObserver | undefined;

/**
 * Installs (or, with undefined, removes) the observer of public encode/decode calls. Measurement
 * only: never authority, never consulted for any result.
 * @param observer - Called once per successful encode and once per parse the decoder starts (a decode
 *   scope's hit parses nothing and is not observed).
 */
export function observeCanonicalCalls(observer: CanonicalCallObserver | undefined): void {
	callObserver = observer;
}

/**
 * Encodes a value with the frozen reference tag codec.
 * @param value - Value in the canonical data domain.
 * @param limits - Optional resource-limit overrides.
 * @returns Canonical bytes.
 */
export function encodeCanonical(value: unknown, limits?: Partial<CanonicalLimits>): Uint8Array {
	const configured = resolveLimits(limits);
	if (hasCanonicalFragments && value !== null && typeof value === "object") {
		const fragment = CANONICAL_FRAGMENTS.get(value);
		if (
			fragment !== undefined &&
			fragment.maxDepth <= configured.maxDepth &&
			fragment.maxCollectionItems <= configured.maxItems &&
			fragment.maxStringBytes <= configured.maxBytes &&
			fragment.bytes.byteLength <= configured.maxBytes
		) {
			const out = fragment.bytes.slice();
			if (callObserver !== undefined) callObserver("encode", out.byteLength, out);
			return out;
		}
	}
	const writer = WRITER_POOL.pop() ?? new ByteWriter(2048);
	const active = ACTIVE_SET_POOL.pop() ?? new Set<object>();
	writer.offset = 0;
	try {
		writeValue(writer, value, active, 0, configured);
		const len = writer.offset;
		if (len > configured.maxBytes) {
			throw new CanonicalEncodingError("canonical value exceeds byte limit");
		}
		if (callObserver !== undefined) callObserver("encode", len, writer.buffer.subarray(0, len));
		if (len > 128) {
			const out = new Uint8Array(len);
			out.set(writer.buffer.subarray(0, len));
			return out;
		}
		return writer.buffer.slice(0, len);
	} finally {
		if (active.size !== 0) active.clear();
		if (ACTIVE_SET_POOL.length < 8) ACTIVE_SET_POOL.push(active);
		if (writer.buffer.byteLength <= POOLED_WRITER_MAX_BYTES && WRITER_POOL.length < 8) WRITER_POOL.push(writer);
	}
}

/** An opaque, invocation-owned syntax capture, never wire bytes or authority. */
export interface CanonicalEncodingCaptureValue {
	readonly byteLength: number;
}
export interface CanonicalEncodingCapture {
	capture(value: unknown, limits: Partial<CanonicalLimits>): CanonicalEncodingCaptureValue;
	encode(value: unknown, limits: Partial<CanonicalLimits>): Uint8Array;
	release(): void;
}

/** Shares the ORIGINAL encoder's owned child segments within one synchronous
 * multi-output invocation. No caller bytes can be enrolled as encoded data.
 * Composition requires dominating original byte/item limits and validates the
 * child's actual depth at its new position. The ordinary encoder is unchanged.
 */
export function createCanonicalEncodingCapture(): CanonicalEncodingCapture {
	let live = true,
		fragments = new WeakMap<object, CapturedEncoding>();
	const traverse = (
		value: unknown,
		limits: Partial<CanonicalLimits>
	): { encoded: EncodedValue; maxDepth: number; limits: Readonly<CanonicalLimits> } => {
		if (!live) throw new CanonicalEncodingError("foreign or released canonical capture");
		const configured = canonicalResourceLimits(limits),
			traversal: EncodingCaptureTraversal = { fragments, maxDepth: 0 };
		const encoded = encodeInternal(value, new Set<object>(), 0, configured, traversal);
		// Arrays/Maps may execute caller code during the ORIGINAL traversal.
		// A reentrant release must never enroll or deliver the completed segments.
		if (!live) throw new CanonicalEncodingError("foreign or released canonical capture");
		if (encoded.byteLength > configured.maxBytes)
			throw new CanonicalEncodingError("canonical value exceeds byte limit");
		return { encoded, maxDepth: traversal.maxDepth, limits: configured };
	};
	return Object.freeze({
		capture(value: unknown, limits: Partial<CanonicalLimits>): CanonicalEncodingCaptureValue {
			const captured = traverse(value, limits),
				handle = new CapturedCanonicalValue(captured.encoded.byteLength);
			fragments.set(handle, captured);
			return handle;
		},
		encode(value: unknown, limits: Partial<CanonicalLimits>): Uint8Array {
			return flattenEncoded(traverse(value, limits).encoded);
		},
		release(): void {
			live = false;
			fragments = new WeakMap();
		},
	});
}

/** Scalar resource bounds for an original-codec value. These describe bytes
 * and decoder work; they are neither encoded values nor authority/credits. */
export interface CanonicalResourceFootprint {
	readonly byteLength: number;
	readonly items: number;
	readonly maxDepth: number;
}

/** Limits and footprints this module froze after its exact plain-data checks.
 * Re-validating one is the identity, so internal composition skips only the
 * repeated descriptor walk; every range check against the CURRENT limits stays. */
const RESOURCE_LIMITS = new WeakSet<object>();
const RESOURCE_FOOTPRINTS = new WeakSet<object>();
const DEFAULT_RESOURCE_LIMITS: Readonly<CanonicalLimits> = Object.freeze({ ...DEFAULT_LIMITS });
RESOURCE_LIMITS.add(DEFAULT_RESOURCE_LIMITS);
/** Widths the frozen encoder already produced for an exact primitive. Encoding
 * a primitive is a pure function of it; a width above the current byte limit
 * replays the encoder for its exact refusal. Bounded; never authority. */
const PRIMITIVE_WIDTHS = new Map<null | boolean | number | string, number>();
const PRIMITIVE_WIDTH_ENTRIES = 4096,
	PRIMITIVE_WIDTH_MAX_STRING = 256;

/** `encodeVarUint(value).byteLength` for a non-negative safe integer. */
function varUintWidth(value: number): number {
	if (value < 0x80) return 1;
	if (value < 0x4000) return 2;
	if (value < 0x200000) return 3;
	if (value < 0x10000000) return 4;
	let count = 5;
	for (let rest = Math.floor(value / 0x10000000); rest >= 0x80; rest = Math.floor(rest / 0x80)) count++;
	return count;
}

/** `fresh` marks this module's own three-field literal, whose shape holds by construction. */
function checkedCanonicalResourceFootprint(
	value: CanonicalResourceFootprint,
	limits: Partial<CanonicalLimits>,
	fresh = false
): CanonicalResourceFootprint {
	const configured = canonicalResourceLimits(limits);
	const trusted = RESOURCE_FOOTPRINTS.has(value);
	let byteLength: unknown, items: unknown, maxDepth: unknown;
	if (trusted || fresh) ({ byteLength, items, maxDepth } = value);
	else {
		if (
			value === null ||
			typeof value !== "object" ||
			!isPlainObject(value) ||
			Object.getOwnPropertySymbols(value).length !== 0
		)
			throw new CanonicalEncodingError("canonical resource footprint requires plain scalar fields");
		const descriptors = Object.getOwnPropertyDescriptors(value),
			keys = Object.keys(descriptors);
		if (
			keys.length !== 3 ||
			["byteLength", "items", "maxDepth"].some(
				(key) => !Object.hasOwn(descriptors, key) || !Object.hasOwn(descriptors[key], "value")
			)
		)
			throw new CanonicalEncodingError("canonical resource footprint requires exact data fields");
		// Capture each scalar once. Accessors cannot alter the tuple between its
		// validation and return, and no input object is retained in the result.
		byteLength = descriptors.byteLength.value;
		items = descriptors.items.value;
		maxDepth = descriptors.maxDepth.value;
	}
	if (
		typeof byteLength !== "number" ||
		!Number.isSafeInteger(byteLength) ||
		byteLength < 1 ||
		byteLength > configured.maxBytes ||
		typeof items !== "number" ||
		!Number.isSafeInteger(items) ||
		items < 1 ||
		items > configured.maxItems ||
		typeof maxDepth !== "number" ||
		!Number.isSafeInteger(maxDepth) ||
		maxDepth < 0 ||
		maxDepth > configured.maxDepth
	)
		throw new CanonicalEncodingError("canonical resource footprint exceeds original limits");
	// Every exported result is checked from a fresh literal, so a trusted input
	// returns only to internal composition and is never aliased to a caller.
	if (trusted) return value;
	const result = Object.freeze({ byteLength, items, maxDepth });
	RESOURCE_FOOTPRINTS.add(result);
	return result;
}

/** The frozen encoder's width for one primitive under already-checked limits. */
function primitiveResourceWidth(
	value: null | boolean | number | string,
	configured: Readonly<CanonicalLimits>
): number {
	if (value !== null && typeof value !== "boolean" && typeof value !== "number" && typeof value !== "string")
		throw new CanonicalEncodingError("resource primitive is outside the canonical domain");
	const cached = PRIMITIVE_WIDTHS.get(value);
	if (cached !== undefined && cached <= configured.maxBytes) return cached;
	const width = canonicalWidth(value, configured);
	if (typeof value !== "string" || value.length <= PRIMITIVE_WIDTH_MAX_STRING) {
		if (PRIMITIVE_WIDTHS.size >= PRIMITIVE_WIDTH_ENTRIES) PRIMITIVE_WIDTHS.clear();
		PRIMITIVE_WIDTHS.set(value, width);
	}
	return width;
}

function canonicalResourceLimits(limits: Partial<CanonicalLimits>): Readonly<CanonicalLimits> {
	if (RESOURCE_LIMITS.has(limits)) return limits as Readonly<CanonicalLimits>;
	if (!isPlainObject(limits) || Object.getOwnPropertySymbols(limits).length !== 0)
		throw new CanonicalEncodingError("canonical resource limits require plain data fields");
	const configured: CanonicalLimits = { ...DEFAULT_LIMITS };
	for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(limits))) {
		if (!descriptor.enumerable) continue;
		if (
			(key !== "maxBytes" && key !== "maxItems" && key !== "maxDepth") ||
			!Object.hasOwn(descriptor, "value") ||
			!Number.isSafeInteger(descriptor.value) ||
			descriptor.value < (key === "maxDepth" ? 0 : 1)
		)
			throw new CanonicalEncodingError("canonical resource limit is invalid");
		configured[key] = descriptor.value as number;
	}
	const result = Object.freeze(configured);
	RESOURCE_LIMITS.add(result);
	return result;
}

/** Actual primitive validation remains with the frozen encoder; only the
 * widths it already produced are interned. No collection traversal or
 * hypothetical payload happens here. */
export function canonicalPrimitiveResourceForSizing(
	value: null | boolean | number | string,
	limits: Partial<CanonicalLimits> = DEFAULT_RESOURCE_LIMITS
): CanonicalResourceFootprint {
	const configured = canonicalResourceLimits(limits);
	return checkedCanonicalResourceFootprint(
		{ byteLength: primitiveResourceWidth(value, configured), items: 1, maxDepth: 0 },
		configured,
		true
	);
}

/** BYTES contents are opaque to the original decoder, even when their payload
 * will separately be decoded or charged by another original owner. */
export function canonicalBytesResourceForSizing(
	payloadByteLength: number,
	limits: Partial<CanonicalLimits> = DEFAULT_RESOURCE_LIMITS
): CanonicalResourceFootprint {
	const configured = canonicalResourceLimits(limits);
	if (!Number.isSafeInteger(payloadByteLength) || payloadByteLength < 0)
		throw new CanonicalEncodingError("canonical resource byte length is invalid");
	return checkedCanonicalResourceFootprint(
		{ byteLength: 1 + varUintWidth(payloadByteLength) + payloadByteLength, items: 1, maxDepth: 0 },
		configured,
		true
	);
}

/** Repeated complete ARRAY children. Every occurrence and collection edge is
 * charged; this never asserts equal-byte identity or removes actual children. */
export function canonicalArrayResourceForSizing(
	count: number,
	child: CanonicalResourceFootprint,
	limits: Partial<CanonicalLimits> = DEFAULT_RESOURCE_LIMITS
): CanonicalResourceFootprint {
	const configured = canonicalResourceLimits(limits);
	if (!Number.isSafeInteger(count) || count < 0 || count > Math.floor((configured.maxItems - 1) / 2))
		throw new CanonicalEncodingError("canonical resource array count is invalid");
	const checked = checkedCanonicalResourceFootprint(child, configured);
	return checkedCanonicalResourceFootprint(
		{
			byteLength: 1 + varUintWidth(count) + count * checked.byteLength,
			items: 1 + count + count * checked.items,
			maxDepth: count === 0 ? 0 : 1 + checked.maxDepth,
		},
		configured,
		true
	);
}

/** Heterogeneous original-schema ARRAY slots. This adds complete distinct
 * costs; it does not deduplicate identities or manufacture array values. */
export function canonicalArrayResourcesForSizing(
	children: readonly CanonicalResourceFootprint[],
	limits: Partial<CanonicalLimits> = DEFAULT_RESOURCE_LIMITS
): CanonicalResourceFootprint {
	if (!Array.isArray(children)) throw new CanonicalEncodingError("resource children must be a dense array");
	const configured = canonicalResourceLimits(limits);
	if (children.length > Math.floor((configured.maxItems - 1) / 2))
		throw new CanonicalEncodingError("canonical resource array count exceeds original item limit");
	let byteLength = 1 + varUintWidth(children.length),
		items = 1 + children.length,
		maxDepth = 0;
	for (let index = 0; index < children.length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(children, String(index));
		if (descriptor === undefined || !Object.hasOwn(descriptor, "value"))
			throw new CanonicalEncodingError("resource children must be a dense data array");
		const child = checkedCanonicalResourceFootprint(descriptor.value as CanonicalResourceFootprint, configured);
		byteLength += child.byteLength;
		items += child.items;
		maxDepth = Math.max(maxDepth, 1 + child.maxDepth);
	}
	return checkedCanonicalResourceFootprint({ byteLength, items, maxDepth }, configured, true);
}

/** Finite original schema fields only: complete scalar child footprints or
 * actual primitives. This is shallow resource algebra, not another recursive
 * encoder. Field names/accessors use the SAME frozen encoder's validation. */
export function canonicalRecordResourceForSizing(
	fields: Readonly<Record<string, CanonicalResourceFootprint | null | boolean | number | string>>,
	limits: Partial<CanonicalLimits> = DEFAULT_RESOURCE_LIMITS
): CanonicalResourceFootprint {
	if (!isPlainObject(fields) || Object.getOwnPropertySymbols(fields).length !== 0)
		throw new CanonicalEncodingError("resource schema requires canonical record fields");
	const configured = canonicalResourceLimits(limits);
	const entries = Object.entries(Object.getOwnPropertyDescriptors(fields)).filter(
		([, descriptor]) => descriptor.enumerable
	);
	if (entries.length > Math.floor((configured.maxItems - 1) / 4))
		throw new CanonicalEncodingError("canonical resource field count exceeds original item limit");
	let byteLength = 1 + varUintWidth(entries.length),
		items = 1 + entries.length * 2,
		maxDepth = 0;
	for (const [key, descriptor] of entries) {
		if (!Object.hasOwn(descriptor, "value"))
			throw new CanonicalEncodingError(`accessor property ${key} is outside the canonical domain`);
		// A primitive key or value is exactly its encoded width, one item, depth 0.
		byteLength += primitiveResourceWidth(key, configured);
		items += 1;
		const value: unknown = descriptor.value;
		if (value !== null && typeof value === "object") {
			const child = checkedCanonicalResourceFootprint(value as CanonicalResourceFootprint, configured);
			byteLength += child.byteLength;
			items += child.items;
			maxDepth = Math.max(maxDepth, 1 + child.maxDepth);
		} else {
			byteLength += primitiveResourceWidth(value as null | boolean | number | string, configured);
			items += 1;
			maxDepth = Math.max(maxDepth, 1);
		}
	}
	return checkedCanonicalResourceFootprint({ byteLength, items, maxDepth }, configured, true);
}

/** Reads an owned copy of the input by offset: no per-node views or result
 * records. Validation and error precedence match the frozen reader exactly. */
class Reader {
	public items = 0;
	/** Cleared by the only decodable forms the encoder does not reproduce. */
	public exact = true;
	public offset = 0;
	private _view: DataView | undefined;

	public constructor(
		public readonly bytes: Uint8Array,
		public readonly limits: Readonly<CanonicalLimits>,
		/** Opt-in resource reader only; ordinary decoding retains no stats. */
		public readonly resourceStats?: { maxDepth: number }
	) {}

	public get view(): DataView {
		return this._view ?? (this._view = new DataView(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength));
	}

	/** Advances past `length` bytes and returns their start offset. */
	public skip(length: number): number {
		if (!Number.isSafeInteger(length) || length < 0 || this.offset + length > this.bytes.byteLength) {
			throw new CanonicalDecodingError("truncated canonical value");
		}
		const start = this.offset;
		this.offset += length;
		return start;
	}

	public byte(): number {
		if (this.offset >= this.bytes.byteLength) throw new CanonicalDecodingError("truncated canonical value");
		return this.bytes[this.offset++];
	}

	public countItems(count = 1): void {
		this.items += count;
		if (this.items > this.limits.maxItems) {
			throw new CanonicalDecodingError("canonical value exceeds item limit", "items");
		}
	}

	/** 1-byte fast path (< 0x80), up to four bytes (< 2^28) as numbers; longer
	 * encodings replay from their start through the frozen BigInt algorithm. */
	public varUint(): number | bigint {
		const bytes = this.bytes;
		const start = this.offset;
		if (start >= bytes.byteLength) throw new CanonicalDecodingError("truncated canonical value");
		const b0 = bytes[start];
		if (b0 < 0x80) {
			this.offset = start + 1;
			return b0;
		}
		this.offset = start + 1;
		let result = b0 & 0x7f;
		for (let count = 2, shift = 7; count <= 4; count++, shift += 7) {
			if (this.offset >= bytes.byteLength) throw new CanonicalDecodingError("truncated canonical value");
			const byte = bytes[this.offset++];
			result |= (byte & 0x7f) << shift;
			if ((byte & 0x80) === 0) {
				if ((byte & 0x7f) === 0) throw new CanonicalDecodingError("non-minimal varuint");
				return result;
			}
		}
		this.offset = start;
		return this.varUintBig();
	}

	private varUintBig(): bigint {
		let result = BigInt(0);
		let shift = BigInt(0);
		let count = 0;
		while (true) {
			const byte = this.byte();
			count++;
			if (count > 9) throw new CanonicalDecodingError("varuint exceeds safe range");
			result |= BigInt(byte & 0x7f) << shift;
			if ((byte & 0x80) === 0) {
				if (count > 1 && (byte & 0x7f) === 0) {
					throw new CanonicalDecodingError("non-minimal varuint");
				}
				if (result > MAX_SAFE_BIGINT * BigInt(2) + BigInt(1)) {
					throw new CanonicalDecodingError("varuint exceeds safe range");
				}
				return result;
			}
			shift += BigInt(7);
		}
	}
}

const fatalUtf8Decoder = new intrinsicTextDecoder("utf-8", { fatal: true });

/** Strict UTF-8, stripping exactly one initial BOM like the frozen decoder.
 * Fatal decoding accepts exactly the inputs whose re-encoding round-trips. */
function decodeUtf8Range(bytes: Uint8Array, start: number, end: number): string {
	const len = end - start;
	if (len === 0) return "";
	if (len <= 128) {
		let ascii = true;
		for (let index = start; index < end; index++) {
			if (bytes[index] >= 0x80) {
				ascii = false;
				break;
			}
		}
		if (ascii) return String.fromCharCode.apply(null, bytes.subarray(start, end) as unknown as number[]);
	}
	try {
		return fatalUtf8Decoder.decode(bytes.subarray(start, end));
	} catch (error) {
		// A decoder failure alone cannot establish malformed input. Validate the
		// bytes on this exceptional path and preserve the original failure for valid UTF-8.
		validateUtf8Range(bytes, start, end);
		throw error;
	}
}

/** Zero-allocation RFC 3629 strict UTF-8 validation matching fatalUtf8Decoder. */
function validateUtf8Range(bytes: Uint8Array, start: number, end: number): void {
	let i = start;
	while (i < end) {
		const b0 = bytes[i++];
		if (b0 < 0x80) continue;
		if (b0 >= 0xc2 && b0 <= 0xdf) {
			if (i >= end) throw new CanonicalDecodingError("invalid UTF-8 string");
			const b1 = bytes[i++];
			if ((b1 & 0xc0) !== 0x80) throw new CanonicalDecodingError("invalid UTF-8 string");
		} else if (b0 >= 0xe0 && b0 <= 0xef) {
			if (i + 1 >= end) throw new CanonicalDecodingError("invalid UTF-8 string");
			const b1 = bytes[i++];
			const b2 = bytes[i++];
			if ((b2 & 0xc0) !== 0x80) throw new CanonicalDecodingError("invalid UTF-8 string");
			if (b0 === 0xe0) {
				if (b1 < 0xa0 || b1 > 0xbf) throw new CanonicalDecodingError("invalid UTF-8 string");
			} else if (b0 === 0xed) {
				if (b1 < 0x80 || b1 > 0x9f) throw new CanonicalDecodingError("invalid UTF-8 string");
			} else if ((b1 & 0xc0) !== 0x80) {
				throw new CanonicalDecodingError("invalid UTF-8 string");
			}
		} else if (b0 >= 0xf0 && b0 <= 0xf4) {
			if (i + 2 >= end) throw new CanonicalDecodingError("invalid UTF-8 string");
			const b1 = bytes[i++];
			const b2 = bytes[i++];
			const b3 = bytes[i++];
			if ((b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) throw new CanonicalDecodingError("invalid UTF-8 string");
			if (b0 === 0xf0) {
				if (b1 < 0x90 || b1 > 0xbf) throw new CanonicalDecodingError("invalid UTF-8 string");
			} else if (b0 === 0xf4) {
				if (b1 < 0x80 || b1 > 0x8f) throw new CanonicalDecodingError("invalid UTF-8 string");
			} else if ((b1 & 0xc0) !== 0x80) {
				throw new CanonicalDecodingError("invalid UTF-8 string");
			}
		} else {
			throw new CanonicalDecodingError("invalid UTF-8 string");
		}
	}
}

/** Fast object-key decode using KEY_DECODE_TABLE; falls back to decodeInternal for non-string tags. */
function decodeObjectKey(reader: Reader, depth: number): unknown {
	const bytes = reader.bytes;
	if (reader.offset < bytes.byteLength && bytes[reader.offset] === TAG.STRING) {
		if (depth > reader.limits.maxDepth) {
			throw new CanonicalDecodingError("canonical value exceeds maximum nesting depth", "depth");
		}
		const resourceStats = reader.resourceStats;
		if (resourceStats !== undefined && depth > resourceStats.maxDepth) resourceStats.maxDepth = depth;
		reader.countItems();
		reader.offset++;
		const length = Number(reader.varUint());
		let start: number;
		try {
			start = reader.skip(length);
		} catch (error) {
			if (error instanceof CanonicalDecodingError) throw new CanonicalDecodingError("invalid UTF-8 string");
			throw error;
		}
		const end = reader.offset;
		const hasBom = length >= 3 && bytes[start] === 0xef && bytes[start + 1] === 0xbb && bytes[start + 2] === 0xbf;
		if (hasBom) {
			reader.exact = false;
			return decodeUtf8Range(bytes, start, end);
		}
		if (length === 0) return "";
		if (length <= 48) {
			let hash = 0x811c9dc5;
			for (let i = start; i < end; i++) hash = Math.imul(hash ^ bytes[i], 0x01000193);
			const slot = hash & KEY_DECODE_TABLE_MASK;
			const cached = KEY_DECODE_TABLE[slot];
			if (cached !== undefined && keyBytesEqual(cached.bytes, bytes, start, length)) return cached.key;
			const key = decodeUtf8Range(bytes, start, end);
			KEY_DECODE_TABLE[slot] = { bytes: bytes.slice(start, end), key };
			return key;
		}
		return decodeUtf8Range(bytes, start, end);
	}
	return decodeInternal(reader, depth);
}

function decodeCollection(reader: Reader, depth: number, tag: number): unknown {
	const length = Number(reader.varUint());
	const bytes = reader.bytes;
	if (tag === TAG.ARRAY) {
		reader.countItems(length);
		if (length <= bytes.byteLength - reader.offset) {
			const values = new Array<unknown>(length);
			for (let index = 0; index < length; index++) values[index] = decodeInternal(reader, depth + 1);
			return values;
		}
		const values: unknown[] = [];
		for (let index = 0; index < length; index++) values.push(decodeInternal(reader, depth + 1));
		return values;
	}
	if (tag === TAG.SET) {
		reader.countItems(length);
		const values = new Set<unknown>();
		let previousStart = -1,
			previousEnd = -1;
		for (let index = 0; index < length; index++) {
			const start = reader.offset;
			const value = decodeInternal(reader, depth + 1);
			if (previousStart >= 0 && compareRanges(bytes, previousStart, previousEnd, start, reader.offset) >= 0) {
				throw new CanonicalDecodingError("set values are not in canonical order or are duplicated");
			}
			previousStart = start;
			previousEnd = reader.offset;
			values.add(value);
		}
		return values;
	}

	reader.countItems(length * 2);
	if (tag === TAG.OBJECT) {
		const object = Object.create(null) as Record<string, unknown>;
		let previousStart = -1,
			previousEnd = -1;
		for (let index = 0; index < length; index++) {
			const start = reader.offset;
			const key = decodeObjectKey(reader, depth + 1);
			if (previousStart >= 0 && compareRanges(bytes, previousStart, previousEnd, start, reader.offset) >= 0) {
				throw new CanonicalDecodingError("map/object keys are not in canonical order or are duplicated");
			}
			previousStart = start;
			previousEnd = reader.offset;
			const item = decodeInternal(reader, depth + 1);
			if (typeof key !== "string") throw new CanonicalDecodingError("object key must be a string");
			object[key] = item;
		}
		return object;
	}
	const map = new Map<unknown, unknown>();
	let previousStart = -1,
		previousEnd = -1;
	for (let index = 0; index < length; index++) {
		const start = reader.offset;
		const key = decodeInternal(reader, depth + 1);
		if (previousStart >= 0 && compareRanges(bytes, previousStart, previousEnd, start, reader.offset) >= 0) {
			throw new CanonicalDecodingError("map/object keys are not in canonical order or are duplicated");
		}
		previousStart = start;
		previousEnd = reader.offset;
		const item = decodeInternal(reader, depth + 1);
		map.set(key, item);
	}
	return map;
}

function decodeTypedArray(reader: Reader, tag: number): Float32Array | Float64Array | Int32Array | Uint32Array {
	const length = Number(reader.varUint());
	reader.countItems(length);
	const width = tag === TAG.FLOAT64_ARRAY ? 8 : 4;
	const start = reader.skip(length * width);
	const view = reader.view;
	let value: Float32Array | Float64Array | Int32Array | Uint32Array;
	if (tag === TAG.FLOAT32_ARRAY) {
		value = new Float32Array(length);
		for (let index = 0; index < length; index++) value[index] = view.getFloat32(start + index * 4, false);
	} else if (tag === TAG.FLOAT64_ARRAY) {
		value = new Float64Array(length);
		for (let index = 0; index < length; index++) value[index] = view.getFloat64(start + index * 8, false);
	} else if (tag === TAG.INT32_ARRAY) {
		value = new Int32Array(length);
		for (let index = 0; index < length; index++) value[index] = view.getInt32(start + index * 4, false);
		return value;
	} else {
		value = new Uint32Array(length);
		for (let index = 0; index < length; index++) value[index] = view.getUint32(start + index * 4, false);
		return value;
	}
	for (let index = 0; index < length; index++) {
		const item = value[index];
		if (!Number.isFinite(item)) throw new CanonicalDecodingError("typed array contains a non-finite number");
		if (Object.is(item, -0)) {
			throw new CanonicalDecodingError("typed array contains non-canonical negative zero");
		}
	}
	return value;
}

function decodeInternal(reader: Reader, depth: number): unknown {
	if (depth > reader.limits.maxDepth) {
		throw new CanonicalDecodingError("canonical value exceeds maximum nesting depth", "depth");
	}
	const resourceStats = reader.resourceStats;
	if (resourceStats !== undefined && depth > resourceStats.maxDepth) resourceStats.maxDepth = depth;
	reader.countItems();
	const tag = reader.byte();

	switch (tag) {
		case TAG.NULL:
			return null;
		case TAG.FALSE:
			return false;
		case TAG.TRUE:
			return true;
		case TAG.INTEGER: {
			const encoded = reader.varUint();
			if (typeof encoded === "number") return (encoded & 1) === 0 ? encoded >>> 1 : -((encoded >>> 1) + 1);
			const magnitude = encoded >> BigInt(1);
			const integer = (encoded & BigInt(1)) === BigInt(0) ? magnitude : -(magnitude + BigInt(1));
			if (integer < -MAX_SAFE_BIGINT || integer > MAX_SAFE_BIGINT) {
				throw new CanonicalDecodingError("integer exceeds safe range");
			}
			return Number(integer);
		}
		case TAG.FLOAT64: {
			const start = reader.skip(8);
			const number = reader.view.getFloat64(start, false);
			if (!Number.isFinite(number)) {
				throw new CanonicalDecodingError("non-finite float is outside the canonical domain");
			}
			if (Object.is(number, -0)) throw new CanonicalDecodingError("negative zero is non-canonical");
			if (Number.isSafeInteger(number)) {
				throw new CanonicalDecodingError("integral float must use the integer tag");
			}
			// Integral floats beyond the safe range decode, but the encoder refuses them.
			if (Number.isInteger(number)) reader.exact = false;
			return number;
		}
		case TAG.STRING: {
			const length = Number(reader.varUint());
			let start: number;
			try {
				start = reader.skip(length);
			} catch (error) {
				if (error instanceof CanonicalDecodingError) throw new CanonicalDecodingError("invalid UTF-8 string");
				throw error;
			}
			// The native decoder strips one leading BOM, which re-encoding omits.
			const bytes = reader.bytes;
			if (reader.offset - start >= 3 && bytes[start] === 0xef && bytes[start + 1] === 0xbb && bytes[start + 2] === 0xbf)
				reader.exact = false;
			return decodeUtf8Range(bytes, start, reader.offset);
		}
		case TAG.BYTES: {
			const start = reader.skip(Number(reader.varUint()));
			return reader.bytes.slice(start, reader.offset);
		}
		case TAG.ARRAY:
		case TAG.OBJECT:
		case TAG.MAP:
		case TAG.SET:
			return decodeCollection(reader, depth, tag);
		case TAG.FLOAT32_ARRAY:
		case TAG.FLOAT64_ARRAY:
		case TAG.INT32_ARRAY:
		case TAG.UINT32_ARRAY:
			return decodeTypedArray(reader, tag);
		default:
			throw new CanonicalDecodingError(`unknown canonical tag 0x${tag.toString(16).padStart(2, "0")}`);
	}
}

const intrinsicUint8Array = Uint8Array;
const intrinsicUint8ArraySlice = Uint8Array.prototype.slice;
const intrinsicUint8ArraySubarray = Uint8Array.prototype.subarray;

function intrinsicDecoderBytes(input: Uint8Array, detach = false): Uint8Array {
	if (
		!detach &&
		plainMemoView(input) &&
		Object.getOwnPropertyDescriptor(input, "slice") === undefined &&
		Object.getOwnPropertyDescriptor(input, "subarray") === undefined &&
		Object.getOwnPropertyDescriptor(input, "constructor") === undefined &&
		intrinsicUint8Array.prototype.slice === intrinsicUint8ArraySlice &&
		intrinsicUint8Array.prototype.subarray === intrinsicUint8ArraySubarray &&
		intrinsicUint8Array.prototype.constructor === intrinsicUint8Array
	) {
		return input;
	}
	return new intrinsicUint8Array(input);
}

/**
 * Decodes and validates one frozen canonical value.
 * @param input - Canonical bytes.
 * @param limits - Optional resource-limit overrides.
 * @returns The decoded canonical value.
 */
export function decodeCanonical(input: Uint8Array, limits?: Partial<CanonicalLimits>): unknown {
	if (decodeScopes > 0) {
		const parsed = scopedDecode(input, limits);
		if (parsed !== undefined) return parsed.value;
	}
	if (callObserver !== undefined) callObserver("decode", input.byteLength, input);
	const bytes = intrinsicDecoderBytes(input, limits !== undefined);
	const configured = resolveLimits(limits);
	if (bytes.byteLength > configured.maxBytes) {
		throw new CanonicalDecodingError("canonical value exceeds byte limit", "bytes");
	}
	const reader = new Reader(bytes, configured);
	const value = decodeInternal(reader, 0);
	if (reader.offset !== bytes.byteLength) {
		throw new CanonicalDecodingError("trailing bytes after canonical value");
	}
	return value;
}

// Exact-byte decode scope. A successful decode is a pure function of the exact bytes: the limits only
// decide whether it fails. One owner's job may parse the same bytes many times: a member's received
// turnover pass reads the same retained generations, cuts, certificates and journal rows in every step
// (authentication, journal classification, retention step A, step B) and each step parses them again.
// While at least one scope is open, a decode of bytes the open scopes already parsed returns a private
// copy of that parse instead of parsing again, when the parse's own footprint (bytes, items, depth) is
// within the caller's limits; otherwise the caller's ordinary decode runs and fails as before. It is
// parsing only, never authority or native currency: every caller still reads its bytes, compares them
// and runs every check and charge it ran before. A hit requires full byte-for-byte equality with a
// PRIVATE copy taken at the parse; the parsed value never escapes (every caller receives its own copy).
// The entries are dropped when the last open scope closes, so a parse never survives the jobs that
// opened the scopes. Retention is bounded; a full scope parses normally. A failed parse is never
// retained: it fails again, the same way.
const DECODE_SCOPE_MAX_ENTRY_BYTES = 1024 * 1024;
const DECODE_SCOPE_MAX_BYTES = 8 * 1024 * 1024;
const DECODE_SCOPE_MAX_ENTRIES = 4096;
interface DecodeScopeEntry {
	readonly bytes: Uint8Array;
	readonly value: unknown;
	readonly exact: boolean;
	/** The parse's footprint: a caller whose limits admit it would have parsed the same value. */
	readonly items: number;
	readonly maxDepth: number;
}
const decodeScopeEntries = new Map<string, DecodeScopeEntry>();
let decodeScopeBytes = 0;
let decodeScopes = 0;

/**
 * A private copy of a value the decoder produced (its domain only: null-prototype objects, arrays,
 * maps, sets, bytes and typed arrays; strings and numbers are immutable and shared).
 * @param value - A decoder output.
 * @returns Its private copy.
 */
function copyDecoded(value: unknown): unknown {
	if (value === null || typeof value !== "object") return value;
	if (value instanceof Uint8Array) return value.slice();
	if (Array.isArray(value)) {
		const output = new Array<unknown>(value.length);
		for (let index = 0; index < value.length; index++) output[index] = copyDecoded(value[index]);
		return output;
	}
	if (value instanceof Map) {
		const output = new Map<unknown, unknown>();
		for (const [key, item] of value) output.set(copyDecoded(key), copyDecoded(item));
		return output;
	}
	if (value instanceof Set) {
		const output = new Set<unknown>();
		for (const item of value) output.add(copyDecoded(item));
		return output;
	}
	if (
		value instanceof Float32Array ||
		value instanceof Float64Array ||
		value instanceof Int32Array ||
		value instanceof Uint32Array
	)
		return value.slice();
	const output = Object.create(null) as Record<string, unknown>;
	for (const key of Object.keys(value)) output[key] = copyDecoded((value as Record<string, unknown>)[key]);
	return output;
}

/**
 * The scoped parse of `input` under `limits` (a hit, or a fresh parse it retains), or undefined when the
 * ordinary decode must decide (outside the scope's bounds, or a parse footprint the limits refuse).
 * A fresh parse uses the caller's limits and throws exactly as the ordinary decode.
 * @param input - Canonical bytes.
 * @param limits - The caller's resource-limit overrides.
 * @returns The decoded value and its exactness, or undefined.
 */
function scopedDecode(input: Uint8Array, limits?: Partial<CanonicalLimits>): CanonicalExactDecoding | undefined {
	if (!(input instanceof Uint8Array)) return undefined;
	const configured = resolveLimits(limits);
	// The ordinary decode's own intrinsic copy (hardened carriers' overridden views are not read).
	const bytes = new Uint8Array(input);
	if (bytes.byteLength > DECODE_SCOPE_MAX_ENTRY_BYTES || bytes.byteLength > configured.maxBytes) return undefined;
	const key = hashMemoKey("decode", [bytes], 1);
	if (key === undefined) return undefined;
	const known = decodeScopeEntries.get(key);
	if (known !== undefined && sameMemoBytes(known.bytes, bytes)) {
		if (known.items > configured.maxItems || known.maxDepth > configured.maxDepth) return undefined;
		return Object.freeze({ value: copyDecoded(known.value), exact: known.exact });
	}
	if (callObserver !== undefined) callObserver("decode", input.byteLength, input);
	const stats = { maxDepth: 0 };
	const reader = new Reader(bytes, configured, stats);
	const value = decodeInternal(reader, 0);
	if (reader.offset !== bytes.byteLength) {
		throw new CanonicalDecodingError("trailing bytes after canonical value");
	}
	const exact =
		reader.exact &&
		bytes.byteLength <= DEFAULT_LIMITS.maxBytes &&
		reader.items <= DEFAULT_LIMITS.maxItems &&
		stats.maxDepth <= DEFAULT_LIMITS.maxDepth;
	if (known !== undefined) {
		decodeScopeEntries.delete(key);
		decodeScopeBytes -= known.bytes.byteLength;
	}
	if (
		decodeScopeEntries.size < DECODE_SCOPE_MAX_ENTRIES &&
		decodeScopeBytes + bytes.byteLength <= DECODE_SCOPE_MAX_BYTES
	) {
		decodeScopeEntries.set(
			key,
			Object.freeze({ bytes, value: copyDecoded(value), exact, items: reader.items, maxDepth: stats.maxDepth })
		);
		decodeScopeBytes += bytes.byteLength;
	}
	return Object.freeze({ value, exact });
}

/**
 * Opens an exact-byte decode scope for one bounded job (see the comment above). Returns its close,
 * which is idempotent; the job closes it when it ends, failed or not.
 * @returns Closes this scope; the entries are dropped when no scope remains open.
 */
export function openCanonicalDecodeScope(): () => void {
	decodeScopes++;
	let open = true;
	return () => {
		if (!open) return;
		open = false;
		decodeScopes--;
		if (decodeScopes === 0) {
			decodeScopeEntries.clear();
			decodeScopeBytes = 0;
		}
	};
}

/** Result of {@link decodeCanonicalExactness}. */
export interface CanonicalExactDecoding {
	readonly value: unknown;
	/** True only when `encodeCanonical(value)` with default limits reproduces the input byte for byte. */
	readonly exact: boolean;
}

/**
 * Decodes exactly like {@link decodeCanonical} (same limits, errors and value)
 * and reports whether re-encoding the untouched value with default limits is
 * guaranteed to reproduce the input. `false` means unknown: callers keep their
 * original re-encode-and-compare canonicality check.
 * @param input - Canonical bytes.
 * @param limits - Optional resource-limit overrides.
 * @returns The decoded value and its exactness.
 */
/**
 * Deeply inspects a codec-owned decoded/frozen canonical value to confirm it contains ONLY
 * primitives, plain objects, and dense arrays (zero mutable Uint8Array/TypedArray/Map/Set leaves),
 * optionally freezing every container and computing exact fragment resource bounds.
 * Returns undefined if any mutable container/leaf or non-frozen container (when freeze=false) is present.
 */
function measureImmutableFragment(
	root: unknown,
	freeze: boolean
): Readonly<{ maxDepth: number; maxCollectionItems: number; maxStringBytes: number }> | undefined {
	if (root === null || typeof root !== "object") return undefined;
	let maxDepth = 0;
	let maxCollectionItems = 0;
	let maxStringBytes = 0;
	const seen = new Set<object>();
	const measureString = (s: string): number => {
		let bytes = s.length;
		for (let i = 0; i < s.length; i++) {
			const c = s.charCodeAt(i);
			if (c < 0x80) continue;
			if (c < 0x800) bytes += 1;
			else if (c >= 0xd800 && c <= 0xdbff) {
				i++;
				bytes += 2;
			} else bytes += 2;
		}
		return bytes;
	};
	const toFreeze: object[] | undefined = freeze ? [] : undefined;
	const visit = (value: unknown, depth: number): boolean => {
		if (depth > maxDepth) maxDepth = depth;
		if (value === null || typeof value === "boolean" || typeof value === "number") return true;
		if (typeof value === "string") {
			const b = measureString(value);
			if (b > maxStringBytes) maxStringBytes = b;
			return true;
		}
		if (typeof value !== "object") return false;
		if (ArrayBuffer.isView(value) || value instanceof Map || value instanceof Set) return false;
		if (seen.has(value)) return false;
		const proto: unknown = Object.getPrototypeOf(value);
		if (Array.isArray(value)) {
			if (proto !== Array.prototype) return false;
			if (!freeze && !Object.isFrozen(value)) return false;
			const len = value.length;
			if (len > maxCollectionItems) maxCollectionItems = len;
			seen.add(value);
			for (let i = 0; i < len; i++) {
				const desc = Reflect.getOwnPropertyDescriptor(value, i);
				if (desc === undefined || !Object.hasOwn(desc, "value") || !visit(desc.value, depth + 1)) {
					seen.delete(value);
					return false;
				}
			}
			seen.delete(value);
			toFreeze?.push(value);
			return true;
		}
		if (proto !== Object.prototype && proto !== null) return false;
		if (!freeze && !Object.isFrozen(value)) return false;
		const keys = Reflect.ownKeys(value);
		seen.add(value);
		for (let i = 0; i < keys.length; i++) {
			const key = keys[i];
			if (typeof key !== "string") {
				seen.delete(value);
				return false;
			}
			const desc = Reflect.getOwnPropertyDescriptor(value, key);
			if (desc === undefined || !desc.enumerable) continue;
			if (!Object.hasOwn(desc, "value")) {
				seen.delete(value);
				return false;
			}
			const keyBytes = measureString(key);
			if (keyBytes > maxStringBytes) maxStringBytes = keyBytes;
			if (depth + 1 > maxDepth) maxDepth = depth + 1;
			if (!visit(desc.value, depth + 1)) {
				seen.delete(value);
				return false;
			}
		}
		seen.delete(value);
		toFreeze?.push(value);
		return true;
	};
	if (!visit(root, 0)) return undefined;
	if (toFreeze !== undefined) {
		for (let i = 0; i < toFreeze.length; i++) Object.freeze(toFreeze[i]);
	}
	return { maxDepth, maxCollectionItems, maxStringBytes };
}

/**
 * WeakMap-branded immutable canonical fragment. Its `value` is deeply frozen and
 * WeakMap-branded so any subsequent `encodeCanonical`, `canonicalWidth`, or
 * `canonicalValuesEqual` splices `bytes` directly while enforcing all resource limits.
 */
export interface CanonicalEncodedFragment<T = unknown> {
	readonly value: T;
	readonly bytes: Uint8Array;
	readonly maxDepth: number;
	readonly maxCollectionItems: number;
	readonly maxStringBytes: number;
	readonly decoded?: unknown;
}

export interface EncodeCanonicalFragmentOptions {
	/** When true and the root value is a plain object without an own `"__proto__"` key,
	 * returns a frozen `Object.prototype` plain object (matching `{ ...decoded }`). */
	readonly plainPrototype?: boolean;
}

/**
 * Encodes `value` and returns a WeakMap-branded immutable {@link CanonicalEncodedFragment}.
 * Creates a guaranteed non-Proxy deeply frozen primitive-leaf plain object/array so mutation
 * after branding is impossible; if `value` contains mutable leaves (Uint8Array/Map/Set/TypedArray),
 * it returns the encoded bytes and value without enrolling it for unsafe splicing.
 */
export function encodeCanonicalFragment<T>(
	value: T,
	limits?: Partial<CanonicalLimits>,
	options?: EncodeCanonicalFragmentOptions
): CanonicalEncodedFragment<T> {
	const bytes = encodeCanonical(value, limits);
	let target: unknown = value;
	let stats: Readonly<{ maxDepth: number; maxCollectionItems: number; maxStringBytes: number }> | undefined;
	let detachedDecoded: { readonly value: unknown } | undefined;
	if (value !== null && typeof value === "object") {
		const existing = CANONICAL_FRAGMENTS.get(value);
		if (
			existing !== undefined &&
			(options?.plainPrototype !== true || Object.getPrototypeOf(value) === Object.prototype)
		) {
			return Object.freeze({
				value,
				bytes,
				maxDepth: existing.maxDepth,
				maxCollectionItems: existing.maxCollectionItems,
				maxStringBytes: existing.maxStringBytes,
			});
		}
		// Only brand when exact round-trip holds (never brand BOM-stripped or non-exact decodes!).
		// Optional enrollment must never reject valid encoder inputs when decoder cumulative item
		// limits are stricter than encoder per-collection item limits (e.g. `{ a: 1 }` with maxItems: 1).
		let decoded: CanonicalExactDecoding | undefined;
		try {
			decoded = decodeCanonicalExactness(bytes, {
				maxBytes: Math.max(DEFAULT_LIMITS.maxBytes, bytes.byteLength),
			});
		} catch {
			decoded = undefined;
		}
		if (decoded !== undefined && bytes.byteLength <= DEFAULT_LIMITS.maxBytes) {
			detachedDecoded = { value: decoded.value };
		}
		if (decoded !== undefined && decoded.exact && decoded.value !== null && typeof decoded.value === "object") {
			let candidate: object = decoded.value;
			if (
				options?.plainPrototype === true &&
				!Array.isArray(candidate) &&
				Object.getPrototypeOf(candidate) === null &&
				!Object.hasOwn(candidate, "__proto__")
			) {
				candidate = { ...(candidate as Record<string, unknown>) };
			}
			stats = measureImmutableFragment(candidate, true);
			if (stats !== undefined) {
				target = candidate;
				CANONICAL_FRAGMENTS.set(candidate, Object.freeze({ bytes: bytes.slice(), ...stats }));
				hasCanonicalFragments = true;
			}
		}
	}
	return Object.freeze({
		value: target as T,
		bytes,
		maxDepth: stats?.maxDepth ?? 0,
		maxCollectionItems: stats?.maxCollectionItems ?? 0,
		maxStringBytes: stats?.maxStringBytes ?? 0,
		...(detachedDecoded !== undefined ? { decoded: detachedDecoded.value } : {}),
	});
}

/** Returns a defensive copy of the branded canonical bytes if `value` is a branded fragment within `limits`. */
export function getCanonicalEncodedFragmentBytes(
	value: unknown,
	limits?: Partial<CanonicalLimits>
): Uint8Array | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const fragment = CANONICAL_FRAGMENTS.get(value);
	if (fragment === undefined) return undefined;
	const configured = resolveLimits(limits);
	if (
		fragment.maxDepth > configured.maxDepth ||
		fragment.maxCollectionItems > configured.maxItems ||
		fragment.maxStringBytes > configured.maxBytes ||
		fragment.bytes.byteLength > configured.maxBytes
	) {
		return undefined;
	}
	return fragment.bytes.slice();
}

export interface DecodeCanonicalExactnessOptions {
	/**
	 * When true and `exact` is true, deeply freezes the freshly decoded value (if it is a
	 * primitive-leaf plain object/array) and enrolls its exact bytes as a WeakMap-branded
	 * CanonicalEncodedFragment so re-encoding or embedding it splices in O(1).
	 */
	readonly freeze?: boolean;
}

export function decodeCanonicalExactness(
	input: Uint8Array,
	limits?: Partial<CanonicalLimits>,
	options?: DecodeCanonicalExactnessOptions
): CanonicalExactDecoding {
	const shouldFreeze = options?.freeze === true;
	if (decodeScopes > 0 && !shouldFreeze) {
		const parsed = scopedDecode(input, limits);
		if (parsed !== undefined) return parsed;
	}
	if (callObserver !== undefined) callObserver("decode", input.byteLength, input);
	const bytes = intrinsicDecoderBytes(input, limits !== undefined);
	const configured = resolveLimits(limits);
	if (bytes.byteLength > configured.maxBytes) {
		throw new CanonicalDecodingError("canonical value exceeds byte limit", "bytes");
	}
	const stats = { maxDepth: 0 };
	const reader = new Reader(bytes, configured, stats);
	const value = decodeInternal(reader, 0);
	if (reader.offset !== bytes.byteLength) {
		throw new CanonicalDecodingError("trailing bytes after canonical value");
	}
	// The encoder bounds each collection by maxItems; the decoder bounds the
	// total, so total consumption within the defaults implies encoder success.
	const exact =
		reader.exact &&
		bytes.byteLength <= DEFAULT_LIMITS.maxBytes &&
		reader.items <= DEFAULT_LIMITS.maxItems &&
		stats.maxDepth <= DEFAULT_LIMITS.maxDepth;
	if (shouldFreeze && exact && value !== null && typeof value === "object") {
		const fragStats = measureImmutableFragment(value, true);
		if (fragStats !== undefined) {
			CANONICAL_FRAGMENTS.set(value, Object.freeze({ bytes: bytes.slice(), ...fragStats }));
			hasCanonicalFragments = true;
		}
	}
	return Object.freeze({ value, exact });
}

/** Zero-allocation subtree validator/skipper matching decodeInternal's exact errors and limits. */
function skipValue(reader: Reader, depth: number): void {
	if (depth > reader.limits.maxDepth) {
		throw new CanonicalDecodingError("canonical value exceeds maximum nesting depth", "depth");
	}
	const resourceStats = reader.resourceStats;
	if (resourceStats !== undefined && depth > resourceStats.maxDepth) resourceStats.maxDepth = depth;
	reader.countItems();
	const tag = reader.byte();
	const bytes = reader.bytes;

	switch (tag) {
		case TAG.NULL:
		case TAG.FALSE:
		case TAG.TRUE:
			return;
		case TAG.INTEGER: {
			// Up to seven groups carry at most 49 bits, always a safe zigzag value.
			// Check minimality without allocating a BigInt for timestamps. Keep
			// the original range and error checks for longer or incomplete values.
			const start = reader.offset;
			const stop = Math.min(start + 7, bytes.byteLength);
			for (let i = start; i < stop; i++) {
				const byte = bytes[i];
				if (byte >= 128) continue;
				if (i > start && byte === 0) throw new CanonicalDecodingError("non-minimal varuint");
				reader.offset = i + 1;
				return;
			}
			const encoded = reader.varUint();
			if (typeof encoded !== "number") {
				const magnitude = encoded >> BigInt(1);
				const integer = (encoded & BigInt(1)) === BigInt(0) ? magnitude : -(magnitude + BigInt(1));
				if (integer < -MAX_SAFE_BIGINT || integer > MAX_SAFE_BIGINT) {
					throw new CanonicalDecodingError("integer exceeds safe range");
				}
			}
			return;
		}
		case TAG.FLOAT64: {
			const start = reader.skip(8);
			const number = reader.view.getFloat64(start, false);
			if (!Number.isFinite(number)) {
				throw new CanonicalDecodingError("non-finite float is outside the canonical domain");
			}
			if (Object.is(number, -0)) throw new CanonicalDecodingError("negative zero is non-canonical");
			if (Number.isSafeInteger(number)) {
				throw new CanonicalDecodingError("integral float must use the integer tag");
			}
			if (Number.isInteger(number)) reader.exact = false;
			return;
		}
		case TAG.STRING: {
			const length = Number(reader.varUint());
			let start: number;
			try {
				start = reader.skip(length);
			} catch (error) {
				if (error instanceof CanonicalDecodingError) throw new CanonicalDecodingError("invalid UTF-8 string");
				throw error;
			}
			if (length >= 3 && bytes[start] === 0xef && bytes[start + 1] === 0xbb && bytes[start + 2] === 0xbf) {
				reader.exact = false;
			}
			validateUtf8Range(bytes, start, reader.offset);
			return;
		}
		case TAG.BYTES: {
			reader.skip(Number(reader.varUint()));
			return;
		}
		case TAG.ARRAY: {
			const length = Number(reader.varUint());
			reader.countItems(length);
			for (let i = 0; i < length; i++) skipValue(reader, depth + 1);
			return;
		}
		case TAG.SET: {
			const length = Number(reader.varUint());
			reader.countItems(length);
			let previousStart = -1,
				previousEnd = -1;
			for (let i = 0; i < length; i++) {
				const start = reader.offset;
				skipValue(reader, depth + 1);
				if (previousStart >= 0 && compareRanges(bytes, previousStart, previousEnd, start, reader.offset) >= 0) {
					throw new CanonicalDecodingError("set values are not in canonical order or are duplicated");
				}
				previousStart = start;
				previousEnd = reader.offset;
			}
			return;
		}
		case TAG.OBJECT:
		case TAG.MAP: {
			const length = Number(reader.varUint());
			reader.countItems(length * 2);
			let previousStart = -1,
				previousEnd = -1;
			for (let i = 0; i < length; i++) {
				const start = reader.offset;
				const keyTag = start < bytes.byteLength ? bytes[start] : -1;
				skipValue(reader, depth + 1);
				if (previousStart >= 0 && compareRanges(bytes, previousStart, previousEnd, start, reader.offset) >= 0) {
					throw new CanonicalDecodingError("map/object keys are not in canonical order or are duplicated");
				}
				previousStart = start;
				previousEnd = reader.offset;
				skipValue(reader, depth + 1);
				if (tag === TAG.OBJECT && keyTag !== TAG.STRING) {
					throw new CanonicalDecodingError("object key must be a string");
				}
			}
			return;
		}
		case TAG.FLOAT32_ARRAY:
		case TAG.FLOAT64_ARRAY:
		case TAG.INT32_ARRAY:
		case TAG.UINT32_ARRAY: {
			const length = Number(reader.varUint());
			reader.countItems(length);
			const width = tag === TAG.FLOAT64_ARRAY ? 8 : 4;
			const start = reader.skip(length * width);
			if (tag === TAG.INT32_ARRAY || tag === TAG.UINT32_ARRAY) return;
			const view = reader.view;
			for (let i = 0; i < length; i++) {
				const item =
					tag === TAG.FLOAT32_ARRAY ? view.getFloat32(start + i * 4, false) : view.getFloat64(start + i * 8, false);
				if (!Number.isFinite(item)) throw new CanonicalDecodingError("typed array contains a non-finite number");
				if (Object.is(item, -0)) throw new CanonicalDecodingError("typed array contains non-canonical negative zero");
			}
			return;
		}
		default:
			throw new CanonicalDecodingError(`unknown canonical tag 0x${tag.toString(16).padStart(2, "0")}`);
	}
}

interface CompiledScanPlan {
	readonly names: readonly string[];
	readonly encodedKeys: readonly Uint8Array[];
	readonly wantedSet: ReadonlySet<string>;
}
const SCAN_PLAN_CACHE = new WeakMap<readonly string[], CompiledScanPlan>();

function compileScanPlan(wantedKeys: readonly string[]): CompiledScanPlan {
	const cached = SCAN_PLAN_CACHE.get(wantedKeys);
	if (cached !== undefined) return cached;
	const unique = new Set<string>();
	const pairs: { name: string; bytes: Uint8Array }[] = [];
	for (let i = 0; i < wantedKeys.length; i++) {
		const name = wantedKeys[i];
		if (unique.has(name)) continue;
		unique.add(name);
		let encoded = cachedEncodedKeyBytes(name);
		if (encoded === undefined) {
			try {
				encoded = encodeCanonical(name);
			} catch {
				continue;
			}
		}
		pairs.push({ name, bytes: encoded });
	}
	pairs.sort((a, b) => compareBytes(a.bytes, b.bytes));
	const plan: CompiledScanPlan = {
		names: pairs.map((p) => p.name),
		encodedKeys: pairs.map((p) => p.bytes),
		wantedSet: unique,
	};
	if (Object.isFrozen(wantedKeys)) SCAN_PLAN_CACHE.set(wantedKeys, plan);
	return plan;
}

const EMPTY_SCAN_PLAN = compileScanPlan([]);

function compareBufferRangeToBytes(buffer: Uint8Array, start: number, end: number, target: Uint8Array): number {
	const leftLength = end - start;
	const rightLength = target.byteLength;
	const length = leftLength < rightLength ? leftLength : rightLength;
	for (let i = 0; i < length; i++) {
		const a = buffer[start + i];
		const b = target[i];
		if (a !== b) return a < b ? -1 : 1;
	}
	return leftLength === rightLength ? 0 : leftLength < rightLength ? -1 : 1;
}

export interface CanonicalFieldScanOptions {
	readonly limits?: Partial<CanonicalLimits>;
	/**
	 * When true, exits as soon as sorted top-level object keys pass the highest wanted key
	 * (or all wanted keys are found), skipping validation of remaining fields.
	 * Use ONLY when a matched record is subsequently authenticated/decoded in full or already validated.
	 * Default: false (validates the entire value with identical errors to decodeCanonical).
	 */
	readonly earlyExit?: boolean;
}

/**
 * Zero-copy sorted-key top-level field scanner for canonical OBJECTs (`TAG.OBJECT`).
 * Exploits drp-canonical-profile-1's shortest-key-first sorted key order to decode ONLY
 * requested fields with zero allocations for skipped subtrees (and early exit when `earlyExit: true`).
 * Returns `undefined` when the root canonical value is not an OBJECT.
 */
export function scanCanonicalFields(
	input: Uint8Array,
	wantedKeys: readonly string[],
	options?: CanonicalFieldScanOptions
): Record<string, unknown> | undefined {
	const bytes = intrinsicDecoderBytes(input, options !== undefined);
	const configured = resolveLimits(options?.limits);
	const earlyExit = options?.earlyExit === true;
	if (bytes.byteLength > configured.maxBytes) {
		throw new CanonicalDecodingError("canonical value exceeds byte limit", "bytes");
	}
	const reader = new Reader(bytes, configured);
	if (0 > configured.maxDepth) {
		throw new CanonicalDecodingError("canonical value exceeds maximum nesting depth", "depth");
	}
	reader.countItems();
	const rootTag = reader.byte();
	if (rootTag !== TAG.OBJECT) {
		if (earlyExit) return undefined;
		reader.offset = 0;
		reader.items = 0;
		skipValue(reader, 0);
		if (reader.offset !== bytes.byteLength) {
			throw new CanonicalDecodingError("trailing bytes after canonical value");
		}
		return undefined;
	}
	const plan = compileScanPlan(wantedKeys);
	const wantedNames = plan.names;
	const wantedEncoded = plan.encodedKeys;
	const wantedCount = wantedNames.length;
	const length = Number(reader.varUint());
	reader.countItems(length * 2);
	const found = Object.create(null) as Record<string, unknown>;
	let previousStart = -1;
	let previousEnd = -1;
	let wantedIdx = 0;

	for (let index = 0; index < length; index++) {
		if (earlyExit && wantedIdx >= wantedCount) break;
		const keyStart = reader.offset;
		if (keyStart < bytes.byteLength && bytes[keyStart] === TAG.STRING) {
			if (1 > configured.maxDepth) {
				throw new CanonicalDecodingError("canonical value exceeds maximum nesting depth", "depth");
			}
			reader.countItems();
			reader.offset++;
			const keyLen = Number(reader.varUint());
			let strStart: number;
			try {
				strStart = reader.skip(keyLen);
			} catch (error) {
				if (error instanceof CanonicalDecodingError) throw new CanonicalDecodingError("invalid UTF-8 string");
				throw error;
			}
			const keyEnd = reader.offset;
			const hasBom =
				keyLen >= 3 && bytes[strStart] === 0xef && bytes[strStart + 1] === 0xbb && bytes[strStart + 2] === 0xbf;
			if (hasBom) {
				reader.exact = false;
				const decodedKey = decodeUtf8Range(bytes, strStart, keyEnd);
				if (previousStart >= 0 && compareRanges(bytes, previousStart, previousEnd, keyStart, keyEnd) >= 0) {
					throw new CanonicalDecodingError("map/object keys are not in canonical order or are duplicated");
				}
				previousStart = keyStart;
				previousEnd = keyEnd;
				if (plan.wantedSet.has(decodedKey)) {
					found[decodedKey] = decodeInternal(reader, 1);
				} else {
					skipValue(reader, 1);
				}
				continue;
			}
			let cmp = 1;
			while (wantedIdx < wantedCount) {
				cmp = compareBufferRangeToBytes(bytes, keyStart, keyEnd, wantedEncoded[wantedIdx]);
				if (cmp > 0) wantedIdx++;
				else break;
			}
			if (cmp === 0 && wantedIdx < wantedCount) {
				if (previousStart >= 0 && compareRanges(bytes, previousStart, previousEnd, keyStart, keyEnd) >= 0) {
					throw new CanonicalDecodingError("map/object keys are not in canonical order or are duplicated");
				}
				previousStart = keyStart;
				previousEnd = keyEnd;
				found[wantedNames[wantedIdx]] = decodeInternal(reader, 1);
				wantedIdx++;
			} else {
				validateUtf8Range(bytes, strStart, keyEnd);
				if (previousStart >= 0 && compareRanges(bytes, previousStart, previousEnd, keyStart, keyEnd) >= 0) {
					throw new CanonicalDecodingError("map/object keys are not in canonical order or are duplicated");
				}
				previousStart = keyStart;
				previousEnd = keyEnd;
				if (earlyExit && wantedIdx >= wantedCount) break;
				skipValue(reader, 1);
			}
		} else {
			skipValue(reader, 1);
			const keyEnd = reader.offset;
			if (previousStart >= 0 && compareRanges(bytes, previousStart, previousEnd, keyStart, keyEnd) >= 0) {
				throw new CanonicalDecodingError("map/object keys are not in canonical order or are duplicated");
			}
			previousStart = keyStart;
			previousEnd = keyEnd;
			skipValue(reader, 1);
			throw new CanonicalDecodingError("object key must be a string");
		}
	}
	if (!earlyExit && reader.offset !== bytes.byteLength) {
		throw new CanonicalDecodingError("trailing bytes after canonical value");
	}
	return found;
}

/**
 * Extracts raw exact canonical byte slices for selected top-level fields of an OBJECT,
 * while optionally decoding scalar metadata fields and enforcing exactness & resource limits.
 * Eliminates decode+re-encode when forwarding an inner canonical field (e.g. snapshot `application`).
 */
export function scanCanonicalFieldSlices(
	input: Uint8Array,
	decodeKeys: readonly string[],
	sliceKeys: readonly string[],
	limits?: Partial<CanonicalLimits>
):
	| Readonly<{
			fields: Record<string, unknown>;
			slices: Record<string, Readonly<{ bytes: Uint8Array; items: number; maxDepth: number; exact: boolean }>>;
			exact: boolean;
	  }>
	| undefined {
	const bytes = intrinsicDecoderBytes(input, limits !== undefined);
	const configured = resolveLimits(limits);
	if (bytes.byteLength > configured.maxBytes) {
		throw new CanonicalDecodingError("canonical value exceeds byte limit", "bytes");
	}
	const stats = { maxDepth: 0 };
	const reader = new Reader(bytes, configured, stats);
	if (0 > configured.maxDepth) {
		throw new CanonicalDecodingError("canonical value exceeds maximum nesting depth", "depth");
	}
	reader.countItems();
	const rootTag = reader.byte();
	if (rootTag !== TAG.OBJECT) {
		reader.offset = 0;
		reader.items = 0;
		skipValue(reader, 0);
		if (reader.offset !== bytes.byteLength) {
			throw new CanonicalDecodingError("trailing bytes after canonical value");
		}
		return undefined;
	}
	const decodeSet = new Set(decodeKeys);
	const sliceSet = new Set(sliceKeys);
	const allKeys = [...new Set([...decodeKeys, ...sliceKeys])];
	// Reuse the plan when callers only need full object validation and exactness.
	const plan = allKeys.length === 0 ? EMPTY_SCAN_PLAN : compileScanPlan(allKeys);
	const length = Number(reader.varUint());
	reader.countItems(length * 2);
	const fields = Object.create(null) as Record<string, unknown>;
	const slices = Object.create(null) as Record<
		string,
		Readonly<{ bytes: Uint8Array; items: number; maxDepth: number; exact: boolean }>
	>;
	let previousStart = -1;
	let previousEnd = -1;
	let wantedIdx = 0;

	for (let index = 0; index < length; index++) {
		const keyStart = reader.offset;
		if (keyStart < bytes.byteLength && bytes[keyStart] === TAG.STRING) {
			if (1 > configured.maxDepth) {
				throw new CanonicalDecodingError("canonical value exceeds maximum nesting depth", "depth");
			}
			if (1 > stats.maxDepth) stats.maxDepth = 1;
			reader.countItems();
			reader.offset++;
			const keyLen = Number(reader.varUint());
			let strStart: number;
			try {
				strStart = reader.skip(keyLen);
			} catch (error) {
				if (error instanceof CanonicalDecodingError) throw new CanonicalDecodingError("invalid UTF-8 string");
				throw error;
			}
			const keyEnd = reader.offset;
			const hasBom =
				keyLen >= 3 && bytes[strStart] === 0xef && bytes[strStart + 1] === 0xbb && bytes[strStart + 2] === 0xbf;
			let matchedName: string | undefined;
			if (hasBom) {
				reader.exact = false;
				const decodedKey = decodeUtf8Range(bytes, strStart, keyEnd);
				if (plan.wantedSet.has(decodedKey)) matchedName = decodedKey;
			} else {
				let cmp = 1;
				while (wantedIdx < plan.names.length) {
					cmp = compareBufferRangeToBytes(bytes, keyStart, keyEnd, plan.encodedKeys[wantedIdx]);
					if (cmp > 0) wantedIdx++;
					else break;
				}
				if (cmp === 0 && wantedIdx < plan.names.length) {
					matchedName = plan.names[wantedIdx];
					wantedIdx++;
				} else {
					validateUtf8Range(bytes, strStart, keyEnd);
				}
			}
			if (previousStart >= 0 && compareRanges(bytes, previousStart, previousEnd, keyStart, keyEnd) >= 0) {
				throw new CanonicalDecodingError("map/object keys are not in canonical order or are duplicated");
			}
			previousStart = keyStart;
			previousEnd = keyEnd;
			if (matchedName !== undefined) {
				const wantSlice = sliceSet.has(matchedName);
				const wantDecode = decodeSet.has(matchedName);
				const valStart = reader.offset;
				const itemsBefore = reader.items;
				const subStats = { maxDepth: 0 };
				if (wantSlice) {
					const subReader = new Reader(
						bytes,
						{
							maxBytes: configured.maxBytes,
							maxDepth: configured.maxDepth - 1,
							maxItems: configured.maxItems - itemsBefore,
						},
						subStats
					);
					subReader.offset = valStart;
					if (wantDecode) fields[matchedName] = decodeInternal(subReader, 0);
					else skipValue(subReader, 0);
					const valEnd = subReader.offset;
					reader.offset = valEnd;
					reader.items = itemsBefore + subReader.items;
					if (subStats.maxDepth + 1 > stats.maxDepth) stats.maxDepth = subStats.maxDepth + 1;
					if (!subReader.exact) reader.exact = false;
					const subExact =
						subReader.exact &&
						valEnd - valStart <= DEFAULT_LIMITS.maxBytes &&
						subReader.items <= DEFAULT_LIMITS.maxItems &&
						subStats.maxDepth <= DEFAULT_LIMITS.maxDepth;
					slices[matchedName] = Object.freeze({
						bytes: bytes.slice(valStart, valEnd),
						items: subReader.items,
						maxDepth: subStats.maxDepth,
						exact: subExact,
					});
				} else {
					fields[matchedName] = decodeInternal(reader, 1);
				}
			} else {
				skipValue(reader, 1);
			}
		} else {
			skipValue(reader, 1);
			const keyEnd = reader.offset;
			if (previousStart >= 0 && compareRanges(bytes, previousStart, previousEnd, keyStart, keyEnd) >= 0) {
				throw new CanonicalDecodingError("map/object keys are not in canonical order or are duplicated");
			}
			previousStart = keyStart;
			previousEnd = keyEnd;
			skipValue(reader, 1);
			throw new CanonicalDecodingError("object key must be a string");
		}
	}
	if (reader.offset !== bytes.byteLength) {
		throw new CanonicalDecodingError("trailing bytes after canonical value");
	}
	const exact =
		reader.exact &&
		bytes.byteLength <= DEFAULT_LIMITS.maxBytes &&
		reader.items <= DEFAULT_LIMITS.maxItems &&
		stats.maxDepth <= DEFAULT_LIMITS.maxDepth;
	return Object.freeze({ fields, slices, exact });
}

/** A collection kind the walker enters. */
export type CanonicalWalkKind = "array" | "object" | "map" | "set";

/**
 * One walker event. `depth` is the node's nesting depth (the root is 0) and `key` its place in its
 * parent: the object key, the map key value, or the array/set index (undefined for the root).
 * - "enter"/"leave" bracket a collection shallower than the split depth;
 * - "value" carries one complete node: any node at the split depth, any non-collection above it, and
 *   every set element and map/object key (decoded whole, so their order is checked at once).
 */
export type CanonicalWalkEvent =
	| Readonly<{ type: "enter"; depth: number; key: unknown; kind: CanonicalWalkKind; length: number }>
	| Readonly<{ type: "value"; depth: number; key: unknown; value: unknown }>
	| Readonly<{ type: "leave"; depth: number; key: unknown; kind: CanonicalWalkKind }>;

/** Options of {@link createCanonicalWalker}. */
export interface CanonicalWalkerOptions {
	/** Collections shallower than this depth are entered; nodes at it are decoded whole. Default 1. */
	readonly splitDepth?: number;
	/** Resource-limit overrides, as for {@link decodeCanonical}. */
	readonly limits?: Partial<CanonicalLimits>;
}

/** Resumable walker over one canonical value: see {@link createCanonicalWalker}. */
export interface CanonicalWalker {
	/**
	 * Walks on: at least one event, then stops at the first event boundary at or after `byteBudget`
	 * more input bytes (a node at the split depth is never split). Events describe bytes validated so
	 * far only: the walk accepts the value only when a step returns true.
	 * @returns True once the whole value is walked and accepted as exact canonical bytes.
	 * @throws CanonicalDecodingError on any malformed or non-exact input; every later step rethrows it.
	 */
	step(byteBudget: number, visit: (event: CanonicalWalkEvent) => void): boolean;
	readonly done: boolean;
	/** Input bytes consumed so far. */
	readonly offset: number;
	readonly byteLength: number;
}

const WALK_KINDS: Readonly<Record<number, CanonicalWalkKind>> = Object.freeze({
	[TAG.ARRAY]: "array",
	[TAG.OBJECT]: "object",
	[TAG.MAP]: "map",
	[TAG.SET]: "set",
});

interface WalkFrame {
	readonly kind: CanonicalWalkKind;
	readonly depth: number;
	readonly key: unknown;
	readonly length: number;
	index: number;
	/** Byte range of the previous key (object/map) or element (set), for the strict order check. */
	previousStart: number;
	previousEnd: number;
}

/**
 * Creates a resumable walker over one canonical value: the input is consumed in bounded steps with
 * an explicit stack, never decoded whole. It accepts exactly the inputs {@link decodeCanonicalExactness}
 * decodes AND reports exact: the same limits and the same structural rules (minimal varuints, strict
 * byte order of keys and set elements, no duplicates, string object keys, strict UTF-8, the float and
 * typed-array domains, no trailing bytes), plus the exact-form rules (no leading BOM, no integral float
 * beyond the safe range, within the default limits). So `encodeCanonical` of the value the events
 * describe reproduces the input byte for byte, without a re-encode.
 * @param input - Candidate canonical bytes (copied).
 * @param options - Split depth and limits.
 * @returns The walker.
 */
export function createCanonicalWalker(input: Uint8Array, options: CanonicalWalkerOptions = {}): CanonicalWalker {
	const splitDepth = options.splitDepth ?? 1;
	if (!Number.isSafeInteger(splitDepth) || splitDepth < 0)
		throw new TypeError("canonical walker split depth is invalid");
	const bytes = new Uint8Array(input);
	const configured: CanonicalLimits = { ...DEFAULT_LIMITS, ...options.limits };
	if (bytes.byteLength > configured.maxBytes)
		throw new CanonicalDecodingError("canonical value exceeds byte limit", "bytes");
	const stats = { maxDepth: 0 };
	const reader = new Reader(bytes, configured, stats);
	const stack: WalkFrame[] = [];
	let started = false;
	let done = false;
	let failure: unknown;

	const exactForm = (): void => {
		if (!reader.exact) throw new CanonicalDecodingError("canonical value is not in exact canonical form");
	};
	/** One node at `depth`: entered when it is a collection above the split depth, else decoded whole. */
	const node = (depth: number, key: unknown, visit: (event: CanonicalWalkEvent) => void): void => {
		const kind = reader.offset < bytes.byteLength ? WALK_KINDS[bytes[reader.offset]] : undefined;
		if (kind === undefined || depth >= splitDepth) {
			const value = decodeInternal(reader, depth);
			exactForm();
			visit(Object.freeze({ type: "value" as const, depth, key, value }));
			return;
		}
		// The same order of checks as decodeInternal/decodeCollection.
		if (depth > configured.maxDepth)
			throw new CanonicalDecodingError("canonical value exceeds maximum nesting depth", "depth");
		if (depth > stats.maxDepth) stats.maxDepth = depth;
		reader.countItems();
		reader.byte();
		const length = Number(reader.varUint());
		reader.countItems(kind === "object" || kind === "map" ? length * 2 : length);
		stack.push({ kind, depth, key, length, index: 0, previousStart: -1, previousEnd: -1 });
		visit(Object.freeze({ type: "enter" as const, depth, key, kind, length }));
	};
	/** One unit of progress: the root, the next child of the innermost collection, or its end. */
	const advance = (visit: (event: CanonicalWalkEvent) => void): void => {
		if (!started) {
			started = true;
			node(0, undefined, visit);
			return;
		}
		const frame = stack[stack.length - 1];
		if (frame.index === frame.length) {
			stack.pop();
			visit(Object.freeze({ type: "leave" as const, depth: frame.depth, key: frame.key, kind: frame.kind }));
			return;
		}
		const index = frame.index++;
		if (frame.kind === "array") return node(frame.depth + 1, index, visit);
		if (frame.kind === "set") {
			const start = reader.offset;
			const value = decodeInternal(reader, frame.depth + 1);
			if (
				frame.previousStart >= 0 &&
				compareRanges(bytes, frame.previousStart, frame.previousEnd, start, reader.offset) >= 0
			)
				throw new CanonicalDecodingError("set values are not in canonical order or are duplicated");
			frame.previousStart = start;
			frame.previousEnd = reader.offset;
			exactForm();
			visit(Object.freeze({ type: "value" as const, depth: frame.depth + 1, key: index, value }));
			return;
		}
		const start = reader.offset;
		const key = decodeInternal(reader, frame.depth + 1);
		if (
			frame.previousStart >= 0 &&
			compareRanges(bytes, frame.previousStart, frame.previousEnd, start, reader.offset) >= 0
		)
			throw new CanonicalDecodingError("map/object keys are not in canonical order or are duplicated");
		frame.previousStart = start;
		frame.previousEnd = reader.offset;
		if (frame.kind === "object" && typeof key !== "string")
			throw new CanonicalDecodingError("object key must be a string");
		exactForm();
		node(frame.depth + 1, key, visit);
	};
	const finish = (): void => {
		if (reader.offset !== bytes.byteLength) throw new CanonicalDecodingError("trailing bytes after canonical value");
		// As decodeCanonicalExactness: within the defaults, the encoder accepts what the decoder bounded.
		if (
			!(
				reader.exact &&
				bytes.byteLength <= DEFAULT_LIMITS.maxBytes &&
				reader.items <= DEFAULT_LIMITS.maxItems &&
				stats.maxDepth <= DEFAULT_LIMITS.maxDepth
			)
		)
			throw new CanonicalDecodingError("canonical value is not in exact canonical form");
		done = true;
	};
	return Object.freeze({
		step(byteBudget: number, visit: (event: CanonicalWalkEvent) => void): boolean {
			if (failure !== undefined) throw failure;
			if (done) return true;
			if (!Number.isSafeInteger(byteBudget) || byteBudget < 1)
				throw new TypeError("canonical walker byte budget is invalid");
			if (typeof visit !== "function") throw new TypeError("canonical walker visitor is invalid");
			const from = reader.offset;
			try {
				do {
					advance(visit);
					if (stack.length === 0) {
						finish();
						return true;
					}
				} while (reader.offset - from < byteBudget);
				return false;
			} catch (error) {
				failure = error;
				throw error;
			}
		},
		get done() {
			return done;
		},
		get offset() {
			return reader.offset;
		},
		byteLength: bytes.byteLength,
	});
}

/** Actual current carrier only. The ORIGINAL decoder validates the supplied
 * schema-depth bound and counts every original node/edge. Exact depth is an
 * opt-in statistic of that SAME single traversal, not another tree walker,
 * repeated decode, cache, authority or hypothetical encoding. */
export function canonicalCarrierResourceForSizing(
	input: Uint8Array,
	maximumDepth: number,
	limits: Partial<CanonicalLimits> = {},
	depthMode: "upper-bound" | "exact" = "upper-bound"
): CanonicalResourceFootprint {
	const configured = canonicalResourceLimits(limits);
	if (!Number.isSafeInteger(maximumDepth) || maximumDepth < 0 || maximumDepth > configured.maxDepth)
		throw new CanonicalEncodingError("resource schema depth is invalid");
	if (depthMode !== "upper-bound" && depthMode !== "exact")
		throw new CanonicalEncodingError("resource depth mode is invalid");
	const bytes = new Uint8Array(input);
	if (bytes.byteLength > configured.maxBytes)
		throw new CanonicalDecodingError("canonical value exceeds byte limit", "bytes");
	const resourceStats = depthMode === "exact" ? { maxDepth: 0 } : undefined;
	const reader = new Reader(bytes, { ...configured, maxDepth: maximumDepth }, resourceStats);
	decodeInternal(reader, 0);
	if (reader.offset !== bytes.byteLength) throw new CanonicalDecodingError("trailing bytes after canonical value");
	return checkedCanonicalResourceFootprint(
		{ byteLength: bytes.byteLength, items: reader.items, maxDepth: resourceStats?.maxDepth ?? maximumDepth },
		configured,
		true
	);
}

/** Encodes only an ACTUAL current value using the original encoder, then uses
 * the original carrier-cost reader. Hypothetical slots use scalar algebra. */
export function canonicalValueResourceForSizing(
	value: unknown,
	maximumDepth: number,
	limits: Partial<CanonicalLimits> = {},
	depthMode: "upper-bound" | "exact" = "upper-bound"
): CanonicalResourceFootprint {
	return canonicalCarrierResourceForSizing(encodeCanonical(value, limits), maximumDepth, limits, depthMode);
}

/** `writeInteger`'s width (tag excluded) for a safe integer. */
function integerWidth(value: number): number {
	if (value >= 0) return varUintWidth(value * 2);
	if (value >= -0x10000000000000) return varUintWidth(-value * 2 - 1);
	let encoded = zigZagEncode(value),
		count = 0;
	do {
		encoded >>= BigInt(7);
		count++;
	} while (encoded !== BigInt(0));
	return count;
}

/** `writeString`'s exact scan, refusals and width, without writing. */
function stringWidth(value: string, limits: Readonly<CanonicalLimits>): number {
	const length = value.length;
	let byteLength = length;
	for (let index = 0; index < length; index++) {
		const code = value.charCodeAt(index);
		if (code < 0x80) continue;
		if (code < 0x800) byteLength += 1;
		else if (code >= 0xd800 && code <= 0xdbff) {
			const next = value.charCodeAt(index + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff))
				throw new CanonicalEncodingError("string contains an unpaired surrogate");
			index++;
			byteLength += 2;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			throw new CanonicalEncodingError("string contains an unpaired surrogate");
		} else byteLength += 2;
	}
	if (byteLength > limits.maxBytes) throw new CanonicalEncodingError("string exceeds byte limit");
	return 1 + varUintWidth(byteLength) + byteLength;
}

/** `writeValue` for a subtree whose width needs its bytes (Map/Set ordering and duplicates, typed
 * arrays, exotic views): the ORIGINAL writer into a private scratch buffer, measured. */
function writtenWidth(value: unknown, active: Set<object>, depth: number, limits: Readonly<CanonicalLimits>): number {
	const writer = WRITER_POOL.pop() ?? new ByteWriter(2048);
	writer.offset = 0;
	try {
		writeValue(writer, value, active, depth, limits);
		return writer.offset;
	} finally {
		if (writer.buffer.byteLength <= POOLED_WRITER_MAX_BYTES && WRITER_POOL.length < 8) WRITER_POOL.push(writer);
	}
}

/** `writeValue`'s traversal, checks, trap order and refusals, summing widths instead of writing
 * bytes. A plain object's entries need no sort or duplicate check for their width (its keys are
 * distinct strings); every container that orders or deduplicates by bytes (Map, Set), every typed
 * array but an ordinary Uint8Array view, and any exotic view is measured by the original writer. */
function widthValue(value: unknown, active: Set<object>, depth: number, limits: Readonly<CanonicalLimits>): number {
	if (depth > limits.maxDepth) throw new CanonicalEncodingError("canonical value exceeds maximum nesting depth");
	if (value === null || value === false || value === true) return 1;
	if (typeof value === "string") return stringWidth(value, limits);
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new CanonicalEncodingError("NaN and Infinity are outside the canonical domain");
		const normalized = value === 0 ? 0 : value;
		if (Number.isInteger(normalized)) {
			if (!Number.isSafeInteger(normalized))
				throw new CanonicalEncodingError("integer must be within JavaScript's safe range");
			return 1 + integerWidth(normalized);
		}
		return 9;
	}
	if (typeof value !== "object") throw new CanonicalEncodingError(`${typeof value} is outside the canonical domain`);
	const fragment = CANONICAL_FRAGMENTS.get(value);
	if (
		fragment !== undefined &&
		depth + fragment.maxDepth <= limits.maxDepth &&
		fragment.maxCollectionItems <= limits.maxItems &&
		fragment.maxStringBytes <= limits.maxBytes
	) {
		return fragment.bytes.byteLength;
	}
	if (active.has(value)) throw new CanonicalEncodingError("cyclic values are outside the canonical domain");
	if (value instanceof Uint8Array) {
		// The header reads the view's `byteLength` property and the body its intrinsic length: only an
		// ordinary view has them equal by construction; any other is measured by the original writer.
		if (!plainMemoView(value)) return writtenWidth(value, active, depth, limits);
		const length = Reflect.apply(typedArrayByteLength, value, []) as number;
		return 1 + varUintWidth(length) + length;
	}
	if (
		value instanceof Float32Array ||
		value instanceof Float64Array ||
		value instanceof Int32Array ||
		value instanceof Uint32Array
	)
		return writtenWidth(value, active, depth, limits);
	if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Date || value instanceof RegExp) {
		throw new CanonicalEncodingError("value requires an explicit protocol codec");
	}
	if (!Array.isArray(value) && (value instanceof Map || value instanceof Set))
		return writtenWidth(value, active, depth, limits);
	active.add(value);
	try {
		if (Array.isArray(value)) {
			if (value.length > limits.maxItems) throw new CanonicalEncodingError("array exceeds item limit");
			let width = 1 + varUintWidth(value.length);
			for (let index = 0; index < value.length; index++) {
				if (!Object.hasOwn(value, index)) {
					throw new CanonicalEncodingError("sparse arrays are outside the canonical domain");
				}
				width += widthValue(value[index], active, depth + 1, limits);
			}
			return width;
		}
		if (!isPlainObject(value)) {
			throw new CanonicalEncodingError("class instances require an explicit snapshot codec");
		}
		if (Object.getOwnPropertySymbols(value).length !== 0) {
			throw new CanonicalEncodingError("symbol keys are outside the canonical domain");
		}
		let count = 0,
			width = 0;
		for (const { key, descriptor } of ownProperties(value)) {
			if (!descriptor.enumerable) continue;
			if (!Object.hasOwn(descriptor, "value")) {
				throw new CanonicalEncodingError(`accessor property ${key} is outside the canonical domain`);
			}
			// writeKey: well-formedness, then the key's depth, then the string's own byte limit.
			assertWellFormedString(key);
			if (depth + 1 > limits.maxDepth)
				throw new CanonicalEncodingError("canonical value exceeds maximum nesting depth");
			width += stringWidth(key, limits);
			width += widthValue(descriptor.value, active, depth + 1, limits);
			count++;
		}
		return 1 + varUintWidth(count) + width;
	} finally {
		active.delete(value);
	}
}

/**
 * `encodeCanonical(value, limits).byteLength` without producing the bytes: the same traversal, the
 * same checks in the same order and the same refusal (class and message) for every input. For a
 * caller that needs only the length (a charge, a bound); a caller that needs the bytes encodes.
 * Not an encode: the measurement seam does not observe it.
 * @param value - Value in the canonical data domain.
 * @param limits - Optional resource-limit overrides.
 * @returns The canonical byte length.
 */
export function canonicalWidth(value: unknown, limits?: Partial<CanonicalLimits>): number {
	const configured = resolveLimits(limits);
	if (value !== null && typeof value === "object") {
		const fragment = CANONICAL_FRAGMENTS.get(value);
		if (
			fragment !== undefined &&
			fragment.maxDepth <= configured.maxDepth &&
			fragment.maxCollectionItems <= configured.maxItems &&
			fragment.maxStringBytes <= configured.maxBytes &&
			fragment.bytes.byteLength <= configured.maxBytes
		) {
			return fragment.bytes.byteLength;
		}
	}
	const active = ACTIVE_SET_POOL.pop() ?? new Set<object>();
	try {
		const width = widthValue(value, active, 0, configured);
		if (width > configured.maxBytes) throw new CanonicalEncodingError("canonical value exceeds byte limit");
		return width;
	} finally {
		if (active.size !== 0) active.clear();
		if (ACTIVE_SET_POOL.length < 8) ACTIVE_SET_POOL.push(active);
	}
}

/** Scratch for one uncached object key's exact bytes (writeKey: same bytes, same key cache). */
const SIZED_KEY_WRITER = new ByteWriter(64);

/**
 * `writeValue` for a value `widthValue` has just measured (so every check has passed): arrays and plain objects
 * are written header first, a plain object's entries in canonical key order, so nothing is staged; every other
 * node is `writeValue`'s own.
 */
function writeSized(
	writer: ByteWriter,
	value: unknown,
	active: Set<object>,
	depth: number,
	limits: Readonly<CanonicalLimits>
): void {
	if (typeof value !== "object" || value === null || value instanceof Uint8Array)
		return writeValue(writer, value, active, depth, limits);
	const fragment = CANONICAL_FRAGMENTS.get(value);
	if (
		fragment !== undefined &&
		depth + fragment.maxDepth <= limits.maxDepth &&
		fragment.maxCollectionItems <= limits.maxItems &&
		fragment.maxStringBytes <= limits.maxBytes
	) {
		writer.bytes(fragment.bytes);
		return;
	}
	if (Array.isArray(value)) {
		writer.byte(TAG.ARRAY);
		writer.varUint(value.length);
		for (let index = 0; index < value.length; index++) writeSized(writer, value[index], active, depth + 1, limits);
		return;
	}
	if (!isPlainObject(value)) return writeValue(writer, value, active, depth, limits);
	const entries: { key: Uint8Array; value: unknown }[] = [];
	let sorted = true;
	for (const { key, descriptor } of ownProperties(value)) {
		if (!descriptor.enumerable) continue;
		let bytes = KEY_CACHE.get(key);
		if (bytes === undefined) {
			SIZED_KEY_WRITER.offset = 0;
			writeKey(SIZED_KEY_WRITER, key, depth + 1, limits);
			bytes = SIZED_KEY_WRITER.buffer.slice(0, SIZED_KEY_WRITER.offset);
		}
		if (sorted && entries.length !== 0 && compareBytes(entries[entries.length - 1].key, bytes) >= 0) sorted = false;
		entries.push({ key: bytes, value: descriptor.value });
	}
	if (!sorted) entries.sort((left, right) => compareBytes(left.key, right.key));
	writer.byte(TAG.OBJECT);
	writer.varUint(entries.length);
	for (const entry of entries) {
		writer.bytes(entry.key);
		writeSized(writer, entry.value, active, depth + 1, limits);
	}
}

/**
 * encodeCanonical's exact bytes and refusals, written into one buffer of the measured width: no pooled writer
 * grows, nothing is staged, and the result is not copied again. For a value built from ordinary data (an exotic or
 * proxied value may have its traps read twice: once to measure, once to write); a value that changed between the
 * two reads is encoded again by encodeCanonical.
 * @param value - Value in the canonical data domain.
 * @param limits - Optional resource-limit overrides.
 * @returns Canonical bytes, identical to encodeCanonical(value, limits).
 */
export function encodeCanonicalSized(value: unknown, limits?: Partial<CanonicalLimits>): Uint8Array {
	const configured = resolveLimits(limits);
	if (value !== null && typeof value === "object") {
		const fragment = CANONICAL_FRAGMENTS.get(value);
		if (
			fragment !== undefined &&
			fragment.maxDepth <= configured.maxDepth &&
			fragment.maxCollectionItems <= configured.maxItems &&
			fragment.maxStringBytes <= configured.maxBytes &&
			fragment.bytes.byteLength <= configured.maxBytes
		) {
			const out = fragment.bytes.slice();
			if (callObserver !== undefined) callObserver("encode", out.byteLength, out);
			return out;
		}
	}
	const active = ACTIVE_SET_POOL.pop() ?? new Set<object>();
	try {
		const width = widthValue(value, active, 0, configured);
		if (width > configured.maxBytes) throw new CanonicalEncodingError("canonical value exceeds byte limit");
		const writer = new ByteWriter(width);
		active.clear();
		writeSized(writer, value, active, 0, configured);
		if (writer.offset !== width) return encodeCanonical(value, limits);
		const bytes = writer.buffer.byteLength === width ? writer.buffer : writer.buffer.slice(0, width);
		if (callObserver !== undefined) callObserver("encode", width, bytes);
		return bytes;
	} finally {
		if (active.size !== 0) active.clear();
		if (ACTIVE_SET_POOL.length < 8) ACTIVE_SET_POOL.push(active);
	}
}

/** Equality tokens: a node's code, then (except null/false/true) one payload. */
const EQ_NULL = 0,
	EQ_FALSE = 1,
	EQ_TRUE = 2,
	EQ_NUMBER = 3,
	EQ_STRING = 4,
	EQ_BYTES = 5,
	EQ_ARRAY = 6,
	EQ_OBJECT = 7;
/** The plain-data subset is only taken this deep; anything deeper keeps the encoder. */
const EQUAL_MAX_DEPTH = 64;

/**
 * The tokens of a value inside the plain-data subset the encoder accepts by construction (null,
 * booleans, finite safe numbers, well-formed strings, ordinary Uint8Array views, dense ordinary
 * arrays and plain objects of data properties, no symbol keys), within the limits; undefined for
 * anything else, which the caller hands to the encoder for its exact verdict or refusal. Object
 * entries are emitted in one fixed key order, so two values tokenize alike exactly when they encode
 * alike. Reads descriptors only: no getter runs here.
 * @param root - The value.
 * @param limits - The configured limits.
 * @returns The tokens, or undefined outside the subset.
 */
function equalityTokens(root: unknown, limits: Readonly<CanonicalLimits>): unknown[] | undefined {
	const tokens: unknown[] = [];
	let width = 0;
	const maxDepth = Math.min(limits.maxDepth, EQUAL_MAX_DEPTH);
	const visit = (value: unknown, depth: number): boolean => {
		if (depth > maxDepth) return false;
		if (value === null) {
			tokens.push(EQ_NULL);
			width += 1;
			return true;
		}
		if (value === false) {
			tokens.push(EQ_FALSE);
			width += 1;
			return true;
		}
		if (value === true) {
			tokens.push(EQ_TRUE);
			width += 1;
			return true;
		}
		if (typeof value === "number") {
			if (!Number.isFinite(value)) return false;
			const normalized = value === 0 ? 0 : value;
			if (Number.isInteger(normalized)) {
				if (!Number.isSafeInteger(normalized)) return false;
				width += 1 + integerWidth(normalized);
			} else width += 9;
			tokens.push(EQ_NUMBER, normalized);
			return true;
		}
		if (typeof value === "string") {
			let byteLength = value.length;
			for (let index = 0; index < value.length; index++) {
				const code = value.charCodeAt(index);
				if (code < 0x80) continue;
				if (code < 0x800) byteLength += 1;
				else if (code >= 0xd800 && code <= 0xdbff) {
					const next = value.charCodeAt(index + 1);
					if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
					index++;
					byteLength += 2;
				} else if (code >= 0xdc00 && code <= 0xdfff) return false;
				else byteLength += 2;
			}
			if (byteLength > limits.maxBytes) return false;
			width += 1 + varUintWidth(byteLength) + byteLength;
			tokens.push(EQ_STRING, value);
			return true;
		}
		if (typeof value !== "object") return false;
		if (value instanceof Uint8Array) {
			if (!plainMemoView(value)) return false;
			const length = Reflect.apply(typedArrayByteLength, value, []) as number;
			width += 1 + varUintWidth(length) + length;
			tokens.push(EQ_BYTES, value);
			return true;
		}
		const prototype: unknown = Object.getPrototypeOf(value);
		if (prototype === Array.prototype && Array.isArray(value)) {
			const length = value.length;
			if (length > limits.maxItems) return false;
			width += 1 + varUintWidth(length);
			tokens.push(EQ_ARRAY, length);
			for (let index = 0; index < length; index++) {
				const descriptor = Reflect.getOwnPropertyDescriptor(value, index);
				if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) return false;
				if (!visit(descriptor.value, depth + 1)) return false;
			}
			return true;
		}
		if (prototype !== Object.prototype && prototype !== null) return false;
		const keys: string[] = [];
		const values = new Map<string, unknown>();
		for (const key of Reflect.ownKeys(value)) {
			if (typeof key !== "string") return false;
			const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
			if (descriptor === undefined || !descriptor.enumerable) continue;
			if (!Object.hasOwn(descriptor, "value")) return false;
			keys.push(key);
			values.set(key, descriptor.value);
		}
		if (keys.length > 1) keys.sort();
		width += 1 + varUintWidth(keys.length);
		tokens.push(EQ_OBJECT, keys.length);
		for (const key of keys) if (!visit(key, depth + 1) || !visit(values.get(key), depth + 1)) return false;
		return true;
	};
	if (!visit(root, 0) || width > limits.maxBytes) return undefined;
	return tokens;
}

/**
 * `compareBytes(encodeCanonical(left, limits), encodeCanonical(right, limits)) === 0`, with the same
 * result and the same refusal for every input. When both sides lie in the plain-data subset that the
 * encoder accepts by construction (see equalityTokens) and fit the limits, neither can be refused,
 * so they are compared as canonical values without encoding either; anything else encodes both
 * sides (left first) exactly as before, so a value outside the domain is refused exactly as before.
 * @param left - One value.
 * @param right - The other value.
 * @param limits - Optional resource-limit overrides, as for encodeCanonical.
 * @returns Whether the two values have identical canonical bytes.
 */
export function canonicalValuesEqual(left: unknown, right: unknown, limits?: Partial<CanonicalLimits>): boolean {
	const configured = resolveLimits(limits);
	if (left !== null && typeof left === "object" && right !== null && typeof right === "object") {
		const leftFrag = CANONICAL_FRAGMENTS.get(left);
		const rightFrag = CANONICAL_FRAGMENTS.get(right);
		if (
			leftFrag !== undefined &&
			rightFrag !== undefined &&
			leftFrag.maxDepth <= configured.maxDepth &&
			leftFrag.maxCollectionItems <= configured.maxItems &&
			leftFrag.maxStringBytes <= configured.maxBytes &&
			leftFrag.bytes.byteLength <= configured.maxBytes &&
			rightFrag.maxDepth <= configured.maxDepth &&
			rightFrag.maxCollectionItems <= configured.maxItems &&
			rightFrag.maxStringBytes <= configured.maxBytes &&
			rightFrag.bytes.byteLength <= configured.maxBytes
		) {
			return left === right || bytesEqual(leftFrag.bytes, rightFrag.bytes);
		}
	}
	const leftTokens = equalityTokens(left, configured);
	const rightTokens = leftTokens === undefined ? undefined : equalityTokens(right, configured);
	if (leftTokens === undefined || rightTokens === undefined)
		return compareBytes(encodeCanonical(left, limits), encodeCanonical(right, limits)) === 0;
	if (leftTokens.length !== rightTokens.length) return false;
	for (let index = 0; index < leftTokens.length; index++) {
		const a = leftTokens[index],
			b = rightTokens[index];
		if (a === b) continue;
		if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || !bytesEqual(a, b)) return false;
	}
	return true;
}

/**
 * Clones through canonical bytes, applying canonical normalization.
 * @param value - Canonical-domain value to clone.
 * @returns A canonical round-trip clone.
 */
export function deepCloneCanonical<T>(value: T): T {
	return decodeCanonical(encodeCanonical(value)) as T;
}

const HASH_MAGIC = Uint8Array.of(0x44, 0x52, 0x50, 0x00);
/** Exact framed domain prefixes (magic, length, UTF-8 domain), never parts. */
const DOMAIN_PREFIXES = new Map<string, Uint8Array>();

function u32be(value: number): Uint8Array {
	if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) {
		throw new RangeError("u32 out of range");
	}
	const bytes = new Uint8Array(4);
	new DataView(bytes.buffer).setUint32(0, value, false);
	return bytes;
}

function u64be(value: number): Uint8Array {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new RangeError("u64 value must be a non-negative safe integer");
	}
	const bytes = new Uint8Array(8);
	const view = new DataView(bytes.buffer);
	view.setUint32(0, Math.floor(value / 0x1_0000_0000), false);
	view.setUint32(4, value >>> 0, false);
	return bytes;
}

// Exact-input digest memo. A framed SHA-256 is a pure function of the domain and
// the exact part bytes, and storage currency checks re-hash the same immutable
// blobs, chunks and images many times per transition. A hit requires full
// byte-for-byte equality with PRIVATE copies taken at the miss: no identity,
// length or sample is trusted, and caller mutation after hashing only misses.
const HASH_MEMO_MIN_BYTES = 64;
const HASH_MEMO_MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const HASH_MEMO_MAX_BYTES = 32 * 1024 * 1024;
const HASH_MEMO_MAX_ENTRIES = 32_768;
interface HashMemoEntry {
	readonly parts: readonly Uint8Array[];
	readonly digest: Uint8Array;
	readonly bytes: number;
}
const hashMemo = new Map<string, HashMemoEntry>();
let hashMemoBytes = 0;

/** Locates a candidate only; equality is always decided by `sameMemoBytes`.
 * The fingerprint covers every byte (two 32-bit lanes, word-at-a-time when
 * aligned): same-layout records differing anywhere must not share a slot. */
function hashMemoKey(domain: string, parts: readonly Uint8Array[], minBytes = HASH_MEMO_MIN_BYTES): string | undefined {
	let total = 0;
	let key = domain;
	let a = 0x811c9dc5;
	let b = 0x9e3779b1;
	for (const part of parts) {
		const length = part.byteLength;
		total += length;
		key += `\u0000${length}`;
		let index = 0;
		if ((part.byteOffset & 3) === 0) {
			const words = length >>> 2;
			const view = new Int32Array(part.buffer, part.byteOffset, words);
			for (let word = 0; word < words; word++) {
				const value = view[word];
				a = Math.imul(a ^ value, 0x01000193);
				b = Math.imul(b ^ value, 0x85ebca6b) ^ (b >>> 13);
			}
			index = words << 2;
		}
		for (; index < length; index++) {
			a = Math.imul(a ^ part[index], 0x01000193);
			b = Math.imul(b ^ part[index], 0x85ebca6b) ^ (b >>> 13);
		}
	}
	return total < minBytes || total > HASH_MEMO_MAX_ENTRY_BYTES ? undefined : `${key}\u0000${a >>> 0}.${b >>> 0}`;
}

function sameMemoBytes(left: Uint8Array, right: Uint8Array): boolean {
	const length = left.byteLength;
	if (length !== right.byteLength) return false;
	let index = 0;
	if ((left.byteOffset & 3) === 0 && (right.byteOffset & 3) === 0) {
		const words = length >>> 2;
		const a = new Int32Array(left.buffer, left.byteOffset, words);
		const b = new Int32Array(right.buffer, right.byteOffset, words);
		for (let word = 0; word < words; word++) if (a[word] !== b[word]) return false;
		index = words << 2;
	}
	for (; index < length; index++) if (left[index] !== right[index]) return false;
	return true;
}

const U64_SCRATCH = new Uint8Array(8);
const U64_SCRATCH_VIEW = new DataView(U64_SCRATCH.buffer);

function writeU64beScratch(value: number): Uint8Array {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new RangeError("u64 value must be a non-negative safe integer");
	}
	U64_SCRATCH_VIEW.setUint32(0, Math.floor(value / 0x1_0000_0000), false);
	U64_SCRATCH_VIEW.setUint32(4, value >>> 0, false);
	return U64_SCRATCH;
}

/** Synchronous Node OpenSSL SHA-256 fast path for buffers >= 512 B (browser falls back to @noble/hashes/sha2). */
export interface NativeSha256Hash {
	update(data: Uint8Array): this;
	digest(): Uint8Array;
}
export interface NativeSha256Engine {
	createHash(algorithm: "sha256"): NativeSha256Hash;
}
type HostProcess = {
	release?: { name?: string };
	versions?: Record<string, string | undefined>;
	getBuiltinModule?(id: string): unknown;
};
export const NATIVE_SHA256_MIN_BYTES = 512;
let nativeSha256Engine: NativeSha256Engine | null | undefined;

export function getNativeSha256Engine(): NativeSha256Engine | null {
	if (nativeSha256Engine !== undefined) return nativeSha256Engine;
	nativeSha256Engine = null;
	try {
		const host = (globalThis as typeof globalThis & { process?: HostProcess }).process;
		const versions = host?.versions;
		if (
			host?.release?.name !== "node" ||
			typeof versions?.openssl !== "string" ||
			versions.bun !== undefined ||
			versions.deno !== undefined ||
			versions.electron !== undefined ||
			typeof host.getBuiltinModule !== "function"
		) {
			return nativeSha256Engine;
		}
		const engine = host.getBuiltinModule("node:crypto") as NativeSha256Engine | undefined;
		if (engine === undefined || typeof engine.createHash !== "function") return nativeSha256Engine;
		const probe = Uint8Array.of(0x61, 0x62, 0x63);
		const expected = sha256(probe);
		const actual = engine.createHash("sha256").update(probe).digest();
		if (actual.byteLength === 32 && bytesEqual(expected, new Uint8Array(actual.buffer, actual.byteOffset, 32))) {
			nativeSha256Engine = engine;
		}
	} catch {
		nativeSha256Engine = null;
	}
	return nativeSha256Engine;
}

function copyNativeDigest(raw: Uint8Array): Uint8Array {
	const out = new Uint8Array(32);
	out.set(raw);
	return out;
}

function hashDomainUncached(domain: string, parts: readonly Uint8Array[], totalPartBytes?: number): Uint8Array {
	let prefix = DOMAIN_PREFIXES.get(domain);
	if (prefix === undefined) {
		const domainBytes = textEncoder.encode(domain);
		prefix = concat([HASH_MAGIC, u32be(domainBytes.byteLength), domainBytes]);
		if (DOMAIN_PREFIXES.size >= 1024) DOMAIN_PREFIXES.clear();
		DOMAIN_PREFIXES.set(domain, prefix);
	}
	let total = totalPartBytes;
	if (total === undefined) {
		total = 0;
		for (let i = 0; i < parts.length; i++) total += parts[i].byteLength;
	}
	const native = total >= NATIVE_SHA256_MIN_BYTES ? getNativeSha256Engine() : null;
	if (native !== null) {
		const hasher = native.createHash("sha256");
		hasher.update(prefix);
		for (let i = 0; i < parts.length; i++) {
			const part = parts[i];
			hasher.update(writeU64beScratch(part.byteLength));
			hasher.update(part);
		}
		return copyNativeDigest(hasher.digest());
	}
	// Identical framed bytes, streamed: no whole-message concatenation copy, zero per-part u64 allocs.
	const hasher = sha256.create().update(prefix);
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		hasher.update(writeU64beScratch(part.byteLength)).update(part);
	}
	return hasher.digest();
}

/**
 * Hashes exact parts using the registry-pinned DRP framing and synchronous SHA-256.
 * @param domain - Registered hash domain.
 * @param parts - Ordered byte parts to frame.
 * @returns The SHA-256 digest.
 */
export function hashDomain(domain: string, ...parts: readonly Uint8Array[]): Uint8Array {
	if (typeof domain !== "string" || !parts.every(plainMemoView)) {
		// Exotic or instrumented carriers keep the frozen framing algorithm verbatim.
		const domainBytes = textEncoder.encode(domain);
		const framed: Uint8Array[] = [HASH_MAGIC, u32be(domainBytes.byteLength), domainBytes];
		for (const part of parts) framed.push(u64be(part.byteLength), part);
		return sha256(concat(framed));
	}
	const key = hashMemoKey(domain, parts);
	if (key === undefined) return hashDomainUncached(domain, parts);
	const known = hashMemo.get(key);
	if (known !== undefined && known.parts.every((part, index) => sameMemoBytes(part, parts[index]))) {
		hashMemo.delete(key);
		hashMemo.set(key, known);
		return known.digest.slice();
	}
	const digest = hashDomainUncached(domain, parts);
	if (known !== undefined) {
		hashMemo.delete(key);
		hashMemoBytes -= known.bytes;
	}
	const copies = parts.map((part) => part.slice());
	const bytes = copies.reduce((sum, part) => sum + part.byteLength, 0);
	hashMemo.set(key, Object.freeze({ parts: Object.freeze(copies), digest: digest.slice(), bytes }));
	hashMemoBytes += bytes;
	for (const [oldest, entry] of hashMemo) {
		if (hashMemoBytes <= HASH_MEMO_MAX_BYTES && hashMemo.size <= HASH_MEMO_MAX_ENTRIES) break;
		hashMemo.delete(oldest);
		hashMemoBytes -= entry.bytes;
	}
	return digest;
}
