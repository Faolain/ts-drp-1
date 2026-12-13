import { MINIZ_RFC1951_WASM_BASE64, MINIZ_RFC1951_WASM_BYTE_LENGTH } from "./miniz-rfc1951-wasm-bytes.js";

const MAX_MINIZ_WASM_BYTES = 16 * 1024 * 1024;
const INFLATE_ERR_MAX_OUTPUT_EXCEEDED = -2;
const INFLATE_ERR_TRAILING_DATA = -3;
const INFLATE_ERR_INVALID_STREAM = -4;

interface MinizRfc1951WasmExports {
	readonly memory: WebAssembly.Memory;
	alloc_buf(len: number): number;
	free_buf(ptr: number, len: number): void;
	last_result_ptr(): number;
	clear_last_result(): void;
	deflate_raw_wasm(inPtr: number, inLen: number): number;
	inflate_raw_bounded_wasm(inPtr: number, inLen: number, maxOut: number): number;
}

let cachedMinizWasm: MinizRfc1951WasmExports | null | undefined;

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

function getMinizWasm(): MinizRfc1951WasmExports | null {
	if (cachedMinizWasm !== undefined) return cachedMinizWasm;
	try {
		if (typeof WebAssembly !== "object" || typeof WebAssembly.Module !== "function") {
			cachedMinizWasm = null;
			return null;
		}
		const bytes = decodeBase64Pure(MINIZ_RFC1951_WASM_BASE64);
		if (bytes.byteLength !== MINIZ_RFC1951_WASM_BYTE_LENGTH) {
			cachedMinizWasm = null;
			return null;
		}
		const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
		const mod = new WebAssembly.Module(buffer);
		const inst = new WebAssembly.Instance(mod, {});
		const exp = inst.exports as unknown as Partial<MinizRfc1951WasmExports>;
		if (
			exp.memory instanceof WebAssembly.Memory &&
			typeof exp.alloc_buf === "function" &&
			typeof exp.free_buf === "function" &&
			typeof exp.last_result_ptr === "function" &&
			typeof exp.clear_last_result === "function" &&
			typeof exp.deflate_raw_wasm === "function" &&
			typeof exp.inflate_raw_bounded_wasm === "function"
		) {
			cachedMinizWasm = exp as MinizRfc1951WasmExports;
			return cachedMinizWasm;
		}
	} catch {
		// Graceful null if WebAssembly instantiation is blocked by host CSP.
	}
	cachedMinizWasm = null;
	return null;
}

/**
 * Deterministic RFC 1951 raw-deflate powered by audited Rust `miniz_oxide` WASM.
 * Returns `null` if WebAssembly is unavailable or input exceeds the 16 MiB WASM buffer cap.
 * @param input - Uncompressed payload bytes.
 * @returns Compressed RFC 1951 deflate-raw bytes, or `null` to signal fallback.
 */
export function deflateRawMinizWasm(input: Uint8Array): Uint8Array | null {
	const len = input.byteLength;
	if (len === 0) return Uint8Array.of(0x03, 0x00);
	if (len > MAX_MINIZ_WASM_BYTES) return null;
	const wasm = getMinizWasm();
	if (wasm === null) return null;

	const inPtr = wasm.alloc_buf(len);
	if (inPtr === 0) return null;
	try {
		new Uint8Array(wasm.memory.buffer).set(input, inPtr);
		const outLen = wasm.deflate_raw_wasm(inPtr, len);
		if (outLen < 0) return null;
		const resPtr = wasm.last_result_ptr();
		return new Uint8Array(wasm.memory.buffer).slice(resPtr, resPtr + outLen);
	} finally {
		wasm.clear_last_result();
		wasm.free_buf(inPtr, len);
	}
}

/**
 * Strictly bounded RFC 1951 raw-deflate decompressor backed by audited Rust `miniz_oxide` WASM.
 * Enforces `maxDecompressedBytes` BEFORE over-allocation (zip-bomb safe) and rejects trailing
 * bytes, multi-member streams, truncated bitstreams, and invalid Huffman symbols.
 * @param input - Compressed RFC 1951 deflate-raw bytes.
 * @param maxDecompressedBytes - Maximum permitted decompressed byte length.
 * @returns Isolated decompressed `Uint8Array`.
 */
export function inflateRawBoundedMinizWasm(input: Uint8Array, maxDecompressedBytes: number): Uint8Array {
	if (!Number.isSafeInteger(maxDecompressedBytes) || maxDecompressedBytes < 0) {
		throw new RangeError("maxDecompressedBytes must be a non-negative safe integer");
	}
	const inLen = input.byteLength;
	if (inLen === 0) {
		throw new TypeError("truncated deflate-raw bitstream");
	}
	const wasm = getMinizWasm();
	if (wasm === null) {
		throw new TypeError("RFC 1951 bounded inflate requires WebAssembly support");
	}
	if (inLen > MAX_MINIZ_WASM_BYTES) {
		throw new RangeError(`snapshot deflate-raw compressed input exceeds ${MAX_MINIZ_WASM_BYTES} bytes`);
	}
	const wasmMaxOut = Math.min(maxDecompressedBytes, MAX_MINIZ_WASM_BYTES);
	const inPtr = wasm.alloc_buf(inLen);
	if (inPtr === 0) {
		throw new RangeError(`snapshot deflate-raw WASM buffer allocation failed (${inLen} bytes)`);
	}
	try {
		new Uint8Array(wasm.memory.buffer).set(input, inPtr);
		const outLen = wasm.inflate_raw_bounded_wasm(inPtr, inLen, wasmMaxOut);
		if (outLen < 0) {
			if (outLen === INFLATE_ERR_MAX_OUTPUT_EXCEEDED) {
				throw new RangeError(
					`snapshot deflate-raw decompressed size exceeds maxDecompressedBytes (${maxDecompressedBytes})`
				);
			}
			if (outLen === INFLATE_ERR_TRAILING_DATA) {
				throw new TypeError("trailing data after RFC 1951 deflate-raw stream");
			}
			if (outLen === INFLATE_ERR_INVALID_STREAM) {
				throw new TypeError("invalid RFC 1951 deflate-raw stream");
			}
			throw new TypeError("invalid RFC 1951 deflate-raw arguments");
		}
		if (outLen === 0) return new Uint8Array(0);
		const resPtr = wasm.last_result_ptr();
		return new Uint8Array(wasm.memory.buffer).slice(resPtr, resPtr + outLen);
	} finally {
		wasm.clear_last_result();
		wasm.free_buf(inPtr, inLen);
	}
}
