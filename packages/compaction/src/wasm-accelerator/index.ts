import { sha512 as nobleSha512 } from "@noble/hashes/sha2";
import { verifyEd25519Async } from "@ts-drp/protocol-v3/internal/received-vertex-authentication";

import { BULK_WASM_BASE64, BULK_WASM_BYTE_LENGTH, BULK_WASM_SHA256 } from "./bulk-wasm-bytes.js";
import {
	ED25519_BATCH_WASM_BACKEND,
	ED25519_BATCH_WASM_BASE64,
	ED25519_BATCH_WASM_BYTE_LENGTH,
	ED25519_BATCH_WASM_GZIP_BYTE_LENGTH,
	ED25519_BATCH_WASM_SHA256,
} from "./ed25519-batch-wasm-bytes.js";

/** Hard ceiling on a single WASM deflate-raw input buffer (8 MiB, prevents unbounded linear-memory growth). */
export const MAX_WASM_DEFLATE_INPUT_BYTES = 8 * 1024 * 1024;
/** Hard ceiling on a single WASM columnar segment pack scratch slab (16 MiB). */
export const MAX_WASM_COLUMNAR_SLAB_BYTES = 16 * 1024 * 1024;
/** Hard ceiling on records packed in a single coarse WASM columnar call. */
export const MAX_WASM_COLUMNAR_RECORDS = 4096;
/** Hard ceiling on signatures verified in a single coarse WASM Ed25519 batch call. */
export const MAX_WASM_ED25519_BATCH_SIZE = 4096;
/** Default minimum batch size to engage coarse WASM Ed25519 multi-scalar batch verification. */
export const DEFAULT_ED25519_MIN_BATCH_SIZE = 16;

export {
	BULK_WASM_BYTE_LENGTH,
	BULK_WASM_SHA256,
	ED25519_BATCH_WASM_BACKEND,
	ED25519_BATCH_WASM_BYTE_LENGTH,
	ED25519_BATCH_WASM_GZIP_BYTE_LENGTH,
	ED25519_BATCH_WASM_SHA256,
};

const PACK_ERR_FALLBACK_TO_TS = -2;
const PACK_ERR_DIGEST_MISMATCH = -3;
const PACK_ERR_MAX_DECOMP_EXCEEDED = -4;

const TEXT_ENCODER = new TextEncoder();

/** p = 2^255 - 19, little-endian. */
const P_LE: readonly number[] = [0xed, ...new Array<number>(30).fill(0xff), 0x7f];
/** L = 2^252 + 27742317777372353535851937790883648493, little-endian. */
const L_LE: readonly number[] = [
	0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14, 0, 0, 0, 0, 0, 0, 0,
	0, 0, 0, 0, 0, 0, 0, 0, 0x10,
];
/** All 8 small-order torsion points on Ed25519 (strict canonical encodings, hex). */
const SMALL_ORDER_HEX: readonly string[] = [
	"0100000000000000000000000000000000000000000000000000000000000000",
	"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
	"0000000000000000000000000000000000000000000000000000000000000000",
	"0000000000000000000000000000000000000000000000000000000000000080",
	"c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
	"c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
	"26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
	"26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
];

function latin1OfHex(hex: string): string {
	let out = "";
	for (let i = 0; i < hex.length; i += 2) {
		out += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16));
	}
	return out;
}

function latin1Range(bytes: Uint8Array, start: number, len: number): string {
	let out = "";
	for (let i = 0; i < len; i++) {
		out += String.fromCharCode(bytes[start + i] ?? 0);
	}
	return out;
}

const SMALL_ORDER_LATIN1 = new Set(SMALL_ORDER_HEX.map(latin1OfHex));
const SMALL_ORDER_PREFIX = new Uint8Array(256);
for (const point of SMALL_ORDER_LATIN1) SMALL_ORDER_PREFIX[point.charCodeAt(0)] = 1;

function isSmallOrder(bytes: Uint8Array): boolean {
	// A full match requires a matching first byte. Build a string only for candidates.
	return SMALL_ORDER_PREFIX[bytes[0] ?? 0] === 1 && SMALL_ORDER_LATIN1.has(latin1Range(bytes, 0, 32));
}

interface BulkWasmExports {
	hashVertexPreimage32(preimagePtr: number, preimageLen: number, out32Ptr: number): void;
	readonly memory: WebAssembly.Memory;
	getScratchBase(): number;
	ensureScratchBytes(neededBytes: number, maxAllowedBytes: number): number;
	deflateRawFixedWasm(inPtr: number, inLen: number, outPtr: number, outCap: number): number;
	packColumnarSegmentWasm(
		metaPtr: number,
		recTablePtr: number,
		bodyScratchPtr: number,
		outPtr: number,
		outCap: number
	): number;
	getLastUncompressedBodyLen(): number;
}

interface Ed25519BatchWasmExports {
	readonly memory: WebAssembly.Memory;
	alloc_buf(len: number): number;
	free_buf(ptr: number, len: number): void;
	verify_ed25519_batch(entriesPtr: number, count: number, seedPtr: number): number;
}

let cachedWasm: BulkWasmExports | null | undefined;
let cachedEd25519BatchWasm: Ed25519BatchWasmExports | null | undefined;

function decodeBase64Pure(b64: string): Uint8Array<ArrayBuffer> {
	if (typeof globalThis.atob === "function") {
		const bin = globalThis.atob(b64);
		const out = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
		return out;
	}
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	const lut = new Int8Array(128).fill(-1);
	for (let i = 0; i < alphabet.length; i++) lut[alphabet.charCodeAt(i)] = i;
	let pad = 0;
	if (b64.endsWith("==")) pad = 2;
	else if (b64.endsWith("=")) pad = 1;
	const outLen = ((b64.length * 3) >> 2) - pad;
	const out = new Uint8Array(outLen);
	let o = 0;
	for (let i = 0; i < b64.length; i += 4) {
		const a = lut[b64.charCodeAt(i)] ?? 0;
		const b = lut[b64.charCodeAt(i + 1)] ?? 0;
		const c = b64.charCodeAt(i + 2) === 61 ? 0 : (lut[b64.charCodeAt(i + 2)] ?? 0);
		const d = b64.charCodeAt(i + 3) === 61 ? 0 : (lut[b64.charCodeAt(i + 3)] ?? 0);
		const triple = (a << 18) | (b << 12) | (c << 6) | d;
		if (o < outLen) out[o++] = (triple >>> 16) & 0xff;
		if (o < outLen) out[o++] = (triple >>> 8) & 0xff;
		if (o < outLen) out[o++] = triple & 0xff;
	}
	return out;
}

