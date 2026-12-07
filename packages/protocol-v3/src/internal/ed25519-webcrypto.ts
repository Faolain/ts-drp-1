import {
	ed25519NativeFastPathAvailable,
	ed25519StrictByteRefusal,
	type Ed25519VerifyPath,
	verifyEd25519StrictTraced,
} from "./ed25519-strict-native.js";

/**
 * Browser-safe native WebCrypto Ed25519 accelerator with strict non-malleable parity against
 * noble-curves 2.2.0 `ed25519.verify(sig, msg, pub, { zip215: false })` (ts-drp-ed25519-acceptance-v2).
 *
 * Construction:
 *   1. Malformed inputs (non-Uint8Array or width != 64 / 32) route directly to `verifyEd25519StrictTraced`
 *      so callers see noble's exact answer/throw.
 *   2. Mandatory O(1) strict byte pre-check via `ed25519StrictByteRefusal(signature, publicKey)` rejects
 *      y >= p on A/R, x = 0 with sign bit set on A/R, S >= L, and all 8 small-order torsion points on A
 *      BEFORE delegating to WebCrypto.
 *   3. If the host's `crypto.subtle` passed the RFC 8032 section 7.1 TEST 2 self-test (accepts TEST 2
 *      and refuses a tampered message), verify via cached `CryptoKey` with `subtle.verify("Ed25519", ...)`.
 *      A native `true` after step 2 implies canonical A/R, 0 <= S < L, non-small-order A, and the
 *      Ed25519 equation holding => noble `zip215: false` accepts too.
 *   4. On ANY native `false`, native error, or unavailable WebCrypto, fall back to `verifyEd25519StrictTraced`
 *      (noble `zip215: false`) so every cofactored-only / mixed-order / small-order-R case gets noble's
 *      exact answer.
 */

export type Ed25519AsyncVerifyPath = Ed25519VerifyPath | "webcrypto";

/** RFC 8032 section 7.1 TEST 2: the self-test vectors WebCrypto Ed25519 must pass before use. */
const SELF_TEST = {
	seed: "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
	publicKey: "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
	message: "72",
	signature:
		"92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
} as const;

/** RFC 8410 PKCS#8 PrivateKeyInfo DER prefix for a raw 32-byte Ed25519 seed. */
const PKCS8_PREFIX = Uint8Array.of(
	0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
	0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20
);

const KEY_LIMIT = 256;

interface SubtleVerifyState {
	verifySupported?: Promise<boolean>;
	signSupported?: Promise<boolean>;
	readonly publicKeys: Map<string, Promise<CryptoKey | null>>;
}

const subtleStates = new WeakMap<SubtleCrypto, SubtleVerifyState>();

function stateFor(subtle: SubtleCrypto): SubtleVerifyState {
	let state = subtleStates.get(subtle);
	if (state === undefined) {
		state = { publicKeys: new Map() };
		subtleStates.set(subtle, state);
	}
	return state;
}

function bytesOfHex(hex: string): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
	for (let index = 0; index < out.length; index++) out[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
	return out;
}

function latin1(bytes: Uint8Array, start: number, end: number): string {
	let out = "";
	for (let index = start; index < end; index++) out += String.fromCharCode(bytes[index] ?? 0);
	return out;
}

function toExactBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
		return bytes as Uint8Array<ArrayBuffer>;
	}
	const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
	copy.set(bytes);
	return copy;
}

/**
 * Wraps a raw 32-byte Ed25519 private seed into RFC 8410 PKCS#8 DER bytes for WebCrypto import.
 * @param seed - Exact 32-byte Ed25519 seed.
 * @returns 48-byte PKCS#8 DER buffer.
 */
export function ed25519SeedToPkcs8(seed: Uint8Array): Uint8Array<ArrayBuffer> {
	if (seed.byteLength !== 32) throw new TypeError("Ed25519 seed must be 32 bytes");
	const der = new Uint8Array(new ArrayBuffer(PKCS8_PREFIX.byteLength + 32));
	der.set(PKCS8_PREFIX, 0);
	der.set(seed, PKCS8_PREFIX.byteLength);
	return der;
}

