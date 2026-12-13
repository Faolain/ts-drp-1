import { ed25519 } from "@noble/curves/ed25519.js";
import { createHash, createPublicKey, generateKeyPairSync, verify as nodeVerify, sign } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import {
	ARCHIVE_AVAILABILITY_RECEIPT_PROFILE_ID,
	digestArchiveAvailabilityReceipt,
	encodeArchiveAvailabilityReceiptPayload,
	verifyArchiveAvailabilityReceipt,
	verifyArchiveAvailabilityReceiptBatch,
} from "../src/archive-availability.js";
import {
	ED25519_BATCH_WASM_BACKEND,
	ED25519_BATCH_WASM_BASE64,
	ED25519_BATCH_WASM_BYTE_LENGTH,
} from "../src/wasm-accelerator/ed25519-batch-wasm-bytes.js";
import {
	type Ed25519BatchVerifyItem,
	ed25519StrictPrecheckBytes,
	isEd25519BatchWasmAvailable,
	MAX_WASM_ED25519_BATCH_SIZE,
	verifyArchiveSignatureBatchStrict,
	verifyEd25519BatchStrictSync,
	verifyEd25519StrictPureTs,
} from "../src/wasm-accelerator/index.js";

const ZERO = BigInt(0);
const ONE = BigInt(1);
const TWO = BigInt(2);
const EIGHT = BigInt(8);
const MASK_BYTE = BigInt(0xff);
const P = (ONE << BigInt(255)) - BigInt(19);
const L = (ONE << BigInt(252)) + BigInt("27742317777372353535851937790883648493");
const Point = ed25519.Point;
const BASEPOINT = Point.BASE;
const T8 = Point.fromHex("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a");
const TORSION_POINTS = Array.from({ length: 8 }, (_, k) => (k === 0 ? Point.ZERO : T8.multiplyUnsafe(BigInt(k))));
const SMALL_ORDER_BYTES = TORSION_POINTS.map((pt) => pt.toBytes());

const SPKI_PREFIX = Uint8Array.of(0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00);

interface BatchWasmKernel extends WebAssembly.Exports {
	memory: WebAssembly.Memory;
	alloc_buf(len: number): number;
	free_buf(ptr: number, len: number): void;
	verify_ed25519_batch(entriesPtr: number, count: number, seedPtr: number): number;
}

function createKernel(): { readonly kernel: BatchWasmKernel; readonly mod: WebAssembly.Module } {
	const raw = Buffer.from(ED25519_BATCH_WASM_BASE64, "base64");
	expect(raw.byteLength).toBe(ED25519_BATCH_WASM_BYTE_LENGTH);
	const mod = new WebAssembly.Module(raw);
	return { kernel: new WebAssembly.Instance(mod, {}).exports as BatchWasmKernel, mod };
}

function createPrng(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s ^= s << 13;
		s ^= s >>> 17;
		s ^= s << 5;
		return s >>> 0;
	};
}

function randomBytesSeeded(next: () => number, len: number): Uint8Array {
	const out = new Uint8Array(len);
	for (let i = 0; i < len; i++) out[i] = next() & 0xff;
	return out;
}

function mod(value: bigint, modulus: bigint): bigint {
	const r = value % modulus;
	return r >= ZERO ? r : r + modulus;
}

function leToBigInt(bytes: Uint8Array): bigint {
	let out = ZERO;
	for (let i = bytes.byteLength - 1; i >= 0; i--) {
		out = (out << EIGHT) | BigInt(bytes[i]);
	}
	return out;
}

function bigIntToLe32(value: bigint): Uint8Array {
	const out = new Uint8Array(32);
	let x = value;
	for (let i = 0; i < 32; i++) {
		out[i] = Number(x & MASK_BYTE);
		x >>= EIGHT;
	}
	return out;
}

function ed25519Challenge(rBytes: Uint8Array, aBytes: Uint8Array, msg: Uint8Array): bigint {
	const digest = createHash("sha512").update(rBytes).update(aBytes).update(msg).digest();
	return mod(leToBigInt(digest), L);
}

function opensslVerifyStrict(sig: Uint8Array, msg: Uint8Array, pub: Uint8Array): boolean {
	if (sig.byteLength !== 64 || pub.byteLength !== 32) return false;
	try {
		const spki = Buffer.allocUnsafe(SPKI_PREFIX.byteLength + 32);
		spki.set(SPKI_PREFIX, 0);
		spki.set(pub, SPKI_PREFIX.byteLength);
		const keyObj = createPublicKey({ key: spki, format: "der", type: "spki" });
		return nodeVerify(null, msg, keyObj, sig) === true;
	} catch {
		return false;
	}
}

function nobleVerifyV2(sig: Uint8Array, msg: Uint8Array, pub: Uint8Array): boolean {
	try {
		return ed25519.verify(sig, msg, pub, { zip215: false });
	} catch {
		return false;
	}
}

function makeSeededKey(seed: Uint8Array): {
	readonly a: bigint;
	readonly A: typeof BASEPOINT;
	readonly pub: Uint8Array;
} {
	const ext = ed25519.utils.getExtendedPublicKey(seed);
	return { a: ext.scalar, A: ext.point, pub: ext.pointBytes };
}

function craftSignature(params: {
	readonly a: bigint;
	readonly pubBytes: Uint8Array;
	readonly msg: Uint8Array;
	readonly r: bigint;
	readonly torsionR?: typeof BASEPOINT;
	readonly rBytesOverride?: Uint8Array;
	readonly sOffset?: bigint;
}): Uint8Array {
	const rBytes =
		params.rBytesOverride ??
		BASEPOINT.multiplyUnsafe(params.r)
			.add(params.torsionR ?? Point.ZERO)
			.toBytes();
	const k = ed25519Challenge(rBytes, params.pubBytes, params.msg);
	const s = mod(params.r + k * params.a, L) + (params.sOffset ?? ZERO);
	const sig = new Uint8Array(64);
	sig.set(rBytes, 0);
	sig.set(bigIntToLe32(s), 32);
	return sig;
}