function getWasmAccelerator(): BulkWasmExports | null {
	if (cachedWasm !== undefined) return cachedWasm;
	try {
		if (typeof WebAssembly !== "object" || typeof WebAssembly.Module !== "function") {
			cachedWasm = null;
			return null;
		}
		const bytes = decodeBase64Pure(BULK_WASM_BASE64);
		if (bytes.byteLength !== BULK_WASM_BYTE_LENGTH) {
			cachedWasm = null;
			return null;
		}
		const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
		const mod = new WebAssembly.Module(buffer);
		const inst = new WebAssembly.Instance(mod, {
			env: {
				abort: (): void => {
					throw new Error("bulk WASM accelerator aborted");
				},
			},
		});
		const exp = inst.exports as unknown as Partial<BulkWasmExports>;
		if (
			exp.memory instanceof WebAssembly.Memory &&
			typeof exp.ensureScratchBytes === "function" &&
			typeof exp.deflateRawFixedWasm === "function" &&
			typeof exp.packColumnarSegmentWasm === "function" &&
			typeof exp.getLastUncompressedBodyLen === "function"
		) {
			cachedWasm = exp as BulkWasmExports;
			return cachedWasm;
		}
	} catch {
		// Graceful fallback to pure-TS when WebAssembly instantiation fails or is blocked by CSP.
	}
	cachedWasm = null;
	return null;
}

function getEd25519BatchWasm(): Ed25519BatchWasmExports | null {
	if (cachedEd25519BatchWasm !== undefined) return cachedEd25519BatchWasm;
	try {
		if (typeof WebAssembly !== "object" || typeof WebAssembly.Module !== "function") {
			cachedEd25519BatchWasm = null;
			return null;
		}
		const bytes = decodeBase64Pure(ED25519_BATCH_WASM_BASE64);
		if (bytes.byteLength !== ED25519_BATCH_WASM_BYTE_LENGTH) {
			cachedEd25519BatchWasm = null;
			return null;
		}
		const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
		const mod = new WebAssembly.Module(buffer);
		const inst = new WebAssembly.Instance(mod, {});
		const exp = inst.exports as unknown as Partial<Ed25519BatchWasmExports>;
		if (
			exp.memory instanceof WebAssembly.Memory &&
			typeof exp.alloc_buf === "function" &&
			typeof exp.free_buf === "function" &&
			typeof exp.verify_ed25519_batch === "function"
		) {
			cachedEd25519BatchWasm = exp as Ed25519BatchWasmExports;
			return cachedEd25519BatchWasm;
		}
	} catch {
		// Graceful fallback to per-signature strict verification when WebAssembly is unavailable or blocked by CSP.
	}
	cachedEd25519BatchWasm = null;
	return null;
}

/**
 * Returns true if the coarse-grained bulk WASM accelerator instantiated cleanly on this host.
 */
export function isWasmAcceleratorAvailable(): boolean {
	return getWasmAccelerator() !== null;
}

/**
 * Returns true if the audited Rust `ed25519-zebra` WASM batch verifier instantiated cleanly on this host.
 * @returns Whether the embedded Rust Ed25519 batch WASM module is available.
 */
export function isEd25519BatchWasmAvailable(): boolean {
	return getEd25519BatchWasm() !== null;
}

/**
 * Coarse single-call deterministic RFC 1951 raw-deflate accelerated via WASM linear memory.
 * Guarantees 100% bit-for-bit identical output to pure-TS `deflateRawPure` on every input,
 * falling back cleanly to `pureFallback` when WASM is unavailable or input exceeds `MAX_WASM_DEFLATE_INPUT_BYTES`.
 */
export function deflateRawWasm(
	input: Uint8Array,
	pureFallback: (bytes: Uint8Array) => Uint8Array,
	options?: Readonly<{ maxInputBytes?: number | undefined; forcePureFallback?: boolean | undefined }>
): Uint8Array {
	const len = input.byteLength;
	if (len === 0) return Uint8Array.of(0x03, 0x00);

	const maxInputBytes = options?.maxInputBytes ?? MAX_WASM_DEFLATE_INPUT_BYTES;
	if (!Number.isSafeInteger(maxInputBytes) || maxInputBytes < 1 || maxInputBytes > MAX_WASM_DEFLATE_INPUT_BYTES) {
		throw new RangeError(`maxInputBytes must be a safe integer in 1..${MAX_WASM_DEFLATE_INPUT_BYTES}`);
	}
	if (options?.forcePureFallback === true || len > maxInputBytes) {
		return pureFallback(input);
	}

	const wasm = getWasmAccelerator();
	if (wasm === null) return pureFallback(input);

	const storedMaxSize = len + Math.max(1, Math.ceil(len / 65535)) * 5;
	const outCap = storedMaxSize + 16;
	const alignedInLen = Math.ceil(len / 8) * 8;
	const needed = alignedInLen + outCap;
	const maxSlab = maxInputBytes + maxInputBytes + Math.ceil(maxInputBytes / 65535) * 5 + 128;
	if (needed > Math.min(maxSlab, MAX_WASM_COLUMNAR_SLAB_BYTES)) return pureFallback(input);

	const base = wasm.ensureScratchBytes(needed, Math.min(maxSlab, MAX_WASM_COLUMNAR_SLAB_BYTES));
	if (base === 0) return pureFallback(input);

	const inPtr = base;
	const outPtr = base + alignedInLen;

	const memU8 = new Uint8Array(wasm.memory.buffer);
	memU8.set(input, inPtr);

	const outLen = wasm.deflateRawFixedWasm(inPtr, len, outPtr, outCap);
	if (outLen < 0) return pureFallback(input);

	const memAfter = new Uint8Array(wasm.memory.buffer);
	return memAfter.slice(outPtr, outPtr + outLen);
}

