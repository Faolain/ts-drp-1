import { ed25519 } from "@noble/curves/ed25519.js";

/**
 * E1 (owner approved 2026-12-04; docs/realtime-latency/README.md row 180): an Ed25519 verify whose answer is the
 * answer of `ed25519.verify(signature, message, publicKey, { zip215: false })` from @noble/curves 2.2.0, by
 * construction, with the host's native engine as the fast path for honest signatures.
 *
 * noble zip215:false accepts exactly when:
 *   (1) A and R decode strictly: y < p, y on the curve, and not x = 0 with the sign bit set;
 *   (2) 0 <= S < L;
 *   (3) A is not of small order (R may be; mixed-order A and R are accepted);
 *   (4) the COFACTORED equation holds: [8](R + [k]A - [S]B) = 0, k = SHA-512(R bytes || A bytes || M) mod L.
 *
 * The wrapper:
 *   - refuses up front exactly what noble refuses on the bytes alone: y >= p for A or R, x = 0 with the sign bit for
 *     A or R, S >= L, and A among the 8 small-order points (each has one encoding once (1) holds);
 *   - otherwise asks the native engine (Node's node:crypto, OpenSSL). A native accept means encode([S]B - [k]A) equals
 *     the R bytes, with k from the same raw bytes. For a canonical R the points are then equal, so the cofactorless
 *     equation holds, which implies the cofactored one: noble accepts too;
 *   - on ANY native refusal, native error, or a host without a native engine, answers with noble itself. A signature
 *     that only the cofactored equation accepts (torsion in R or A) gets noble's answer at noble's cost.
 * Inputs noble rejects by throwing (a non-Uint8Array, or a width other than 64 / 32) go straight to noble, so the
 * caller sees noble's throw unchanged.
 *
 * The native engine is used only on a Node host whose `process.versions.openssl` names OpenSSL (G28: the differential
 * evidence is Node/OpenSSL). Browsers, Bun, Deno and Electron keep noble. The differential corpus
 * (tests/protocol-v3-ed25519-strict-native-differential.test.ts) checks both claims the construction rests on: the
 * pre-check refuses exactly noble's byte-level refusals, and a native accept after the pre-check is a noble accept.
 */

/** Which branch answered a computed verification. Measurement only; never authority. */
export type Ed25519VerifyPath = "pre-refused" | "native" | "noble";

/** p = 2^255 - 19, little-endian. */
const P_LE: readonly number[] = [0xed, ...new Array<number>(30).fill(0xff), 0x7f];
/** L = 2^252 + 27742317777372353535851937790883648493, little-endian. */
const L_LE: readonly number[] = [
	0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14, 0, 0, 0, 0, 0, 0, 0,
	0, 0, 0, 0, 0, 0, 0, 0, 0x10,
];
/** The 8 small-order points, each by its one strict encoding (hex). */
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
const SMALL_ORDER = new Set(SMALL_ORDER_HEX.map(latin1OfHex));
/** RFC 8032 section 6 SubjectPublicKeyInfo prefix for a raw 32-byte Ed25519 key. */
const SPKI_PREFIX = Uint8Array.of(0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00);

function latin1OfHex(hex: string): string {
	let out = "";
	for (let index = 0; index < hex.length; index += 2)
		out += String.fromCharCode(parseInt(hex.slice(index, index + 2), 16));
	return out;
}

function latin1(bytes: Uint8Array, start: number, end: number): string {
	let out = "";
	for (let index = start; index < end; index++) out += String.fromCharCode(bytes[index] ?? 0);
	return out;
}

/**
 * -1, 0 or 1 as the little-endian value bytes[start, start + 32) (top byte masked) compares to `limit`.
 * @param bytes - The bytes holding the value.
 * @param start - Offset of the value's first (least significant) byte.
 * @param limit - The 32 little-endian bytes compared against.
 * @param topMask - Mask applied to the value's most significant byte.
 * @returns The comparison's sign.
 */
function compareLe(bytes: Uint8Array, start: number, limit: readonly number[], topMask: number): number {
	for (let index = 31; index >= 0; index--) {
		const value = index === 31 ? (bytes[start + 31] ?? 0) & topMask : (bytes[start + index] ?? 0);
		const bound = limit[index] ?? 0;
		if (value !== bound) return value < bound ? -1 : 1;
	}
	return 0;
}

/**
 * noble's strict point-decoding refusals that need no square root: y >= p, or x = 0 (y = 1 or p - 1) with sign 1.
 * @param bytes - The bytes holding the encoding.
 * @param start - Offset of the 32-byte point encoding.
 * @returns Whether noble refuses the encoding without decoding it.
 */
