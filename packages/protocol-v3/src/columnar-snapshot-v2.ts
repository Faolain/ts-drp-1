import { compareBytes, decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	type BinaryAclV4,
	binaryAclV4ToLatchedAclV3,
	decodeBinaryAclV4,
	encodeBinaryAclV4,
} from "./binary-acl-v4.js";
import {
	type CompactFrontierEntryInput,
	type DecodedCompactFrontiers,
	decodeCompactFrontiers,
	encodeCompactFrontiers,
} from "./compact-frontiers.js";
import type {
	CreatorAuthorIssuanceFrontier,
	CreatorAuthorSettlementFrontier,
} from "./creator-author-issuance-frontiers.js";
import type { LatchedAclSnapshot } from "./latched-acl.js";

/** Fixed 16-byte magic header identifying a Columnar Snapshot Payload v2 (`drp-snap-col-v2\0`). */
export const COLUMNAR_SNAPSHOT_V2_MAGIC_STRING = "drp-snap-col-v2\0" as const;
const INTERNAL_MAGIC = Uint8Array.from([
	0x64, 0x72, 0x70, 0x2d, 0x73, 0x6e, 0x61, 0x70, 0x2d, 0x63, 0x6f, 0x6c, 0x2d, 0x76, 0x32, 0x00,
]);
/** Defensive copy of the 16-byte magic header. */
export const COLUMNAR_SNAPSHOT_V2_MAGIC: Uint8Array = INTERNAL_MAGIC.slice();

export const COLUMNAR_SNAPSHOT_V2_SCHEMA_VERSION = 2 as const;
export const COLUMNAR_SNAPSHOT_V2_CODEC_VERSION = 0x02 as const;
export const COLUMNAR_SNAPSHOT_V2_COMPRESSION_DEFLATE_RAW = 0x01 as const;
export const COLUMNAR_SNAPSHOT_V2_DEFAULT_MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024;
export const COLUMNAR_SNAPSHOT_V2_MAX_DEPTH = 64 as const;
export const COLUMNAR_SNAPSHOT_V2_MAX_ITEMS = 1_000_000 as const;

const FLAG_HAS_COMPACT_FRONTIERS = 0x01;
const FLAG_HAS_BINARY_ACL_V4 = 0x02;
const FLAG_HAS_COLUMNAR_APP = 0x04;
const FLAG_RESERVED_MASK = 0xf8;

const PAYLOAD_DOMAIN = "ts-drp/snapshot-payload/v3";
const STATE_DOMAIN = "ts-drp/state/v3";
const ACL_V3_DOMAIN = "ts-drp/latched-acl/v3";

const TAG_NULL = 0x00;
const TAG_FALSE = 0x01;
const TAG_TRUE = 0x02;
const TAG_INT = 0x03;
const TAG_FLOAT64 = 0x04;
const TAG_STRING = 0x05;
const TAG_HEX32_REF = 0x06;
const TAG_BYTES = 0x07;
const TAG_ARRAY = 0x08;
const TAG_OBJECT = 0x09;
const TAG_COLUMNAR_OBJECT_ARRAY = 0x0a;
const TAG_CANONICAL_FALLBACK = 0x0b;

const HEX64_RE = /^[0-9a-f]{64}$/u;
const HEX_TABLE: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const BI_ZERO = BigInt(0);
const BI_ONE = BigInt(1);
const BI_TWO = BigInt(2);
const BI_SEVEN = BigInt(7);
const BI_0X7F = BigInt(0x7f);
const BI_0X80 = BigInt(0x80);
const BI_MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

const ArrayBufferPrototype = ArrayBuffer.prototype;
const ArrayBufferByteLengthGetter = Object.getOwnPropertyDescriptor(ArrayBufferPrototype, "byteLength")?.get as
	| ((this: ArrayBuffer) => number)
	| undefined;
const ArrayBufferResizableGetter = Object.getOwnPropertyDescriptor(ArrayBufferPrototype, "resizable")?.get as
	| ((this: ArrayBuffer) => boolean)
	| undefined;
const TypedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const TypedArrayBufferGetter = Object.getOwnPropertyDescriptor(TypedArrayPrototype, "buffer")?.get as (
	this: Uint8Array
) => ArrayBufferLike;
const TypedArrayByteLengthGetter = Object.getOwnPropertyDescriptor(TypedArrayPrototype, "byteLength")?.get as (
	this: Uint8Array
) => number;
const TypedArrayByteOffsetGetter = Object.getOwnPropertyDescriptor(TypedArrayPrototype, "byteOffset")?.get as (
	this: Uint8Array
) => number;

// ============================================================================
// Pure-TypeScript Deterministic RFC 1951 Deflate-Raw & Bounded Inflate-Raw
// (Zero ambient globals / 100% runtime-independent across Node, browsers, and
// workers; strict `maxDecompressedBytes` zip-bomb ceiling BEFORE allocation.)
// ============================================================================