// ============================================================================
// Fast Exact Byte Carrier Check (matches `copyExactByteCarrier` contract)
// ============================================================================

function requireIntrinsicGetter(target: object, property: string): () => unknown {
	const getter = Object.getOwnPropertyDescriptor(target, property)?.get;
	if (getter === undefined) {
		throw new TypeError(`missing intrinsic getter ${property}`);
	}
	return getter;
}

const intrinsicUint8ArrayPrototype = Uint8Array.prototype;
const intrinsicArrayBufferPrototype = ArrayBuffer.prototype;
const intrinsicTypedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const intrinsicTypedArrayByteLengthGetter = requireIntrinsicGetter(intrinsicTypedArrayPrototype, "byteLength");
const intrinsicTypedArrayByteOffsetGetter = requireIntrinsicGetter(intrinsicTypedArrayPrototype, "byteOffset");
const intrinsicTypedArrayBufferGetter = requireIntrinsicGetter(intrinsicTypedArrayPrototype, "buffer");
const intrinsicArrayBufferByteLengthGetter = requireIntrinsicGetter(intrinsicArrayBufferPrototype, "byteLength");
const intrinsicArrayBufferResizableGetter = Object.getOwnPropertyDescriptor(
	intrinsicArrayBufferPrototype,
	"resizable"
)?.get;
const VIEW_OVERRIDES = ["buffer", "byteLength", "byteOffset", "length"] as const;

function isExactByteCarrierFast(value: unknown, maxBytes: number): value is Uint8Array {
	if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== intrinsicUint8ArrayPrototype) {
		return false;
	}
	for (let i = 0; i < VIEW_OVERRIDES.length; i++) {
		if (Object.hasOwn(value, VIEW_OVERRIDES[i])) return false;
	}
	try {
		const byteLength = Reflect.apply(intrinsicTypedArrayByteLengthGetter, value, []) as number;
		const byteOffset = Reflect.apply(intrinsicTypedArrayByteOffsetGetter, value, []) as number;
		const buffer = Reflect.apply(intrinsicTypedArrayBufferGetter, value, []) as unknown;
		if (
			buffer === null ||
			typeof buffer !== "object" ||
			Object.getPrototypeOf(buffer) !== intrinsicArrayBufferPrototype
		) {
			return false;
		}
		const bufferByteLength = Reflect.apply(intrinsicArrayBufferByteLengthGetter, buffer, []) as number;
		const resizable =
			intrinsicArrayBufferResizableGetter === undefined
				? false
				: (Reflect.apply(intrinsicArrayBufferResizableGetter, buffer, []) as boolean);
		return (
			byteLength > 0 && byteLength <= maxBytes && byteOffset === 0 && byteLength === bufferByteLength && !resizable
		);
	} catch {
		return false;
	}
}

const HEX_VAL = new Int8Array(128).fill(-1);
for (let c = 48; c <= 57; c++) HEX_VAL[c] = c - 48;
for (let c = 97; c <= 102; c++) HEX_VAL[c] = c - 97 + 10;

function writeHex64To32(hex: string, dst: Uint8Array, dstOffset: number): boolean {
	if (hex.length !== 64) return false;
	for (let i = 0; i < 32; i++) {
		const c0 = hex.charCodeAt(i << 1);
		const c1 = hex.charCodeAt((i << 1) + 1);
		if (c0 >= 128 || c1 >= 128) return false;
		const hi = HEX_VAL[c0];
		const lo = HEX_VAL[c1];
		if ((hi | lo) < 0) return false;
		dst[dstOffset + i] = (hi << 4) | lo;
	}
	return true;
}

const MAX_WASM_VERTEX_BYTES = 8 * 1024;
const DIGEST_HEX_BYTES = Array.from({ length: 256 }, (_, value) => value.toString(16).padStart(2, "0"));

/**
 * Hash a private reconstructed vertex with the packer's domain prefix and length framing.
 * Only the hex string leaves this call. The scratch buffer is reused by all WASM operations.
 * @param bytes - A private canonical vertex preimage.
 * @returns The lowercase digest, or null if the caller should use the portable hash.
 */
export function digestReconstructedVertexWasm(bytes: Uint8Array): string | null {
	const len = bytes.byteLength;
	if (len === 0 || len > MAX_WASM_VERTEX_BYTES) return null;
	const wasm = getWasmAccelerator();
	if (wasm === null || typeof wasm.hashVertexPreimage32 !== "function") return null;
	try {
		const base = wasm.ensureScratchBytes(len + 32, MAX_WASM_VERTEX_BYTES + 32);
		if (base === 0) return null;
		const memory = new Uint8Array(wasm.memory.buffer);
		memory.set(bytes, base);
		const out = base + len;
		wasm.hashVertexPreimage32(base, len, out);
		const memAfter = memory.buffer === wasm.memory.buffer ? memory : new Uint8Array(wasm.memory.buffer);
		let digest = "";
		for (let i = 0; i < 32; i++) digest += DIGEST_HEX_BYTES[memAfter[out + i]];
		return digest;
	} catch {
		return null;
	}
}

export interface ColumnarPackWasmRecordInput {
	readonly ordinal: number;
	readonly vertexDigest: string;
	readonly exactCanonicalPreimageBytes: Uint8Array;
	readonly detachedSignature: Uint8Array;
}

export interface ColumnarPackWasmResult {
	readonly contentChunk: Uint8Array;
	readonly signatureChunk: Uint8Array;
	readonly uncompressedContentBytes: number;
}

/**
 * Coarse single-call WASM columnar segment packer (`drp-columnar-v1`) + SHA-256 vertex digest
 * authentication + deterministic RFC 1951 deflate-raw.
 *
 * Returns `null` whenever pure-TS fallback should execute (WASM unavailable, record count > 4096,
 * exotic byte carrier, non-standard vertex shape, or exotic canonical tags) so 100% of error
 * semantics and edge-case rawFallback behavior remain identical to pure-TS.
 */