function pointEncodingRefused(bytes: Uint8Array, start: number): boolean {
	if (compareLe(bytes, start, P_LE, 0x7f) >= 0) return true;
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
 * The pre-check alone, for a 64-byte signature and a 32-byte key: true exactly when noble refuses on the bytes alone.
 * @param signature - 64 signature bytes (R || S).
 * @param publicKey - 32 public-key bytes.
 * @returns Whether noble zip215:false refuses these bytes before any curve equation.
 */
export function ed25519StrictByteRefusal(signature: Uint8Array, publicKey: Uint8Array): boolean {
	return (
		pointEncodingRefused(publicKey, 0) ||
		pointEncodingRefused(signature, 0) ||
		compareLe(signature, 32, L_LE, 0xff) >= 0 ||
		SMALL_ORDER.has(latin1(publicKey, 0, 32))
	);
}

/** The part of node:crypto the fast path uses. */
interface NativeEd25519 {
	createPublicKey(input: { key: Uint8Array; format: "der"; type: "spki" }): unknown;
	verify(algorithm: null, data: Uint8Array, key: unknown, signature: Uint8Array): boolean;
}

type HostProcess = {
	release?: { name?: string };
	versions?: Record<string, string | undefined>;
	getBuiltinModule?(id: string): unknown;
};

/** RFC 8032 section 7.1 TEST 2: the self-test the native engine must answer before it is trusted at all. */
const SELF_TEST = {
	publicKey: "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
	message: "72",
	signature:
		"92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
};

function bytesOfHex(hex: string): Uint8Array {
	const out = new Uint8Array(hex.length / 2);
	for (let index = 0; index < out.length; index++) out[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
	return out;
}

let native: NativeEd25519 | null | undefined;
const KEY_LIMIT = 256;
const keys = new Map<string, unknown>();

function spki(publicKey: Uint8Array): Uint8Array {
	const der = new Uint8Array(SPKI_PREFIX.byteLength + 32);
	der.set(SPKI_PREFIX, 0);
	der.set(publicKey.subarray(0, 32), SPKI_PREFIX.byteLength);
	return der;
}

/**
 * Node with OpenSSL only; resolved once.
 * @returns The engine, or null on every other host and when the self-test fails.
 */
function nativeEngine(): NativeEd25519 | null {
	if (native !== undefined) return native;
	native = null;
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
		)
			return native;
		const engine = host.getBuiltinModule("node:crypto") as NativeEd25519 | undefined;
		if (engine === undefined || typeof engine.verify !== "function" || typeof engine.createPublicKey !== "function")
			return native;
		const key = engine.createPublicKey({ key: spki(bytesOfHex(SELF_TEST.publicKey)), format: "der", type: "spki" });
		const signature = bytesOfHex(SELF_TEST.signature);
		const accepts = engine.verify(null, bytesOfHex(SELF_TEST.message), key, signature) === true;
		const refusesTampered = engine.verify(null, Uint8Array.of(0x73), key, signature) === false;
		if (accepts && refusesTampered) native = engine;
	} catch {
		native = null;
	}
	return native;
}

function nativeKey(engine: NativeEd25519, publicKey: Uint8Array): unknown {
	const id = latin1(publicKey, 0, 32);
	if (keys.has(id)) return keys.get(id);
	let key: unknown = null;
	try {
		key = engine.createPublicKey({ key: spki(publicKey), format: "der", type: "spki" });
	} catch {
		key = null;
	}
	if (keys.size >= KEY_LIMIT) {
		const oldest = keys.keys().next();
		if (oldest.done !== true) keys.delete(oldest.value);
	}
	keys.set(id, key);
	return key;
}

function noble(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
	return ed25519.verify(signature, message, publicKey, { zip215: false });
}

/**
 * noble zip215:false's answer (or its throw), with the path that produced it.
 * @param signature - Exact signature bytes.
 * @param message - Exact message bytes.
 * @param publicKey - Exact public-key bytes.
 * @returns The answer and the branch that gave it.
 */
export function verifyEd25519StrictTraced(
	signature: Uint8Array,
	message: Uint8Array,
	publicKey: Uint8Array
): { readonly answer: boolean; readonly path: Ed25519VerifyPath } {
	if (
		!(signature instanceof Uint8Array && message instanceof Uint8Array && publicKey instanceof Uint8Array) ||
		signature.byteLength !== 64 ||
		publicKey.byteLength !== 32
	)
		return { answer: noble(signature, message, publicKey), path: "noble" };
	if (ed25519StrictByteRefusal(signature, publicKey)) return { answer: false, path: "pre-refused" };
	const engine = nativeEngine();
	if (engine !== null) {
		try {
			const key = nativeKey(engine, publicKey);
			if (key !== null && engine.verify(null, message, key, signature) === true)
				return { answer: true, path: "native" };
		} catch {
			// A native error is a refusal of the fast path only: noble answers below.
		}
	}
	return { answer: noble(signature, message, publicKey), path: "noble" };
}

/**
 * Whether this host verifies through the native fast path (measurement and tests; never authority).
 * @returns True on a Node/OpenSSL host whose engine passed the self-test.
 */
export function ed25519NativeFastPathAvailable(): boolean {
	return nativeEngine() !== null;
}
