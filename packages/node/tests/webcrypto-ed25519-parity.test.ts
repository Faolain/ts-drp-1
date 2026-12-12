import { ed25519 } from "@noble/curves/ed25519.js";
import {
	importWebCryptoEd25519PrivateKey,
	prewarmEd25519Verify,
	prewarmEd25519VerifyBatch,
	signWithWebCryptoEd25519Key,
	verifyEd25519Async,
	verifyEd25519StrictAsyncTraced,
	webCryptoEd25519SignSupported,
	webCryptoEd25519VerifySupported,
} from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { expectPresent } from "./helpers/expect-present.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const DIFF_DIR = resolve(REPO_ROOT, "tests/fixtures/ed25519-differential");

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

const L_BIGINT = (BigInt(1) << BigInt(252)) + BigInt("27742317777372353535851937790883648493");

function bytesOfHex(hex: string): Uint8Array {
	return Uint8Array.from(Buffer.from(hex, "hex"));
}

function leBytesOfBigInt(value: bigint): Uint8Array {
	const out = new Uint8Array(32);
	const mask = BigInt(0xff);
	const shift = BigInt(8);
	let remaining = value;
	for (let index = 0; index < 32; index++) {
		out[index] = Number(remaining & mask);
		remaining >>= shift;
	}
	return out;
}

function bigIntOfLeBytes(bytes: Uint8Array, offset = 0): bigint {
	const shift = BigInt(8);
	let value = BigInt(0);
	for (let index = 31; index >= 0; index--) {
		value = (value << shift) | BigInt(bytes[offset + index] ?? 0);
	}
	return value;
}

function nobleStrict(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
	return ed25519.verify(signature, message, publicKey, { zip215: false });
}