export function packColumnarArchiveSegmentWasm(
	input: Readonly<{
		objectId: string;
		epoch: number;
		startOrdinal: number;
		records: readonly ColumnarPackWasmRecordInput[];
		maxDecompressedBytes: number;
		encObjectId: Uint8Array;
		encEpoch: Uint8Array;
	}>
): ColumnarPackWasmResult | null {
	const wasm = getWasmAccelerator();
	if (wasm === null) return null;

	const { objectId, epoch, startOrdinal, records, maxDecompressedBytes, encObjectId, encEpoch } = input;
	const count = records.length;
	if (count < 1 || count > MAX_WASM_COLUMNAR_RECORDS || maxDecompressedBytes < 1) {
		return null;
	}

	let totalPreimageBytes = 0;
	for (let i = 0; i < count; i++) {
		const rec = records[i];
		if (rec.ordinal !== startOrdinal + i) return null;
		if (typeof rec.vertexDigest !== "string" || rec.vertexDigest.length !== 64) return null;
		if (
			!isExactByteCarrierFast(rec.exactCanonicalPreimageBytes, maxDecompressedBytes) ||
			!isExactByteCarrierFast(rec.detachedSignature, 64) ||
			rec.detachedSignature.byteLength !== 64
		) {
			return null;
		}
		totalPreimageBytes += rec.exactCanonicalPreimageBytes.byteLength;
		if (totalPreimageBytes > MAX_WASM_COLUMNAR_SLAB_BYTES) return null;
	}

	if (maxDecompressedBytes > MAX_WASM_COLUMNAR_SLAB_BYTES) return null;
	const objectIdUtf8 = TEXT_ENCODER.encode(objectId);
	const metaBytes = 64;
	const headerBlobBytes =
		Math.ceil((objectIdUtf8.byteLength + encEpoch.byteLength + encObjectId.byteLength + 8) / 8) * 8;
	const recTableBytes = Math.ceil((count * 40) / 8) * 8;
	const alignedPreimages = Math.ceil(totalPreimageBytes / 8) * 8;
	const alignedBody = Math.ceil(maxDecompressedBytes / 8) * 8;
	const outCap = maxDecompressedBytes + Math.max(1, Math.ceil(maxDecompressedBytes / 65535)) * 5 + 64;
	const totalNeeded = metaBytes + headerBlobBytes + recTableBytes + alignedPreimages + alignedBody + outCap;

	if (totalNeeded > MAX_WASM_COLUMNAR_SLAB_BYTES) return null;

	const base = wasm.ensureScratchBytes(totalNeeded, MAX_WASM_COLUMNAR_SLAB_BYTES);
	if (base === 0) return null;

	const metaPtr = base;
	const headerBlobPtr = metaPtr + metaBytes;
	const recTablePtr = headerBlobPtr + headerBlobBytes;
	const preimagesPtr = recTablePtr + recTableBytes;
	const bodyScratchPtr = preimagesPtr + alignedPreimages;
	const outPtr = bodyScratchPtr + alignedBody;

	const memU8 = new Uint8Array(wasm.memory.buffer);
	const memView = new DataView(wasm.memory.buffer);

	// Write header blobs (objectIdUtf8, encEpoch, encObjectId)
	const objectIdPtr = headerBlobPtr;
	memU8.set(objectIdUtf8, objectIdPtr);
	const encEpochPtr = objectIdPtr + objectIdUtf8.byteLength;
	memU8.set(encEpoch, encEpochPtr);
	const encObjectIdPtr = encEpochPtr + encEpoch.byteLength;
	memU8.set(encObjectId, encObjectIdPtr);

	// Write 48-byte metadata struct
	memView.setInt32(metaPtr + 0, count, true);
	memView.setInt32(metaPtr + 4, maxDecompressedBytes, true);
	memView.setBigInt64(metaPtr + 8, BigInt(startOrdinal), true);
	memView.setBigInt64(metaPtr + 16, BigInt(epoch), true);
	memView.setUint32(metaPtr + 24, objectIdPtr, true);
	memView.setInt32(metaPtr + 28, objectIdUtf8.byteLength, true);
	memView.setUint32(metaPtr + 32, encEpochPtr, true);
	memView.setInt32(metaPtr + 36, encEpoch.byteLength, true);
	memView.setUint32(metaPtr + 40, encObjectIdPtr, true);
	memView.setInt32(metaPtr + 44, encObjectId.byteLength, true);

	// Pack signatureChunk + per-record table + contiguous preimages in ONE single JS pass
	const signatureChunk = new Uint8Array(count * 64);
	let preCursor = preimagesPtr;
	for (let i = 0; i < count; i++) {
		const rec = records[i];
		const pre = rec.exactCanonicalPreimageBytes;
		const preLen = pre.byteLength;
		const rowOff = recTablePtr + i * 40;
		memView.setUint32(rowOff, preCursor, true);
		memView.setInt32(rowOff + 4, preLen, true);
		if (!writeHex64To32(rec.vertexDigest, memU8, rowOff + 8)) return null;
		memU8.set(pre, preCursor);
		preCursor += preLen;
		signatureChunk.set(rec.detachedSignature, i * 64);
	}

	const contentChunkLen = wasm.packColumnarSegmentWasm(metaPtr, recTablePtr, bodyScratchPtr, outPtr, outCap);
	if (contentChunkLen === PACK_ERR_DIGEST_MISMATCH) {
		throw new TypeError("columnar archive vertexDigest does not match preimage");
	}
	if (contentChunkLen === PACK_ERR_MAX_DECOMP_EXCEEDED) {
		throw new RangeError(`columnar archive uncompressed body exceeds maxDecompressedBytes (${maxDecompressedBytes})`);
	}
	if (contentChunkLen < 0 || contentChunkLen === PACK_ERR_FALLBACK_TO_TS) {
		return null;
	}

	const memAfter = new Uint8Array(wasm.memory.buffer);
	const contentChunk = memAfter.slice(outPtr, outPtr + contentChunkLen);
	const uncompressedContentBytes = wasm.getLastUncompressedBodyLen();
	return Object.freeze({
		contentChunk,
		signatureChunk,
		uncompressedContentBytes,
	});
}