function makeOpenSslSignedItem(msg: Uint8Array): {
	readonly item: Ed25519BatchVerifyItem;
	readonly privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"];
} {
	const kp = generateKeyPairSync("ed25519");
	const pub = new Uint8Array(kp.publicKey.export({ format: "der", type: "spki" }).subarray(-32));
	const sig = new Uint8Array(sign(null, msg, kp.privateKey));
	return { item: { signature: sig, message: msg, publicKey: pub }, privateKey: kp.privateKey };
}

describe("Ed25519 batch verifier adversarial & differential audit suite", () => {
	it("handles all 8 small-order torsion points as A, as R, and added to valid points with exact ts-drp-ed25519-acceptance-v2 parity", async () => {
		const rng = createPrng(0x7051_0001);
		const honestKey = makeSeededKey(randomBytesSeeded(rng, 32));
		const msg = randomBytesSeeded(rng, 48);
		const rScalar = mod(leToBigInt(randomBytesSeeded(rng, 64)), L - ONE) + ONE;
		const honestSig = craftSignature({ a: honestKey.a, pubBytes: honestKey.pub, msg, r: rScalar });
		const honestBatch: Ed25519BatchVerifyItem[] = Array.from({ length: 16 }, (_, idx) => {
			const m = Uint8Array.of(idx, ...msg);
			const s = craftSignature({ a: honestKey.a, pubBytes: honestKey.pub, msg: m, r: mod(rScalar + BigInt(idx), L) });
			return { signature: s, message: m, publicKey: honestKey.pub };
		});

		expect(verifyEd25519BatchStrictSync(honestBatch).backend).toBe("wasm-batch");

		for (let t = 0; t < SMALL_ORDER_BYTES.length; t++) {
			const torsionBytes = SMALL_ORDER_BYTES[t];
			const torsionPt = TORSION_POINTS[t];

			// 1. Small-order A (with valid R+S, with small-order R, and with S = 0 cofactor-8 attack) -> MUST reject.
			const smallOrderACases: Ed25519BatchVerifyItem[] = [
				{ signature: honestSig, message: msg, publicKey: torsionBytes },
				{
					signature: ((): Uint8Array => {
						const s = new Uint8Array(64);
						s.set(torsionBytes, 0);
						return s; // S = 0
					})(),
					message: msg,
					publicKey: torsionBytes,
				},
				{
					signature: ((): Uint8Array => {
						const s = new Uint8Array(64);
						s.set(torsionBytes, 0);
						s.set(bigIntToLe32(ZERO), 32);
						return s;
					})(),
					message: msg,
					publicKey: torsionBytes,
				},
			];
			for (const bad of smallOrderACases) {
				expect(ed25519StrictPrecheckBytes(bad.signature, bad.publicKey)).toBe(false);
				expect(nobleVerifyV2(bad.signature, bad.message, bad.publicKey)).toBe(false);
				expect(verifyEd25519StrictPureTs(bad.signature, bad.message, bad.publicKey)).toBe(false);

				const poisoned = honestBatch.slice();
				poisoned[7] = bad;
				const syncRes = verifyEd25519BatchStrictSync(poisoned);
				const asyncRes = await verifyArchiveSignatureBatchStrict(poisoned);
				expect(syncRes).toEqual({
					allValid: false,
					verifiedCount: 15,
					failedIndices: [7],
					backend: "per-signature-fallback",
				});
				expect(asyncRes).toEqual(syncRes);
			}

			// 2. Small-order R with honest A and random/wrong S (forged) -> MUST reject.
			const forgedSmallR = new Uint8Array(64);
			forgedSmallR.set(torsionBytes, 0);
			forgedSmallR.set(honestSig.subarray(32, 64), 32);
			expect(ed25519StrictPrecheckBytes(forgedSmallR, honestKey.pub)).toBe(true);
			expect(nobleVerifyV2(forgedSmallR, msg, honestKey.pub)).toBe(false);
			expect(opensslVerifyStrict(forgedSmallR, msg, honestKey.pub)).toBe(false);
			{
				const poisoned = honestBatch.slice();
				poisoned[3] = { signature: forgedSmallR, message: msg, publicKey: honestKey.pub };
				const res = verifyEd25519BatchStrictSync(poisoned);
				expect(res.allValid).toBe(false);
				expect(res.failedIndices).toEqual([3]);
				expect(res.backend).toBe("per-signature-fallback");
			}

			// 3. Valid cofactored signature with small-order R (`r = 0`, `R = T_t`, `S = k*a mod L`):
			//    ts-drp-ed25519-acceptance-v2 (noble zip215:false) accepts ALL 8, OpenSSL accepts ONLY identity (t=0).
			//    Audited Rust ed25519-zebra verifies the cofactored equation `[8]Q == O`, so valid small-order R
			//    passes DIRECTLY on the `wasm-batch` fast path with exact ts-drp-ed25519-acceptance-v2 parity!
			const validSmallRSig = craftSignature({
				a: honestKey.a,
				pubBytes: honestKey.pub,
				msg,
				r: ZERO,
				torsionR: torsionPt,
			});
			expect(ed25519StrictPrecheckBytes(validSmallRSig, honestKey.pub)).toBe(true);
			expect(nobleVerifyV2(validSmallRSig, msg, honestKey.pub)).toBe(true);
			expect(opensslVerifyStrict(validSmallRSig, msg, honestKey.pub)).toBe(t === 0);
			expect(verifyEd25519StrictPureTs(validSmallRSig, msg, honestKey.pub)).toBe(true);
			{
				const batchWithSmallR = honestBatch.slice();
				batchWithSmallR[5] = { signature: validSmallRSig, message: msg, publicKey: honestKey.pub };
				const syncRes = verifyEd25519BatchStrictSync(batchWithSmallR);
				const asyncRes = await verifyArchiveSignatureBatchStrict(batchWithSmallR);
				expect(syncRes).toEqual({
					allValid: true,
					verifiedCount: 16,
					failedIndices: [],
					backend: "wasm-batch",
				});
				expect(asyncRes).toEqual(syncRes);
			}

			if (t === 0) continue;

			// 4. Forged torsion offset added to existing honest R or A without re-signing -> MUST reject everywhere.
			const rPlusT = Point.fromBytes(honestSig.subarray(0, 32)).add(torsionPt).toBytes();
			const forgedRPlusT = new Uint8Array(64);
			forgedRPlusT.set(rPlusT, 0);
			forgedRPlusT.set(honestSig.subarray(32, 64), 32);
			expect(nobleVerifyV2(forgedRPlusT, msg, honestKey.pub)).toBe(false);
			expect(opensslVerifyStrict(forgedRPlusT, msg, honestKey.pub)).toBe(false);
			{
				const poisoned = honestBatch.slice();
				poisoned[9] = { signature: forgedRPlusT, message: msg, publicKey: honestKey.pub };
				const syncRes = verifyEd25519BatchStrictSync(poisoned);
				const asyncRes = await verifyArchiveSignatureBatchStrict(poisoned);
				expect(syncRes.allValid).toBe(false);
				expect(syncRes.failedIndices).toEqual([9]);
				expect(asyncRes.failedIndices).toEqual([9]);
			}

			const aPlusT = honestKey.A.add(torsionPt).toBytes();
			expect(nobleVerifyV2(honestSig, msg, aPlusT)).toBe(false);
			expect(opensslVerifyStrict(honestSig, msg, aPlusT)).toBe(false);
			{
				const poisoned = honestBatch.slice();
				poisoned[11] = { signature: honestSig, message: msg, publicKey: aPlusT };
				const syncRes = verifyEd25519BatchStrictSync(poisoned);
				expect(syncRes.allValid).toBe(false);
				expect(syncRes.failedIndices).toEqual([11]);
			}

			// 5. Valid cofactored signature over mixed-order A' = A + T_t or R' = rB + T_t:
			//    Matches noble zip215:false (`true`) in both sync and async batch verifiers.
			const validMixedRSig = craftSignature({
				a: honestKey.a,
				pubBytes: honestKey.pub,
				msg,
				r: rScalar,
				torsionR: torsionPt,
			});
			const validMixedASig = craftSignature({
				a: honestKey.a,
				pubBytes: aPlusT,
				msg,
				r: rScalar,
			});
			expect(nobleVerifyV2(validMixedRSig, msg, honestKey.pub)).toBe(true);
			expect(nobleVerifyV2(validMixedASig, msg, aPlusT)).toBe(true);
			expect(opensslVerifyStrict(validMixedRSig, msg, honestKey.pub)).toBe(false);
			{
				const mixedBatch = honestBatch.slice();
				mixedBatch[2] = { signature: validMixedRSig, message: msg, publicKey: honestKey.pub };
				mixedBatch[12] = { signature: validMixedASig, message: msg, publicKey: aPlusT };
				const syncRes = verifyEd25519BatchStrictSync(mixedBatch);
				const asyncRes = await verifyArchiveSignatureBatchStrict(mixedBatch);
				expect(syncRes.allValid).toBe(true);
				expect(asyncRes.allValid).toBe(true);
			}
		}

		// 6. Archive availability receipt single vs batch parity on cofactored mixed-order receipt
		const payload = {
			version: 1 as const,
			kind: "drp-archive-availability-receipt" as const,
			roomId: "room:torsion-parity",
			archiveRootDigest: "ab".repeat(32),
			fromEpoch: 0,
			toEpoch: 1,
			segmentCount: 2,
			totalBytes: 2048,
			mirrorPeerId: "mirror-torsion",
			issuedAtMs: 1_000_000,
			expiresAtMs: 2_000_000,
		};
		const exactCanonicalPayloadBytes = encodeArchiveAvailabilityReceiptPayload(payload);
		const digest = digestArchiveAvailabilityReceipt(exactCanonicalPayloadBytes);
		const cofactoredReceiptSig = craftSignature({
			a: honestKey.a,
			pubBytes: honestKey.pub,
			msg: digest,
			r: rScalar,
			torsionR: TORSION_POINTS[4], // order-2 torsion
		});
		const receiptInput = {
			receipt: {
				profileId: ARCHIVE_AVAILABILITY_RECEIPT_PROFILE_ID,
				payload,
				exactCanonicalPayloadBytes,
				signature: cofactoredReceiptSig,
				mirrorPublicKey: honestKey.pub,
			},
			expectedRoomId: payload.roomId,
			expectedArchiveRootDigest: payload.archiveRootDigest,
			authorizedMirrors: new Map([["mirror-torsion", honestKey.pub]]),
			nowMs: 1_500_000,
		};
		const singleReceiptRes = await verifyArchiveAvailabilityReceipt(receiptInput);
		const batchReceiptRes = await verifyArchiveAvailabilityReceiptBatch([receiptInput]);
		expect(singleReceiptRes.ok).toBe(true);
		expect(batchReceiptRes[0].ok).toBe(singleReceiptRes.ok);
	});

	it("rejects all non-canonical field encodings (y >= 2^255-19, -0), off-curve points, non-canonical S >= L, S = 0 forgeries, and malformed lengths", async () => {
		const { item: validItem } = makeOpenSslSignedItem(Uint8Array.from([1, 2, 3, 4]));
		const validBatch = Array.from({ length: 16 }, () => validItem);

		const badItems: Array<{ name: string; item: Ed25519BatchVerifyItem }> = [];

		// All 19 non-canonical y in [p, 2^255 - 1] with BOTH sign bits 0 and 1 (for both A and R)
		for (let offset = 0; offset < 19; offset++) {
			for (const signBit of [0, 0x80]) {
				const enc = bigIntToLe32(P + BigInt(offset));
				enc[31] |= signBit;
				const badR = new Uint8Array(validItem.signature);
				badR.set(enc, 0);
				badItems.push({ name: `y=p+${offset} sign=${signBit >> 7} R`, item: { ...validItem, signature: badR } });
				badItems.push({ name: `y=p+${offset} sign=${signBit >> 7} A`, item: { ...validItem, publicKey: enc } });
			}
		}

		// Both -0 encodings: (x=0, y=1, sign=1) and (x=0, y=p-1, sign=1)
		for (const y of [ONE, P - ONE]) {
			const negZero = bigIntToLe32(y);
			negZero[31] |= 0x80;
			const badR = new Uint8Array(validItem.signature);
			badR.set(negZero, 0);
			badItems.push({ name: `-0 (y=${y === ONE ? "1" : "p-1"}) R`, item: { ...validItem, signature: badR } });
			badItems.push({ name: `-0 (y=${y === ONE ? "1" : "p-1"}) A`, item: { ...validItem, publicKey: negZero } });
		}

		// Off-curve canonical y values (find first 8 y values that do not decode on Curve25519)
		let offCurveFound = 0;
		for (let y = TWO; offCurveFound < 8; y += ONE) {
			const enc = bigIntToLe32(y);
			try {
				Point.fromBytes(enc);
			} catch {
				offCurveFound++;
				const badR = new Uint8Array(validItem.signature);
				badR.set(enc, 0);
				badItems.push({ name: `off-curve y=${y} R`, item: { ...validItem, signature: badR } });
				badItems.push({ name: `off-curve y=${y} A`, item: { ...validItem, publicKey: enc } });
			}
		}

		// Non-canonical S >= L: S = L, S = L+1, S = S_orig + L, S = S_orig + 2L, S = 2^255, S = 2^256 - 1
		const sOrig = leToBigInt(validItem.signature.subarray(32, 64));
		const badScalars: Array<[string, bigint]> = [
			["S == L", L],
			["S == L + 1", L + ONE],
			["S == S_orig + L", sOrig + L],
			["S == S_orig + 2L", sOrig + TWO * L],
			["S == 2^255", ONE << BigInt(255)],
			["S == 2^256 - 1", (ONE << BigInt(256)) - ONE],
		];
		for (const [label, sc] of badScalars) {
			const badSig = new Uint8Array(64);
			badSig.set(validItem.signature.subarray(0, 32), 0);
			badSig.set(bigIntToLe32(sc), 32);
			badItems.push({ name: label, item: { ...validItem, signature: badSig } });
		}

		// S = 0 forgery
		{
			const zeroS = new Uint8Array(64);
			zeroS.set(validItem.signature.subarray(0, 32), 0);
			badItems.push({ name: "S == 0 forgery", item: { ...validItem, signature: zeroS } });
		}

		// Malformed lengths
		badItems.push(
			{ name: "empty signature", item: { ...validItem, signature: new Uint8Array(0) } },
			{ name: "short signature (63 B)", item: { ...validItem, signature: validItem.signature.subarray(0, 63) } },
			{ name: "long signature (65 B)", item: { ...validItem, signature: new Uint8Array(65) } },
			{ name: "short pubkey (31 B)", item: { ...validItem, publicKey: validItem.publicKey.subarray(0, 31) } },
			{ name: "long pubkey (33 B)", item: { ...validItem, publicKey: new Uint8Array(33) } }
		);

		for (const tc of badItems) {
			expect(nobleVerifyV2(tc.item.signature, tc.item.message, tc.item.publicKey), tc.name).toBe(false);
			expect(opensslVerifyStrict(tc.item.signature, tc.item.message, tc.item.publicKey), tc.name).toBe(false);
			expect(verifyEd25519StrictPureTs(tc.item.signature, tc.item.message, tc.item.publicKey), tc.name).toBe(false);

			const batch = validBatch.slice();
			batch[11] = tc.item;
			const syncRes = verifyEd25519BatchStrictSync(batch);
			expect(syncRes.allValid, tc.name).toBe(false);
			expect(syncRes.failedIndices, tc.name).toEqual([11]);
			expect(syncRes.backend, tc.name).toBe("per-signature-fallback");

			const asyncRes = await verifyArchiveSignatureBatchStrict(batch);
			expect(asyncRes.allValid, tc.name).toBe(false);
			expect(asyncRes.failedIndices, tc.name).toEqual([11]);
		}

		// Empty message (0 bytes) valid & tampered
		const { item: emptyMsgItem } = makeOpenSslSignedItem(new Uint8Array(0));
		const emptyBatch = Array.from({ length: 16 }, () => emptyMsgItem);
		expect(verifyEd25519BatchStrictSync(emptyBatch).allValid).toBe(true);
		expect(verifyEd25519BatchStrictSync(emptyBatch).backend).toBe("wasm-batch");
		const emptyBad = emptyBatch.slice();
		emptyBad[0] = { ...emptyMsgItem, message: Uint8Array.of(0) };
		expect(verifyEd25519BatchStrictSync(emptyBad).failedIndices).toEqual([0]);
	});

	it("detects single-bit flips across R, S, A, and M across batch sizes 1, 2, 15, 16, 17, 31, 32, 64, 128, 256 (single- and multi-author)", () => {
		const rng = createPrng(0xb17f_1190);
		const sizes = [1, 2, 15, 16, 17, 31, 32, 64, 128, 256];
		const sharedKp = generateKeyPairSync("ed25519");
		const sharedPub = new Uint8Array(sharedKp.publicKey.export({ format: "der", type: "spki" }).subarray(-32));
		const multiKps = Array.from({ length: 16 }, () => {
			const kp = generateKeyPairSync("ed25519");
			return {
				privateKey: kp.privateKey,
				pub: new Uint8Array(kp.publicKey.export({ format: "der", type: "spki" }).subarray(-32)),
			};
		});

		for (const n of sizes) {
			for (const multiAuthor of [false, true]) {
				const batch: Ed25519BatchVerifyItem[] = [];
				for (let i = 0; i < n; i++) {
					const msg = randomBytesSeeded(rng, 1 + (rng() % 96));
					const kp = multiAuthor ? multiKps[i % multiKps.length] : { privateKey: sharedKp.privateKey, pub: sharedPub };
					const sig = new Uint8Array(sign(null, msg, kp.privateKey));
					batch.push({ signature: sig, message: msg, publicKey: kp.pub });
				}

				const okSync = verifyEd25519BatchStrictSync(batch, { minBatchSize: 1 });
				expect(okSync).toEqual({
					allValid: true,
					verifiedCount: n,
					failedIndices: [],
					backend: "wasm-batch",
				});

				// Flip one bit in each of R, S, A, and M at distinct deterministic indices
				const targetIdx = n === 1 ? 0 : rng() % n;
				const base = batch[targetIdx];
				const mutations: Array<{ field: string; mutated: Ed25519BatchVerifyItem }> = [
					{
						field: "R",
						mutated: {
							...base,
							signature: base.signature.map((b, idx) => (idx === rng() % 32 ? b ^ (1 << (rng() & 7)) : b)),
						},
					},
					{
						field: "S",
						mutated: {
							...base,
							signature: base.signature.map((b, idx) => (idx === 32 + (rng() % 32) ? b ^ (1 << (rng() & 7)) : b)),
						},
					},
					{
						field: "A",
						mutated: {
							...base,
							publicKey: base.publicKey.map((b, idx) => (idx === rng() % 32 ? b ^ (1 << (rng() & 7)) : b)),
						},
					},
					{
						field: "M",
						mutated: {
							...base,
							message: base.message.map((b, idx) => (idx === rng() % base.message.length ? b ^ (1 << (rng() & 7)) : b)),
						},
					},
				];

				for (const { field, mutated } of mutations) {
					// Guarantee at least one bit actually changed
					const orig = field === "A" ? base.publicKey : field === "M" ? base.message : base.signature;
					const nextBytes = field === "A" ? mutated.publicKey : field === "M" ? mutated.message : mutated.signature;
					if (Buffer.compare(orig, nextBytes) === 0) {
						nextBytes[field === "S" ? 32 : 0] ^= 1;
					}

					const ossl = opensslVerifyStrict(mutated.signature, mutated.message, mutated.publicKey);
					const noble = nobleVerifyV2(mutated.signature, mutated.message, mutated.publicKey);
					expect(ossl, `n=${n} multi=${multiAuthor} field=${field}`).toBe(false);
					expect(noble, `n=${n} multi=${multiAuthor} field=${field}`).toBe(false);

					const poisoned = batch.slice();
					poisoned[targetIdx] = mutated;
					const syncRes = verifyEd25519BatchStrictSync(poisoned, { minBatchSize: 1 });
					expect(syncRes.allValid, `n=${n} multi=${multiAuthor} field=${field}`).toBe(false);
					expect(syncRes.failedIndices, `n=${n} multi=${multiAuthor} field=${field}`).toEqual([targetIdx]);
					expect(syncRes.backend, `n=${n} multi=${multiAuthor} field=${field}`).toBe("per-signature-fallback");
				}
			}
		}

		// Exhaustive bit-position sweep across all 256 bits of R, 256 bits of S, and 256 bits of A
		const { item: sweepBase } = makeOpenSslSignedItem(Uint8Array.from([0xde, 0xad, 0xbe, 0xef]));
		const sweepBatch = Array.from({ length: 16 }, () => sweepBase);
		for (let bit = 0; bit < 256; bit += 8) {
			const byteIdx = bit >> 3;
			const mask = 1 << (bit & 7);
			const badR = new Uint8Array(sweepBase.signature);
			badR[byteIdx] ^= mask;
			const badS = new Uint8Array(sweepBase.signature);
			badS[32 + byteIdx] ^= mask;
			const badA = new Uint8Array(sweepBase.publicKey);
			badA[byteIdx] ^= mask;

			for (const item of [
				{ ...sweepBase, signature: badR },
				{ ...sweepBase, signature: badS },
				{ ...sweepBase, publicKey: badA },
			]) {
				const b = sweepBatch.slice();
				b[4] = item;
				const r = verifyEd25519BatchStrictSync(b);
				expect(r.allValid).toBe(false);
				expect(r.failedIndices).toEqual([4]);
			}
		}
	}, 60_000);

	it("defeats cancelling-error pairs (e, -e) via fresh CSPRNG weights z_i while proving unweighted cancellation would fail", async () => {
		const rng = createPrng(0xca0c_e111);
		const k = makeSeededKey(randomBytesSeeded(rng, 32));
		const msg1 = Uint8Array.from(Buffer.from("cancelling-pair-msg-1"));
		const msg2 = Uint8Array.from(Buffer.from("cancelling-pair-msg-2"));
		const r1 = mod(leToBigInt(randomBytesSeeded(rng, 64)), L - ONE) + ONE;
		const r2 = mod(leToBigInt(randomBytesSeeded(rng, 64)), L - ONE) + ONE;
		const delta = BigInt("1234567890123456789");

		// Construct two individually INVALID signatures whose errors are exact inverses:
		// E_1 = R_1 + k_1 A - S_1 B = -delta * B
		// E_2 = R_2 + k_2 A - S_2 B = +delta * B
		// So E_1 + E_2 == O!
		const r1Bytes = BASEPOINT.multiplyUnsafe(r1).toBytes();
		const r2Bytes = BASEPOINT.multiplyUnsafe(r2).toBytes();
		const h1 = ed25519Challenge(r1Bytes, k.pub, msg1);
		const h2 = ed25519Challenge(r2Bytes, k.pub, msg2);
		const s1 = mod(r1 + h1 * k.a + delta, L);
		const s2 = mod(r2 + h2 * k.a - delta, L);

		const sig1 = new Uint8Array(64);
		sig1.set(r1Bytes, 0);
		sig1.set(bigIntToLe32(s1), 32);
		const sig2 = new Uint8Array(64);
		sig2.set(r2Bytes, 0);
		sig2.set(bigIntToLe32(s2), 32);

		expect(nobleVerifyV2(sig1, msg1, k.pub)).toBe(false);
		expect(nobleVerifyV2(sig2, msg2, k.pub)).toBe(false);
		expect(opensslVerifyStrict(sig1, msg1, k.pub)).toBe(false);
		expect(opensslVerifyStrict(sig2, msg2, k.pub)).toBe(false);

		// First prove mathematically that equal weights z_1 = z_2 = 1 DO cancel (E_1 + E_2 == O).
		const e1 = Point.fromBytes(r1Bytes).add(k.A.multiplyUnsafe(h1)).subtract(BASEPOINT.multiplyUnsafe(s1));
		const e2 = Point.fromBytes(r2Bytes).add(k.A.multiplyUnsafe(h2)).subtract(BASEPOINT.multiplyUnsafe(s2));
		expect(e1.equals(Point.ZERO)).toBe(false);
		expect(e2.equals(Point.ZERO)).toBe(false);
		expect(e1.add(e2).equals(Point.ZERO)).toBe(true);

		// Now prove production Rust ed25519-zebra batch verifier with fresh 256-bit WebCrypto CSPRNG seed
		// driving ChaCha12Rng ALWAYS rejects both across 50 trials.
		const honest = Array.from({ length: 14 }, (_, i) => {
			const m = Uint8Array.from(Buffer.from(`honest-${i}`));
			return {
				signature: craftSignature({ a: k.a, pubBytes: k.pub, msg: m, r: mod(r1 + BigInt(i + 10), L) }),
				message: m,
				publicKey: k.pub,
			};
		});
		const poisonedBatch: Ed25519BatchVerifyItem[] = [
			...honest.slice(0, 5),
			{ signature: sig1, message: msg1, publicKey: k.pub },
			...honest.slice(5, 10),
			{ signature: sig2, message: msg2, publicKey: k.pub },
			...honest.slice(10),
		];
		for (let trial = 0; trial < 50; trial++) {
			const syncRes = verifyEd25519BatchStrictSync(poisonedBatch);
			expect(syncRes.allValid).toBe(false);
			expect(syncRes.failedIndices).toEqual([5, 11]);
			expect(syncRes.backend).toBe("per-signature-fallback");
		}
		const asyncRes = await verifyArchiveSignatureBatchStrict(poisonedBatch);
		expect(asyncRes.allValid).toBe(false);
		expect(asyncRes.failedIndices).toEqual([5, 11]);
	});

	it("enforces Rust WASM ABI bounds, zero-import isolation, non-overlap checks, and graceful fallback when CSPRNG throws", () => {
		expect(isEd25519BatchWasmAvailable()).toBe(true);
		expect(ED25519_BATCH_WASM_BACKEND).toContain("ed25519-zebra");
		expect(ED25519_BATCH_WASM_BACKEND).toContain("fiat");

		const { kernel, mod } = createKernel();
		expect(WebAssembly.Module.imports(mod)).toEqual([]);

		// alloc_buf / free_buf edge guards
		expect(kernel.alloc_buf(0)).toBe(0);
		expect(kernel.alloc_buf(16 * 1024 * 1024 + 1)).toBe(0);
		expect(() => kernel.free_buf(0, 0)).not.toThrow();
		expect(() => kernel.free_buf(3, 64)).not.toThrow();

		const slabLen = 4096;
		const base = kernel.alloc_buf(slabLen);
		expect(base).toBeGreaterThan(0);
		const seedPtr = base;
		const entriesPtr = base + 64;
		const msgPtr = base + 256;
		const memBytes = kernel.memory.buffer.byteLength;

		try {
			// Invalid count bounds -> -1
			expect(kernel.verify_ed25519_batch(entriesPtr, 0, seedPtr)).toBe(-1);
			expect(kernel.verify_ed25519_batch(entriesPtr, MAX_WASM_ED25519_BATCH_SIZE + 1, seedPtr)).toBe(-1);
			expect(kernel.verify_ed25519_batch(entriesPtr, 0xffffffff, seedPtr)).toBe(-1);

			// Null pointers -> -1
			expect(kernel.verify_ed25519_batch(0, 1, seedPtr)).toBe(-1);
			expect(kernel.verify_ed25519_batch(entriesPtr, 1, 0)).toBe(-1);

			// Overlapping entries & seed regions -> -1
			expect(kernel.verify_ed25519_batch(seedPtr, 1, seedPtr)).toBe(-1);
			expect(kernel.verify_ed25519_batch(seedPtr + 16, 1, seedPtr)).toBe(-1);
			expect(kernel.verify_ed25519_batch(seedPtr, 1, seedPtr + 32)).toBe(-1);

			// Out-of-bounds pointers & integer overflow beyond linear memory -> -1
			expect(kernel.verify_ed25519_batch(memBytes - 64, 1, seedPtr)).toBe(-1);
			expect(kernel.verify_ed25519_batch(entriesPtr, 1, memBytes - 16)).toBe(-1);
			expect(kernel.verify_ed25519_batch(0xffff_ffe0, 1, seedPtr)).toBe(-1);
			expect(kernel.verify_ed25519_batch(entriesPtr, 1, 0xffff_fff0)).toBe(-1);

			// Populate a valid entry, then test malformed msg_ptr / msg_len -> -1
			const mem = new Uint8Array(kernel.memory.buffer);
			const view = new DataView(mem.buffer);
			const { item } = makeOpenSslSignedItem(Uint8Array.of(1, 2, 3));
			mem.fill(0x42, seedPtr, seedPtr + 32);
			mem.set(item.signature, entriesPtr);
			mem.set(item.publicKey, entriesPtr + 64);
			mem.set(item.message, msgPtr);

			// Sanity: valid entry returns 1
			view.setUint32(entriesPtr + 96, msgPtr, true);
			view.setUint32(entriesPtr + 100, item.message.byteLength, true);
			expect(kernel.verify_ed25519_batch(entriesPtr, 1, seedPtr)).toBe(1);

			// msg_ptr + msg_len exceeds linear memory -> -1
			view.setUint32(entriesPtr + 96, memBytes - 4, true);
			view.setUint32(entriesPtr + 100, 16, true);
			expect(kernel.verify_ed25519_batch(entriesPtr, 1, seedPtr)).toBe(-1);

			// msg_ptr == 0 with non-zero msg_len -> -1
			view.setUint32(entriesPtr + 96, 0, true);
			view.setUint32(entriesPtr + 100, 3, true);
			expect(kernel.verify_ed25519_batch(entriesPtr, 1, seedPtr)).toBe(-1);

			// msg_len == 0 with out-of-bounds msg_ptr -> -1
			view.setUint32(entriesPtr + 96, memBytes + 8, true);
			view.setUint32(entriesPtr + 100, 0, true);
			expect(kernel.verify_ed25519_batch(entriesPtr, 1, seedPtr)).toBe(-1);

			// msg overlaps entries -> -1
			view.setUint32(entriesPtr + 96, entriesPtr + 8, true);
			view.setUint32(entriesPtr + 100, 8, true);
			expect(kernel.verify_ed25519_batch(entriesPtr, 1, seedPtr)).toBe(-1);

			// msg overlaps seed -> -1
			view.setUint32(entriesPtr + 96, seedPtr + 4, true);
			view.setUint32(entriesPtr + 100, 8, true);
			expect(kernel.verify_ed25519_batch(entriesPtr, 1, seedPtr)).toBe(-1);

			// msg_len exceeding 16 MiB cap (and u32 overflow) -> -1
			view.setUint32(entriesPtr + 96, msgPtr, true);
			view.setUint32(entriesPtr + 100, 16 * 1024 * 1024 + 1, true);
			expect(kernel.verify_ed25519_batch(entriesPtr, 1, seedPtr)).toBe(-1);
			view.setUint32(entriesPtr + 100, 0xffff_fffb, true);
			expect(kernel.verify_ed25519_batch(entriesPtr, 1, seedPtr)).toBe(-1);

			// Graceful fallback when crypto.getRandomValues throws
			const origCrypto = globalThis.crypto;
			Object.defineProperty(globalThis, "crypto", {
				value: {
					getRandomValues(): never {
						throw new Error("simulated CSPRNG failure");
					},
				},
				configurable: true,
				writable: true,
			});
			try {
				const batch = Array.from({ length: 16 }, () => item);
				const res = verifyEd25519BatchStrictSync(batch);
				expect(res).toEqual({
					allValid: true,
					verifiedCount: 16,
					failedIndices: [],
					backend: "per-signature-fallback",
				});
			} finally {
				Object.defineProperty(globalThis, "crypto", { value: origCrypto, configurable: true, writable: true });
			}
		} finally {
			kernel.free_buf(base, slabLen);
		}
	});

	it("matches OpenSSL crypto.verify(null, ...) across 200+ deterministic seeded fuzz batches covering all Pippenger window widths w=4..8", async () => {
		const rng = createPrng(0xf022_ed25);

		// Pre-generate 32 distinct OpenSSL Ed25519 keys for fast multi-author fuzzing
		const keys = Array.from({ length: 32 }, () => {
			const kp = generateKeyPairSync("ed25519");
			return {
				privateKey: kp.privateKey,
				pub: new Uint8Array(kp.publicKey.export({ format: "der", type: "spki" }).subarray(-32)),
			};
		});

		// Pre-generate a pool of 700 valid signatures (covers w=4 <32, w=5 <96, w=6 <240, w=7 <640, w=8 >=640!)
		const pool: Ed25519BatchVerifyItem[] = [];
		for (let i = 0; i < 700; i++) {
			const k = keys[i % keys.length];
			const msg = randomBytesSeeded(rng, rng() % 200); // exercises SHA-512 block boundaries 0..199 bytes
			const sig = new Uint8Array(sign(null, msg, k.privateKey));
			pool.push({ signature: sig, message: msg, publicKey: k.pub });
		}

		// 1. Verify large batches hitting every Pippenger window width w=4, 5, 6, 7, 8 (valid + 1-poisoned)
		const windowSizes = [
			{ n: 16, width: 4 }, // N+U+1 < 32 -> w=4
			{ n: 48, width: 5 }, // 32..95 -> w=5
			{ n: 140, width: 6 }, // 96..239 -> w=6
			{ n: 320, width: 7 }, // 240..639 -> w=7
			{ n: 650, width: 8 }, // >=640 -> w=8
		];
		for (const { n, width } of windowSizes) {
			const validSlice = pool.slice(0, n);
			const resOk = verifyEd25519BatchStrictSync(validSlice, { minBatchSize: 1 });
			expect(resOk.allValid, `valid w=${width}`).toBe(true);
			expect(resOk.verifiedCount, `valid w=${width}`).toBe(n);
			expect(resOk.backend, `valid w=${width}`).toBe("wasm-batch");

			const poisoned = validSlice.slice();
			const poisonIdx = rng() % n;
			const badSig = new Uint8Array(poisoned[poisonIdx].signature);
			badSig[rng() % 64] ^= 1 << (rng() & 7);
			poisoned[poisonIdx] = { ...poisoned[poisonIdx], signature: badSig };

			const resBad = verifyEd25519BatchStrictSync(poisoned, { minBatchSize: 1 });
			expect(resBad.allValid, `poisoned w=${width}`).toBe(false);
			expect(resBad.failedIndices, `poisoned w=${width}`).toEqual([poisonIdx]);
			expect(resBad.backend, `poisoned w=${width}`).toBe("per-signature-fallback");
		}

		// 2. 200 randomized differential fuzz trials comparing verifyEd25519BatchStrictSync vs OpenSSL per-sig
		for (let trial = 0; trial < 200; trial++) {
			const n = 1 + (rng() % 48);
			const singleAuthor = (trial & 1) === 0;
			const baseOffset = rng() % (pool.length - n);
			const batch: Ed25519BatchVerifyItem[] = [];
			const expectedFailed: number[] = [];

			for (let i = 0; i < n; i++) {
				let item = singleAuthor ? pool[(i * 32) % pool.length] : pool[baseOffset + i];
				// Mutate ~10% of batches (1-3 entries)
				if (trial % 3 === 0 && rng() % n < 2) {
					const mode = rng() % 5;
					if (mode === 0) {
						const s = new Uint8Array(item.signature);
						s[rng() % 32] ^= 1 << (rng() & 7);
						item = { ...item, signature: s };
					} else if (mode === 1) {
						const s = new Uint8Array(item.signature);
						s[32 + (rng() % 32)] ^= 1 << (rng() & 7);
						item = { ...item, signature: s };
					} else if (mode === 2) {
						const p = new Uint8Array(item.publicKey);
						p[rng() % 32] ^= 1 << (rng() & 7);
						item = { ...item, publicKey: p };
					} else if (mode === 3) {
						const m = new Uint8Array(item.message.byteLength + 1);
						m.set(item.message, 0);
						m[item.message.byteLength] = 0x42;
						item = { ...item, message: m };
					} else {
						// S + L malleation
						const s = new Uint8Array(64);
						s.set(item.signature.subarray(0, 32), 0);
						s.set(bigIntToLe32(leToBigInt(item.signature.subarray(32, 64)) + L), 32);
						item = { ...item, signature: s };
					}
				}
				batch.push(item);
				const osslOk = opensslVerifyStrict(item.signature, item.message, item.publicKey);
				const nobleOk = nobleVerifyV2(item.signature, item.message, item.publicKey);
				expect(osslOk).toBe(nobleOk);
				if (!osslOk) expectedFailed.push(i);
			}

			const syncRes = verifyEd25519BatchStrictSync(batch, { minBatchSize: 1 });
			expect(syncRes.allValid).toBe(expectedFailed.length === 0);
			expect(syncRes.failedIndices).toEqual(expectedFailed);
			if (expectedFailed.length === 0) {
				expect(syncRes.backend).toBe("wasm-batch");
			} else {
				expect(syncRes.backend).toBe("per-signature-fallback");
			}
			if (trial < 25) {
				const asyncRes = await verifyArchiveSignatureBatchStrict(batch, { minBatchSize: 1 });
				expect(asyncRes.allValid).toBe(syncRes.allValid);
				expect(asyncRes.failedIndices).toEqual(syncRes.failedIndices);
			}
		}
	}, 60_000);

	it("matches @noble/curves zip215:false with 0 diffs across the full 1,445-vector Wycheproof + RFC 8032 + djb sign.input + ZIP-215 + edge-cases corpus", async () => {
		type CorpusVector = {
			readonly group: string;
			readonly sig: Uint8Array;
			readonly msg: Uint8Array;
			readonly pub: Uint8Array;
			readonly id?: string;
		};
		type CorpusModule = {
			readonly RFC8032: readonly CorpusVector[];
			wycheproof(): readonly CorpusVector[];
			signInput(): readonly CorpusVector[];
			zip215(): readonly CorpusVector[];
			edgeCases(): readonly CorpusVector[];
		};
		const corpusPath = resolve(import.meta.dirname, "../../../tests/fixtures/ed25519-differential/corpus.mjs");
		const corpus = (await import(pathToFileURL(corpusPath).href)) as CorpusModule;

		const vectors: readonly CorpusVector[] = [
			...corpus.wycheproof(),
			...corpus.RFC8032,
			...corpus.signInput(),
			...corpus.zip215(),
			...corpus.edgeCases(),
		];
		expect(vectors.length).toBeGreaterThanOrEqual(1_400);

		const allAcceptedItems: Ed25519BatchVerifyItem[] = [];
		const diffs: string[] = [];

		for (let i = 0; i < vectors.length; i++) {
			const v = vectors[i];
			const expected = nobleVerifyV2(v.sig, v.msg, v.pub);
			const item: Ed25519BatchVerifyItem = { signature: v.sig, message: v.msg, publicKey: v.pub };
			const syncRes = verifyEd25519BatchStrictSync([item], { minBatchSize: 1 });
			if (syncRes.allValid !== expected) {
				diffs.push(`${v.group}#${v.id ?? i}: expected=${expected} got=${syncRes.allValid}`);
			}
			const pureTsAns = verifyEd25519StrictPureTs(v.sig, v.msg, v.pub);
			if (pureTsAns !== expected) {
				diffs.push(`${v.group}#${v.id ?? i} (pureTs): expected=${expected} got=${pureTsAns}`);
			}
			// Every valid vector under noble zip215:false (including cofactored small-order R / mixed-order A)
			// must pass directly on the audited Rust ed25519-zebra WASM fast path!
			if (expected) {
				expect(syncRes.backend, `${v.group}#${v.id ?? i}`).toBe("wasm-batch");
				allAcceptedItems.push(item);
			}
		}

		expect(diffs).toEqual([]);
		expect(allAcceptedItems.length).toBeGreaterThan(1_000);

		// Verify ALL accepted corpus vectors together in ONE single coarse Rust WASM batch call!
		const batchSync = verifyEd25519BatchStrictSync(allAcceptedItems);
		expect(batchSync).toEqual({
			allValid: true,
			verifiedCount: allAcceptedItems.length,
			failedIndices: [],
			backend: "wasm-batch",
		});
		const batchAsync = await verifyArchiveSignatureBatchStrict(allAcceptedItems);
		expect(batchAsync).toEqual(batchSync);
	}, 60_000);
});
