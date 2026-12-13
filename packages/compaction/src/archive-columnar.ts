import { sha256 as nobleSha256 } from "@noble/hashes/sha2";
import {
	CanonicalDecodingError,
	type CanonicalLimits,
	compareBytes,
	encodeCanonical,
	hashDomain,
} from "@ts-drp/canonical";
import { decodeCanonicalExactness, scanCanonicalFieldSlices } from "@ts-drp/canonical/exact";
import { vertexCanonicalBytes } from "@ts-drp/protocol-v3/internal/received-vertex-authentication";

import { copyExactByteCarrier } from "./exact-byte-carrier.js";
import {
	deflateRawWasm,
	digestReconstructedVertexWasm,
	packColumnarArchiveSegmentWasm,
} from "./wasm-accelerator/index.js";

/** Archive segment schema version (`1` = legacy canonical v1 default, `2` = Automerge-style columnar `drp-columnar-v1`). */
export type ArchiveSchemaVersion = 1 | 2;

export const ARCHIVE_SCHEMA_VERSION_V1 = 1 as const;
export const ARCHIVE_SCHEMA_VERSION_V2 = 2 as const;

/** Fixed 16-byte magic header identifying a `drp-columnar-v1` compressed contentChunk (`schemaVersion: 2`). */
export const ARCHIVE_COLUMNAR_MAGIC_STRING = "drp-columnar-v1\0" as const;
const INTERNAL_COLUMNAR_MAGIC = Uint8Array.from([
	0x64, 0x72, 0x70, 0x2d, 0x63, 0x6f, 0x6c, 0x75, 0x6d, 0x6e, 0x61, 0x72, 0x2d, 0x76, 0x31, 0x00,
]);
/** Public copy of the 16-byte `drp-columnar-v1` header magic; codec internals use a private immutable copy. */
export const ARCHIVE_COLUMNAR_MAGIC: Uint8Array = INTERNAL_COLUMNAR_MAGIC.slice();
const CODEC_DEFLATE_RAW = 0x01;
const FLAG_HAS_SETTLEMENT_SOURCE = 0x01;
const FLAG_HAS_RAW_FALLBACK = 0x02;
const AUTHOR_TAG_HEX32 = 0x01;
const AUTHOR_TAG_UTF8 = 0x02;

const DIGEST_RE = /^[0-9a-f]{64}$/u;
const HEX_TABLE: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const BI_ZERO = BigInt(0);
const BI_ONE = BigInt(1);
const BI_TWO = BigInt(2);
const BI_SEVEN = BigInt(7);
const BI_0X7F = BigInt(0x7f);
const BI_0X80 = BigInt(0x80);
const HASH_MAGIC = Uint8Array.of(0x44, 0x52, 0x50, 0x00);
const VERTEX_DOMAIN_PREFIX = ((): Uint8Array => {
	const domain = TEXT_ENCODER.encode("ts-drp/vertex/v3");
	const out = new Uint8Array(8 + domain.byteLength);
	out.set(HASH_MAGIC, 0);
	new DataView(out.buffer).setUint32(4, domain.byteLength, false);
	out.set(domain, 8);
	return out;
})();
const VERTEX_HASH_SCRATCH_MAX = 4224;
const VERTEX_HASH_SCRATCH = new Uint8Array(VERTEX_HASH_SCRATCH_MAX);
const U64_SCRATCH = new Uint8Array(8);
const U64_VIEW = new DataView(U64_SCRATCH.buffer);

// Precomputed canonical key bytes in exact `drp-canonical-profile-1` encoded-key-bytes order.
const KEY_KIND = encodeCanonical("kind");
const KEY_EPOCH = encodeCanonical("epoch");
const KEY_ANCHOR = encodeCanonical("anchor");
const KEY_AUTHOR = encodeCanonical("author");
const KEY_OBJECT_ID = encodeCanonical("objectId");
const KEY_OPERATION = encodeCanonical("operation");
const KEY_LOGICAL_TIME = encodeCanonical("logicalTime");
const KEY_DEPENDENCIES = encodeCanonical("dependencies");
const KEY_PROTOCOL_MAJOR = encodeCanonical("protocolMajor");
const KEY_AUTHOR_SEQUENCE = encodeCanonical("authorSequence");
const KEY_SETTLEMENT_SOURCE = encodeCanonical("settlementSource");
const VAL_KIND_VERTEX = encodeCanonical("drp-vertex");
const VAL_PROTOCOL_MAJOR_3 = encodeCanonical(3);
const TAG_INTEGER = 0x03;
const TAG_ARRAY = 0x07;
const TAG_OBJECT = 0x08;

const VERTEX_REQUIRED_KEYS = [
	"kind",
	"protocolMajor",
	"objectId",
	"epoch",
	"anchor",
	"author",
	"authorSequence",
	"logicalTime",
	"dependencies",
	"operation",
] as const;

/** Content-only archived record (authenticated via Merkle descriptor + chunk 0 without signature transfer). */
export interface ArchiveContentRecord {
	readonly ordinal: number;
	readonly vertexDigest: string;
	readonly exactCanonicalPreimageBytes: Uint8Array;
}

/** Full archived record including its 64-byte detached Ed25519 signature. */
export interface ArchiveColumnarFullRecord extends ArchiveContentRecord {
	readonly detachedSignature: Uint8Array;
}

export interface EncodedColumnarSegmentChunks {
	readonly contentChunk: Uint8Array;
	readonly signatureChunk: Uint8Array;
	readonly uncompressedContentBytes: number;
}

interface NativeZlibModule {
	deflateRawSync(input: Uint8Array, options?: { level?: number }): Uint8Array;
	inflateRawSync(
		input: Uint8Array,
		options?: { maxOutputLength?: number; info?: boolean }
	): Uint8Array | { buffer: Uint8Array; engine?: { bytesWritten?: number } };
}

interface NativeCryptoModule {
	createHash(algorithm: "sha256"): { update(data: Uint8Array): unknown; digest(encoding: "hex"): string };
	hash?: ((algorithm: "sha256", data: Uint8Array, outputEncoding: "hex") => string) | undefined;
}

type HostProcess = {
	getBuiltinModule?(id: string): unknown;
};

interface ResolvedVertexSha256 {
	readonly oneshotHex: ((algorithm: "sha256", data: Uint8Array, outputEncoding: "hex") => string) | null;
	readonly createHash:
		| ((algorithm: "sha256") => { update(data: Uint8Array): unknown; digest(encoding: "hex"): string })
		| null;
}

let resolvedNativeZlib: NativeZlibModule | null | undefined;
let resolvedVertexSha256: ResolvedVertexSha256 | undefined;

function hex(bytes: Uint8Array): string {
	let out = "";
	for (let i = 0; i < bytes.byteLength; i++) out += HEX_TABLE[bytes[i]];
	return out;
}

function hex32ToBytes(value: string): Uint8Array {
	if (!DIGEST_RE.test(value)) throw new TypeError("expected 64-char lowercase hex digest");
	const out = new Uint8Array(32);
	for (let i = 0; i < 32; i++) {
		out[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
	}
	return out;
}

function bytes32ToHex(bytes: Uint8Array, offset: number): string {
	let out = "";
	for (let i = 0; i < 32; i++) out += HEX_TABLE[bytes[offset + i]];
	return out;
}

function copyIsolated(bytes: Uint8Array): Uint8Array {
	const out = new Uint8Array(bytes.byteLength);
	out.set(bytes);
	return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		[Object.prototype, null].includes(Object.getPrototypeOf(value))
	);
}

function resolveVertexSha256(): ResolvedVertexSha256 {
	if (resolvedVertexSha256 !== undefined) return resolvedVertexSha256;
	let oneshotHex: ((algorithm: "sha256", data: Uint8Array, outputEncoding: "hex") => string) | null = null;
	let createHash:
		| ((algorithm: "sha256") => { update(data: Uint8Array): unknown; digest(encoding: "hex"): string })
		| null = null;
	try {
		const host = (globalThis as typeof globalThis & { process?: HostProcess }).process;
		if (typeof host?.getBuiltinModule === "function") {
			const mod = host.getBuiltinModule("node:crypto") as NativeCryptoModule | undefined;
			const probe = Uint8Array.of(1, 2, 3);
			const expected = hex(hashDomain("ts-drp/vertex/v3", probe));
			if (mod !== undefined && typeof mod.createHash === "function") {
				const fn = mod.createHash.bind(mod);
				const h = fn("sha256");
				h.update(VERTEX_DOMAIN_PREFIX);
				U64_VIEW.setUint32(0, 0, false);
				U64_VIEW.setUint32(4, probe.byteLength, false);
				h.update(U64_SCRATCH);
				h.update(probe);
				if (h.digest("hex") === expected) createHash = fn;
			}
			if (mod !== undefined && typeof mod.hash === "function") {
				const fn = mod.hash.bind(mod);
				const len = VERTEX_DOMAIN_PREFIX.byteLength + 8 + probe.byteLength;
				VERTEX_HASH_SCRATCH.set(VERTEX_DOMAIN_PREFIX, 0);
				U64_VIEW.setUint32(0, 0, false);
				U64_VIEW.setUint32(4, probe.byteLength, false);
				VERTEX_HASH_SCRATCH.set(U64_SCRATCH, VERTEX_DOMAIN_PREFIX.byteLength);
				VERTEX_HASH_SCRATCH.set(probe, VERTEX_DOMAIN_PREFIX.byteLength + 8);
				if (fn("sha256", VERTEX_HASH_SCRATCH.subarray(0, len), "hex") === expected) oneshotHex = fn;
			}
		}
	} catch {
		oneshotHex = null;
		createHash = null;
	}
	resolvedVertexSha256 = { oneshotHex, createHash };
	return resolvedVertexSha256;
}

