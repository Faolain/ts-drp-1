import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
	ED25519_BATCH_WASM_BASE64,
	ED25519_BATCH_WASM_BYTE_LENGTH,
} from "../src/wasm-accelerator/ed25519-batch-wasm-bytes.js";
import {
	type Ed25519BatchVerifyItem,
	ed25519StrictPrecheckBytes,
	MAX_WASM_ED25519_BATCH_SIZE,
	verifyArchiveSignatureBatchStrict,
	verifyEd25519BatchStrictSync,
} from "../src/wasm-accelerator/index.js";

function signedItem(seedIdx: number): Ed25519BatchVerifyItem {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const key = new Uint8Array(publicKey.export({ format: "der", type: "spki" }).subarray(-32));
	const message = new Uint8Array(createHash("sha256").update(key).update(String(seedIdx)).digest());
	return { publicKey: key, signature: new Uint8Array(sign(null, message, privateKey)), message };
}

interface RustEd25519BatchKernel extends WebAssembly.Exports {
	memory: WebAssembly.Memory;
	alloc_buf(len: number): number;
	free_buf(ptr: number, len: number): void;
	verify_ed25519_batch(entriesPtr: number, count: number, seedPtr: number): number;
}

function createRustKernel(): RustEd25519BatchKernel {
	const raw = Buffer.from(ED25519_BATCH_WASM_BASE64, "base64");
	expect(raw.byteLength).toBe(ED25519_BATCH_WASM_BYTE_LENGTH);
	const mod = new WebAssembly.Module(raw);
	return new WebAssembly.Instance(mod, {}).exports as RustEd25519BatchKernel;
}

describe("audited Rust ed25519-zebra WASM batch verifier scale & memory invariants", () => {
	it("verifies valid and single-poisoned batches across Straus/Pippenger thresholds (U and N from 1 to 640)", () => {
		const pool = Array.from({ length: 640 }, (_, i) => signedItem(i));
		// Exercises curve25519-dalek Straus (<190) and Pippenger (>=190) thresholds across single- & multi-author counts.
		const shapes: ReadonlyArray<readonly [number, number]> = [
			[1, 1],
			[2, 1],
			[2, 2],
			[16, 1],
			[16, 16],
			[32, 1],
			[32, 32],
			[96, 1],
			[96, 32],
			[96, 96],
			[190, 1],
			[190, 64],
			[190, 190],
			[256, 1],
			[256, 128],
			[256, 256],
			[640, 1],
			[640, 128],
			[640, 640],
		];

		for (const [n, u] of shapes) {
			const batch: Ed25519BatchVerifyItem[] = Array.from({ length: n }, (_, i) => pool[i % u]);
			const ok = verifyEd25519BatchStrictSync(batch, { minBatchSize: 1 });
			expect(ok, `valid n=${n} u=${u}`).toEqual({
				allValid: true,
				verifiedCount: n,
				failedIndices: [],
				backend: "wasm-batch",
			});

			// Poison the last entry by flipping 1 bit in S (stays canonical < L with high probability, or rejected by precheck)
			const badIdx = n - 1;
			const poisoned = batch.slice();
			const badSig = new Uint8Array(poisoned[badIdx].signature);
			badSig[32] ^= 0x01;
			poisoned[badIdx] = { ...poisoned[badIdx], signature: badSig };

			const fail = verifyEd25519BatchStrictSync(poisoned, { minBatchSize: 1 });
			expect(fail, `poisoned n=${n} u=${u}`).toEqual({
				allValid: false,
				verifiedCount: n - 1,
				failedIndices: [badIdx],
				backend: "per-signature-fallback",
			});
		}
	}, 60_000);

	it("keeps linear memory bounded with zero heap leaks across 200 repeated alloc_buf/verify/free_buf cycles", () => {
		const kernel = createRustKernel();
		const items = Array.from({ length: 64 }, (_, i) => signedItem(1000 + i));
		const seed = new Uint8Array(32).fill(0x5a);
		const totalMsgBytes = items.reduce((acc, it) => acc + it.message.byteLength, 0);
		const totalNeeded = 32 + items.length * 104 + totalMsgBytes;

		const runOnce = (): number => {
			const base = kernel.alloc_buf(totalNeeded);
			expect(base).toBeGreaterThan(0);
			try {
				const memU8 = new Uint8Array(kernel.memory.buffer);
				const view = new DataView(kernel.memory.buffer);
				const seedPtr = base;
				const entriesPtr = seedPtr + 32;
				let msgCursor = entriesPtr + items.length * 104;
				memU8.set(seed, seedPtr);
				for (let i = 0; i < items.length; i++) {
					const it = items[i];
					const off = entriesPtr + i * 104;
					memU8.set(it.signature, off);
					memU8.set(it.publicKey, off + 64);
					view.setUint32(off + 96, msgCursor, true);
					view.setUint32(off + 100, it.message.byteLength, true);
					memU8.set(it.message, msgCursor);
					msgCursor += it.message.byteLength;
				}
				return kernel.verify_ed25519_batch(entriesPtr, items.length, seedPtr);
			} finally {
				kernel.free_buf(base, totalNeeded);
			}
		};

		// Warmup allocation establishes steady-state linear memory watermark
		for (let i = 0; i < 5; i++) expect(runOnce()).toBe(1);
		const steadyBytes = kernel.memory.buffer.byteLength;

		// 200 subsequent cycles must NOT grow WASM linear memory
		for (let i = 0; i < 200; i++) {
			expect(runOnce()).toBe(1);
		}
		expect(kernel.memory.buffer.byteLength).toBe(steadyBytes);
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

	it("handles multi-chunk batches across MAX_WASM_ED25519_BATCH_SIZE and locates a bad equation in the short tail", async () => {
		const item = signedItem(9999);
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