describe("WebCrypto Ed25519 strict non-malleable parity (E1)", () => {
	it("self-tests and uses native WebCrypto Ed25519 fast path on honest signatures", async () => {
		const supported = await webCryptoEd25519VerifySupported();
		expect(supported).toBe(true);
		const signSupported = await webCryptoEd25519SignSupported();
		expect(signSupported).toBe(true);

		for (let i = 0; i < 32; i++) {
			const seed = new Uint8Array(32);
			for (let b = 0; b < 32; b++) seed[b] = (i * 37 + b * 13 + 7) & 0xff;
			const publicKey = ed25519.getPublicKey(seed);
			const digest = new Uint8Array(32);
			for (let b = 0; b < 32; b++) digest[b] = (i * 19 + b * 29 + 3) & 0xff;

			const nobleSig = ed25519.sign(digest, seed);
			const traced = await verifyEd25519StrictAsyncTraced(nobleSig, digest, publicKey, { forceWebCrypto: true });
			expect(traced.answer).toBe(true);
			expect(traced.path).toBe("webcrypto");
			expect(nobleStrict(nobleSig, digest, publicKey)).toBe(true);

			// Cross-verify: WebCrypto sign -> Noble strict verify + deterministic byte equality
			const cryptoKey = await importWebCryptoEd25519PrivateKey(seed);
			expect(cryptoKey).not.toBeNull();
			const webCryptoSig = await signWithWebCryptoEd25519Key(expectPresent(cryptoKey), digest);
			expect(webCryptoSig).toEqual(nobleSig);
			expect(nobleStrict(webCryptoSig, digest, publicKey)).toBe(true);
			const crossTraced = await verifyEd25519StrictAsyncTraced(webCryptoSig, digest, publicKey, {
				forceWebCrypto: true,
			});
			expect(crossTraced).toEqual({ answer: true, path: "webcrypto" });
		}
	});

	it("rejects all 8 small-order public keys A in O(1) pre-check before touching WebCrypto", async () => {
		const message = new Uint8Array(32).fill(0x42);
		for (const hexA of SMALL_ORDER_HEX) {
			const pubA = bytesOfHex(hexA);
			for (const hexR of SMALL_ORDER_HEX) {
				const sig = new Uint8Array(64);
				sig.set(bytesOfHex(hexR), 0);
				// S = 0 makes [8][0]B = 0 = [8]R + [8][k]A hold for small-order R and A!
				// Strict noble zip215:false MUST reject because A is small-order.
				const expected = nobleStrict(sig, message, pubA);
				expect(expected).toBe(false);
				const traced = await verifyEd25519StrictAsyncTraced(sig, message, pubA, { forceWebCrypto: true });
				expect(traced.answer).toBe(false);
				expect(traced.path).toBe("pre-refused");
			}
		}
	});

	it("matches noble 100% on small-order R points (including cofactored-only valid signatures)", async () => {
		const seed = new Uint8Array(32).fill(0x5a);
		const pub = ed25519.getPublicKey(seed);
		const message = new Uint8Array(32).fill(0x11);
		const validSig = ed25519.sign(message, seed);

		for (const hexR of SMALL_ORDER_HEX) {
			const sig = new Uint8Array(validSig);
			sig.set(bytesOfHex(hexR), 0);
			const expected = nobleStrict(sig, message, pub);
			const traced = await verifyEd25519StrictAsyncTraced(sig, message, pub, { forceWebCrypto: true });
			expect(traced.answer).toBe(expected);
		}
	});

	it("rejects non-canonical S >= L, y >= p, and x = 0 with sign bit set in O(1) pre-check", async () => {
		const seed = new Uint8Array(32).fill(0x33);
		const pub = ed25519.getPublicKey(seed);
		const message = new Uint8Array(32).fill(0x77);
		const validSig = ed25519.sign(message, seed);
		const validS = bigIntOfLeBytes(validSig, 32);

		// S = L, S = L + 1, S = validS + L, S = 2^256 - 1
		const badScalars: bigint[] = [
			L_BIGINT,
			L_BIGINT + BigInt(1),
			validS + L_BIGINT,
			(BigInt(1) << BigInt(256)) - BigInt(1),
		];
		for (const scalar of badScalars) {
			const malleated = new Uint8Array(validSig);
			malleated.set(leBytesOfBigInt(scalar), 32);
			expect(nobleStrict(malleated, message, pub)).toBe(false);
			const traced = await verifyEd25519StrictAsyncTraced(malleated, message, pub, { forceWebCrypto: true });
			expect(traced).toEqual({ answer: false, path: "pre-refused" });
		}

		// Non-canonical point encodings: y = p, y = p + 1, y = 2^255 - 1, (y = 1, sign = 1), (y = p - 1, sign = 1)
		const badPoints: readonly Uint8Array[] = [
			bytesOfHex("edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"), // y = p, sign 0
			bytesOfHex("edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"), // y = p, sign 1
			bytesOfHex("eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"), // y = p + 1
			bytesOfHex("ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"), // y = 2^255 - 1
			bytesOfHex("0100000000000000000000000000000000000000000000000000000000000080"), // y = 1, sign = 1 (x=0)
			bytesOfHex("ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"), // y = p - 1, sign = 1 (x=0)
		];
		for (const badPoint of badPoints) {
			// Bad A
			expect(nobleStrict(validSig, message, badPoint)).toBe(false);
			const badATraced = await verifyEd25519StrictAsyncTraced(validSig, message, badPoint, { forceWebCrypto: true });
			expect(badATraced).toEqual({ answer: false, path: "pre-refused" });
			// Bad R
			const badRSig = new Uint8Array(validSig);
			badRSig.set(badPoint, 0);
			expect(nobleStrict(badRSig, message, pub)).toBe(false);
			const badRTraced = await verifyEd25519StrictAsyncTraced(badRSig, message, pub, { forceWebCrypto: true });
			expect(badRTraced).toEqual({ answer: false, path: "pre-refused" });
		}
	});

	it("matches noble 100% across bit-flipped signatures, messages, and public keys", async () => {
		const seed = new Uint8Array(32).fill(0x9c);
		const pub = ed25519.getPublicKey(seed);
		const message = new Uint8Array(32);
		for (let i = 0; i < 32; i++) message[i] = i * 7;
		const sig = ed25519.sign(message, seed);

		for (let i = 0; i < 64; i++) {
			const flipped = new Uint8Array(sig);
			flipped[i] ^= 0x01 << i % 8;
			const expected = nobleStrict(flipped, message, pub);
			const traced = await verifyEd25519StrictAsyncTraced(flipped, message, pub, { forceWebCrypto: true });
			expect(traced.answer).toBe(expected);
			expect(traced.answer).toBe(false);
		}
		for (let i = 0; i < 32; i++) {
			const flippedMsg = new Uint8Array(message);
			flippedMsg[i] ^= 0x80;
			expect((await verifyEd25519StrictAsyncTraced(sig, flippedMsg, pub, { forceWebCrypto: true })).answer).toBe(false);
			const flippedPub = new Uint8Array(pub);
			flippedPub[i] ^= 0x40;
			expect((await verifyEd25519StrictAsyncTraced(sig, message, flippedPub, { forceWebCrypto: true })).answer).toBe(
				false
			);
		}
	});

	it("has zero disagreements with noble across Wycheproof, ZIP-215, and Taming-the-many-EdDSAs corpora", async () => {
		const wycheproof = JSON.parse(readFileSync(resolve(DIFF_DIR, "ed25519_test.json"), "utf8")) as {
			testGroups: { publicKey: { pk: string }; tests: { tcId: number; msg: string; sig: string }[] }[];
		};
		let total = 0;
		let webCryptoHits = 0;
		let preRefusals = 0;
		let nobleFallbacks = 0;

		for (const group of wycheproof.testGroups) {
			const pk = bytesOfHex(group.publicKey.pk);
			for (const vector of group.tests) {
				const sig = bytesOfHex(vector.sig);
				const msg = bytesOfHex(vector.msg);
				let nobleResult: { ok: true; value: boolean } | { ok: false };
				try {
					nobleResult = { ok: true, value: nobleStrict(sig, msg, pk) };
				} catch {
					nobleResult = { ok: false };
				}
				let actualResult: { ok: true; value: boolean; path: string } | { ok: false };
				try {
					const traced = await verifyEd25519StrictAsyncTraced(sig, msg, pk, { forceWebCrypto: true });
					actualResult = { ok: true, value: traced.answer, path: traced.path };
				} catch {
					actualResult = { ok: false };
				}
				expect(actualResult.ok).toBe(nobleResult.ok);
				if (actualResult.ok && nobleResult.ok) {
					expect(actualResult.value).toBe(nobleResult.value);
					if (actualResult.path === "webcrypto") webCryptoHits++;
					else if (actualResult.path === "pre-refused") preRefusals++;
					else nobleFallbacks++;
				}
				total++;
			}
		}

		const zip215 = JSON.parse(readFileSync(resolve(DIFF_DIR, "zip215.json"), "utf8")) as {
			vk_bytes: string;
			sig_bytes: string;
		}[];
		const zcashMsg = Uint8Array.from(Buffer.from("Zcash"));
		for (const vector of zip215) {
			const pk = bytesOfHex(vector.vk_bytes);
			const sig = bytesOfHex(vector.sig_bytes);
			const expected = nobleStrict(sig, zcashMsg, pk);
			const traced = await verifyEd25519StrictAsyncTraced(sig, zcashMsg, pk, { forceWebCrypto: true });
			expect(traced.answer).toBe(expected);
			total++;
		}

		const edgeCases = JSON.parse(readFileSync(resolve(DIFF_DIR, "edge-cases.json"), "utf8")) as {
			pub_key: string;
			signature: string;
			message: string;
		}[];
		for (const vector of edgeCases) {
			const pk = bytesOfHex(vector.pub_key);
			const sig = bytesOfHex(vector.signature);
			const msg = bytesOfHex(vector.message);
			const expected = nobleStrict(sig, msg, pk);
			const traced = await verifyEd25519StrictAsyncTraced(sig, msg, pk, { forceWebCrypto: true });
			expect(traced.answer).toBe(expected);
			total++;
		}

		expect(total).toBeGreaterThan(150);
		expect(webCryptoHits).toBeGreaterThan(20);
		expect(preRefusals).toBeGreaterThan(0);
		expect(nobleFallbacks).toBeGreaterThanOrEqual(0);
	});

	it("preserves exact noble verdicts under missing, throwing, refusing, or broken-accepting SubtleCrypto", async () => {
		const seed = new Uint8Array(32).fill(0x22);
		const pub = ed25519.getPublicKey(seed);
		const msg = new Uint8Array(32).fill(0xab);
		const validSig = ed25519.sign(msg, seed);
		const badSig = new Uint8Array(validSig);
		badSig[10] ^= 0xff;

		const faultyEngines: readonly (SubtleCrypto | null)[] = [
			null,
			{
				importKey: () => Promise.reject(new Error("importKey exploded")),
				verify: () => Promise.resolve(true),
			} as unknown as SubtleCrypto,
			{
				importKey: () => Promise.resolve({} as CryptoKey),
				verify: () => Promise.reject(new Error("verify exploded")),
			} as unknown as SubtleCrypto,
			{
				importKey: () => Promise.resolve({} as CryptoKey),
				verify: () => Promise.resolve(false),
			} as unknown as SubtleCrypto,
			// Broken engine that accepts everything — MUST fail RFC 8032 TEST 2 tampered check!
			{
				importKey: () => Promise.resolve({} as CryptoKey),
				verify: () => Promise.resolve(true),
			} as unknown as SubtleCrypto,
		];

		for (const engine of faultyEngines) {
			const good = await verifyEd25519StrictAsyncTraced(validSig, msg, pub, { subtle: engine });
			const bad = await verifyEd25519StrictAsyncTraced(badSig, msg, pub, { subtle: engine });
			expect(good.answer).toBe(true);
			expect(good.path).not.toBe("webcrypto");
			expect(bad.answer).toBe(false);
			expect(bad.path).not.toBe("webcrypto");
		}
	});

	it("verifyEd25519Async and prewarmEd25519VerifyBatch match noble across valid and invalid batches", async () => {
		const seed = new Uint8Array(32).fill(0x7e);
		const pub = ed25519.getPublicKey(seed);
		const msg1 = new Uint8Array(32).fill(0x01);
		const msg2 = new Uint8Array(32).fill(0x02);
		const sig1 = ed25519.sign(msg1, seed);
		const sig2 = ed25519.sign(msg2, seed);
		const badSig = new Uint8Array(sig2);
		badSig[0] ^= 0x01;

		await prewarmEd25519Verify(sig1, msg1, pub);
		await prewarmEd25519VerifyBatch([
			{ signature: sig1, message: msg1, publicKey: pub },
			{ signature: sig2, message: msg2, publicKey: pub },
			{ signature: badSig, message: msg2, publicKey: pub },
		]);

		expect(await verifyEd25519Async(sig1, msg1, pub)).toBe(true);
		expect(await verifyEd25519Async(sig2, msg2, pub)).toBe(true);
		expect(await verifyEd25519Async(badSig, msg2, pub)).toBe(false);
	});
});