function hashVertexPreimageHex(preimage: Uint8Array, forcePureFallback = false): string {
	const { oneshotHex, createHash } = resolveVertexSha256();
	if (oneshotHex !== null) {
		const total = VERTEX_DOMAIN_PREFIX.byteLength + 8 + preimage.byteLength;
		if (total <= VERTEX_HASH_SCRATCH_MAX) {
			VERTEX_HASH_SCRATCH.set(VERTEX_DOMAIN_PREFIX, 0);
			U64_VIEW.setUint32(0, Math.floor(preimage.byteLength / 0x1_0000_0000), false);
			U64_VIEW.setUint32(4, preimage.byteLength >>> 0, false);
			VERTEX_HASH_SCRATCH.set(U64_SCRATCH, VERTEX_DOMAIN_PREFIX.byteLength);
			VERTEX_HASH_SCRATCH.set(preimage, VERTEX_DOMAIN_PREFIX.byteLength + 8);
			return oneshotHex("sha256", VERTEX_HASH_SCRATCH.subarray(0, total), "hex");
		}
	}
	if (createHash !== null) {
		const h = createHash("sha256");
		h.update(VERTEX_DOMAIN_PREFIX);
		U64_VIEW.setUint32(0, Math.floor(preimage.byteLength / 0x1_0000_0000), false);
		U64_VIEW.setUint32(4, preimage.byteLength >>> 0, false);
		h.update(U64_SCRATCH);
		h.update(preimage);
		return h.digest("hex");
	}
	const fastDigest = forcePureFallback ? null : digestReconstructedVertexWasm(preimage);
	if (fastDigest !== null) return fastDigest;
	const h = nobleSha256.create();
	h.update(VERTEX_DOMAIN_PREFIX);
	U64_VIEW.setUint32(0, Math.floor(preimage.byteLength / 0x1_0000_0000), false);
	U64_VIEW.setUint32(4, preimage.byteLength >>> 0, false);
	h.update(U64_SCRATCH);
	h.update(preimage);
	return hex(h.digest());
}

function resolveNativeZlib(): NativeZlibModule | null {
	if (resolvedNativeZlib !== undefined) return resolvedNativeZlib;
	try {
		const host = (globalThis as typeof globalThis & { process?: HostProcess }).process;
		if (typeof host?.getBuiltinModule === "function") {
			const mod = host.getBuiltinModule("node:zlib") as NativeZlibModule | undefined;
			if (mod !== undefined && typeof mod.deflateRawSync === "function" && typeof mod.inflateRawSync === "function") {
				const probe = TEXT_ENCODER.encode("ts-drp-columnar-v1-probe:".repeat(16));
				const deflated = mod.deflateRawSync(probe, { level: 6 });
				const inflated = mod.inflateRawSync(deflated, { maxOutputLength: probe.byteLength }) as Uint8Array;
				let capEnforced = false;
				try {
					mod.inflateRawSync(deflated, { maxOutputLength: probe.byteLength - 1 });
				} catch {
					capEnforced = true;
				}
				if (capEnforced && compareBytes(inflated, probe) === 0) {
					resolvedNativeZlib = mod;
					return resolvedNativeZlib;
				}
			}
		}
	} catch {
		// Fall back to pure-TypeScript RFC 1951 deflate/inflate.
	}
	resolvedNativeZlib = null;
	return null;
}

// ============================================================================
// Pure-TypeScript RFC 1951 bounded deflate-raw / inflate-raw (browser fallback
// and differential parity oracle; strictly enforces maxDecompressedBytes BEFORE
// any over-limit allocation or write).
// ============================================================================

const LENGTH_BASE = [
	3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [
	1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
	8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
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
		const len = lengths[i];
		if (len < 0 || len > maxBits) throw new RangeError("invalid RFC 1951 Huffman code length");
		if (len > 0) counts[len]++;
	}
	let left = 1;
	for (let bits = 1; bits <= maxBits; bits++) {
		left <<= 1;
		left -= counts[bits];
		if (left < 0) throw new TypeError("oversubscribed RFC 1951 Huffman tree");
	}
	// Allow empty or single-symbol distance trees per RFC 1951; reject incomplete non-trivial trees.
	if (left > 0 && numSymbols > 1) {
		let totalCodes = 0;
		for (let b = 1; b <= maxBits; b++) totalCodes += counts[b];
		if (totalCodes > 1 || (totalCodes === 1 && left !== (1 << maxBits) - (1 << (maxBits - 1)))) {
			// Single-symbol length-1 code leaves half the space unused (permitted for distance trees).
			if (!(totalCodes === 1 && counts[1] === 1)) {
				throw new TypeError("incomplete RFC 1951 Huffman tree");
			}
		}
	}
	const offsets = new Int32Array(maxBits + 1);
	let sum = 0;
	for (let bits = 1; bits <= maxBits; bits++) {
		offsets[bits] = sum;
		sum += counts[bits];
	}
	const symbols = new Int32Array(sum);
	for (let sym = 0; sym < numSymbols; sym++) {
		const len = lengths[sym];
		if (len > 0) {
			symbols[offsets[len]++] = sym;
		}
	}
	return { maxBits, counts, symbols };
}

const FIXED_LIT_TABLE: HuffmanTable = ((): HuffmanTable => {
	const lengths = new Int32Array(288);
	for (let i = 0; i <= 143; i++) lengths[i] = 8;
	for (let i = 144; i <= 255; i++) lengths[i] = 9;
	for (let i = 256; i <= 279; i++) lengths[i] = 7;
	for (let i = 280; i <= 287; i++) lengths[i] = 8;
	return buildHuffmanTable(lengths, 288);
})();

const FIXED_DIST_TABLE: HuffmanTable = ((): HuffmanTable => {
	const lengths = new Int32Array(32);
	lengths.fill(5);
	return buildHuffmanTable(lengths, 32);
})();

/**
 * Pure-TypeScript RFC 1951 raw-deflate decompressor enforcing a strict `maxDecompressedBytes`
 * ceiling BEFORE any output allocation or write so crafted zip-bombs fail immediately without OOM.
 */
export function inflateRawBoundedPure(input: Uint8Array, maxDecompressedBytes: number): Uint8Array {
	if (!Number.isSafeInteger(maxDecompressedBytes) || maxDecompressedBytes < 0) {
		throw new RangeError("maxDecompressedBytes must be a non-negative safe integer");
	}
	let bytePos = 0;
	let bitBuf = 0;
	let bitCount = 0;

	const readBits = (n: number): number => {
		while (bitCount < n) {
			if (bytePos >= input.byteLength) throw new TypeError("truncated deflate-raw bitstream");
			bitBuf |= input[bytePos++] << bitCount;
			bitCount += 8;
		}
		const val = bitBuf & ((1 << n) - 1);
		bitBuf >>>= n;
		bitCount -= n;
		return val;
	};

	const decodeSymbol = (table: HuffmanTable): number => {
		if (table === FIXED_DIST_TABLE) return FIXED_DIST_LOOKUP[readBits(5)];
		if (table === FIXED_LIT_TABLE && bytePos + 1 < input.byteLength) {
			// Peek two bytes. Only consume the matched code, never the next
			// block header or a trailing byte. Keep the original tail path.
			const lookahead = bitBuf | ((input[bytePos] | (input[bytePos + 1] << 8)) << bitCount);
			const symbol = FIXED_LIT_LOOKUP[lookahead & 511];
			readBits(FIXED_LIT_BITS[symbol]);
			return symbol;
		}
		let code = 0;
		let first = 0;
		let index = 0;
		for (let len = 1; len <= table.maxBits; len++) {
			code |= readBits(1);
			const count = table.counts[len];
			if (code - count < first) {
				return table.symbols[index + (code - first)];
			}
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
				`archive deflate-raw decompressed size exceeds maxDecompressedBytes (${maxDecompressedBytes})`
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
			// RFC 1951 §3.2.4: skip any remaining bits in current partially-processed byte before stored block.
			bitBuf = 0;
			bitCount = 0;
			if (bytePos + 4 > input.byteLength) throw new TypeError("truncated stored deflate block header");
			const len = input[bytePos] | (input[bytePos + 1] << 8);
			const nlen = input[bytePos + 2] | (input[bytePos + 3] << 8);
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
				for (let i = 0; i < hclen; i++) {
					clLengths[CL_ORDER[i]] = readBits(3);
				}
				const clTable = buildHuffmanTable(clLengths, 19);
				const totalCodes = hlit + hdist;
				const lengths = new Int32Array(totalCodes);
				let idx = 0;
				while (idx < totalCodes) {
					const sym = decodeSymbol(clTable);
					if (sym < 16) {
						lengths[idx++] = sym;
					} else if (sym === 16) {
						if (idx === 0) throw new TypeError("invalid Huffman repeat without prior length");
						const rep = readBits(2) + 3;
						if (idx + rep > totalCodes) throw new TypeError("Huffman code length repeat overflow");
						const prev = lengths[idx - 1];
						for (let r = 0; r < rep; r++) lengths[idx++] = prev;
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
					const matchLen = LENGTH_BASE[lenIdx] + (LENGTH_EXTRA[lenIdx] > 0 ? readBits(LENGTH_EXTRA[lenIdx]) : 0);
					const distSym = decodeSymbol(distTable);
					if (distSym < 0 || distSym >= DIST_BASE.length) throw new TypeError("invalid RFC 1951 distance symbol");
					const dist = DIST_BASE[distSym] + (DIST_EXTRA[distSym] > 0 ? readBits(DIST_EXTRA[distSym]) : 0);
					if (dist > outPos) throw new TypeError("RFC 1951 back-reference exceeds output history");
					ensureCapacity(outPos + matchLen);
					let src = outPos - dist;
					if (matchLen >= 16 && matchLen <= dist) {
						out.copyWithin(outPos, src, src + matchLen);
						outPos += matchLen;
						continue;
					}
					for (let k = 0; k < matchLen; k++) {
						out[outPos++] = out[src++];
					}
				}
			}
		} else {
			throw new TypeError("reserved RFC 1951 deflate block type 3");
		}
	}
	// RFC 1951 permits ignored alignment padding bits in the final byte; only extra trailing bytes are invalid.
	if (bytePos !== input.byteLength) {
		throw new TypeError("trailing data after RFC 1951 deflate-raw stream");
	}
	return out.slice(0, outPos);
}

