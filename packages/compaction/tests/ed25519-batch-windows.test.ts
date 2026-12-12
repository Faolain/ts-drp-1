import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";

import { BULK_WASM_BASE64 } from "../src/wasm-accelerator/bulk-wasm-bytes.js";
import {
	type Ed25519BatchVerifyItem,
	ed25519StrictPrecheckBytes,
	MAX_WASM_ED25519_BATCH_SIZE,
	verifyArchiveSignatureBatchStrict,
	verifyEd25519BatchStrictSync,
} from "../src/wasm-accelerator/index.js";

const ONE = BigInt(1);
const L = (ONE << BigInt(252)) + BigInt("27742317777372353535851937790883648493");
const MAX_Z = (ONE << BigInt(128)) - ONE;

function littleEndian(bytes: Uint8Array): bigint {
	return BigInt("0x" + Buffer.from(bytes).reverse().toString("hex"));
}

function signedItem(): Ed25519BatchVerifyItem {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const key = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
	const message = createHash("sha256").update(key).digest();
	return { publicKey: key, signature: sign(null, message, privateKey), message };
}

// Exercise the actual embedded kernel without exporting a production test hook.
interface BatchKernel extends WebAssembly.Exports {
	memory: WebAssembly.Memory;
	ensureScratchBytes(needed: number, cap: number): number;
	verifyEd25519BatchWasm(count: number, entries: number, work: number): number;
}

function batchKernel(): BatchKernel {
	const module = new WebAssembly.Module(Buffer.from(BULK_WASM_BASE64, "base64"));
	return new WebAssembly.Instance(module, {
		env: {
			abort(): never {
				throw new Error("WASM aborted");
			},
		},
	}).exports as BatchKernel;
}

function checkWindows(wasm: BatchKernel, items: Ed25519BatchVerifyItem[], n: number, low: number, high: number): void {
	const u = items.length;
	const base = wasm.ensureScratchBytes(n * (120 + 32 + 456) + 256, 16 * 1024 * 1024);
	expect(base).toBeGreaterThan(0);
	const mem = new Uint8Array(wasm.memory.buffer);
	const view = new DataView(mem.buffer);
	const messages = base + 120 * n;
	const work = messages + 32 * n;
	const rDigits = work + n * (160 + 160 + 32);
	const aDigits = rDigits + 36 * n;
	const bDigits = aDigits + 68 * u;
	mem.fill(0x55, rDigits, bDigits + 68);

	// Test-only coefficients include the longest carry chain and the most negative digit.
	const z = [ONE, MAX_Z, (ONE << BigInt(127)) + ONE, (ONE << BigInt(2 * low - 1)) + ONE];
	const a = new Array<bigint>(u).fill(BigInt(0));
	let b = BigInt(0);
	for (let i = 0; i < n; i++) {
		const { signature, publicKey, message } = items[i % u];
		const entry = base + 120 * i;
		const msg = messages + 32 * i;
		const coefficient = z[i % z.length];
		mem.set(signature, entry);
		mem.set(publicKey, entry + 64);
		view.setBigUint64(entry + 96, coefficient, true);
		view.setBigUint64(entry + 104, coefficient >> BigInt(64), true);
		view.setUint32(entry + 112, msg, true);
		view.setUint32(entry + 116, 32, true);
		mem.set(message, msg);

		const h = createHash("sha512").update(signature.subarray(0, 32)).update(publicKey).update(message).digest();
		a[i % u] = (a[i % u] + coefficient * littleEndian(h)) % L;
		b = (b + L - ((coefficient * littleEndian(signature.subarray(32))) % L)) % L;
	}

	// Reconstruct integers directly from the signed bytes, including the mixed-radix transition.
	const split = Math.ceil(130 / low);
	const windows = split + Math.ceil((254 - split * low) / high);
	function reconstruct(ptr: number, count: number): bigint {
		let value = BigInt(0);
		for (let k = count - 1; k >= 0; k--) {
			const digit = view.getInt8(ptr + k);
			const bits = k < split ? low : high;
			const half = 1 << (bits - 1);
			if (digit < -half || digit >= half) throw new Error(`digit ${digit} outside signed ${bits}-bit window ${k}`);
			value = (value << BigInt(bits)) + BigInt(digit);
		}
		return value;
	}

	expect(wasm.verifyEd25519BatchWasm(n, base, work)).toBe(1);
	for (let i = 0; i < n; i++) expect(reconstruct(rDigits + 36 * i, split)).toBe(z[i % z.length]);
	for (let i = 0; i < u; i++) expect(reconstruct(aDigits + 68 * i, windows)).toBe(a[i]);
	expect(reconstruct(bDigits, windows)).toBe(b);
	expect(mem[bDigits + windows]).toBe(0x55);

	// A zero coefficient would silently discard the first signature.
	mem[base + 96] = 0;
	expect(wasm.verifyEd25519BatchWasm(n, base, work)).toBe(0);
	mem[base + 96] = 1;

	// With z[0] = 1, force -sum(z*S) to exactly L-1, including the otherwise rare 253rd bit.
	// This breaks the equation while leaving every point and scalar encoding canonical.
	for (let i = 0; i < n; i++) mem.fill(0, base + 120 * i + 32, base + 120 * i + 64);
	mem[base + 32] = 1;
	expect(wasm.verifyEd25519BatchWasm(n, base, work)).toBe(0);
	expect(reconstruct(bDigits, windows)).toBe(L - ONE);
}

describe("adaptive Ed25519 Pippenger windows", () => {
	it("reconstructs R, A and B scalars for all 15 width pairs and both sides of every threshold", () => {
		const wasm = batchKernel();
		const items = Array.from({ length: 639 }, signedItem);
		const starts = [2, 32, 96, 240, 640];
		for (const [i, threshold] of starts.entries()) {
			for (let j = 0; j <= i; j++) {
				const u = starts[j] - 1;
				checkWindows(wasm, items.slice(0, u), Math.max(u, threshold - u - 1), i + 4, j + 4);
			}
			if (i === 0) continue;
			// One term short in the low (N+U+1) or high (U+1) range.
			checkWindows(wasm, items.slice(0, 1), threshold - 3, i + 3, 4);
			checkWindows(wasm, items.slice(0, threshold - 2), threshold - 2, i + 4, i + 3);
		}
	});

	it("compares all point bytes when a prefix matches a small-order encoding", () => {
		for (const first of [0, 1, 0xec, 0xc7, 0x26]) {
			const point = new Uint8Array(32);
			point[0] = first;
			point[1] = 1;
			const signature = new Uint8Array(64);
			signature.set(point);
			expect(ed25519StrictPrecheckBytes(signature, point)).toBe(true);
		}
	});

	it("switches widths after a full chunk and locates a bad equation in the short tail", async () => {
		const item = signedItem();
		const batch = new Array<Ed25519BatchVerifyItem>(MAX_WASM_ED25519_BATCH_SIZE + 16).fill(item);
		const good = { backend: "wasm-batch", verifiedCount: batch.length, failedIndices: [], allValid: true };
		expect(verifyEd25519BatchStrictSync(batch)).toEqual(good);
		expect(await verifyArchiveSignatureBatchStrict(batch)).toEqual(good);
		const last = batch.length - 1;
		batch[last] = { ...item, message: new Uint8Array(32) };
		const bad = { backend: "per-signature-fallback", verifiedCount: last, failedIndices: [last], allValid: false };
		expect(verifyEd25519BatchStrictSync(batch)).toEqual(bad);
		expect(await verifyArchiveSignatureBatchStrict(batch)).toEqual(bad);
	});
});