const LENGTH_BASE = [
	3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const LENGTH_EXTRA = [
	0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST_BASE = [
	1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
	8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
	0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface HuffmanTable {
	readonly maxBits: number;
	readonly counts: Int32Array;
	readonly symbols: Int32Array;
}

function buildHuffmanTable(lengths: Int32Array, numSymbols: number): HuffmanTable {
	const maxBits = 15;
	const counts = new Int32Array(maxBits + 1);
	for (let i = 0; i < numSymbols; i++) {
		const len = lengths[i]!;
		if (len < 0 || len > maxBits) throw new RangeError("invalid RFC 1951 Huffman code length");
		if (len > 0) counts[len]!++;
	}
	let left = 1;
	for (let bits = 1; bits <= maxBits; bits++) {
		left <<= 1;
		left -= counts[bits]!;
		if (left < 0) throw new TypeError("oversubscribed RFC 1951 Huffman tree");
	}
	if (left > 0 && numSymbols > 1) {
		let totalCodes = 0;
		for (let b = 1; b <= maxBits; b++) totalCodes += counts[b]!;
		if (totalCodes > 1 || (totalCodes === 1 && left !== (1 << maxBits) - (1 << (maxBits - 1)))) {
			if (!(totalCodes === 1 && counts[1] === 1)) {
				throw new TypeError("incomplete RFC 1951 Huffman tree");
			}
		}
	}
	const offsets = new Int32Array(maxBits + 1);
	let sum = 0;
	for (let bits = 1; bits <= maxBits; bits++) {
		offsets[bits] = sum;
		sum += counts[bits]!;
	}
	const symbols = new Int32Array(sum);
	for (let sym = 0; sym < numSymbols; sym++) {
		const len = lengths[sym]!;
		if (len > 0) symbols[offsets[len]!++] = sym;
	}
	return { maxBits, counts, symbols };
}

const FIXED_LIT_TABLE: HuffmanTable = (() => {
	const lengths = new Int32Array(288);
	for (let i = 0; i <= 143; i++) lengths[i] = 8;
	for (let i = 144; i <= 255; i++) lengths[i] = 9;
	for (let i = 256; i <= 279; i++) lengths[i] = 7;
	for (let i = 280; i <= 287; i++) lengths[i] = 8;
	return buildHuffmanTable(lengths, 288);
})();

const FIXED_DIST_TABLE: HuffmanTable = (() => {
	const lengths = new Int32Array(32);
	lengths.fill(5);
	return buildHuffmanTable(lengths, 32);
})();

function reverseBits(code: number, len: number): number {
	let rev = 0;
	for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >>> i) & 1);
	return rev;
}

const FIXED_LIT_CODES = new Uint16Array(288);
const FIXED_LIT_BITS = new Uint8Array(288);
(() => {
	for (let i = 0; i <= 143; i++) {
		FIXED_LIT_CODES[i] = reverseBits(0x30 + i, 8);
		FIXED_LIT_BITS[i] = 8;
	}
	for (let i = 144; i <= 255; i++) {
		FIXED_LIT_CODES[i] = reverseBits(0x190 + (i - 144), 9);
		FIXED_LIT_BITS[i] = 9;
	}
	for (let i = 256; i <= 279; i++) {
		FIXED_LIT_CODES[i] = reverseBits(i - 256, 7);
		FIXED_LIT_BITS[i] = 7;
	}
	for (let i = 280; i <= 287; i++) {
		FIXED_LIT_CODES[i] = reverseBits(0xc0 + (i - 280), 8);
		FIXED_LIT_BITS[i] = 8;
	}
})();

const FIXED_DIST_CODES = new Uint8Array(30);
(() => {
	for (let i = 0; i < 30; i++) FIXED_DIST_CODES[i] = reverseBits(i, 5);
})();

function deflateRawStoredPure(input: Uint8Array): Uint8Array {
	const blockMax = 65535;
	const blockCount = Math.max(1, Math.ceil(input.byteLength / blockMax));
	const out = new Uint8Array(input.byteLength + blockCount * 5);
	let inPos = 0;
	let outPos = 0;
	for (let b = 0; b < blockCount; b++) {
		const len = Math.min(blockMax, input.byteLength - inPos);
		out[outPos++] = b === blockCount - 1 ? 1 : 0;
		out[outPos++] = len & 0xff;
		out[outPos++] = (len >>> 8) & 0xff;
		const nlen = (~len) & 0xffff;
		out[outPos++] = nlen & 0xff;
		out[outPos++] = (nlen >>> 8) & 0xff;
		out.set(input.subarray(inPos, inPos + len), outPos);
		inPos += len;
		outPos += len;
	}
	return out;
}

/**
 * Deterministic cross-runtime pure-TS RFC 1951 raw-deflate compressor.
 * Guarantees bit-identical `schemaVersion: 2` snapshot payload bytes & digests across Node and browsers.
 */
export function deflateSnapshotRawDeterministic(input: Uint8Array): Uint8Array {
	const len = input.byteLength;
	if (len === 0) return Uint8Array.of(0x03, 0x00);

	let out = new Uint8Array(Math.max(64, len + 16));
	let outPos = 0;
	let bitBuf = 0;
	let bitCount = 0;

	const ensureOut = (extra: number): void => {
		const need = outPos + extra;
		if (need <= out.byteLength) return;
		let next = out.byteLength;
		while (next < need) next *= 2;
		const grown = new Uint8Array(next);
		grown.set(out.subarray(0, outPos), 0);
		out = grown;
	};

	const writeBits = (val: number, bits: number): void => {
		bitBuf |= val << bitCount;
		bitCount += bits;
		if (bitCount >= 8) {
			ensureOut(4);
			while (bitCount >= 8) {
				out[outPos++] = bitBuf & 0xff;
				bitBuf >>>= 8;
				bitCount -= 8;
			}
		}
	};

	writeBits(1, 1); // BFINAL=1
	writeBits(1, 2); // BTYPE=01 (fixed Huffman)

	const hashMask = 0x1fff;
	const winMask = 0x7fff;
	const head = new Int32Array(hashMask + 1).fill(-1);
	const prev = new Int32Array(winMask + 1).fill(-1);
	const maxChain = 12;

	const hash3 = (p: number): number => (((input[p]! << 10) ^ (input[p + 1]! << 5) ^ input[p + 2]!) & hashMask);

	let pos = 0;
	while (pos < len) {
		let bestLen = 0;
		let bestDist = 0;
		if (pos + 2 < len) {
			const h = hash3(pos);
			let candidate = head[h]!;
			prev[pos & winMask] = candidate;
			head[h] = pos;
			const maxMatch = Math.min(258, len - pos);
			let chain = 0;
			while (candidate >= 0 && chain < maxChain) {
				const dist = pos - candidate;
				if (dist < 1 || dist > 32768) break;
				if (
					(bestLen === 0 || input[candidate + bestLen] === input[pos + bestLen]) &&
					input[candidate] === input[pos] &&
					input[candidate + 1] === input[pos + 1] &&
					input[candidate + 2] === input[pos + 2]
				) {
					let m = 3;
					while (m < maxMatch && input[candidate + m] === input[pos + m]) m++;
					if (m > bestLen) {
						bestLen = m;
						bestDist = dist;
						if (bestLen === maxMatch) break;
					}
				}
				const nextCand = prev[candidate & winMask]!;
				if (nextCand >= candidate) break;
				candidate = nextCand;
				chain++;
			}
		}
		if (bestLen >= 3) {
			let lIdx = 0;
			while (lIdx + 1 < LENGTH_BASE.length && LENGTH_BASE[lIdx + 1]! <= bestLen) lIdx++;
			const litSym = 257 + lIdx;
			writeBits(FIXED_LIT_CODES[litSym]!, FIXED_LIT_BITS[litSym]!);
			const lExtra = LENGTH_EXTRA[lIdx]!;
			if (lExtra > 0) writeBits(bestLen - LENGTH_BASE[lIdx]!, lExtra);

			let dIdx = 0;
			while (dIdx + 1 < DIST_BASE.length && DIST_BASE[dIdx + 1]! <= bestDist) dIdx++;
			writeBits(FIXED_DIST_CODES[dIdx]!, 5);
			const dExtra = DIST_EXTRA[dIdx]!;
			if (dExtra > 0) writeBits(bestDist - DIST_BASE[dIdx]!, dExtra);

			const end = pos + bestLen;
			for (let k = pos + 1; k < end && k + 2 < len; k++) {
				const hk = hash3(k);
				prev[k & winMask] = head[hk]!;
				head[hk] = k;
			}
			pos = end;
		} else {
			const lit = input[pos++]!;
			writeBits(FIXED_LIT_CODES[lit]!, FIXED_LIT_BITS[lit]!);
		}
	}
	writeBits(FIXED_LIT_CODES[256]!, FIXED_LIT_BITS[256]!);
	if (bitCount > 0) {
		ensureOut(1);
		out[outPos++] = bitBuf & 0xff;
	}
	const compressed = out.slice(0, outPos);
	const storedMaxSize = len + Math.max(1, Math.ceil(len / 65535)) * 5;
	return compressed.byteLength <= storedMaxSize ? compressed : deflateRawStoredPure(input);
}

/**
 * Pure-TS bounded RFC 1951 raw-deflate decompressor enforcing `maxDecompressedBytes` BEFORE
 * any over-limit allocation or write (zip-bomb defense & cross-runtime parity oracle).
 */
export function inflateSnapshotRawBoundedPure(input: Uint8Array, maxDecompressedBytes: number): Uint8Array {
	if (!Number.isSafeInteger(maxDecompressedBytes) || maxDecompressedBytes < 0) {
		throw new RangeError("maxDecompressedBytes must be a non-negative safe integer");
	}
	let bytePos = 0;
	let bitBuf = 0;
	let bitCount = 0;

	const readBits = (n: number): number => {
		while (bitCount < n) {
			if (bytePos >= input.byteLength) throw new TypeError("truncated deflate-raw bitstream");
			bitBuf |= input[bytePos++]! << bitCount;
			bitCount += 8;
		}
		const val = bitBuf & ((1 << n) - 1);
		bitBuf >>>= n;
		bitCount -= n;
		return val;
	};

	const decodeSymbol = (table: HuffmanTable): number => {
		let code = 0;
		let first = 0;
		let index = 0;
		for (let len = 1; len <= table.maxBits; len++) {
			code |= readBits(1);
			const count = table.counts[len]!;
			if (code - count < first) return table.symbols[index + (code - first)]!;
			index += count;
			first = (first + count) << 1;
			code <<= 1;
		}
		throw new TypeError("invalid RFC 1951 Huffman code");
	};

	let out = new Uint8Array(Math.min(maxDecompressedBytes, Math.max(256, input.byteLength * 2)));
	let outPos = 0;

	const ensureCapacity = (needed: number): void => {
		if (needed > maxDecompressedBytes) {
			throw new RangeError(
				`snapshot deflate-raw decompressed size exceeds maxDecompressedBytes (${maxDecompressedBytes})`
			);
		}
		if (needed <= out.byteLength) return;
		let nextCap = out.byteLength === 0 ? 256 : out.byteLength;
		while (nextCap < needed) nextCap = Math.min(maxDecompressedBytes, nextCap * 2);
		const grown = new Uint8Array(nextCap);
		grown.set(out.subarray(0, outPos), 0);
		out = grown;
	};

	let bfinal = 0;
	while (bfinal === 0) {
		bfinal = readBits(1);
		const btype = readBits(2);
		if (btype === 0) {
			bitBuf = 0;
			bitCount = 0;
			if (bytePos + 4 > input.byteLength) throw new TypeError("truncated stored deflate block header");
			const len = input[bytePos]! | (input[bytePos + 1]! << 8);
			const nlen = input[bytePos + 2]! | (input[bytePos + 3]! << 8);
			bytePos += 4;
			if ((len ^ nlen) !== 0xffff) throw new TypeError("corrupted stored deflate block length complement");
			if (bytePos + len > input.byteLength) throw new TypeError("truncated stored deflate block body");
			ensureCapacity(outPos + len);
			out.set(input.subarray(bytePos, bytePos + len), outPos);
			bytePos += len;
			outPos += len;
		} else if (btype === 1 || btype === 2) {
			let litTable = FIXED_LIT_TABLE;
			let distTable = FIXED_DIST_TABLE;
			if (btype === 2) {
				const hlit = readBits(5) + 257;
				const hdist = readBits(5) + 1;
				const hclen = readBits(4) + 4;
				if (hlit > 286 || hdist > 30) throw new TypeError("invalid dynamic Huffman header counts");
				const clLengths = new Int32Array(19);
				for (let i = 0; i < hclen; i++) clLengths[CL_ORDER[i]!] = readBits(3);
				const clTable = buildHuffmanTable(clLengths, 19);
				const totalCodes = hlit + hdist;
				const lengths = new Int32Array(totalCodes);
				let idx = 0;
				while (idx < totalCodes) {
					const sym = decodeSymbol(clTable);
					if (sym < 16) lengths[idx++] = sym;
					else if (sym === 16) {
						if (idx === 0) throw new TypeError("invalid Huffman repeat without prior length");
						const rep = readBits(2) + 3;
						if (idx + rep > totalCodes) throw new TypeError("Huffman code length repeat overflow");
						const prevLen = lengths[idx - 1]!;
						for (let r = 0; r < rep; r++) lengths[idx++] = prevLen;
					} else if (sym === 17) {
						const rep = readBits(3) + 3;
						if (idx + rep > totalCodes) throw new TypeError("Huffman zero-length repeat overflow");
						idx += rep;
					} else if (sym === 18) {
						const rep = readBits(7) + 11;
						if (idx + rep > totalCodes) throw new TypeError("Huffman long zero-length repeat overflow");
						idx += rep;
					} else {
						throw new TypeError("invalid Huffman code-length symbol");
					}
				}
				if (lengths[256] === 0) throw new TypeError("dynamic Huffman table missing end-of-block symbol");
				litTable = buildHuffmanTable(lengths.subarray(0, hlit), hlit);
				distTable = buildHuffmanTable(lengths.subarray(hlit, totalCodes), hdist);
			}
			for (;;) {
				const sym = decodeSymbol(litTable);
				if (sym < 256) {
					ensureCapacity(outPos + 1);
					out[outPos++] = sym;
				} else if (sym === 256) {
					break;
				} else {
					const lenIdx = sym - 257;
					if (lenIdx < 0 || lenIdx >= LENGTH_BASE.length) throw new TypeError("invalid RFC 1951 length symbol");
					const matchLen = LENGTH_BASE[lenIdx]! + (LENGTH_EXTRA[lenIdx]! > 0 ? readBits(LENGTH_EXTRA[lenIdx]!) : 0);
					const distSym = decodeSymbol(distTable);
					if (distSym < 0 || distSym >= DIST_BASE.length) throw new TypeError("invalid RFC 1951 distance symbol");
					const dist = DIST_BASE[distSym]! + (DIST_EXTRA[distSym]! > 0 ? readBits(DIST_EXTRA[distSym]!) : 0);
					if (dist > outPos) throw new TypeError("RFC 1951 back-reference exceeds output history");
					ensureCapacity(outPos + matchLen);
					let src = outPos - dist;
					for (let k = 0; k < matchLen; k++) out[outPos++] = out[src++]!;
				}
			}
		} else {
			throw new TypeError("reserved RFC 1951 deflate block type 3");
		}
	}
	if (bytePos !== input.byteLength) {
		throw new TypeError("trailing data after RFC 1951 deflate-raw stream");
	}
	return out.slice(0, outPos);
}

/**
 * Bounded RFC 1951 inflate-raw with strict `maxDecompressedBytes` zip-bomb ceiling.
 * Pure, runtime-independent implementation (zero ambient host/global accesses).
 */
export function inflateSnapshotRawBounded(input: Uint8Array, maxDecompressedBytes: number): Uint8Array {
	return inflateSnapshotRawBoundedPure(input, maxDecompressedBytes);
}

/**
 * Maximum worst-case encoded Columnar Snapshot Payload v2 byte length for a given
 * `maxDecompressedBytes` ceiling (accounting for DEFLATE stored-block framing + 32 B outer envelope).
 */
export function maxColumnarSnapshotV2CompressedBytes(maxDecompressedBytes: number): number {
	if (!Number.isSafeInteger(maxDecompressedBytes) || maxDecompressedBytes < 1) {
		throw new RangeError("maxDecompressedBytes must be a positive safe integer");
	}
	return maxDecompressedBytes + Math.max(1, Math.ceil(maxDecompressedBytes / 65_535)) * 5 + 32;
}

// ============================================================================
// Binary Writer / Strict Reader + Canonical Columnar Application Codec
// ============================================================================

function bytesToHex(bytes: Uint8Array, offset = 0, length = bytes.byteLength - offset): string {
	let out = "";
	for (let i = 0; i < length; i++) out += HEX_TABLE[bytes[offset + i]!]!;
	return out;
}

function hexToBytes32(value: string): Uint8Array | undefined {
	if (typeof value !== "string" || !HEX64_RE.test(value)) return undefined;
	const out = new Uint8Array(32);
	for (let i = 0; i < 32; i++) out[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
	return out;
}

function copySafeBytes(value: unknown, maxBytes: number): Uint8Array | undefined {
	try {
		if (!(value instanceof Uint8Array) || Object.getPrototypeOf(value) !== Uint8Array.prototype) return undefined;
		const byteLength = Reflect.apply(TypedArrayByteLengthGetter, value, []);
		const byteOffset = Reflect.apply(TypedArrayByteOffsetGetter, value, []);
		const buffer = Reflect.apply(TypedArrayBufferGetter, value, []);
		if (Object.getPrototypeOf(buffer) !== ArrayBufferPrototype) return undefined;
		if (ArrayBufferByteLengthGetter !== undefined) {
			const bufLen = Reflect.apply(ArrayBufferByteLengthGetter, buffer, []);
			if (byteOffset < 0 || byteLength < 0 || byteOffset + byteLength > bufLen) return undefined;
		}
		if (ArrayBufferResizableGetter !== undefined && Reflect.apply(ArrayBufferResizableGetter, buffer, [])) {
			return undefined;
		}
		if (byteLength > maxBytes) return undefined;
		const view = new Uint8Array(buffer, byteOffset, byteLength);
		const copy = new Uint8Array(byteLength);
		copy.set(view);
		return copy;
	} catch {
		return undefined;
	}
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function compareCanonicalKey(left: string, right: string): number {
	const leftBytes = TEXT_ENCODER.encode(left);
	const rightBytes = TEXT_ENCODER.encode(right);
	if (leftBytes.byteLength !== rightBytes.byteLength) return leftBytes.byteLength - rightBytes.byteLength;
	return compareBytes(leftBytes, rightBytes);
}

class BinaryWriter {
	#buf: Uint8Array;
	#pos = 0;

	constructor(initialCapacity = 2048) {
		this.#buf = new Uint8Array(initialCapacity);
	}

	#grow(extra: number): void {
		const need = this.#pos + extra;
		if (need <= this.#buf.byteLength) return;
		let next = this.#buf.byteLength;
		while (next < need) next *= 2;
		const grown = new Uint8Array(next);
		grown.set(this.#buf.subarray(0, this.#pos), 0);
		this.#buf = grown;
	}

	writeU8(v: number): void {
		this.#grow(1);
		this.#buf[this.#pos++] = v & 0xff;
	}

	writeBytes(bytes: Uint8Array): void {
		this.#grow(bytes.byteLength);
		this.#buf.set(bytes, this.#pos);
		this.#pos += bytes.byteLength;
	}

	writeFloat64(v: number): void {
		this.#grow(8);
		new DataView(this.#buf.buffer, this.#buf.byteOffset + this.#pos, 8).setFloat64(0, v, false);
		this.#pos += 8;
	}

	writeVarUint(value: number): void {
		if (!Number.isSafeInteger(value) || value < 0) {
			throw new RangeError("varUint requires a non-negative safe integer");
		}
		this.#grow(9);
		let v = value;
		while (v >= 0x80) {
			this.#buf[this.#pos++] = (v % 0x80) | 0x80;
			v = Math.floor(v / 0x80);
		}
		this.#buf[this.#pos++] = v;
	}

	writeZigZag(value: number): void {
		if (!Number.isSafeInteger(value)) throw new RangeError("zigzag requires a safe integer");
		if (value >= -0x3fff_ffff && value <= 0x3fff_ffff) {
			this.writeVarUint(value >= 0 ? value * 2 : -value * 2 - 1);
			return;
		}
		const bi = BigInt(value);
		let u = bi >= BI_ZERO ? bi * BI_TWO : -bi * BI_TWO - BI_ONE;
		this.#grow(10);
		while (u >= BI_0X80) {
			this.#buf[this.#pos++] = Number(u & BI_0X7F) | 0x80;
			u >>= BI_SEVEN;
		}
		this.#buf[this.#pos++] = Number(u);
	}

	writeString(text: string): void {
		const utf8 = TEXT_ENCODER.encode(text);
		this.writeVarUint(utf8.byteLength);
		this.writeBytes(utf8);
	}

	finish(): Uint8Array {
		return this.#buf.slice(0, this.#pos);
	}
}

class StrictBinaryReader {
	readonly #bytes: Uint8Array;
	#pos = 0;

	constructor(bytes: Uint8Array) {
		this.#bytes = bytes;
	}

	get pos(): number {
		return this.#pos;
	}

	get remaining(): number {
		return this.#bytes.byteLength - this.#pos;
	}

	readU8(): number {
		if (this.#pos >= this.#bytes.byteLength) throw new RangeError("unexpected EOF reading u8");
		return this.#bytes[this.#pos++]!;
	}

	readBytes(len: number): Uint8Array {
		if (!Number.isSafeInteger(len) || len < 0 || this.#pos + len > this.#bytes.byteLength) {
			throw new RangeError("unexpected EOF reading byte slice");
		}
		const out = this.#bytes.slice(this.#pos, this.#pos + len);
		this.#pos += len;
		return out;
	}

	readSubarray(len: number): Uint8Array {
		if (!Number.isSafeInteger(len) || len < 0 || this.#pos + len > this.#bytes.byteLength) {
			throw new RangeError("unexpected EOF reading byte subarray");
		}
		const out = this.#bytes.subarray(this.#pos, this.#pos + len);
		this.#pos += len;
		return out;
	}

	readFloat64(): number {
		if (this.#pos + 8 > this.#bytes.byteLength) throw new RangeError("unexpected EOF reading float64");
		const v = new DataView(this.#bytes.buffer, this.#bytes.byteOffset + this.#pos, 8).getFloat64(0, false);
		this.#pos += 8;
		if (!Number.isFinite(v)) throw new TypeError("non-finite float64 in columnar snapshot");
		return Object.is(v, -0) ? 0 : v;
	}

	readVarUint(): number {
		let result = 0;
		let multiplier = 1;
		for (let i = 0; i < 8; i++) {
			if (this.#pos >= this.#bytes.byteLength) throw new RangeError("unexpected EOF reading varUint");
			const b = this.#bytes[this.#pos++]!;
			if (i > 0 && b === 0) throw new TypeError("non-minimal varUint encoding");
			const next = result + (b & 0x7f) * multiplier;
			if (!Number.isSafeInteger(next)) throw new RangeError("varUint exceeds MAX_SAFE_INTEGER");
			result = next;
			if ((b & 0x80) === 0) return result;
			multiplier *= 128;
		}
		throw new RangeError("varUint exceeds maximum length");
	}

	readZigZag(): number {
		let u = BI_ZERO;
		let shift = BI_ZERO;
		for (let i = 0; i < 10; i++) {
			if (this.#pos >= this.#bytes.byteLength) throw new RangeError("unexpected EOF reading zigzag");
			const b = this.#bytes[this.#pos++]!;
			if (i > 0 && b === 0) throw new TypeError("non-minimal zigzag encoding");
			u |= BigInt(b & 0x7f) << shift;
			if ((b & 0x80) === 0) {
				const signed = (u & BI_ONE) === BI_ZERO ? u >> BI_ONE : -((u + BI_ONE) >> BI_ONE);
				if (signed < -BI_MAX_SAFE || signed > BI_MAX_SAFE) {
					throw new RangeError("zigzag integer outside safe integer range");
				}
				return Number(signed);
			}
			shift += BI_SEVEN;
		}
		throw new RangeError("zigzag exceeds maximum length");
	}

	readString(maxByteLength?: number): string {
		const len = this.readVarUint();
		if (maxByteLength !== undefined && len > maxByteLength) {
			throw new RangeError("string length exceeds maximum");
		}
		return TEXT_DECODER.decode(this.readSubarray(len));
	}
}

interface ColumnarInternTables {
	readonly keys: string[];
	readonly keyToIdx: Map<string, number>;
	readonly hex32List: Uint8Array[];
	readonly hex32ToIdx: Map<string, number>;
}

function internKey(tables: ColumnarInternTables, key: string): number {
	const existing = tables.keyToIdx.get(key);
	if (existing !== undefined) return existing;
	const idx = tables.keys.length;
	tables.keys.push(key);
	tables.keyToIdx.set(key, idx);
	return idx;
}

function internHex32(tables: ColumnarInternTables, hexStr: string): number {
	const existing = tables.hex32ToIdx.get(hexStr);
	if (existing !== undefined) return existing;
	const bytes = hexToBytes32(hexStr);
	if (bytes === undefined) throw new TypeError("invalid 64-char hex string");
	const idx = tables.hex32List.length;
	tables.hex32List.push(bytes);
	tables.hex32ToIdx.set(hexStr, idx);
	return idx;
}

function sortedOwnKeys(record: Record<string, unknown>): string[] {
	return Object.keys(record).sort(compareCanonicalKey);
}

function isHomogeneousPlainObjectArray(arr: readonly unknown[]): string[] | null {
	if (arr.length < 2) return null;
	const first = arr[0];
	if (!isPlainRecord(first)) return null;
	const keys = sortedOwnKeys(first);
	if (keys.length === 0) return null;
	for (let i = 1; i < arr.length; i++) {
		const item = arr[i];
		if (!isPlainRecord(item)) return null;
		const itemKeys = sortedOwnKeys(item);
		if (itemKeys.length !== keys.length) return null;
		for (let k = 0; k < keys.length; k++) {
			if (itemKeys[k] !== keys[k]) return null;
		}
	}
	return keys;
}

function collectTables(value: unknown, tables: ColumnarInternTables, depth: number): void {
	if (depth > COLUMNAR_SNAPSHOT_V2_MAX_DEPTH) throw new RangeError("application state exceeds maximum depth");
	if (typeof value === "string") {
		if (value.length === 64 && HEX64_RE.test(value)) internHex32(tables, value);
		return;
	}
	if (value === null || typeof value !== "object" || value instanceof Uint8Array) return;
	if (Array.isArray(value)) {
		const homKeys = isHomogeneousPlainObjectArray(value);
		if (homKeys !== null) {
			for (const k of homKeys) internKey(tables, k);
			for (const k of homKeys) {
				for (let r = 0; r < value.length; r++) {
					collectTables((value[r] as Record<string, unknown>)[k], tables, depth + 2);
				}
			}
			return;
		}
		for (let i = 0; i < value.length; i++) collectTables(value[i], tables, depth + 1);
		return;
	}
	if (!isPlainRecord(value)) {
		// Map, Set, and numeric typed arrays (Int32Array, Float64Array, etc.) are preserved
		// losslessly via TAG_CANONICAL_FALLBACK; canonical encoding validates them upfront.
		return;
	}
	const keys = sortedOwnKeys(value);
	for (const k of keys) {
		internKey(tables, k);
		collectTables(value[k], tables, depth + 1);
	}
}

function encodeColumnarValue(
	value: unknown,
	writer: BinaryWriter,
	tables: ColumnarInternTables,
	depth: number,
	maxBytes: number,
	budget: DecodeBudget
): void {
	if (depth > budget.maxDepth) throw new RangeError("application state exceeds maximum depth");
	if (++budget.items > budget.maxItems) throw new RangeError("columnar snapshot exceeds maximum item count");
	if (value === null) {
		writer.writeU8(TAG_NULL);
		return;
	}
	if (typeof value === "boolean") {
		writer.writeU8(value ? TAG_TRUE : TAG_FALSE);
		return;
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new TypeError("non-finite number in snapshot application state");
		if (Number.isSafeInteger(value) && !Object.is(value, -0)) {
			writer.writeU8(TAG_INT);
			writer.writeZigZag(value);
		} else if (Object.is(value, -0)) {
			writer.writeU8(TAG_INT);
			writer.writeZigZag(0);
		} else {
			writer.writeU8(TAG_FLOAT64);
			writer.writeFloat64(value);
		}
		return;
	}
	if (typeof value === "string") {
		if (value.length === 64 && HEX64_RE.test(value)) {
			writer.writeU8(TAG_HEX32_REF);
			writer.writeVarUint(internHex32(tables, value));
		} else {
			writer.writeU8(TAG_STRING);
			writer.writeString(value);
		}
		return;
	}
	if (value instanceof Uint8Array) {
		const safe = copySafeBytes(value, maxBytes);
		if (safe === undefined) throw new TypeError("invalid Uint8Array in application state");
		writer.writeU8(TAG_BYTES);
		writer.writeVarUint(safe.byteLength);
		writer.writeBytes(safe);
		return;
	}
	if (Array.isArray(value)) {
		const homKeys = isHomogeneousPlainObjectArray(value);
		if (homKeys !== null) {
			if (homKeys.length > budget.maxItems - budget.items || value.length > budget.maxItems - budget.items) {
				throw new RangeError("columnar object array dimensions exceed maximum item count");
			}
			budget.items += value.length;
			writer.writeU8(TAG_COLUMNAR_OBJECT_ARRAY);
			writer.writeVarUint(value.length);
			writer.writeVarUint(homKeys.length);
			for (const k of homKeys) writer.writeVarUint(internKey(tables, k));
			for (const k of homKeys) {
				for (let r = 0; r < value.length; r++) {
					encodeColumnarValue((value[r] as Record<string, unknown>)[k], writer, tables, depth + 2, maxBytes, budget);
				}
			}
			return;
		}
		if (value.length > budget.maxItems - budget.items) {
			throw new RangeError("array length exceeds maximum item count");
		}
		writer.writeU8(TAG_ARRAY);
		writer.writeVarUint(value.length);
		for (let i = 0; i < value.length; i++) encodeColumnarValue(value[i], writer, tables, depth + 1, maxBytes, budget);
		return;
	}
	if (isPlainRecord(value)) {
		const keys = sortedOwnKeys(value);
		if (keys.length > budget.maxItems - budget.items) {
			throw new RangeError("object fieldCount exceeds maximum item count");
		}
		writer.writeU8(TAG_OBJECT);
		writer.writeVarUint(keys.length);
		for (const k of keys) {
			writer.writeVarUint(internKey(tables, k));
			encodeColumnarValue(value[k], writer, tables, depth + 1, maxBytes, budget);
		}
		return;
	}
	// Lossless canonical fallback for Map, Set, BigInt, and numeric typed arrays supported by @ts-drp/canonical.
	const remainingItems = Math.max(1, budget.maxItems - budget.items + 1);
	const remainingDepth = Math.max(1, budget.maxDepth - depth + 1);
	const canonicalFallbackBytes = encodeCanonical(value, {
		maxBytes,
		maxDepth: remainingDepth,
		maxItems: remainingItems,
	});
	const fallbackItems = countCanonicalItems(value, remainingItems);
	budget.items += fallbackItems - 1;
	if (budget.items > budget.maxItems) {
		throw new RangeError("columnar snapshot fallback value exceeds aggregate item budget");
	}
	writer.writeU8(TAG_CANONICAL_FALLBACK);
	writer.writeVarUint(canonicalFallbackBytes.byteLength);
	writer.writeBytes(canonicalFallbackBytes);
}

function countCanonicalItems(value: unknown, limit: number): number {
	let count = 0;
	const stack: unknown[] = [value];
	while (stack.length > 0) {
		const cur = stack.pop();
		count += 1;
		if (count > limit) return count;
		if (cur === null || typeof cur !== "object" || ArrayBuffer.isView(cur)) continue;
		if (Array.isArray(cur)) {
			for (let i = 0; i < cur.length; i++) stack.push(cur[i]);
		} else if (cur instanceof Map) {
			for (const [k, v] of cur.entries()) {
				stack.push(k, v);
			}
		} else if (cur instanceof Set) {
			for (const item of cur.values()) stack.push(item);
		} else if (isPlainRecord(cur)) {
			for (const v of Object.values(cur)) stack.push(v);
		}
	}
	return count;
}

interface DecodeBudget {
	items: number;
	readonly maxItems: number;
	readonly maxDepth: number;
}

function decodeColumnarValue(
	reader: StrictBinaryReader,
	keys: readonly string[],
	hex32Strings: readonly string[],
	depth: number,
	budget: DecodeBudget
): unknown {
	if (depth > budget.maxDepth) throw new RangeError("columnar snapshot exceeds maximum nesting depth");
	if (++budget.items > budget.maxItems) throw new RangeError("columnar snapshot exceeds maximum item count");
	const tag = reader.readU8();
	switch (tag) {
		case TAG_NULL:
			return null;
		case TAG_FALSE:
			return false;
		case TAG_TRUE:
			return true;
		case TAG_INT:
			return reader.readZigZag();
		case TAG_FLOAT64:
			return reader.readFloat64();
		case TAG_STRING:
			return reader.readString();
		case TAG_HEX32_REF: {
			const idx = reader.readVarUint();
			if (idx >= hex32Strings.length) throw new RangeError("out-of-bounds hex32 dictionary index");
			return hex32Strings[idx]!;
		}
		case TAG_BYTES: {
			const len = reader.readVarUint();
			return reader.readBytes(len);
		}
		case TAG_ARRAY: {
			const len = reader.readVarUint();
			if (len > budget.maxItems - budget.items) throw new RangeError("array length exceeds item budget");
			const out: unknown[] = new Array(len);
			for (let i = 0; i < len; i++) {
				out[i] = decodeColumnarValue(reader, keys, hex32Strings, depth + 1, budget);
			}
			return out;
		}
		case TAG_OBJECT: {
			const fieldCount = reader.readVarUint();
			if (fieldCount > budget.maxItems - budget.items) throw new RangeError("object fieldCount exceeds item budget");
			const out: Record<string, unknown> = {};
			let prevKey: string | null = null;
			for (let i = 0; i < fieldCount; i++) {
				const kIdx = reader.readVarUint();
				if (kIdx >= keys.length) throw new RangeError("out-of-bounds key dictionary index");
				const k = keys[kIdx]!;
				if (prevKey !== null && compareCanonicalKey(prevKey, k) >= 0) {
					throw new TypeError("non-canonical or duplicate object key order in columnar snapshot");
				}
				prevKey = k;
				const v = decodeColumnarValue(reader, keys, hex32Strings, depth + 1, budget);
				Object.defineProperty(out, k, { configurable: true, enumerable: true, value: v, writable: true });
			}
			return out;
		}
		case TAG_COLUMNAR_OBJECT_ARRAY: {
			const rowCount = reader.readVarUint();
			const colCount = reader.readVarUint();
			if (rowCount < 2 || colCount < 1) {
				throw new TypeError("invalid columnar object array dimensions");
			}
			if (
				colCount > keys.length ||
				colCount > reader.remaining ||
				rowCount > reader.remaining ||
				colCount > budget.maxItems - budget.items ||
				rowCount > budget.maxItems - budget.items
			) {
				throw new RangeError("columnar object array dimensions exceed budget or remaining bytes");
			}
			budget.items += rowCount;
			const colKeys: string[] = new Array(colCount);
			let prevKey: string | null = null;
			for (let c = 0; c < colCount; c++) {
				const kIdx = reader.readVarUint();
				if (kIdx >= keys.length) throw new RangeError("out-of-bounds columnar key index");
				const k = keys[kIdx]!;
				if (prevKey !== null && compareCanonicalKey(prevKey, k) >= 0) {
					throw new TypeError("non-canonical or duplicate columnar key order");
				}
				prevKey = k;
				colKeys[c] = k;
			}
			const rows: Record<string, unknown>[] = new Array(rowCount);
			for (let r = 0; r < rowCount; r++) rows[r] = {};
			for (let c = 0; c < colCount; c++) {
				const k = colKeys[c]!;
				for (let r = 0; r < rowCount; r++) {
					const v = decodeColumnarValue(reader, keys, hex32Strings, depth + 2, budget);
					Object.defineProperty(rows[r]!, k, { configurable: true, enumerable: true, value: v, writable: true });
				}
			}
			return rows;
		}
		case TAG_CANONICAL_FALLBACK: {
			const len = reader.readVarUint();
			const canonicalBytes = reader.readBytes(len);
			const remainingItems = Math.max(1, budget.maxItems - budget.items + 1);
			const remainingDepth = Math.max(1, budget.maxDepth - depth + 1);
			const decoded = decodeCanonical(canonicalBytes, {
				maxBytes: len,
				maxDepth: remainingDepth,
				maxItems: remainingItems,
			});
			if (
				compareBytes(
					encodeCanonical(decoded, { maxBytes: len, maxDepth: remainingDepth, maxItems: remainingItems }),
					canonicalBytes
				) !== 0
			) {
				throw new TypeError("non-canonical fallback value in columnar snapshot");
			}
			const fallbackItems = countCanonicalItems(decoded, remainingItems);
			budget.items += fallbackItems - 1;
			if (budget.items > budget.maxItems) {
				throw new RangeError("columnar snapshot fallback value exceeds aggregate item budget");
			}
			return decoded;
		}
		default:
			throw new TypeError(`unknown columnar value tag 0x${tag.toString(16)}`);
	}
}

// ============================================================================
// Public Columnar Snapshot Payload v2 API
// ============================================================================

export interface ColumnarSnapshotV2HeaderInfo {
	readonly codecVersion: number;
	readonly compressionCodec: number;
	readonly declaredUncompressedBytes: number;
	readonly flags: number;
	readonly hasBinaryAclV4: boolean;
	readonly hasColumnarApp: boolean;
	readonly hasCompactFrontiers: boolean;
	readonly headerByteLength: number;
}

export interface EncodeColumnarSnapshotV2Input {
	readonly acl: LatchedAclSnapshot | Record<string, unknown>;
	readonly anchor: string;
	readonly application: unknown;
	readonly archiveIndexRoot: string;
	readonly blueprintDigest: string;
	readonly epoch: number;
	readonly frontiers?: readonly (
		| CreatorAuthorIssuanceFrontier
		| CreatorAuthorSettlementFrontier
		| CompactFrontierEntryInput
	)[];
	readonly maxDecompressedBytes?: number;
	readonly objectId: string;
}

export interface EncodedColumnarSnapshotV2 {
	readonly applicationStateDigest: string;
	readonly binaryAclV4Digest: string | null;
	readonly canonicalAclV3Digest: string;
	readonly compressedBytes: Uint8Array;
	readonly payloadDigest: string;
	readonly schemaVersion: 2;
	readonly uncompressedBytes: number;
}

export interface DecodedColumnarSnapshotV2 {
	readonly acl: unknown;
	readonly aclV3Digest: string;
	readonly anchor: string;
	readonly application: unknown;
	readonly applicationStateDigest: string;
	readonly archiveIndexRoot: string;
	readonly binaryAclV4: BinaryAclV4 | null;
	readonly blueprintDigest: string;
	readonly canonicalV1PayloadBytes: Uint8Array;
	readonly canonicalV1PayloadDigest: string;
	readonly compactFrontiers: DecodedCompactFrontiers | null;
	readonly compressedByteLength: number;
	readonly epoch: number;
	readonly objectId: string;
	readonly payloadDigest: string;
	readonly schemaVersion: 2;
	readonly uncompressedByteLength: number;
}

export type DecodeColumnarSnapshotV2FailureReason =
	| "malformed-input"
	| "invalid-magic"
	| "unsupported-version"
	| "unsupported-compression"
	| "invalid-flags"
	| "invalid-varint"
	| "decompressed-limit-exceeded"
	| "decompress-failed"
	| "uncompressed-size-mismatch"
	| "corrupted-stream"
	| "acl-invalid"
	| "frontiers-invalid"
	| "payload-digest-mismatch"
	| "state-digest-mismatch"
	| "acl-digest-mismatch"
	| "schema-version-mismatch"
	| "trailing-bytes";

export type DecodeColumnarSnapshotV2Result =
	| Readonly<{ readonly ok: false; readonly reason: DecodeColumnarSnapshotV2FailureReason }>
	| Readonly<{ readonly ok: true; readonly snapshot: DecodedColumnarSnapshotV2 }>;

/**
 * Returns true if the leading bytes carry the `drp-snap-col-v2\0` magic prefix.
 */
export function isColumnarSnapshotV2Bytes(bytes: Uint8Array): boolean {
	if (!(bytes instanceof Uint8Array) || bytes.byteLength < INTERNAL_MAGIC.byteLength) return false;
	for (let i = 0; i < INTERNAL_MAGIC.byteLength; i++) {
		if (bytes[i] !== INTERNAL_MAGIC[i]) return false;
	}
	return true;
}

function copySafePrefix(value: unknown, maxPrefixBytes: number): Uint8Array | undefined {
	try {
		if (!(value instanceof Uint8Array) || Object.getPrototypeOf(value) !== Uint8Array.prototype) return undefined;
		const byteLength = Reflect.apply(TypedArrayByteLengthGetter, value, []);
		const byteOffset = Reflect.apply(TypedArrayByteOffsetGetter, value, []);
		const buffer = Reflect.apply(TypedArrayBufferGetter, value, []);
		if (Object.getPrototypeOf(buffer) !== ArrayBufferPrototype) return undefined;
		if (ArrayBufferByteLengthGetter !== undefined) {
			const bufLen = Reflect.apply(ArrayBufferByteLengthGetter, buffer, []);
			if (byteOffset < 0 || byteLength < 0 || byteOffset + byteLength > bufLen) return undefined;
		}
		if (ArrayBufferResizableGetter !== undefined && Reflect.apply(ArrayBufferResizableGetter, buffer, [])) {
			return undefined;
		}
		const take = Math.min(byteLength, maxPrefixBytes);
		const view = new Uint8Array(buffer, byteOffset, take);
		const copy = new Uint8Array(take);
		copy.set(view);
		return copy;
	} catch {
		return undefined;
	}
}

/**
 * Inspects and validates the unencrypted outer header of a Columnar Snapshot Payload v2
 * BEFORE any decompression allocation, enforcing `maxDecompressedBytes` fail-closed.
 */
export function inspectColumnarSnapshotV2Header(
	bytes: Uint8Array,
	maxDecompressedBytes = COLUMNAR_SNAPSHOT_V2_DEFAULT_MAX_DECOMPRESSED_BYTES
): Readonly<{ readonly ok: false; readonly reason: DecodeColumnarSnapshotV2FailureReason }> | Readonly<{ readonly ok: true; readonly header: ColumnarSnapshotV2HeaderInfo }> {
	if (!Number.isSafeInteger(maxDecompressedBytes) || maxDecompressedBytes < 1) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	const prefix = copySafePrefix(bytes, 64);
	if (prefix === undefined || prefix.byteLength < 20) {
		return Object.freeze({ ok: false, reason: prefix === undefined ? "malformed-input" : "invalid-magic" });
	}
	for (let i = 0; i < INTERNAL_MAGIC.byteLength; i++) {
		if (prefix[i] !== INTERNAL_MAGIC[i]) {
			return Object.freeze({ ok: false, reason: "invalid-magic" });
		}
	}
	const codecVersion = prefix[16]!;
	if (codecVersion !== COLUMNAR_SNAPSHOT_V2_CODEC_VERSION) {
		return Object.freeze({ ok: false, reason: "unsupported-version" });
	}
	const compressionCodec = prefix[17]!;
	if (compressionCodec !== COLUMNAR_SNAPSHOT_V2_COMPRESSION_DEFLATE_RAW) {
		return Object.freeze({ ok: false, reason: "unsupported-compression" });
	}
	const flags = prefix[18]!;
	if ((flags & FLAG_RESERVED_MASK) !== 0) {
		return Object.freeze({ ok: false, reason: "invalid-flags" });
	}
	let declared = 0;
	let mult = 1;
	let pos = 19;
	let done = false;
	for (let i = 0; i < 8; i++) {
		if (pos >= prefix.byteLength) return Object.freeze({ ok: false, reason: "invalid-varint" });
		const b = prefix[pos++]!;
		if (i > 0 && b === 0) return Object.freeze({ ok: false, reason: "invalid-varint" });
		const next = declared + (b & 0x7f) * mult;
		if (!Number.isSafeInteger(next)) return Object.freeze({ ok: false, reason: "invalid-varint" });
		declared = next;
		if ((b & 0x80) === 0) {
			done = true;
			break;
		}
		mult *= 128;
	}
	if (!done) return Object.freeze({ ok: false, reason: "invalid-varint" });
	if (declared === 0 || declared > maxDecompressedBytes) {
		return Object.freeze({ ok: false, reason: "decompressed-limit-exceeded" });
	}
	return Object.freeze({
		ok: true,
		header: Object.freeze({
			codecVersion,
			compressionCodec,
			declaredUncompressedBytes: declared,
			flags,
			hasBinaryAclV4: (flags & FLAG_HAS_BINARY_ACL_V4) !== 0,
			hasColumnarApp: (flags & FLAG_HAS_COLUMNAR_APP) !== 0,
			hasCompactFrontiers: (flags & FLAG_HAS_COMPACT_FRONTIERS) !== 0,
			headerByteLength: pos,
		}),
	});
}

function isLatchedAclCandidate(value: unknown): value is LatchedAclSnapshot {
	return (
		isPlainRecord(value) &&
		value.kind === "drp-v3-latched-acl" &&
		(value.version === 1 || value.version === 2 || value.version === 3) &&
		Array.isArray(value.members)
	);
}

function isWellFormedUtf16(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const u = text.charCodeAt(i);
		if (u >= 0xd800 && u <= 0xdbff) {
			if (i + 1 >= text.length) return false;
			const next = text.charCodeAt(i + 1);
			if (next < 0xdc00 || next > 0xdfff) return false;
			i++;
		} else if (u >= 0xdc00 && u <= 0xdfff) {
			return false;
		}
	}
	return true;
}

/**
 * Encodes a v3 snapshot payload (`acl`, metadata, optional compact `frontiers`, and `application` state)
 * into a deterministic cross-runtime Columnar Snapshot Payload v2 (`drp-snap-col-v2\0`, `schemaVersion: 2`).
 */
export function encodeColumnarSnapshotV2(input: EncodeColumnarSnapshotV2Input): EncodedColumnarSnapshotV2 {
	if (input === null || typeof input !== "object") {
		throw new TypeError("encodeColumnarSnapshotV2 input must be an object");
	}
	const maxDecompressedBytes = input.maxDecompressedBytes ?? COLUMNAR_SNAPSHOT_V2_DEFAULT_MAX_DECOMPRESSED_BYTES;
	if (!Number.isSafeInteger(maxDecompressedBytes) || maxDecompressedBytes < 1) {
		throw new RangeError("maxDecompressedBytes must be a positive safe integer");
	}
	if (!Number.isSafeInteger(input.epoch) || input.epoch < 0) {
		throw new RangeError("epoch must be a non-negative safe integer");
	}
	if (
		typeof input.objectId !== "string" ||
		input.objectId.length === 0 ||
		input.objectId.length > 1024 ||
		!isWellFormedUtf16(input.objectId)
	) {
		throw new TypeError("objectId is invalid");
	}
	const anchorBytes = hexToBytes32(input.anchor);
	const archiveRootBytes = hexToBytes32(input.archiveIndexRoot);
	const blueprintDigestBytes = hexToBytes32(input.blueprintDigest);
	if (anchorBytes === undefined || archiveRootBytes === undefined || blueprintDigestBytes === undefined) {
		throw new TypeError("anchor, archiveIndexRoot, and blueprintDigest must be 64-char lowercase hex digests");
	}

	// Canonicalize application state once to validate canonicality and compute exact stateDigest.
	const canonicalAppBytes = encodeCanonical(input.application, {
		maxBytes: Math.max(maxDecompressedBytes, COLUMNAR_SNAPSHOT_V2_DEFAULT_MAX_DECOMPRESSED_BYTES),
	});
	const applicationStateDigest = bytesToHex(hashDomain(STATE_DOMAIN, canonicalAppBytes));
	const canonicalAclBytes = encodeCanonical(input.acl);
	const canonicalAclV3Digest = bytesToHex(hashDomain(ACL_V3_DOMAIN, canonicalAclBytes));

	let flags = FLAG_HAS_COLUMNAR_APP;
	let aclSectionBytes: Uint8Array;
	let binaryAclV4Decoded: BinaryAclV4 | null = null;
	let binaryAclV4DigestHex: string | null = null;

	if (isLatchedAclCandidate(input.acl)) {
		const candidateBinaryAcl = encodeBinaryAclV4(input.acl);
		const verified = decodeBinaryAclV4(candidateBinaryAcl, {
			expectedObjectId: input.objectId,
		});
		if (
			!verified.ok ||
			(verified.acl.epoch !== input.epoch && verified.acl.epoch !== input.epoch + 1)
		) {
			throw new TypeError(
				`failed to encode Binary ACL v4 for snapshot: ${!verified.ok ? verified.reason : "epoch-mismatch"}`
			);
		}
		const projectedV3 = binaryAclV4ToLatchedAclV3(verified.acl);
		if (projectedV3 !== undefined && compareBytes(encodeCanonical(projectedV3), canonicalAclBytes) !== 0) {
			throw new TypeError("latched ACL must already be in canonical order for lossless Binary ACL v4 encoding");
		}
		aclSectionBytes = candidateBinaryAcl;
		binaryAclV4Decoded = verified.acl;
		binaryAclV4DigestHex = verified.acl.aclDigest;
		flags |= FLAG_HAS_BINARY_ACL_V4;
	} else {
		aclSectionBytes = canonicalAclBytes;
	}

	let frontiersSectionBytes: Uint8Array | null = null;
	if (input.frontiers !== undefined) {
		if (binaryAclV4Decoded === null) {
			throw new TypeError("compact frontiers require a valid latched ACL encoded as Binary ACL v4");
		}
		frontiersSectionBytes = encodeCompactFrontiers({
			acl: binaryAclV4Decoded,
			frontiers: input.frontiers,
		});
		flags |= FLAG_HAS_COMPACT_FRONTIERS;
	}

	const writer = new BinaryWriter(4096);
	writer.writeVarUint(input.epoch);
	writer.writeString(input.objectId);
	writer.writeBytes(anchorBytes);
	writer.writeBytes(archiveRootBytes);
	writer.writeBytes(blueprintDigestBytes);

	writer.writeVarUint(aclSectionBytes.byteLength);
	writer.writeBytes(aclSectionBytes);

	if (frontiersSectionBytes !== null) {
		writer.writeVarUint(frontiersSectionBytes.byteLength);
		writer.writeBytes(frontiersSectionBytes);
	}

	// Columnar application state section: interned keys + 32 B raw hex64 table + columnar transposed arrays.
	const tables: ColumnarInternTables = {
		keys: [],
		keyToIdx: new Map(),
		hex32List: [],
		hex32ToIdx: new Map(),
	};
	collectTables(input.application, tables, 0);

	writer.writeVarUint(tables.keys.length);
	if (tables.keys.length > COLUMNAR_SNAPSHOT_V2_MAX_ITEMS) {
		throw new RangeError(`columnar snapshot key table (${tables.keys.length}) exceeds maxItems (${COLUMNAR_SNAPSHOT_V2_MAX_ITEMS})`);
	}
	for (const k of tables.keys) writer.writeString(k);

	writer.writeVarUint(tables.hex32List.length);
	for (const h of tables.hex32List) writer.writeBytes(h);

	const encodeBudget: DecodeBudget = {
		items: 0,
		maxDepth: COLUMNAR_SNAPSHOT_V2_MAX_DEPTH,
		maxItems: COLUMNAR_SNAPSHOT_V2_MAX_ITEMS,
	};
	encodeColumnarValue(input.application, writer, tables, 0, maxDecompressedBytes, encodeBudget);

	const uncompressed = writer.finish();
	if (uncompressed.byteLength > maxDecompressedBytes) {
		throw new RangeError(
			`columnar snapshot uncompressed size (${uncompressed.byteLength}) exceeds maxDecompressedBytes (${maxDecompressedBytes})`
		);
	}

	const deflated = deflateSnapshotRawDeterministic(uncompressed);

	const envelopeWriter = new BinaryWriter(28 + deflated.byteLength);
	envelopeWriter.writeBytes(INTERNAL_MAGIC);
	envelopeWriter.writeU8(COLUMNAR_SNAPSHOT_V2_CODEC_VERSION);
	envelopeWriter.writeU8(COLUMNAR_SNAPSHOT_V2_COMPRESSION_DEFLATE_RAW);
	envelopeWriter.writeU8(flags);
	envelopeWriter.writeVarUint(uncompressed.byteLength);
	envelopeWriter.writeBytes(deflated);

	const compressedBytes = envelopeWriter.finish();
	const payloadDigest = bytesToHex(hashDomain(PAYLOAD_DOMAIN, compressedBytes));

	return Object.freeze({
		applicationStateDigest,
		binaryAclV4Digest: binaryAclV4DigestHex,
		canonicalAclV3Digest,
		compressedBytes,
		payloadDigest,
		schemaVersion: COLUMNAR_SNAPSHOT_V2_SCHEMA_VERSION,
		uncompressedBytes: uncompressed.byteLength,
	});
}

/**
 * Convenience helper: converts an exact canonical v1 `drp-snapshot-payload` byte buffer
 * directly into a `schemaVersion: 2` Columnar Snapshot Payload v2.
 */
export function transcodeV1SnapshotPayloadToColumnarV2(
	exactCanonicalV1PayloadBytes: Uint8Array,
	options?: Readonly<{
		readonly frontiers?: readonly (
			| CreatorAuthorIssuanceFrontier
			| CreatorAuthorSettlementFrontier
			| CompactFrontierEntryInput
		)[];
		readonly maxDecompressedBytes?: number;
		readonly maxV1InputBytes?: number;
	}>
): EncodedColumnarSnapshotV2 {
	const maxV1InputBytes = options?.maxV1InputBytes ?? 268_435_456;
	if (!Number.isSafeInteger(maxV1InputBytes) || maxV1InputBytes < 1) {
		throw new RangeError("maxV1InputBytes must be a positive safe integer");
	}
	const safe = copySafeBytes(exactCanonicalV1PayloadBytes, maxV1InputBytes);
	if (safe === undefined || safe.byteLength === 0) {
		throw new TypeError("exactCanonicalV1PayloadBytes must be a non-empty unshared Uint8Array");
	}
	const decoded = decodeCanonical(safe, { maxBytes: maxV1InputBytes });
	if (!isPlainRecord(decoded) || compareBytes(encodeCanonical(decoded, { maxBytes: maxV1InputBytes }), safe) !== 0) {
		throw new TypeError("exactCanonicalV1PayloadBytes must be exact canonical bytes");
	}
	if (decoded.kind !== "drp-snapshot-payload" || decoded.protocolMajor !== 3 || decoded.schemaVersion !== 1) {
		throw new TypeError("expected a v1 drp-snapshot-payload record");
	}
	return encodeColumnarSnapshotV2({
		acl: decoded.acl as LatchedAclSnapshot | Record<string, unknown>,
		anchor: decoded.anchor as string,
		application: decoded.application,
		archiveIndexRoot: decoded.archiveIndexRoot as string,
		blueprintDigest: decoded.blueprintDigest as string,
		epoch: decoded.epoch as number,
		...(options?.frontiers === undefined ? {} : { frontiers: options.frontiers }),
		...(options?.maxDecompressedBytes === undefined ? {} : { maxDecompressedBytes: options.maxDecompressedBytes }),
		objectId: decoded.objectId as string,
	});
}

/**
 * Decodes and strictly verifies a Columnar Snapshot Payload v2 (`drp-snap-col-v2\0`),
 * enforcing `maxDecompressedBytes` zip-bomb protection BEFORE allocation and during inflate,
 * verifying digest commitments, and reconstructing the exact canonical v1 payload bytes.
 */
export function decodeColumnarSnapshotV2(
	bytes: Uint8Array,
	options?: Readonly<{
		readonly expectedAclDigest?: string;
		readonly expectedPayloadDigest?: string;
		readonly expectedSchemaVersion?: number;
		readonly expectedStateDigest?: string;
		readonly maxCompressedBytes?: number;
		readonly maxDecompressedBytes?: number;
		readonly maxDepth?: number;
		readonly maxItems?: number;
		readonly usePureInflate?: boolean;
	}>
): DecodeColumnarSnapshotV2Result {
	const maxDecompressedBytes = options?.maxDecompressedBytes ?? COLUMNAR_SNAPSHOT_V2_DEFAULT_MAX_DECOMPRESSED_BYTES;
	const maxCompressedBytes =
		options?.maxCompressedBytes ??
		(Number.isSafeInteger(maxDecompressedBytes) && maxDecompressedBytes >= 1
			? maxColumnarSnapshotV2CompressedBytes(maxDecompressedBytes)
			: 0);
	const maxDepth = options?.maxDepth ?? COLUMNAR_SNAPSHOT_V2_MAX_DEPTH;
	const maxItems = options?.maxItems ?? COLUMNAR_SNAPSHOT_V2_MAX_ITEMS;

	if (
		!Number.isSafeInteger(maxDecompressedBytes) ||
		maxDecompressedBytes < 1 ||
		!Number.isSafeInteger(maxCompressedBytes) ||
		maxCompressedBytes < 1 ||
		!Number.isSafeInteger(maxDepth) ||
		maxDepth < 1 ||
		!Number.isSafeInteger(maxItems) ||
		maxItems < 1
	) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	if (options?.expectedSchemaVersion !== undefined && options.expectedSchemaVersion !== COLUMNAR_SNAPSHOT_V2_SCHEMA_VERSION) {
		return Object.freeze({ ok: false, reason: "schema-version-mismatch" });
	}
	if (options?.expectedPayloadDigest !== undefined && !HEX64_RE.test(options.expectedPayloadDigest)) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	if (options?.expectedStateDigest !== undefined && !HEX64_RE.test(options.expectedStateDigest)) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	if (options?.expectedAclDigest !== undefined && !HEX64_RE.test(options.expectedAclDigest)) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}

	const raw = copySafeBytes(bytes, maxCompressedBytes);
	if (raw === undefined) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}

	const headerCheck = inspectColumnarSnapshotV2Header(raw, maxDecompressedBytes);
	if (!headerCheck.ok) {
		return headerCheck;
	}
	const { header } = headerCheck;
	if (!header.hasColumnarApp) {
		return Object.freeze({ ok: false, reason: "invalid-flags" });
	}

	const payloadDigest = bytesToHex(hashDomain(PAYLOAD_DOMAIN, raw));
	if (options?.expectedPayloadDigest !== undefined && payloadDigest !== options.expectedPayloadDigest) {
		return Object.freeze({ ok: false, reason: "payload-digest-mismatch" });
	}

	const compressedBody = raw.subarray(header.headerByteLength);
	let uncompressed: Uint8Array;
	try {
		const inflateCap = Math.min(maxDecompressedBytes, header.declaredUncompressedBytes);
		uncompressed = options?.usePureInflate
			? inflateSnapshotRawBoundedPure(compressedBody, inflateCap)
			: inflateSnapshotRawBounded(compressedBody, inflateCap);
	} catch (error) {
		if (error instanceof RangeError) {
			return Object.freeze({ ok: false, reason: "decompressed-limit-exceeded" });
		}
		return Object.freeze({ ok: false, reason: "decompress-failed" });
	}

	if (uncompressed.byteLength !== header.declaredUncompressedBytes) {
		return Object.freeze({ ok: false, reason: "uncompressed-size-mismatch" });
	}

	try {
		const reader = new StrictBinaryReader(uncompressed);
		const epoch = reader.readVarUint();
		const objectId = reader.readString(4096);
		if (objectId.length === 0 || objectId.length > 1024) {
			return Object.freeze({ ok: false, reason: "corrupted-stream" });
		}
		const anchor = bytesToHex(reader.readSubarray(32));
		const archiveIndexRoot = bytesToHex(reader.readSubarray(32));
		const blueprintDigest = bytesToHex(reader.readSubarray(32));

		const aclByteLen = reader.readVarUint();
		const aclRawBytes = reader.readBytes(aclByteLen);

		let binaryAclV4: BinaryAclV4 | null = null;
		let acl: unknown;
		let aclV3Digest: string;
		if (header.hasBinaryAclV4) {
			const decodedAcl = decodeBinaryAclV4(aclRawBytes, {
				expectedObjectId: objectId,
			});
			if (!decodedAcl.ok || (decodedAcl.acl.epoch !== epoch && decodedAcl.acl.epoch !== epoch + 1)) {
				return Object.freeze({ ok: false, reason: "acl-invalid" });
			}
			binaryAclV4 = decodedAcl.acl;
			const v3 = binaryAclV4ToLatchedAclV3(binaryAclV4);
			if (v3 === undefined) {
				// Native >256-writer Binary ACL v4 without v3 canonical projection: expose members record.
				acl = Object.freeze({
					epoch: binaryAclV4.epoch,
					kind: "drp-v3-latched-acl",
					members: binaryAclV4.members.map((m) =>
						Object.freeze({ author: m.author, finalityKey: m.finalityKey, groups: m.groups })
					),
					objectId: binaryAclV4.objectId,
					permissionless: binaryAclV4.permissionless,
					version: 4,
				});
				aclV3Digest = binaryAclV4.aclDigest;
			} else {
				acl = v3;
				aclV3Digest = bytesToHex(hashDomain(ACL_V3_DOMAIN, encodeCanonical(v3)));
			}
		} else {
			acl = decodeCanonical(aclRawBytes);
			if (compareBytes(encodeCanonical(acl), aclRawBytes) !== 0) {
				return Object.freeze({ ok: false, reason: "acl-invalid" });
			}
			aclV3Digest = bytesToHex(hashDomain(ACL_V3_DOMAIN, aclRawBytes));
		}

		if (
			options?.expectedAclDigest !== undefined &&
			aclV3Digest !== options.expectedAclDigest &&
			binaryAclV4?.aclDigest !== options.expectedAclDigest
		) {
			return Object.freeze({ ok: false, reason: "acl-digest-mismatch" });
		}

		let compactFrontiers: DecodedCompactFrontiers | null = null;
		if (header.hasCompactFrontiers) {
			if (binaryAclV4 === null) {
				return Object.freeze({ ok: false, reason: "frontiers-invalid" });
			}
			const frontiersByteLen = reader.readVarUint();
			const frontiersRawBytes = reader.readBytes(frontiersByteLen);
			const decodedFrontiers = decodeCompactFrontiers({
				acl: binaryAclV4,
				bytes: frontiersRawBytes,
				expectedEpoch: binaryAclV4.epoch,
			});
			if (!decodedFrontiers.ok) {
				return Object.freeze({ ok: false, reason: "frontiers-invalid" });
			}
			compactFrontiers = decodedFrontiers.decoded;
		}

		const keyCount = reader.readVarUint();
		if (keyCount > maxItems) return Object.freeze({ ok: false, reason: "corrupted-stream" });
		const keys: string[] = new Array(keyCount);
		for (let i = 0; i < keyCount; i++) keys[i] = reader.readString();

		const hex32Count = reader.readVarUint();
		if (hex32Count > maxItems) return Object.freeze({ ok: false, reason: "corrupted-stream" });
		const hex32Strings: string[] = new Array(hex32Count);
		for (let i = 0; i < hex32Count; i++) hex32Strings[i] = bytesToHex(reader.readSubarray(32));

		const budget: DecodeBudget = { items: 0, maxDepth, maxItems };
		const application = decodeColumnarValue(reader, keys, hex32Strings, 0, budget);

		if (reader.remaining !== 0) {
			return Object.freeze({ ok: false, reason: "trailing-bytes" });
		}

		const canonicalLimit = Math.max(maxDecompressedBytes, COLUMNAR_SNAPSHOT_V2_DEFAULT_MAX_DECOMPRESSED_BYTES);
		const canonicalAppBytes = encodeCanonical(application, { maxBytes: canonicalLimit });
		const applicationStateDigest = bytesToHex(hashDomain(STATE_DOMAIN, canonicalAppBytes));
		if (options?.expectedStateDigest !== undefined && applicationStateDigest !== options.expectedStateDigest) {
			return Object.freeze({ ok: false, reason: "state-digest-mismatch" });
		}

		const canonicalV1PayloadBytes = encodeCanonical(
			{
				acl,
				anchor,
				application,
				archiveIndexRoot,
				blueprintDigest,
				epoch,
				kind: "drp-snapshot-payload",
				objectId,
				protocolMajor: 3,
				schemaVersion: 1,
			},
			{ maxBytes: canonicalLimit + 262_144 }
		);
		const canonicalV1PayloadDigest = bytesToHex(hashDomain(PAYLOAD_DOMAIN, canonicalV1PayloadBytes));

		return Object.freeze({
			ok: true,
			snapshot: Object.freeze({
				acl,
				aclV3Digest,
				anchor,
				application,
				applicationStateDigest,
				archiveIndexRoot,
				binaryAclV4,
				blueprintDigest,
				canonicalV1PayloadBytes,
				canonicalV1PayloadDigest,
				compactFrontiers,
				compressedByteLength: raw.byteLength,
				epoch,
				objectId,
				payloadDigest,
				schemaVersion: COLUMNAR_SNAPSHOT_V2_SCHEMA_VERSION,
				uncompressedByteLength: uncompressed.byteLength,
			}),
		});
	} catch {
		return Object.freeze({ ok: false, reason: "corrupted-stream" });
	}
}