// ============================================================================
// Strict `zip215: false` Ed25519 Pre-Check & Coarse Batch Verifier
// ============================================================================

function compareLe32(bytes: Uint8Array, start: number, limit: readonly number[], topMask: number): number {
	for (let index = 31; index >= 0; index--) {
		const value = index === 31 ? (bytes[start + 31] ?? 0) & topMask : (bytes[start + index] ?? 0);
		const bound = limit[index] ?? 0;
		if (value !== bound) return value < bound ? -1 : 1;
	}
	return 0;
}

function pointEncodingRefused(bytes: Uint8Array, start: number): boolean {
	if (compareLe32(bytes, start, P_LE, 0x7f) >= 0) return true;
	if (((bytes[start + 31] ?? 0) & 0x80) === 0) return false;
	let yIsOne = bytes[start] === 1;
	let yIsPMinusOne = bytes[start] === 0xec;
	for (let index = 1; index < 31 && (yIsOne || yIsPMinusOne); index++) {
		yIsOne &&= bytes[start + index] === 0;
		yIsPMinusOne &&= bytes[start + index] === 0xff;
	}
	const top = (bytes[start + 31] ?? 0) & 0x7f;
	return (yIsOne && top === 0) || (yIsPMinusOne && top === 0x7f);
}

/**
 * Strict byte pre-check matching `ts-drp-ed25519-acceptance-v2` (`noble zip215: false`):
 * rejects wrong lengths, `y >= p` or `x = 0` with sign bit for `A` or `R`, malleable `S >= L`,
 * and ALL 8 small-order torsion public keys `A`.
 */
function ed25519Zip215FalseByteRefused(signature: Uint8Array, publicKey: Uint8Array): boolean {
	if (!(signature instanceof Uint8Array) || !(publicKey instanceof Uint8Array)) return true;
	if (signature.byteLength !== 64 || publicKey.byteLength !== 32) return true;
	if (pointEncodingRefused(publicKey, 0) || pointEncodingRefused(signature, 0)) return true;
	if (compareLe32(signature, 32, L_LE, 0xff) >= 0) return true;
	return isSmallOrder(publicKey);
}

/**
 * Strict non-malleable byte pre-check matching `ts-drp-ed25519-acceptance-v2` (`noble zip215: false`):
 * enforces canonical `y < p` and `!(x = 0 && sign = 1)` for `A` and `R`, canonical `S < L`, and rejects
 * all 8 small-order torsion public keys `A`. Because the audited Rust `ed25519-zebra` WASM kernel
 * verifies the cofactored equation `[8](sum z_i R_i + sum z_i k_i A_i - (sum z_i S_i) B) == O`,
 * valid cofactored signatures with small-order `R` or mixed-order `A`/`R` pass directly on the fast path.
 */
export function ed25519StrictPrecheckBytes(signature: Uint8Array, publicKey: Uint8Array): boolean {
	return !ed25519Zip215FalseByteRefused(signature, publicKey);
}

// ============================================================================
// Pure-TypeScript Synchronous Strict `zip215: false` Ed25519 Verifier Fallback
// Implements the exact `ts-drp-ed25519-acceptance-v2` (`noble zip215: false`)
// cofactored equation `[8](R + [k]A - [S]B) == O` using BigInt GF(2^255 - 19),
// guaranteeing genuine synchronous fallback even on browser hosts without WASM.
// ============================================================================

const ED_P = (BigInt(1) << BigInt(255)) - BigInt(19);
const ED_L = (BigInt(1) << BigInt(252)) + BigInt("27742317777372353535851937790883648493");
const ED_D = BigInt("37095705934669439343138083508754565189542113879843219016388785533085940283555");
const ED_D2 = (ED_D * BigInt(2)) % ED_P;
const ED_SQRTM1 = BigInt("19681161376707505956807079304988542015446066515923890162744021073123829784752");
const ED_POW22523_EXP = (ED_P - BigInt(5)) >> BigInt(3);
const ED_ZERO = BigInt(0);
const ED_ONE = BigInt(1);

type EdExtPoint = readonly [bigint, bigint, bigint, bigint];

function edModP(x: bigint): bigint {
	const r = x % ED_P;
	return r >= ED_ZERO ? r : r + ED_P;
}

function edModPowP(base: bigint, exp: bigint): bigint {
	let result = ED_ONE;
	let b = edModP(base);
	let e = exp;
	while (e > ED_ZERO) {
		if ((e & ED_ONE) === ED_ONE) result = (result * b) % ED_P;
		b = (b * b) % ED_P;
		e >>= ED_ONE;
	}
	return result;
}

function edBytesToBigIntLe(bytes: Uint8Array, start: number, len: number): bigint {
	let out = ED_ZERO;
	for (let i = len - 1; i >= 0; i--) {
		out = (out << BigInt(8)) | BigInt(bytes[start + i]);
	}
	return out;
}

function edDecodePointStrict(bytes: Uint8Array, start: number): EdExtPoint | null {
	const sign = (bytes[start + 31] >>> 7) & 1;
	const y = edBytesToBigIntLe(bytes, start, 32) & ((ED_ONE << BigInt(255)) - ED_ONE);
	if (y >= ED_P) return null;
	const y2 = (y * y) % ED_P;
	const u = edModP(y2 - ED_ONE);
	const v = edModP(ED_D * y2 + ED_ONE);
	const v3 = (((v * v) % ED_P) * v) % ED_P;
	const v7 = (((v3 * v3) % ED_P) * v) % ED_P;
	let x = (((u * v3) % ED_P) * edModPowP((u * v7) % ED_P, ED_POW22523_EXP)) % ED_P;
	const vx2 = (v * ((x * x) % ED_P)) % ED_P;
	if (vx2 !== u) {
		if (vx2 !== edModP(-u)) return null;
		x = (x * ED_SQRTM1) % ED_P;
	}
	if (x === ED_ZERO && sign === 1) return null;
	if (Number(x & ED_ONE) !== sign) x = edModP(-x);
	return [x, y, ED_ONE, (x * y) % ED_P];
}