function defaultSubtle(): SubtleCrypto | null {
	const subtle = globalThis.crypto?.subtle;
	if (
		subtle === undefined ||
		subtle === null ||
		typeof subtle.importKey !== "function" ||
		typeof subtle.verify !== "function"
	) {
		return null;
	}
	return subtle;
}

async function runVerifySelfTest(subtle: SubtleCrypto): Promise<boolean> {
	try {
		const key = await subtle.importKey("raw", bytesOfHex(SELF_TEST.publicKey), { name: "Ed25519" }, false, ["verify"]);
		const signature = bytesOfHex(SELF_TEST.signature);
		const accepts = (await subtle.verify({ name: "Ed25519" }, key, signature, bytesOfHex(SELF_TEST.message))) === true;
		const tampered = new Uint8Array(new ArrayBuffer(1));
		tampered[0] = 0x73;
		const refusesTampered = (await subtle.verify({ name: "Ed25519" }, key, signature, tampered)) === false;
		return accepts && refusesTampered;
	} catch {
		return false;
	}
}

async function runSignSelfTest(subtle: SubtleCrypto): Promise<boolean> {
	if (typeof subtle.sign !== "function") return false;
	try {
		const key = await subtle.importKey("pkcs8", ed25519SeedToPkcs8(bytesOfHex(SELF_TEST.seed)), { name: "Ed25519" }, false, [
			"sign",
		]);
		const raw = new Uint8Array(await subtle.sign({ name: "Ed25519" }, key, bytesOfHex(SELF_TEST.message)));
		const expected = bytesOfHex(SELF_TEST.signature);
		if (raw.byteLength !== expected.byteLength) return false;
		for (let index = 0; index < expected.byteLength; index++) {
			if (raw[index] !== expected[index]) return false;
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * Checks (once per SubtleCrypto instance) whether WebCrypto Ed25519 verify passes RFC 8032 TEST 2.
 * @param subtleOverride - Optional SubtleCrypto instance (for differential and fault-injection tests).
 * @returns Whether WebCrypto Ed25519 verify is available and self-tested.
 */
export async function webCryptoEd25519VerifySupported(subtleOverride?: SubtleCrypto | null): Promise<boolean> {
	const subtle = subtleOverride === undefined ? defaultSubtle() : subtleOverride;
	if (subtle === null) return false;
	const state = stateFor(subtle);
	if (state.verifySupported === undefined) state.verifySupported = runVerifySelfTest(subtle);
	return state.verifySupported;
}

/**
 * Checks (once per SubtleCrypto instance) whether WebCrypto Ed25519 sign passes RFC 8032 TEST 2.
 * @param subtleOverride - Optional SubtleCrypto instance (for tests).
 * @returns Whether WebCrypto Ed25519 sign is available and self-tested.
 */
export async function webCryptoEd25519SignSupported(subtleOverride?: SubtleCrypto | null): Promise<boolean> {
	const subtle = subtleOverride === undefined ? defaultSubtle() : subtleOverride;
	if (subtle === null) return false;
	const state = stateFor(subtle);
	if (state.signSupported === undefined) state.signSupported = runSignSelfTest(subtle);
	return state.signSupported;
}

function cachedPublicKey(subtle: SubtleCrypto, publicKey: Uint8Array): Promise<CryptoKey | null> {
	const state = stateFor(subtle);
	const id = latin1(publicKey, 0, 32);
	const existing = state.publicKeys.get(id);
	if (existing !== undefined) return existing;
	const bytes = toExactBufferBytes(publicKey);
	const imported = subtle
		.importKey("raw", bytes, { name: "Ed25519" }, false, ["verify"])
		.catch(() => null);
	if (state.publicKeys.size >= KEY_LIMIT) {
		const oldest = state.publicKeys.keys().next();
		if (oldest.done !== true) state.publicKeys.delete(oldest.value);
	}
	state.publicKeys.set(id, imported);
	return imported;
}

/**
 * Imports a raw 32-byte Ed25519 private seed as a non-extractable WebCrypto signing key,
 * returning null if WebCrypto Ed25519 signing is unavailable or fails self-test.
 * @param seed - Exact 32-byte Ed25519 seed.
 * @param subtleOverride - Optional SubtleCrypto instance (for tests).
 * @returns Cached-ready CryptoKey or null.
 */
export async function importWebCryptoEd25519PrivateKey(
	seed: Uint8Array,
	subtleOverride?: SubtleCrypto | null
): Promise<CryptoKey | null> {
	const subtle = subtleOverride === undefined ? defaultSubtle() : subtleOverride;
	if (subtle === null || !(await webCryptoEd25519SignSupported(subtle))) return null;
	const der = ed25519SeedToPkcs8(seed);
	try {
		return await subtle.importKey("pkcs8", der, { name: "Ed25519" }, false, ["sign"]);
	} catch {
		return null;
	} finally {
		der.fill(0);
	}
}

/**
 * Signs exact message bytes using a previously imported WebCrypto Ed25519 CryptoKey.
 * @param key - Non-extractable WebCrypto Ed25519 signing key.
 * @param message - Exact message bytes.
 * @param subtleOverride - Optional SubtleCrypto instance (for tests).
 * @returns Fresh exact 64-byte Uint8Array signature.
 */
export async function signWithWebCryptoEd25519Key(
	key: CryptoKey,
	message: Uint8Array,
	subtleOverride?: SubtleCrypto | null
): Promise<Uint8Array> {
	const subtle = subtleOverride === undefined ? defaultSubtle() : subtleOverride;
	if (subtle === null) throw new Error("WebCrypto Ed25519 is unavailable");
	const raw = await subtle.sign({ name: "Ed25519" }, key, toExactBufferBytes(message));
	const out = new Uint8Array(raw.byteLength);
	out.set(new Uint8Array(raw));
	return out;
}

export interface VerifyEd25519StrictAsyncOptions {
	/** Force WebCrypto path even when synchronous Node/OpenSSL fast path is available (differential tests). */
	readonly forceWebCrypto?: boolean;
	/** Optional SubtleCrypto override (fault-injection and differential tests). */
	readonly subtle?: SubtleCrypto | null;
}

/**
 * Strict non-malleable Ed25519 verification with identical accept/reject/throw semantics to
 * noble-curves 2.2.0 `ed25519.verify(signature, message, publicKey, { zip215: false })`,
 * using native WebCrypto Ed25519 as a fast path on browsers after the mandatory O(1) byte pre-check.
 * @param signature - Exact 64-byte signature.
 * @param message - Exact message bytes.
 * @param publicKey - Exact 32-byte public key.
 * @param options - Optional differential/fault-injection test overrides.
 * @returns The exact noble-equivalent verdict and the branch that answered it.
 */
export async function verifyEd25519StrictAsyncTraced(
	signature: Uint8Array,
	message: Uint8Array,
	publicKey: Uint8Array,
	options?: VerifyEd25519StrictAsyncOptions
): Promise<{ readonly answer: boolean; readonly path: Ed25519AsyncVerifyPath }> {
	if (
		!(signature instanceof Uint8Array && message instanceof Uint8Array && publicKey instanceof Uint8Array) ||
		signature.byteLength !== 64 ||
		publicKey.byteLength !== 32
	) {
		return verifyEd25519StrictTraced(signature, message, publicKey);
	}
	if (ed25519StrictByteRefusal(signature, publicKey)) {
		return { answer: false, path: "pre-refused" };
	}
	if (options?.forceWebCrypto !== true && options?.subtle === undefined && ed25519NativeFastPathAvailable()) {
		return verifyEd25519StrictTraced(signature, message, publicKey);
	}
	const subtle = options?.subtle === undefined ? defaultSubtle() : options.subtle;
	if (subtle !== null && (await webCryptoEd25519VerifySupported(subtle))) {
		try {
			const key = await cachedPublicKey(subtle, publicKey);
			if (
				key !== null &&
				(await subtle.verify({ name: "Ed25519" }, key, toExactBufferBytes(signature), toExactBufferBytes(message))) ===
					true
			) {
				return { answer: true, path: "webcrypto" };
			}
		} catch {
			// A native WebCrypto error is a refusal of the fast path only: noble answers below.
		}
	}
	return verifyEd25519StrictTraced(signature, message, publicKey);
}