function reverseBits(code: number, len: number): number {
	let rev = 0;
	for (let i = 0; i < len; i++) {
		rev = (rev << 1) | ((code >>> i) & 1);
	}
	return rev;
}

const FIXED_LIT_CODES = new Uint16Array(288);
const FIXED_LIT_BITS = new Uint8Array(288);
((): void => {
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
const FIXED_LIT_LOOKUP = new Uint16Array(512);
const FIXED_DIST_LOOKUP = new Uint8Array(32);
((): void => {
	for (let i = 0; i < 30; i++) FIXED_DIST_CODES[i] = reverseBits(i, 5);
	for (let sym = 0; sym < 32; sym++) FIXED_DIST_LOOKUP[reverseBits(sym, 5)] = sym;
	for (let sym = 0; sym < 288; sym++) {
		const step = 1 << FIXED_LIT_BITS[sym];
		for (let i = FIXED_LIT_CODES[sym]; i < 512; i += step) FIXED_LIT_LOOKUP[i] = sym;
	}
})();

function deflateRawStoredPure(input: Uint8Array): Uint8Array {
	const blockMax = 65535;
	const blockCount = Math.max(1, Math.ceil(input.byteLength / blockMax));
	const out = new Uint8Array(input.byteLength + blockCount * 5);
	let inPos = 0;
	let outPos = 0;
	for (let b = 0; b < blockCount; b++) {
		const len = Math.min(blockMax, input.byteLength - inPos);
		const isFinal = b === blockCount - 1 ? 1 : 0;
		out[outPos++] = isFinal; // BFINAL | BTYPE=00
		out[outPos++] = len & 0xff;
		out[outPos++] = (len >>> 8) & 0xff;
		const nlen = ~len & 0xffff;
		out[outPos++] = nlen & 0xff;
		out[outPos++] = (nlen >>> 8) & 0xff;
		out.set(input.subarray(inPos, inPos + len), outPos);
		inPos += len;
		outPos += len;
	}
	return out;
}

/**
 * Deterministic pure-TypeScript RFC 1951 raw-deflate compressor (LZ77 with bounded hash-chain +
 * fixed Huffman, falling back to stored blocks if incompressible).
 *
 * Used uniformly across ALL runtimes (Node, browsers, workers) so identical closed-epoch records
 * ALWAYS produce bit-identical `contentChunk` bytes, `segmentDigest`, and RFC 9162 `archiveIndexRoot`
 * regardless of host OS or zlib version.
 */
export function deflateRawPure(input: Uint8Array): Uint8Array {
	const len = input.byteLength;
	if (len === 0) return Uint8Array.of(0x03, 0x00); // BFINAL=1, BTYPE=01, EOB(256)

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

	const hashMask = 0x1fff; // 8192 buckets
	const winMask = 0x7fff; // 32768 window
	const head = new Int32Array(hashMask + 1).fill(-1);
	const prev = new Int32Array(winMask + 1).fill(-1);
	const maxChain = 12;

	const hash3 = (p: number): number => ((input[p] << 10) ^ (input[p + 1] << 5) ^ input[p + 2]) & hashMask;

	let pos = 0;
	while (pos < len) {
		let bestLen = 0;
		let bestDist = 0;
		if (pos + 2 < len) {
			const h = hash3(pos);
			let candidate = head[h];
			prev[pos & winMask] = candidate;
			head[h] = pos;
			const maxMatch = Math.min(258, len - pos);
			let chain = 0;
			while (candidate >= 0 && chain < maxChain) {
				const dist = pos - candidate;
				if (dist < 1 || dist > 32768) break;
				// Fast reject on last byte of current best match before scanning from 0.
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
				const nextCand = prev[candidate & winMask];
				if (nextCand >= candidate) break;
				candidate = nextCand;
				chain++;
			}
		}
		if (bestLen >= 3) {
			let lIdx = 0;
			while (lIdx + 1 < LENGTH_BASE.length && LENGTH_BASE[lIdx + 1] <= bestLen) lIdx++;
			const litSym = 257 + lIdx;
			writeBits(FIXED_LIT_CODES[litSym], FIXED_LIT_BITS[litSym]);
			const lExtra = LENGTH_EXTRA[lIdx];
			if (lExtra > 0) writeBits(bestLen - LENGTH_BASE[lIdx], lExtra);

			let dIdx = 0;
			while (dIdx + 1 < DIST_BASE.length && DIST_BASE[dIdx + 1] <= bestDist) dIdx++;
			writeBits(FIXED_DIST_CODES[dIdx], 5);
			const dExtra = DIST_EXTRA[dIdx];
			if (dExtra > 0) writeBits(bestDist - DIST_BASE[dIdx], dExtra);

			const end = pos + bestLen;
			for (let k = pos + 1; k < end && k + 2 < len; k++) {
				const hk = hash3(k);
				prev[k & winMask] = head[hk];
				head[hk] = k;
			}
			pos = end;
		} else {
			const lit = input[pos++];
			writeBits(FIXED_LIT_CODES[lit], FIXED_LIT_BITS[lit]);
		}
	}
	writeBits(FIXED_LIT_CODES[256], FIXED_LIT_BITS[256]);
	if (bitCount > 0) {
		ensureOut(1);
		out[outPos++] = bitBuf & 0xff;
	}
	const compressed = out.slice(0, outPos);
	const storedMaxSize = len + Math.max(1, Math.ceil(len / 65535)) * 5;
	if (compressed.byteLength <= storedMaxSize) return compressed;
	return deflateRawStoredPure(input);
}

/**
 * Compresses bytes deterministically with RFC 1951 `deflate-raw` so Node and browser runtimes
 * always produce bit-identical `contentChunk` bytes, `segmentDigest`, and RFC 9162 `archiveIndexRoot`.
 * Uses the coarse single-call WASM kernel with automatic pure-TS fallback (`deflateRawPure`).
 */
export function compressDeflateRaw(input: Uint8Array): Uint8Array {
	return deflateRawWasm(input, deflateRawPure);
}

/**
 * Decompresses RFC 1951 `deflate-raw` bytes while strictly enforcing `maxDecompressedBytes` BEFORE
 * over-allocation (defending against zip-bomb payloads) and rejecting trailing garbage bytes.
 */
export function decompressDeflateRawBounded(input: Uint8Array, maxDecompressedBytes: number): Uint8Array {
	if (!Number.isSafeInteger(maxDecompressedBytes) || maxDecompressedBytes < 0) {
		throw new RangeError("maxDecompressedBytes must be a non-negative safe integer");
	}
	const zlib = resolveNativeZlib();
	if (zlib !== null) {
		// Node's zlib requires maxOutputLength >= 1; clamp to 1 and strictly check against maxDecompressedBytes below.
		const res = zlib.inflateRawSync(input, { maxOutputLength: Math.max(1, maxDecompressedBytes), info: true });
		if (res instanceof Uint8Array) {
			if (res.byteLength > maxDecompressedBytes) {
				throw new RangeError(
					`archive deflate-raw decompressed size exceeds maxDecompressedBytes (${maxDecompressedBytes})`
				);
			}
			return copyIsolated(res);
		}
		if (res.buffer.byteLength > maxDecompressedBytes) {
			throw new RangeError(
				`archive deflate-raw decompressed size exceeds maxDecompressedBytes (${maxDecompressedBytes})`
			);
		}
		if (typeof res.engine?.bytesWritten === "number" && res.engine.bytesWritten !== input.byteLength) {
			throw new TypeError("trailing data after RFC 1951 deflate-raw stream");
		}
		return copyIsolated(res.buffer);
	}
	return inflateRawBoundedPure(input, maxDecompressedBytes);
}

// ============================================================================
// Growable Binary Writer / Strict Reader + Varint / ZigZag / RLE Column Codecs
// ============================================================================

class ByteWriter {
	#buf: Uint8Array;
	#pos = 0;

	constructor(initialCapacity = 1024) {
		this.#buf = new Uint8Array(initialCapacity);
	}

	#grow(additional: number): void {
		const needed = this.#pos + additional;
		if (needed <= this.#buf.byteLength) return;
		let next = this.#buf.byteLength;
		while (next < needed) next *= 2;
		const grown = new Uint8Array(next);
		grown.set(this.#buf.subarray(0, this.#pos), 0);
		this.#buf = grown;
	}

	writeU8(value: number): void {
		this.#grow(1);
		this.#buf[this.#pos++] = value & 0xff;
	}

	writeBytes(bytes: Uint8Array): void {
		this.#grow(bytes.byteLength);
		this.#buf.set(bytes, this.#pos);
		this.#pos += bytes.byteLength;
	}

	writeVaruint(value: number): void {
		if (!Number.isSafeInteger(value) || value < 0) {
			throw new RangeError("varuint expects a non-negative safe integer");
		}
		this.#grow(9);
		let v = value;
		while (v >= 0x80) {
			this.#buf[this.#pos++] = v % 0x80 | 0x80;
			v = Math.floor(v / 0x80);
		}
		this.#buf[this.#pos++] = v;
	}

	writeZigZag(value: number): void {
		if (!Number.isSafeInteger(value)) throw new RangeError("zigzag expects a safe integer");
		if (value >= -0x3fff_ffff && value <= 0x3fff_ffff) {
			const u = value >= 0 ? value * 2 : -value * 2 - 1;
			this.writeVaruint(u);
			return;
		}
		// BigInt path covers full [-MAX_SAFE_INTEGER, +MAX_SAFE_INTEGER] without precision loss.
		const bi = BigInt(value);
		let u = bi >= BI_ZERO ? bi * BI_TWO : -bi * BI_TWO - BI_ONE;
		this.#grow(10);
		while (u >= BI_0X80) {
			this.#buf[this.#pos++] = Number(u & BI_0X7F) | 0x80;
			u >>= BI_SEVEN;
		}
		this.#buf[this.#pos++] = Number(u);
	}

	writeRleUint(values: readonly number[]): void {
		let i = 0;
		const n = values.length;
		while (i < n) {
			const v = values[i];
			let run = 1;
			while (i + run < n && values[i + run] === v) run++;
			if (run >= 2) {
				this.writeZigZag(run);
				this.writeVaruint(v);
				i += run;
			} else {
				const start = i;
				i++;
				while (i < n) {
					if (i + 1 < n && values[i] === values[i + 1]) break;
					i++;
				}
				const litCount = i - start;
				this.writeZigZag(-litCount);
				for (let k = start; k < i; k++) this.writeVaruint(values[k]);
			}
		}
	}

	writeRleSigned(values: readonly number[]): void {
		let i = 0;
		const n = values.length;
		while (i < n) {
			const v = values[i];
			let run = 1;
			while (i + run < n && values[i + run] === v) run++;
			if (run >= 2) {
				this.writeZigZag(run);
				this.writeZigZag(v);
				i += run;
			} else {
				const start = i;
				i++;
				while (i < n) {
					if (i + 1 < n && values[i] === values[i + 1]) break;
					i++;
				}
				const litCount = i - start;
				this.writeZigZag(-litCount);
				for (let k = start; k < i; k++) this.writeZigZag(values[k]);
			}
		}
	}

	finish(): Uint8Array {
		return this.#buf.slice(0, this.#pos);
	}
}

class ByteReader {
	readonly #buf: Uint8Array;
	#pos = 0;

	constructor(buf: Uint8Array) {
		this.#buf = buf;
	}

	get offset(): number {
		return this.#pos;
	}

	get remaining(): number {
		return this.#buf.byteLength - this.#pos;
	}

	readU8(): number {
		if (this.#pos >= this.#buf.byteLength) throw new TypeError("columnar archive truncated (u8)");
		return this.#buf[this.#pos++];
	}

	readBytes(length: number): Uint8Array {
		if (!Number.isSafeInteger(length) || length < 0 || length > this.remaining) {
			throw new TypeError("columnar archive truncated (bytes)");
		}
		const slice = this.#buf.subarray(this.#pos, this.#pos + length);
		this.#pos += length;
		return slice;
	}

	readVaruintBigInt(): bigint {
		let result = BI_ZERO;
		let shift = BI_ZERO;
		for (let i = 0; i < 10; i++) {
			if (this.#pos >= this.#buf.byteLength) throw new TypeError("columnar archive truncated (varuint)");
			const byte = this.#buf[this.#pos++];
			if (i > 0 && byte === 0) throw new TypeError("non-canonical varuint encoding");
			result |= BigInt(byte & 0x7f) << shift;
			if ((byte & 0x80) === 0) return result;
			shift += BI_SEVEN;
		}
		throw new TypeError("varuint exceeds maximum width");
	}

	readVaruint(): number {
		const byte = this.#buf[this.#pos];
		if (byte < 128) {
			this.#pos++;
			return byte;
		}
		const bi = this.readVaruintBigInt();
		if (bi > MAX_SAFE_BIGINT) throw new RangeError("varuint exceeds MAX_SAFE_INTEGER");
		return Number(bi);
	}

	readZigZag(): number {
		const byte = this.#buf[this.#pos];
		if (byte < 128) {
			this.#pos++;
			return (byte >>> 1) ^ -(byte & 1);
		}
		const u = this.readVaruintBigInt();
		const signed = (u & BI_ONE) === BI_ZERO ? u >> BI_ONE : -((u + BI_ONE) >> BI_ONE);
		if (signed < -MAX_SAFE_BIGINT || signed > MAX_SAFE_BIGINT) {
			throw new RangeError("zigzag delta exceeds safe integer range");
		}
		return Number(signed);
	}

	readRleUint(expectedCount: number): number[] {
		const out = new Array<number>(expectedCount);
		let filled = 0;
		while (filled < expectedCount) {
			const ctrl = this.readZigZag();
			if (ctrl === 0) throw new TypeError("invalid zero-length RLE run");
			if (ctrl > 0) {
				if (ctrl > expectedCount - filled) throw new TypeError("RLE repeat run exceeds column count");
				const val = this.readVaruint();
				for (let k = 0; k < ctrl; k++) out[filled++] = val;
			} else {
				const litCount = -ctrl;
				if (litCount > expectedCount - filled) throw new TypeError("RLE literal run exceeds column count");
				for (let k = 0; k < litCount; k++) out[filled++] = this.readVaruint();
			}
		}
		return out;
	}

	readRleSigned(expectedCount: number): number[] {
		const out = new Array<number>(expectedCount);
		let filled = 0;
		while (filled < expectedCount) {
			const ctrl = this.readZigZag();
			if (ctrl === 0) throw new TypeError("invalid zero-length RLE run");
			if (ctrl > 0) {
				if (ctrl > expectedCount - filled) throw new TypeError("RLE repeat run exceeds column count");
				const val = this.readZigZag();
				for (let k = 0; k < ctrl; k++) out[filled++] = val;
			} else {
				const litCount = -ctrl;
				if (litCount > expectedCount - filled) throw new TypeError("RLE literal run exceeds column count");
				for (let k = 0; k < litCount; k++) out[filled++] = this.readZigZag();
			}
		}
		return out;
	}
}

// ============================================================================
// Fast Canonical Vertex Preimage Splicer (100% bit-exact with encodeCanonical)
// ============================================================================

function writeVaruintToArray(value: number, target: Uint8Array, offset: number): number {
	let v = value;
	let pos = offset;
	while (v >= 0x80) {
		target[pos++] = v % 0x80 | 0x80;
		v = Math.floor(v / 0x80);
	}
	target[pos++] = v;
	return pos;
}

function varuintWidth(value: number): number {
	let w = 1;
	let v = value;
	while (v >= 0x80) {
		v = Math.floor(v / 0x80);
		w++;
	}
	return w;
}

function isExactRegisteredVertexShape(vertex: Readonly<Record<string, unknown>>): boolean {
	if (!isPlainObject(vertex)) return false;
	const keys = Reflect.ownKeys(vertex);
	const hasSettlementSource = Object.hasOwn(vertex, "settlementSource");
	if (keys.length !== (hasSettlementSource ? 11 : 10)) return false;
	for (let i = 0; i < VERTEX_REQUIRED_KEYS.length; i++) {
		if (!Object.hasOwn(vertex, VERTEX_REQUIRED_KEYS[i])) return false;
	}
	if (
		vertex.kind !== "drp-vertex" ||
		vertex.protocolMajor !== 3 ||
		typeof vertex.objectId !== "string" ||
		vertex.objectId.length < 1 ||
		vertex.objectId.length > 1024 ||
		typeof vertex.epoch !== "number" ||
		!Number.isSafeInteger(vertex.epoch) ||
		vertex.epoch < 0 ||
		typeof vertex.anchor !== "string" ||
		!DIGEST_RE.test(vertex.anchor) ||
		typeof vertex.author !== "string" ||
		vertex.author.length < 1 ||
		vertex.author.length > 1024 ||
		typeof vertex.authorSequence !== "number" ||
		!Number.isSafeInteger(vertex.authorSequence) ||
		vertex.authorSequence < 0 ||
		typeof vertex.logicalTime !== "number" ||
		!Number.isSafeInteger(vertex.logicalTime) ||
		vertex.logicalTime < 1 ||
		!isPlainObject(vertex.operation) ||
		(hasSettlementSource && !isPlainObject(vertex.settlementSource))
	) {
		return false;
	}
	const deps = vertex.dependencies;
	if (!Array.isArray(deps) || deps.length < 1) return false;
	let prev: string | undefined;
	for (let i = 0; i < deps.length; i++) {
		const dep = deps[i];
		if (typeof dep !== "string" || !DIGEST_RE.test(dep)) return false;
		if (prev !== undefined && !(prev < dep)) return false;
		prev = dep;
	}
	return true;
}

/**
 * Splices exact canonical vertex preimage bytes from pre-encoded hoisted components and exact
 * canonical `operation` / optional `settlementSource` bytes in exact `drp-canonical-profile-1` order.
 */
function assembleCanonicalVertexBytes(
	input: Readonly<{
		encEpoch: Uint8Array;
		encAnchor: Uint8Array;
		encAuthor: Uint8Array;
		encObjectId: Uint8Array;
		opBytes: Uint8Array;
		logicalTime: number;
		dependencies: readonly string[];
		authorSequence: number;
		settlementSourceBytes: Uint8Array | null;
	}>
): Uint8Array {
	// Both are checked non-negative safe integers. Multiplying by 2 is exact
	// even when the result exceeds MAX_SAFE_INTEGER since it is always even.
	const encodedTime = input.logicalTime * 2;
	const encodedSeq = input.authorSequence * 2;
	const fieldCount = input.settlementSourceBytes !== null ? 11 : 10;
	const depCount = input.dependencies.length;
	const depArrayHeaderLen = 1 + varuintWidth(depCount);
	// Each 64-char ASCII hex digest encodes as: 0x05 (STRING) + 0x40 (64) + 64 ASCII bytes = 66 bytes.
	const depItemsLen = depCount * 66;

	let total =
		1 + // TAG_OBJECT
		1 + // varuint(10 or 11)
		KEY_KIND.byteLength +
		VAL_KIND_VERTEX.byteLength +
		KEY_EPOCH.byteLength +
		input.encEpoch.byteLength +
		KEY_ANCHOR.byteLength +
		input.encAnchor.byteLength +
		KEY_AUTHOR.byteLength +
		input.encAuthor.byteLength +
		KEY_OBJECT_ID.byteLength +
		input.encObjectId.byteLength +
		KEY_OPERATION.byteLength +
		input.opBytes.byteLength +
		KEY_LOGICAL_TIME.byteLength +
		1 +
		varuintWidth(encodedTime) +
		KEY_DEPENDENCIES.byteLength +
		depArrayHeaderLen +
		depItemsLen +
		KEY_PROTOCOL_MAJOR.byteLength +
		VAL_PROTOCOL_MAJOR_3.byteLength +
		KEY_AUTHOR_SEQUENCE.byteLength +
		1 +
		varuintWidth(encodedSeq);
	if (input.settlementSourceBytes !== null) {
		total += KEY_SETTLEMENT_SOURCE.byteLength + input.settlementSourceBytes.byteLength;
	}

	const out = new Uint8Array(total);
	let p = 0;
	out[p++] = TAG_OBJECT;
	out[p++] = fieldCount;

	out.set(KEY_KIND, p);
	p += KEY_KIND.byteLength;
	out.set(VAL_KIND_VERTEX, p);
	p += VAL_KIND_VERTEX.byteLength;

	out.set(KEY_EPOCH, p);
	p += KEY_EPOCH.byteLength;
	out.set(input.encEpoch, p);
	p += input.encEpoch.byteLength;

	out.set(KEY_ANCHOR, p);
	p += KEY_ANCHOR.byteLength;
	out.set(input.encAnchor, p);
	p += input.encAnchor.byteLength;

	out.set(KEY_AUTHOR, p);
	p += KEY_AUTHOR.byteLength;
	out.set(input.encAuthor, p);
	p += input.encAuthor.byteLength;

	out.set(KEY_OBJECT_ID, p);
	p += KEY_OBJECT_ID.byteLength;
	out.set(input.encObjectId, p);
	p += input.encObjectId.byteLength;

	out.set(KEY_OPERATION, p);
	p += KEY_OPERATION.byteLength;
	out.set(input.opBytes, p);
	p += input.opBytes.byteLength;

	out.set(KEY_LOGICAL_TIME, p);
	p += KEY_LOGICAL_TIME.byteLength;
	out[p++] = TAG_INTEGER;
	p = writeVaruintToArray(encodedTime, out, p);

	out.set(KEY_DEPENDENCIES, p);
	p += KEY_DEPENDENCIES.byteLength;
	out[p++] = TAG_ARRAY;
	p = writeVaruintToArray(depCount, out, p);
	for (let i = 0; i < depCount; i++) {
		const dep = input.dependencies[i];
		out[p++] = 0x05; // TAG_STRING
		out[p++] = 64; // varuint(64)
		for (let c = 0; c < 64; c++) {
			out[p++] = dep.charCodeAt(c);
		}
	}

	out.set(KEY_PROTOCOL_MAJOR, p);
	p += KEY_PROTOCOL_MAJOR.byteLength;
	out.set(VAL_PROTOCOL_MAJOR_3, p);
	p += VAL_PROTOCOL_MAJOR_3.byteLength;

	out.set(KEY_AUTHOR_SEQUENCE, p);
	p += KEY_AUTHOR_SEQUENCE.byteLength;
	out[p++] = TAG_INTEGER;
	p = writeVaruintToArray(encodedSeq, out, p);

	if (input.settlementSourceBytes !== null) {
		out.set(KEY_SETTLEMENT_SOURCE, p);
		p += KEY_SETTLEMENT_SOURCE.byteLength;
		out.set(input.settlementSourceBytes, p);
		p += input.settlementSourceBytes.byteLength;
	}
	return out;
}

// ============================================================================
// Columnar Segment v2 (`drp-columnar-v1`) Encoder & Decoders
// ============================================================================

/**
 * Encodes ordered archive records into split `schemaVersion: 2` (`drp-columnar-v1`) chunks:
 * - `contentChunk`: `deflate-raw` compressed columnar representation (hoisted constants, 32-byte
 *   binary author/anchor/extDep dictionaries, per-author delta-RLE sequences, back-reference DAG deps,
 *   and canonical operation payloads);
 * - `signatureChunk`: raw packed `N × 64 B` Ed25519 signatures kept outside compression and scrollback.
 *
 * Guarantees 100% bit-exact canonical preimage reconstruction (automatically using the per-record
 * raw-preimage fallback column for any non-standard/heterogeneous record shape).
 */
export function encodeColumnarArchiveSegmentChunks(
	input: Readonly<{
		objectId: string;
		epoch: number;
		startOrdinal: number;
		records: readonly ArchiveColumnarFullRecord[];
		maxDecompressedBytes: number;
		forcePureFallback?: boolean | undefined;
	}>
): EncodedColumnarSegmentChunks {
	const { objectId, epoch, startOrdinal, records, maxDecompressedBytes, forcePureFallback } = input;
	if (typeof objectId !== "string" || objectId.length < 1 || objectId.length > 1024) {
		throw new TypeError("columnar archive objectId is invalid");
	}
	if (!Number.isSafeInteger(epoch) || epoch < 0) throw new TypeError("columnar archive epoch is invalid");
	if (!Number.isSafeInteger(startOrdinal) || startOrdinal < 0) {
		throw new TypeError("columnar archive startOrdinal is invalid");
	}
	if (!Number.isSafeInteger(maxDecompressedBytes) || maxDecompressedBytes < 1) {
		throw new RangeError("columnar archive maxDecompressedBytes must be positive");
	}
	if (!Array.isArray(records) || records.length < 1) {
		throw new TypeError("columnar archive requires at least one record");
	}

	const encObjectId = encodeCanonical(objectId);
	const encEpoch = encodeCanonical(epoch);

	// Coarse single-call WASM columnar packer + in-place deterministic deflate-raw (100% bit-exact with pure-TS).
	if (forcePureFallback !== true) {
		const wasmPacked = packColumnarArchiveSegmentWasm({
			objectId,
			epoch,
			startOrdinal,
			records,
			maxDecompressedBytes,
			encObjectId,
			encEpoch,
		});
		if (wasmPacked !== null) return wasmPacked;
	}

	const count = records.length;
	const signatureChunk = new Uint8Array(count * 64);

	const anchorDict: string[] = [];
	const anchorMap = new Map<string, number>();
	const encAnchorCache: Uint8Array[] = [];

	const authorDict: string[] = [];
	const authorMap = new Map<string, number>();
	const encAuthorCache: Uint8Array[] = [];

	const extDepDict: string[] = [];
	const extDepMap = new Map<string, number>();

	const recordDigestToIndex = new Map<string, number>();
	const rawFallbackFlags: number[] = new Array<number>(count);
	const rawFallbackBytesList: Uint8Array[] = [];

	const anchorIndices: number[] = [];
	const authorIndices: number[] = [];
	const authorSeqDeltas: number[] = [];
	const logicalTimeDeltas: number[] = [];
	const depCounts: number[] = [];
	const depRefs: number[] = [];
	const opBytesList: Uint8Array[] = [];
	const opLengths: number[] = [];
	const settlementPresence: number[] = [];
	const settlementBytesList: Uint8Array[] = [];

	const lastAuthorSeq = new Map<number, number>();
	let prevLogicalTime = 0;
	let hasAnySettlementSource = false;
	let hasAnyRawFallback = false;
	let runningBodyBytesLowerBound = 16 + objectId.length;

	const canonicalLimits = { maxBytes: maxDecompressedBytes, maxDepth: 128, maxItems: 1_000_000 };

	for (let i = 0; i < count; i++) {
		const rec = records[i];
		const expectedOrdinal = startOrdinal + i;
		if (rec.ordinal !== expectedOrdinal) {
			throw new TypeError("columnar archive record ordinals must be contiguous");
		}
		if (!DIGEST_RE.test(rec.vertexDigest)) {
			throw new TypeError("columnar archive record vertexDigest is invalid");
		}
		const preimage = copyExactByteCarrier(rec.exactCanonicalPreimageBytes, "columnar preimage", {
			maxBytes: maxDecompressedBytes,
		});
		const sig = copyExactByteCarrier(rec.detachedSignature, "columnar signature", { maxBytes: 64 });
		if (sig.byteLength !== 64) {
			throw new TypeError("columnar archive detachedSignature must be 64 bytes");
		}
		if (hashVertexPreimageHex(preimage, forcePureFallback) !== rec.vertexDigest) {
			throw new TypeError("columnar archive vertexDigest does not match preimage");
		}
		signatureChunk.set(sig, i * 64);

		// Validate canonical vertex identity up front so the builder can NEVER emit an unreadable
		// segment containing a foreign objectId, foreign epoch, or unregistered vertex shape.
		const { value: decoded, exact } = decodeCanonicalExactness(preimage, canonicalLimits);
		if (
			!isPlainObject(decoded) ||
			(!exact && compareBytes(encodeCanonical(decoded, canonicalLimits), preimage) !== 0) ||
			(!(exact && isExactRegisteredVertexShape(decoded)) &&
				compareBytes(vertexCanonicalBytes(decoded), preimage) !== 0) ||
			decoded.kind !== "drp-vertex" ||
			decoded.objectId !== objectId ||
			decoded.epoch !== epoch
		) {
			throw new TypeError("columnar archive record is not a valid vertex for this objectId/epoch");
		}

		// Attempt structured columnar decomposition; fall back to raw canonical bytes only if a valid
		// registered vertex ever differs from the fast spliced representation.
		let usedColumnar = false;
		try {
			if (isExactRegisteredVertexShape(decoded)) {
				const anchor = decoded.anchor as string;
				const author = decoded.author as string;
				const authorSequence = decoded.authorSequence as number;
				const logicalTime = decoded.logicalTime as number;
				const dependencies = decoded.dependencies as readonly string[];
				const opBytes = encodeCanonical(decoded.operation, canonicalLimits);
				const hasSettlement = Object.hasOwn(decoded, "settlementSource");
				const settlementBytes = hasSettlement ? encodeCanonical(decoded.settlementSource, canonicalLimits) : null;

				let anchorIdx = anchorMap.get(anchor);
				if (anchorIdx === undefined) {
					anchorIdx = anchorDict.length;
					anchorDict.push(anchor);
					anchorMap.set(anchor, anchorIdx);
					encAnchorCache.push(encodeCanonical(anchor));
				}
				let authorIdx = authorMap.get(author);
				if (authorIdx === undefined) {
					authorIdx = authorDict.length;
					authorDict.push(author);
					authorMap.set(author, authorIdx);
					encAuthorCache.push(encodeCanonical(author));
				}

				// Belt-and-suspenders bit-exact parity check before committing to columnar representation.
				const rebuilt = assembleCanonicalVertexBytes({
					encEpoch,
					encAnchor: encAnchorCache[anchorIdx],
					encAuthor: encAuthorCache[authorIdx],
					encObjectId,
					opBytes,
					logicalTime,
					dependencies,
					authorSequence,
					settlementSourceBytes: settlementBytes,
				});
				if (compareBytes(rebuilt, preimage) === 0) {
					rawFallbackFlags[i] = 0;
					anchorIndices.push(anchorIdx);
					authorIndices.push(authorIdx);

					const prevSeq = lastAuthorSeq.get(authorIdx) ?? 0;
					authorSeqDeltas.push(authorSequence - prevSeq);
					lastAuthorSeq.set(authorIdx, authorSequence);

					logicalTimeDeltas.push(logicalTime - prevLogicalTime);
					prevLogicalTime = logicalTime;

					depCounts.push(dependencies.length);
					for (let d = 0; d < dependencies.length; d++) {
						const dep = dependencies[d];
						if (dep === anchor) {
							depRefs.push(0);
						} else {
							const backIdx = recordDigestToIndex.get(dep);
							if (backIdx !== undefined && backIdx < i) {
								const backOffset = i - backIdx;
								depRefs.push(backOffset * 2 - 1);
							} else {
								let extIdx = extDepMap.get(dep);
								if (extIdx === undefined) {
									extIdx = extDepDict.length;
									extDepDict.push(dep);
									extDepMap.set(dep, extIdx);
								}
								depRefs.push((extIdx + 1) * 2);
							}
						}
					}

					opLengths.push(opBytes.byteLength);
					opBytesList.push(opBytes);
					runningBodyBytesLowerBound += opBytes.byteLength;
					if (settlementBytes !== null) {
						hasAnySettlementSource = true;
						settlementPresence.push(1);
						settlementBytesList.push(settlementBytes);
						runningBodyBytesLowerBound += settlementBytes.byteLength;
					} else {
						settlementPresence.push(0);
					}
					if (runningBodyBytesLowerBound > maxDecompressedBytes) {
						throw new RangeError(
							`columnar archive uncompressed body exceeds maxDecompressedBytes (${maxDecompressedBytes})`
						);
					}
					usedColumnar = true;
				}
			}
		} catch {
			usedColumnar = false;
		}

		if (!usedColumnar) {
			hasAnyRawFallback = true;
			rawFallbackFlags[i] = 1;
			rawFallbackBytesList.push(preimage);
			runningBodyBytesLowerBound += preimage.byteLength;
			if (runningBodyBytesLowerBound > maxDecompressedBytes) {
				throw new RangeError(
					`columnar archive uncompressed body exceeds maxDecompressedBytes (${maxDecompressedBytes})`
				);
			}
		}
		recordDigestToIndex.set(rec.vertexDigest, i);
	}

	const body = new ByteWriter(Math.min(maxDecompressedBytes, 4096));
	let flags = 0;
	if (hasAnySettlementSource) flags |= FLAG_HAS_SETTLEMENT_SOURCE;
	if (hasAnyRawFallback) flags |= FLAG_HAS_RAW_FALLBACK;
	body.writeU8(flags);
	body.writeVaruint(count);
	body.writeVaruint(startOrdinal);
	body.writeVaruint(epoch);
	const objectIdUtf8 = TEXT_ENCODER.encode(objectId);
	body.writeVaruint(objectIdUtf8.byteLength);
	body.writeBytes(objectIdUtf8);

	// Anchor dictionary (32-byte raw SHA-256 digests).
	body.writeVaruint(anchorDict.length);
	for (let i = 0; i < anchorDict.length; i++) {
		body.writeBytes(hex32ToBytes(anchorDict[i]));
	}

	// Author dictionary (32-byte raw binary for 64-char lowercase hex pubkeys; UTF-8 otherwise).
	body.writeVaruint(authorDict.length);
	for (let i = 0; i < authorDict.length; i++) {
		const author = authorDict[i];
		if (DIGEST_RE.test(author)) {
			body.writeU8(AUTHOR_TAG_HEX32);
			body.writeBytes(hex32ToBytes(author));
		} else {
			body.writeU8(AUTHOR_TAG_UTF8);
			const utf8 = TEXT_ENCODER.encode(author);
			body.writeVaruint(utf8.byteLength);
			body.writeBytes(utf8);
		}
	}

	// External dependency dictionary (32-byte raw SHA-256 digests).
	body.writeVaruint(extDepDict.length);
	for (let i = 0; i < extDepDict.length; i++) {
		body.writeBytes(hex32ToBytes(extDepDict[i]));
	}

	if (hasAnyRawFallback) {
		body.writeRleUint(rawFallbackFlags);
	}

	const columnarCount = anchorIndices.length;
	if (columnarCount > 0) {
		body.writeRleUint(anchorIndices);
		body.writeRleUint(authorIndices);
		body.writeRleSigned(authorSeqDeltas);
		body.writeRleSigned(logicalTimeDeltas);
		body.writeRleUint(depCounts);
		body.writeRleUint(depRefs);
		body.writeRleUint(opLengths);
		for (let i = 0; i < opBytesList.length; i++) {
			body.writeBytes(opBytesList[i]);
		}
		if (hasAnySettlementSource) {
			body.writeRleUint(settlementPresence);
			for (let i = 0; i < settlementBytesList.length; i++) {
				const sb = settlementBytesList[i];
				body.writeVaruint(sb.byteLength);
				body.writeBytes(sb);
			}
		}
	}

	if (hasAnyRawFallback) {
		for (let i = 0; i < rawFallbackBytesList.length; i++) {
			const rb = rawFallbackBytesList[i];
			body.writeVaruint(rb.byteLength);
			body.writeBytes(rb);
		}
	}

	const uncompressedBody = body.finish();
	if (uncompressedBody.byteLength > maxDecompressedBytes) {
		throw new RangeError(
			`columnar archive uncompressed body (${uncompressedBody.byteLength}) exceeds maxDecompressedBytes (${maxDecompressedBytes})`
		);
	}

	const deflated = forcePureFallback === true ? deflateRawPure(uncompressedBody) : compressDeflateRaw(uncompressedBody);
	const framed = new ByteWriter(INTERNAL_COLUMNAR_MAGIC.byteLength + 1 + 9 + deflated.byteLength);
	framed.writeBytes(INTERNAL_COLUMNAR_MAGIC);
	framed.writeU8(CODEC_DEFLATE_RAW);
	framed.writeVaruint(uncompressedBody.byteLength);
	framed.writeBytes(deflated);

	return Object.freeze({
		contentChunk: framed.finish(),
		signatureChunk,
		uncompressedContentBytes: uncompressedBody.byteLength,
	});
}

const DEFAULT_CANONICAL_MAX_BYTES = 256 * 1024 * 1024;
const DEFAULT_CANONICAL_MAX_DEPTH = 128;
const DEFAULT_CANONICAL_MAX_ITEMS = 1_000_000;
const NO_FIELDS: readonly string[] = Object.freeze([]);

/**
 * Validates that a columnar `operation` or `settlementSource` byte slice is an exact
 * canonical plain object within `limits`. Neither field is materialized when the scanner
 * confirms exactness, while custom or tighter limits are forwarded explicitly.
 * @param bytes - Candidate canonical object bytes.
 * @param limits - Canonical decoder resource limits to enforce.
 * @param field - Columnar vertex field label for error diagnostics.
 */
export function checkColumnarObject(
	bytes: Uint8Array,
	limits: Partial<CanonicalLimits>,
	field: "operation" | "settlementSource"
): void {
	const useDefaultScannerLimits =
		(limits.maxDepth === undefined || limits.maxDepth === DEFAULT_CANONICAL_MAX_DEPTH) &&
		(limits.maxItems === undefined || limits.maxItems === DEFAULT_CANONICAL_MAX_ITEMS) &&
		(limits.maxBytes === undefined ||
			(bytes.byteLength <= limits.maxBytes && bytes.byteLength <= DEFAULT_CANONICAL_MAX_BYTES));
	try {
		// Pass undefined limits only when they match the scanner defaults (and maxBytes is
		// already satisfied) to avoid an extra defensive copy on these private slices.
		const scanned = useDefaultScannerLimits
			? scanCanonicalFieldSlices(bytes, NO_FIELDS, NO_FIELDS)
			: scanCanonicalFieldSlices(bytes, NO_FIELDS, NO_FIELDS, limits);
		if (scanned?.exact === true) return;
	} catch (error) {
		// Preserve the decoder's failure order and diagnostics for malformed inputs.
		if (!(error instanceof CanonicalDecodingError)) throw error;
	}
	const { value, exact } = decodeCanonicalExactness(bytes, limits);
	if (!isPlainObject(value) || (!exact && compareBytes(encodeCanonical(value, limits), bytes) !== 0)) {
		throw new TypeError(`columnar vertex ${field} is not a canonical plain object`);
	}
}

/**
 * Decodes ONLY the `contentChunk` (chunk 0) of a `schemaVersion: 2` (`drp-columnar-v1`) segment,
 * enforcing strict `maxDecompressedBytes` zip-bomb defense, canonical validation, and bit-exact
 * vertex preimage reconstruction without requiring `signatureChunk`.
 */
export function decodeColumnarArchiveContentChunk(
	input: Readonly<{
		contentChunk: Uint8Array;
		objectId: string;
		epoch: number;
		startOrdinal: number;
		recordCount: number;
		maxDecompressedBytes: number;
		expectedAnchor?: string | undefined;
	}>
): Readonly<{ records: readonly ArchiveContentRecord[]; allAnchorsMatch: boolean }> {
	const { contentChunk, objectId, epoch, startOrdinal, recordCount, maxDecompressedBytes, expectedAnchor } = input;
	if (!Number.isSafeInteger(maxDecompressedBytes) || maxDecompressedBytes < 1) {
		throw new RangeError("columnar archive maxDecompressedBytes must be positive");
	}
	if (!Number.isSafeInteger(recordCount) || recordCount < 1) {
		throw new TypeError("columnar archive recordCount must be positive");
	}
	if (recordCount > maxDecompressedBytes) {
		throw new RangeError(
			`columnar archive recordCount (${recordCount}) exceeds maxDecompressedBytes (${maxDecompressedBytes})`
		);
	}

	const outer = new ByteReader(contentChunk);
	const magic = outer.readBytes(INTERNAL_COLUMNAR_MAGIC.byteLength);
	if (compareBytes(magic, INTERNAL_COLUMNAR_MAGIC) !== 0) {
		throw new TypeError("invalid drp-columnar-v1 magic header");
	}
	const codec = outer.readU8();
	if (codec !== CODEC_DEFLATE_RAW) {
		throw new TypeError(`unsupported drp-columnar-v1 compression codec: ${codec}`);
	}
	const claimedUncompressedBytes = outer.readVaruint();
	if (claimedUncompressedBytes < 1 || claimedUncompressedBytes > maxDecompressedBytes) {
		throw new RangeError(
			`columnar archive declared decompressed size (${claimedUncompressedBytes}) exceeds maxDecompressedBytes (${maxDecompressedBytes})`
		);
	}
	const compressedPayload = outer.readBytes(outer.remaining);
	if (compressedPayload.byteLength < 1) {
		throw new TypeError("columnar archive compressed payload is empty");
	}

	// Strictly enforce both claimedUncompressedBytes AND maxDecompressedBytes during inflate!
	const inflateCap = Math.min(claimedUncompressedBytes, maxDecompressedBytes);
	const rawBody = decompressDeflateRawBounded(compressedPayload, inflateCap);
	if (rawBody.byteLength !== claimedUncompressedBytes) {
		throw new TypeError("columnar archive decompressed byte length disagrees with header");
	}

	const r = new ByteReader(rawBody);
	const flags = r.readU8();
	if ((flags & ~(FLAG_HAS_SETTLEMENT_SOURCE | FLAG_HAS_RAW_FALLBACK)) !== 0) {
		throw new TypeError("columnar archive contains unknown header flags");
	}
	const hasSettlementSource = (flags & FLAG_HAS_SETTLEMENT_SOURCE) !== 0;
	const hasRawFallback = (flags & FLAG_HAS_RAW_FALLBACK) !== 0;

	const headerCount = r.readVaruint();
	const headerStartOrdinal = r.readVaruint();
	const headerEpoch = r.readVaruint();
	const objectIdLen = r.readVaruint();
	if (objectIdLen < 1 || objectIdLen > 3072) throw new TypeError("columnar archive objectId byte length out of bounds");
	const headerObjectId = TEXT_DECODER.decode(r.readBytes(objectIdLen));

	if (
		headerCount !== recordCount ||
		headerStartOrdinal !== startOrdinal ||
		headerEpoch !== epoch ||
		headerObjectId !== objectId
	) {
		throw new TypeError("columnar archive header metadata disagrees with segment descriptor");
	}
	// Every columnar or raw-fallback record contributes at least 1 payload byte in the remaining
	// decompressed body; reject inflated record counts before allocating any dictionary or RLE column.
	if (recordCount > r.remaining || recordCount > maxDecompressedBytes) {
		throw new RangeError(
			`columnar archive recordCount (${recordCount}) exceeds remaining decompressed body (${r.remaining})`
		);
	}

	const anchorDictLen = r.readVaruint();
	if (anchorDictLen > recordCount || anchorDictLen > Math.floor(r.remaining / 32)) {
		throw new TypeError("columnar archive anchorDict exceeds bounds");
	}
	const anchorDict = new Array<string>(anchorDictLen);
	const encAnchorDict = new Array<Uint8Array>(anchorDictLen);
	for (let i = 0; i < anchorDictLen; i++) {
		const raw32 = r.readBytes(32);
		const aHex = bytes32ToHex(raw32, 0);
		anchorDict[i] = aHex;
		encAnchorDict[i] = encodeCanonical(aHex);
	}

	const authorDictLen = r.readVaruint();
	if (authorDictLen > recordCount || authorDictLen > Math.floor(r.remaining / 2)) {
		throw new TypeError("columnar archive authorDict exceeds bounds");
	}
	const authorDict = new Array<string>(authorDictLen);
	const encAuthorDict = new Array<Uint8Array>(authorDictLen);
	for (let i = 0; i < authorDictLen; i++) {
		const tag = r.readU8();
		let author: string;
		if (tag === AUTHOR_TAG_HEX32) {
			author = bytes32ToHex(r.readBytes(32), 0);
		} else if (tag === AUTHOR_TAG_UTF8) {
			const aLen = r.readVaruint();
			// Registry caps author at 1,024 UTF-16 code units (at most 3,072 UTF-8 bytes).
			if (aLen < 1 || aLen > 3072) throw new TypeError("columnar archive author byte length out of bounds");
			author = TEXT_DECODER.decode(r.readBytes(aLen));
			if (author.length < 1 || author.length > 1024) {
				throw new TypeError("columnar archive author UTF-16 length out of bounds");
			}
			if (DIGEST_RE.test(author)) {
				throw new TypeError("non-canonical UTF-8 author encoding for 64-char hex pubkey");
			}
		} else {
			throw new TypeError("unknown authorDict entry tag");
		}
		authorDict[i] = author;
		encAuthorDict[i] = encodeCanonical(author);
	}

	const extDepDictLen = r.readVaruint();
	if (extDepDictLen > Math.floor(r.remaining / 32)) {
		throw new TypeError("columnar archive extDepDict exceeds remaining body bytes");
	}
	const extDepDict = new Array<string>(extDepDictLen);
	for (let i = 0; i < extDepDictLen; i++) {
		extDepDict[i] = bytes32ToHex(r.readBytes(32), 0);
	}

	let rawFallbackFlags: number[] | null = null;
	let fallbackCount = 0;
	if (hasRawFallback) {
		rawFallbackFlags = r.readRleUint(recordCount);
		for (let i = 0; i < recordCount; i++) {
			const f = rawFallbackFlags[i];
			if (f !== 0 && f !== 1) throw new TypeError("invalid rawFallback flag value");
			if (f === 1) fallbackCount++;
		}
		if (fallbackCount === 0) throw new TypeError("rawFallback flag set with zero fallback records");
	}
	const columnarCount = recordCount - fallbackCount;

	let anchorIndices: number[] = [];
	let authorIndices: number[] = [];
	let authorSeqDeltas: number[] = [];
	let logicalTimeDeltas: number[] = [];
	let depCounts: number[] = [];
	let depRefs: number[] = [];
	let opLengths: number[] = [];
	let opBlob: Uint8Array = new Uint8Array(0);
	let settlementPresence: number[] = [];
	let settlementCursor = 0;
	const settlementSlices: Uint8Array[] = [];

	if (columnarCount > 0) {
		if (anchorDictLen === 0 || authorDictLen === 0) {
			throw new TypeError("columnar archive missing anchorDict or authorDict entries");
		}
		anchorIndices = r.readRleUint(columnarCount);
		authorIndices = r.readRleUint(columnarCount);
		authorSeqDeltas = r.readRleSigned(columnarCount);
		logicalTimeDeltas = r.readRleSigned(columnarCount);
		depCounts = r.readRleUint(columnarCount);
		let totalDeps = 0;
		for (let i = 0; i < columnarCount; i++) {
			const dc = depCounts[i];
			if (dc < 1) throw new TypeError("columnar vertex must have at least one dependency");
			totalDeps += dc;
			if (totalDeps > maxDecompressedBytes) throw new RangeError("columnar dependency count exceeds bound");
		}
		depRefs = r.readRleUint(totalDeps);
		opLengths = r.readRleUint(columnarCount);
		let totalOpBytes = 0;
		for (let i = 0; i < columnarCount; i++) {
			const ol = opLengths[i];
			if (ol < 1 || ol > maxDecompressedBytes - totalOpBytes) {
				throw new TypeError("columnar operation length out of bounds");
			}
			totalOpBytes += ol;
		}
		opBlob = r.readBytes(totalOpBytes);
		if (hasSettlementSource) {
			settlementPresence = r.readRleUint(columnarCount);
			let presentCount = 0;
			for (let i = 0; i < columnarCount; i++) {
				const sp = settlementPresence[i];
				if (sp !== 0 && sp !== 1) throw new TypeError("invalid settlementSource presence flag");
				if (sp === 1) presentCount++;
			}
			if (presentCount === 0) throw new TypeError("settlementSource flag set with zero entries");
			for (let i = 0; i < presentCount; i++) {
				const sLen = r.readVaruint();
				if (sLen < 1) throw new TypeError("empty settlementSource bytes");
				settlementSlices.push(r.readBytes(sLen));
			}
		}
	} else if (hasSettlementSource) {
		throw new TypeError("settlementSource flag set with zero columnar records");
	}

	const rawFallbackSlices: Uint8Array[] = [];
	if (hasRawFallback) {
		for (let i = 0; i < fallbackCount; i++) {
			const rLen = r.readVaruint();
			if (rLen < 1) throw new TypeError("empty rawFallback bytes");
			rawFallbackSlices.push(r.readBytes(rLen));
		}
	}

	if (r.remaining !== 0) {
		throw new TypeError("columnar archive contains trailing bytes after columns");
	}

	const encObjectId = encodeCanonical(objectId);
	const encEpoch = encodeCanonical(epoch);
	const canonicalLimits = { maxBytes: maxDecompressedBytes, maxDepth: 128, maxItems: 1_000_000 };

	const records = new Array<ArchiveContentRecord>(recordCount);
	const decodedDigests = new Array<string>(recordCount);
	const lastAuthorSeq = new Map<number, number>();
	let prevLogicalTime = 0;
	let colIdx = 0;
	let depCursor = 0;
	let opOffset = 0;
	let fallbackCursor = 0;
	let allAnchorsMatch = true;

	for (let i = 0; i < recordCount; i++) {
		const expectedOrdinal = startOrdinal + i;
		if (rawFallbackFlags !== null && rawFallbackFlags[i] === 1) {
			const rawSlice = copyIsolated(rawFallbackSlices[fallbackCursor++]);
			const { value: vertex, exact } = decodeCanonicalExactness(rawSlice, canonicalLimits);
			if (
				!isPlainObject(vertex) ||
				(!exact && compareBytes(encodeCanonical(vertex, canonicalLimits), rawSlice) !== 0) ||
				(!(exact && isExactRegisteredVertexShape(vertex)) &&
					compareBytes(vertexCanonicalBytes(vertex), rawSlice) !== 0) ||
				vertex.kind !== "drp-vertex" ||
				vertex.objectId !== objectId ||
				vertex.epoch !== epoch
			) {
				throw new TypeError("archived original source identity mismatch");
			}
			if (expectedAnchor !== undefined && vertex.anchor !== expectedAnchor) {
				allAnchorsMatch = false;
			}
			const vertexDigest = hashVertexPreimageHex(rawSlice);
			decodedDigests[i] = vertexDigest;
			records[i] = Object.freeze({
				ordinal: expectedOrdinal,
				vertexDigest,
				exactCanonicalPreimageBytes: rawSlice,
			});
			continue;
		}

		const c = colIdx++;
		const anchorIdx = anchorIndices[c];
		const authorIdx = authorIndices[c];
		if (anchorIdx >= anchorDictLen || authorIdx >= authorDictLen) {
			throw new TypeError("columnar dictionary index out of range");
		}
		const anchor = anchorDict[anchorIdx];
		if (expectedAnchor !== undefined && anchor !== expectedAnchor) {
			allAnchorsMatch = false;
		}

		const prevSeq = lastAuthorSeq.get(authorIdx) ?? 0;
		// Both operands are checked safe integers. An out-of-range sum cannot round
		// into the safe range because ±2^53 are exactly representable.
		const authorSequence = prevSeq + authorSeqDeltas[c];
		if (!Number.isSafeInteger(authorSequence) || authorSequence < 0) {
			throw new TypeError("columnar authorSequence out of valid safe integer range");
		}
		lastAuthorSeq.set(authorIdx, authorSequence);

		const logicalTime = prevLogicalTime + logicalTimeDeltas[c];
		if (!Number.isSafeInteger(logicalTime) || logicalTime < 1) {
			throw new TypeError("columnar logicalTime out of valid safe integer range");
		}
		prevLogicalTime = logicalTime;

		const dc = depCounts[c];
		const dependencies = new Array<string>(dc);
		let prevDep: string | undefined;
		for (let d = 0; d < dc; d++) {
			const code = depRefs[depCursor++];
			let dep: string;
			if (code === 0) {
				dep = anchor;
			} else if ((code & 1) === 1) {
				const backOffset = (code + 1) / 2;
				if (!Number.isSafeInteger(backOffset) || backOffset < 1 || backOffset > i) {
					throw new TypeError("columnar dependency back-reference out of range");
				}
				dep = decodedDigests[i - backOffset];
			} else {
				const extIdx = code / 2 - 1;
				if (!Number.isSafeInteger(extIdx) || extIdx < 0 || extIdx >= extDepDictLen) {
					throw new TypeError("columnar external dependency index out of range");
				}
				dep = extDepDict[extIdx];
			}
			if (prevDep !== undefined && !(prevDep < dep)) {
				throw new TypeError("columnar vertex dependencies are not strictly sorted and unique");
			}
			prevDep = dep;
			dependencies[d] = dep;
		}

		const opLen = opLengths[c];
		const opBytes = opBlob.subarray(opOffset, opOffset + opLen);
		opOffset += opLen;
		checkColumnarObject(opBytes, canonicalLimits, "operation");

		let settlementSourceBytes: Uint8Array | null = null;
		if (hasSettlementSource && settlementPresence[c] === 1) {
			settlementSourceBytes = settlementSlices[settlementCursor++];
			checkColumnarObject(settlementSourceBytes, canonicalLimits, "settlementSource");
		}

		const preimage = assembleCanonicalVertexBytes({
			encEpoch,
			encAnchor: encAnchorDict[anchorIdx],
			encAuthor: encAuthorDict[authorIdx],
			encObjectId,
			opBytes,
			logicalTime,
			dependencies,
			authorSequence,
			settlementSourceBytes,
		});
		const vertexDigest = hashVertexPreimageHex(preimage);
		decodedDigests[i] = vertexDigest;
		records[i] = Object.freeze({
			ordinal: expectedOrdinal,
			vertexDigest,
			exactCanonicalPreimageBytes: preimage,
		});
	}

	return Object.freeze({ records: Object.freeze(records), allAnchorsMatch });
}

/**
 * Decodes BOTH `contentChunk` (chunk 0) and `signatureChunk` (chunk 1) of a `schemaVersion: 2`
 * (`drp-columnar-v1`) segment, returning full `ArchiveColumnarFullRecord` entries with bit-exact
 * canonical preimages and genuine 64-byte Ed25519 signatures.
 */
export function decodeColumnarArchiveSegmentChunks(
	input: Readonly<{
		contentChunk: Uint8Array;
		signatureChunk: Uint8Array;
		objectId: string;
		epoch: number;
		startOrdinal: number;
		recordCount: number;
		maxDecompressedBytes: number;
		expectedAnchor?: string | undefined;
	}>
): Readonly<{ records: readonly ArchiveColumnarFullRecord[]; allAnchorsMatch: boolean }> {
	const expectedSigBytes = input.recordCount * 64;
	if (input.signatureChunk.byteLength !== expectedSigBytes) {
		throw new TypeError(
			`columnar signatureChunk byteLength (${input.signatureChunk.byteLength}) does not match recordCount * 64 (${expectedSigBytes})`
		);
	}
	const { records: contentRecords, allAnchorsMatch } = decodeColumnarArchiveContentChunk(input);
	const fullRecords = new Array<ArchiveColumnarFullRecord>(contentRecords.length);
	for (let i = 0; i < contentRecords.length; i++) {
		const rec = contentRecords[i];
		// Explicitly copy into an owned plain Uint8Array (Node Buffer.slice() shares underlying memory).
		const sig = copyIsolated(input.signatureChunk.subarray(i * 64, (i + 1) * 64));
		fullRecords[i] = Object.freeze({
			ordinal: rec.ordinal,
			vertexDigest: rec.vertexDigest,
			exactCanonicalPreimageBytes: rec.exactCanonicalPreimageBytes,
			detachedSignature: sig,
		});
	}
	return Object.freeze({ records: Object.freeze(fullRecords), allAnchorsMatch });
}