const ED_IDENTITY: EdExtPoint = [ED_ZERO, ED_ONE, ED_ONE, ED_ZERO];
const ED_BASEPOINT: EdExtPoint = ((): EdExtPoint => {
	const decoded = edDecodePointStrict(
		hexToBytes("5866666666666666666666666666666666666666666666666666666666666666"),
		0
	);
	if (decoded === null) {
		throw new Error("failed to decode Ed25519 basepoint");
	}
	return decoded;
})();

function edAdd(p1: EdExtPoint, p2: EdExtPoint): EdExtPoint {
	const [X1, Y1, Z1, T1] = p1;
	const [X2, Y2, Z2, T2] = p2;
	const A = (edModP(Y1 - X1) * edModP(Y2 - X2)) % ED_P;
	const B = (edModP(Y1 + X1) * edModP(Y2 + X2)) % ED_P;
	const C = (((T1 * ED_D2) % ED_P) * T2) % ED_P;
	const D = (BigInt(2) * Z1 * Z2) % ED_P;
	const E = edModP(B - A);
	const F = edModP(D - C);
	const G = edModP(D + C);
	const H = edModP(B + A);
	return [(E * F) % ED_P, (G * H) % ED_P, (F * G) % ED_P, (E * H) % ED_P];
}

function edDouble(p: EdExtPoint): EdExtPoint {
	const [X1, Y1, Z1] = p;
	const A = (X1 * X1) % ED_P;
	const B = (Y1 * Y1) % ED_P;
	const C = (BigInt(2) * ((Z1 * Z1) % ED_P)) % ED_P;
	const D = edModP(-A);
	const xy = edModP(X1 + Y1);
	const E = edModP(((xy * xy) % ED_P) - A - B);
	const G = edModP(D + B);
	const F = edModP(G - C);
	const H = edModP(D - B);
	return [(E * F) % ED_P, (G * H) % ED_P, (F * G) % ED_P, (E * H) % ED_P];
}

function edScalarMul(point: EdExtPoint, scalar: bigint): EdExtPoint {
	let acc = ED_IDENTITY;
	let addend = point;
	let k = scalar;
	while (k > ED_ZERO) {
		if ((k & ED_ONE) === ED_ONE) acc = edAdd(acc, addend);
		addend = edDouble(addend);
		k >>= ED_ONE;
	}
	return acc;
}

/**
 * Pure-TypeScript synchronous strict `zip215: false` Ed25519 verifier matching
 * `ts-drp-ed25519-acceptance-v2` (`@noble/curves` 2.2.0 `zip215: false`).
 */
export function verifyEd25519StrictPureTs(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
	if (!(message instanceof Uint8Array) || ed25519Zip215FalseByteRefused(signature, publicKey)) {
		return false;
	}
	const R = edDecodePointStrict(signature, 0);
	const A = edDecodePointStrict(publicKey, 0);
	if (R === null || A === null) return false;
	const S = edBytesToBigIntLe(signature, 32, 32);
	if (S >= ED_L) return false;

	const h = nobleSha512.create();
	h.update(signature.subarray(0, 32));
	h.update(publicKey);
	h.update(message);
	const k = edBytesToBigIntLe(h.digest(), 0, 64) % ED_L;

	const negS = S === ED_ZERO ? ED_ZERO : ED_L - S;
	const diff = edAdd(edAdd(R, edScalarMul(A, k)), edScalarMul(ED_BASEPOINT, negS));
	// Cofactored verification equation `[8](R + [k]A - [S]B) == O`
	const q = edDouble(edDouble(edDouble(diff)));
	return q[0] === ED_ZERO && q[1] === q[2];
}

export interface Ed25519BatchVerifyItem {
	readonly signature: Uint8Array;
	readonly message: Uint8Array;
	readonly publicKey: Uint8Array;
}

export interface Ed25519BatchVerifyOptions {
	/** Minimum batch size to engage coarse WASM Pippenger MSM (default `16`). */
	readonly minBatchSize?: number | undefined;
	/** Maximum entries per coarse WASM call (default `MAX_WASM_ED25519_BATCH_SIZE` = `4096`). */
	readonly maxBatchSize?: number | undefined;
	/** Test seam: disable WASM batch path to exercise mandatory per-signature fallback. */
	readonly forcePureFallback?: boolean | undefined;
}

export interface Ed25519BatchVerifyResult {
	readonly allValid: boolean;
	readonly verifiedCount: number;
	readonly failedIndices: readonly number[];
	readonly backend: "wasm-batch" | "per-signature-fallback";
}

interface NativeCryptoEd25519 {
	createPublicKey(input: { key: Uint8Array; format: "der"; type: "spki" }): unknown;
	verify(algorithm: null, data: Uint8Array, key: unknown, signature: Uint8Array): boolean;
}

type HostProcess = {
	release?: { name?: string };
	versions?: Record<string, string | undefined>;
	getBuiltinModule?(id: string): unknown;
};

const SPKI_PREFIX = Uint8Array.of(0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00);
const NATIVE_KEY_CACHE = new Map<string, unknown>();
const NATIVE_KEY_CACHE_LIMIT = 256;
let resolvedNativeEd25519: NativeCryptoEd25519 | null | undefined;

function hexToBytes(hex: string): Uint8Array {
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return out;
}

function getNativeEd25519(): NativeCryptoEd25519 | null {
	if (resolvedNativeEd25519 !== undefined) return resolvedNativeEd25519;
	resolvedNativeEd25519 = null;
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
			return null;
		}
		const mod = host.getBuiltinModule("node:crypto") as NativeCryptoEd25519 | undefined;
		if (mod === undefined || typeof mod.verify !== "function" || typeof mod.createPublicKey !== "function") {
			return null;
		}
		// RFC 8032 §7.1 TEST 2 self-check before trusting native verify
		const spki = new Uint8Array(SPKI_PREFIX.byteLength + 32);
		spki.set(SPKI_PREFIX, 0);
		spki.set(hexToBytes("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c"), SPKI_PREFIX.byteLength);
		const key = mod.createPublicKey({ key: spki, format: "der", type: "spki" });
		const sig = hexToBytes(
			"92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"
		);
		if (
			mod.verify(null, Uint8Array.of(0x72), key, sig) === true &&
			mod.verify(null, Uint8Array.of(0x73), key, sig) === false
		) {
			resolvedNativeEd25519 = mod;
		}
	} catch {
		resolvedNativeEd25519 = null;
	}
	return resolvedNativeEd25519;
}

function verifySingleNativeStrict(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean | null {
	const mod = getNativeEd25519();
	if (mod === null) return null;
	try {
		const cacheKey = latin1Range(publicKey, 0, 32);
		let keyObj = NATIVE_KEY_CACHE.get(cacheKey);
		if (keyObj === undefined) {
			const spki = new Uint8Array(SPKI_PREFIX.byteLength + 32);
			spki.set(SPKI_PREFIX, 0);
			spki.set(publicKey, SPKI_PREFIX.byteLength);
			keyObj = mod.createPublicKey({ key: spki, format: "der", type: "spki" });
			if (NATIVE_KEY_CACHE.size >= NATIVE_KEY_CACHE_LIMIT) {
				const oldest = NATIVE_KEY_CACHE.keys().next().value;
				if (oldest !== undefined) NATIVE_KEY_CACHE.delete(oldest);
			}
			NATIVE_KEY_CACHE.set(cacheKey, keyObj);
		}
		return mod.verify(null, message, keyObj, signature) === true;
	} catch {
		return false;
	}
}

const RUST_ED25519_ENTRY_BYTES = 104;
const RUST_ED25519_SEED_BYTES = 32;

function fillCsprngSeed32(out: Uint8Array<ArrayBuffer>): boolean {
	const cryptoObj = globalThis.crypto;
	if (cryptoObj === undefined || typeof cryptoObj.getRandomValues !== "function") {
		return false;
	}
	try {
		cryptoObj.getRandomValues(out);
		return true;
	} catch {
		return false;
	}
}

function runWasmBatchChunk(
	wasm: Ed25519BatchWasmExports,
	items: readonly Ed25519BatchVerifyItem[],
	startIdx: number,
	chunkLen: number
): boolean {
	// Strict `ts-drp-ed25519-acceptance-v2` byte pre-check EVERY item BEFORE touching WASM linear memory.
	let totalMsgBytes = 0;
	for (let i = 0; i < chunkLen; i++) {
		const item = items[startIdx + i];
		if (
			item === null ||
			item === undefined ||
			!(item.message instanceof Uint8Array) ||
			!ed25519StrictPrecheckBytes(item.signature, item.publicKey)
		) {
			return false;
		}
		totalMsgBytes += item.message.byteLength;
		if (totalMsgBytes > MAX_WASM_COLUMNAR_SLAB_BYTES) return false;
	}

	const entriesBytes = chunkLen * RUST_ED25519_ENTRY_BYTES;
	const totalNeeded = RUST_ED25519_SEED_BYTES + entriesBytes + totalMsgBytes;
	if (totalNeeded > MAX_WASM_COLUMNAR_SLAB_BYTES) return false;

	const seed32 = new Uint8Array(RUST_ED25519_SEED_BYTES);
	if (!fillCsprngSeed32(seed32)) return false;

	let base = 0;
	try {
		base = wasm.alloc_buf(totalNeeded);
		if (base === 0) return false;

		const seedPtr = base;
		const entriesPtr = seedPtr + RUST_ED25519_SEED_BYTES;
		const msgsPtr = entriesPtr + entriesBytes;
		const msgsEnd = msgsPtr + totalMsgBytes;

		const memU8 = new Uint8Array(wasm.memory.buffer);
		const memView = new DataView(wasm.memory.buffer);

		memU8.set(seed32, seedPtr);

		let msgCursor = msgsPtr;
		for (let i = 0; i < chunkLen; i++) {
			const item = items[startIdx + i];
			const msgLen = item.message.byteLength;
			if (item.signature.byteLength !== 64 || item.publicKey.byteLength !== 32 || msgCursor + msgLen > msgsEnd) {
				return false;
			}
			const eOff = entriesPtr + i * RUST_ED25519_ENTRY_BYTES;
			memU8.set(item.signature, eOff);
			memU8.set(item.publicKey, eOff + 64);
			memView.setUint32(eOff + 96, msgCursor, true);
			memView.setUint32(eOff + 100, msgLen, true);
			if (msgLen > 0) {
				memU8.set(item.message, msgCursor);
				msgCursor += msgLen;
			}
		}

		return wasm.verify_ed25519_batch(entriesPtr, chunkLen, seedPtr) === 1;
	} catch {
		return false;
	} finally {
		if (base !== 0) {
			try {
				wasm.free_buf(base, totalNeeded);
			} catch {
				// Ignore cleanup trap; caller falls back to per-signature verification.
			}
		}
	}
}

/**
 * Synchronous coarse-grained batch Ed25519 verifier enforcing strict `zip215: false` non-malleability.
 *
 * - Runs strict `ts-drp-ed25519-acceptance-v2` byte pre-checks (`S < L`, canonical `R`/`A`, zero small-order
 *   torsion `A`) BEFORE batching.
 * - Executes audited Rust `ed25519-zebra::batch::Verifier` (`curve25519-dalek` Coq formally-verified `fiat-crypto`
 *   32-bit backend) inside ONE coarse WASM call per chunk (up to `maxBatchSize`, default `4096`) seeded with
 *   a fresh 256-bit host WebCrypto CSPRNG seed driving `ChaCha12Rng`.
 * - On ANY batch failure, runs mandatory strict per-signature verification on that chunk to identify
 *   exact failing indices without ever accepting a forged, malleable, or small-order-key signature.
 */
export function verifyEd25519BatchStrictSync(
	items: readonly Ed25519BatchVerifyItem[],
	options?: Ed25519BatchVerifyOptions
): Ed25519BatchVerifyResult {
	const count = items.length;
	if (count === 0) {
		return Object.freeze({ allValid: true, verifiedCount: 0, failedIndices: Object.freeze([]), backend: "wasm-batch" });
	}
	const minBatchSize = options?.minBatchSize ?? DEFAULT_ED25519_MIN_BATCH_SIZE;
	const maxBatchSize = options?.maxBatchSize ?? MAX_WASM_ED25519_BATCH_SIZE;
	if (!Number.isSafeInteger(maxBatchSize) || maxBatchSize < 1 || maxBatchSize > MAX_WASM_ED25519_BATCH_SIZE) {
		throw new RangeError(`maxBatchSize must be a safe integer in 1..${MAX_WASM_ED25519_BATCH_SIZE}`);
	}
	if (!Number.isSafeInteger(minBatchSize) || minBatchSize < 1) {
		throw new RangeError("minBatchSize must be a positive safe integer");
	}

	const wasm = options?.forcePureFallback === true ? null : getEd25519BatchWasm();
	const failedIndices: number[] = [];
	let allChunksUsedBatch = true;

	const verifyOneStrictSync = (item: Ed25519BatchVerifyItem): boolean => {
		if (!(item.message instanceof Uint8Array) || ed25519Zip215FalseByteRefused(item.signature, item.publicKey)) {
			return false;
		}
		// Consistent with `ts-drp-ed25519-acceptance-v2`: a native accept after byte pre-check implies
		// noble zip215:false accept; any native refusal/absence consults the exact cofactored zip215:false verifier.
		const nativeAns = verifySingleNativeStrict(item.signature, item.message, item.publicKey);
		if (nativeAns === true) return true;
		return verifyEd25519StrictPureTs(item.signature, item.message, item.publicKey);
	};

	for (let start = 0; start < count; start += maxBatchSize) {
		const chunkLen = Math.min(maxBatchSize, count - start);
		if (wasm !== null && chunkLen >= minBatchSize && runWasmBatchChunk(wasm, items, start, chunkLen)) {
			continue;
		}
		allChunksUsedBatch = false;
		for (let i = 0; i < chunkLen; i++) {
			const idx = start + i;
			if (!verifyOneStrictSync(items[idx])) {
				failedIndices.push(idx);
			}
		}
	}

	return Object.freeze({
		allValid: failedIndices.length === 0,
		verifiedCount: count - failedIndices.length,
		failedIndices: Object.freeze(failedIndices),
		backend: allChunksUsedBatch ? "wasm-batch" : "per-signature-fallback",
	});
}

/**
 * Coarse-grained batch Ed25519 verifier for archival segment audits (`zip215: false` strictly enforced).
 *
 * Uses the single-call audited Rust `ed25519-zebra` WASM batch verifier for batches `>= minBatchSize`
 * (default `16`), and falls back on ANY batch failure (or WASM unavailability) to mandatory per-signature
 * strict `zip215: false` verification (`ed25519StrictPrecheckBytes` + `@ts-drp/protocol-v3` `verifyEd25519Async`)
 * reporting every failing index deterministically.
 */
export async function verifyArchiveSignatureBatchStrict(
	items: readonly Ed25519BatchVerifyItem[],
	options?: Ed25519BatchVerifyOptions
): Promise<Ed25519BatchVerifyResult> {
	const count = items.length;
	if (count === 0) {
		return Object.freeze({ allValid: true, verifiedCount: 0, failedIndices: Object.freeze([]), backend: "wasm-batch" });
	}
	const minBatchSize = options?.minBatchSize ?? DEFAULT_ED25519_MIN_BATCH_SIZE;
	const maxBatchSize = options?.maxBatchSize ?? MAX_WASM_ED25519_BATCH_SIZE;
	if (!Number.isSafeInteger(maxBatchSize) || maxBatchSize < 1 || maxBatchSize > MAX_WASM_ED25519_BATCH_SIZE) {
		throw new RangeError(`maxBatchSize must be a safe integer in 1..${MAX_WASM_ED25519_BATCH_SIZE}`);
	}
	if (!Number.isSafeInteger(minBatchSize) || minBatchSize < 1) {
		throw new RangeError("minBatchSize must be a positive safe integer");
	}

	const wasm = options?.forcePureFallback === true ? null : getEd25519BatchWasm();
	const failedIndices: number[] = [];
	let allChunksUsedBatch = true;

	for (let start = 0; start < count; start += maxBatchSize) {
		const chunkLen = Math.min(maxBatchSize, count - start);
		if (wasm !== null && chunkLen >= minBatchSize && runWasmBatchChunk(wasm, items, start, chunkLen)) {
			continue;
		}
		allChunksUsedBatch = false;
		for (let i = 0; i < chunkLen; i++) {
			const idx = start + i;
			const item = items[idx];
			if (!(item.message instanceof Uint8Array) || ed25519Zip215FalseByteRefused(item.signature, item.publicKey)) {
				failedIndices.push(idx);
				continue;
			}
			// Consistent with `ts-drp-ed25519-acceptance-v2`: native accept after byte pre-check is definitive;
			// any native refusal/absence consults `@ts-drp/protocol-v3`'s exact `verifyEd25519Async` (`zip215: false`).
			const nativeAns = verifySingleNativeStrict(item.signature, item.message, item.publicKey);
			if (nativeAns === true) continue;
			try {
				const ok = await verifyEd25519Async(item.signature, item.message, item.publicKey);
				if (!ok) failedIndices.push(idx);
			} catch {
				failedIndices.push(idx);
			}
		}
	}

	return Object.freeze({
		allValid: failedIndices.length === 0,
		verifiedCount: count - failedIndices.length,
		failedIndices: Object.freeze(failedIndices),
		backend: allChunksUsedBatch ? "wasm-batch" : "per-signature-fallback",
	});
}
