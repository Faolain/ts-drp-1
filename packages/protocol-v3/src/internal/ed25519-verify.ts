import {
	ed25519NativeFastPathAvailable,
	type Ed25519VerifyPath,
	verifyEd25519StrictTraced,
} from "./ed25519-strict-native.js";
import { verifyEd25519StrictAsyncTraced } from "./ed25519-webcrypto.js";

/**
 * Acceptance profile ts-drp-ed25519-acceptance-v2 (docs/protocol/ed25519-acceptance-profile-v3-successor-v2.md):
 * the accepted set is exactly noble 2.2.0 `ed25519.verify(signature, message, publicKey, { zip215: false })`, computed
 * by ./ed25519-strict-native.ts (a byte pre-check, the Node/OpenSSL fast path for accepts, and noble for every other
 * answer) and, on async browser paths without sync Node/OpenSSL, pre-computed via ./ed25519-webcrypto.ts (the same
 * byte pre-check, self-tested native WebCrypto Ed25519 for accepts, and noble for every other answer). Strict
 * (non-ZIP-215) verification is a pure function of its exact bytes.
 * Authentication layers re-verify the same immutable signed records many times
 * per transition; this bounded exact-byte memo returns the identical boolean.
 * It carries no authority: callers still bind every byte they verify.
 */
const MEMO_LIMIT = 2048;
const MEMO_MAX_MESSAGE_BYTES = 256;
const memo = new Map<string, boolean>();

/**
 * Measurement seam (count-based cost tests): told of every verification, and whether it was
 * computed or answered by the exact-byte memo; a computed one also names the branch that answered it
 * (a byte pre-refusal, the native fast path, or noble). Undefined unless a test installs one; never authority.
 */
export type Ed25519VerifyObserver = (outcome: "computed" | "memo", path?: Ed25519VerifyPath) => void;
export type { Ed25519VerifyPath };
let verifyObserver: Ed25519VerifyObserver | undefined;

/**
 * Installs (or, with undefined, removes) the verification observer.
 * @param observer - Called once per verifyEd25519 call; never alters a result.
 */
export function observeEd25519Verifications(observer: Ed25519VerifyObserver | undefined): void {
	verifyObserver = observer;
}

function bytesKey(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): string {
	let key = `${signature.byteLength}.${message.byteLength}.${publicKey.byteLength}:`;
	for (const part of [signature, message, publicKey])
		for (let index = 0; index < part.byteLength; index++) key += String.fromCharCode(part[index]!);
	return key;
}

function memoize(key: string, verified: boolean): void {
	if (memo.size >= MEMO_LIMIT) memo.delete(memo.keys().next().value!);
	memo.set(key, verified);
}

/**
 * One computed verification, reported to the observer (also when noble throws on a malformed input).
 * @param signature - Exact signature bytes.
 * @param message - Exact signed message bytes.
 * @param publicKey - Exact public key bytes.
 * @returns noble zip215:false's answer.
 */
function computed(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
	let path: Ed25519VerifyPath = "noble";
	try {
		const traced = verifyEd25519StrictTraced(signature, message, publicKey);
		path = traced.path;
		return traced.answer;
	} finally {
		if (verifyObserver !== undefined) verifyObserver("computed", path);
	}
}

/**
 * Verifies an Ed25519 signature with noble's `zip215: false` answer, memoizing exact inputs.
 * @param signature - Exact signature bytes.
 * @param message - Exact signed message bytes.
 * @param publicKey - Exact public key bytes.
 * @returns Whether the signature verifies.
 */
export function verifyEd25519(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
	if (!(signature instanceof Uint8Array && message instanceof Uint8Array && publicKey instanceof Uint8Array) ||
		message.byteLength > MEMO_MAX_MESSAGE_BYTES) {
		return computed(signature, message, publicKey);
	}
	const key = bytesKey(signature, message, publicKey);
	const known = memo.get(key);
	if (known !== undefined) {
		if (verifyObserver !== undefined) verifyObserver("memo");
		return known;
	}
	const verified = computed(signature, message, publicKey);
	memoize(key, verified);
	return verified;
}

/**
 * Async strict Ed25519 verification with identical accept/reject/throw semantics to `verifyEd25519`,
 * accelerating browser callers via self-tested native WebCrypto Ed25519 after the strict byte pre-check
 * and populating the shared exact-byte memo.
 * @param signature - Exact signature bytes.
 * @param message - Exact signed message bytes.
 * @param publicKey - Exact public key bytes.
 * @returns Whether the signature verifies.
 */
export async function verifyEd25519Async(
	signature: Uint8Array,
	message: Uint8Array,
	publicKey: Uint8Array
): Promise<boolean> {
	if (ed25519NativeFastPathAvailable()) {
		return verifyEd25519(signature, message, publicKey);
	}
	if (!(signature instanceof Uint8Array && message instanceof Uint8Array && publicKey instanceof Uint8Array) ||
		message.byteLength > MEMO_MAX_MESSAGE_BYTES) {
		let path: Ed25519VerifyPath = "noble";
		try {
			const traced = await verifyEd25519StrictAsyncTraced(signature, message, publicKey);
			path = traced.path === "webcrypto" ? "native" : traced.path;
			return traced.answer;
		} finally {
			if (verifyObserver !== undefined) verifyObserver("computed", path);
		}
	}
	const key = bytesKey(signature, message, publicKey);
	const known = memo.get(key);
	if (known !== undefined) {
		if (verifyObserver !== undefined) verifyObserver("memo");
		return known;
	}
	let path: Ed25519VerifyPath = "noble";
	try {
		const traced = await verifyEd25519StrictAsyncTraced(signature, message, publicKey);
		path = traced.path === "webcrypto" ? "native" : traced.path;
		memoize(key, traced.answer);
		return traced.answer;
	} finally {
		if (verifyObserver !== undefined) verifyObserver("computed", path);
	}
}

export interface Ed25519PrewarmTuple {
	readonly signature: Uint8Array;
	readonly message: Uint8Array;
	readonly publicKey: Uint8Array;
}

/**
 * Whether async WebCrypto prewarming is beneficial on this host (browsers without sync Node/OpenSSL).
 * Returns false on Node/OpenSSL so Node async call sites incur zero extra microtasks.
 * @returns True only when sync native verify is absent and SubtleCrypto is present.
 */
export function ed25519NeedsAsyncWebCryptoPrewarm(): boolean {
	if (ed25519NativeFastPathAvailable()) return false;
	const subtle = globalThis.crypto?.subtle;
	return subtle !== undefined && subtle !== null && typeof subtle.verify === "function";
}

/**
 * Pre-warms the shared exact-byte Ed25519 memo via native WebCrypto on browsers so subsequent
 * synchronous protocol-v3 verifications of the same exact bytes resolve in O(1) without SpiderMonkey
 * pure-JS curve math. Zero-overhead no-op on Node/OpenSSL (where sync native verify is already active).
 * @param signature - Exact 64-byte signature.
 * @param message - Exact signed message bytes (up to MEMO_MAX_MESSAGE_BYTES).
 * @param publicKey - Exact 32-byte public key.
 */
export async function prewarmEd25519Verify(
	signature: Uint8Array,
	message: Uint8Array,
	publicKey: Uint8Array
): Promise<void> {
	if (ed25519NativeFastPathAvailable()) return;
	if (
		!(signature instanceof Uint8Array && message instanceof Uint8Array && publicKey instanceof Uint8Array) ||
		signature.byteLength !== 64 ||
		publicKey.byteLength !== 32 ||
		message.byteLength > MEMO_MAX_MESSAGE_BYTES
	) {
		return;
	}
	const key = bytesKey(signature, message, publicKey);
	if (memo.has(key)) return;
	const traced = await verifyEd25519StrictAsyncTraced(signature, message, publicKey);
	memoize(key, traced.answer);
}

/**
 * Pre-warms a batch of exact-byte Ed25519 verification tuples concurrently via native WebCrypto on browsers.
 * Zero-overhead no-op on Node/OpenSSL.
 * @param items - Verification tuples to pre-warm into the exact-byte memo.
 */
export async function prewarmEd25519VerifyBatch(items: readonly Ed25519PrewarmTuple[]): Promise<void> {
	if (items.length === 0 || ed25519NativeFastPathAvailable()) return;
	const tasks: Promise<void>[] = [];
	const seen = new Set<string>();
	for (const item of items) {
		const { signature, message, publicKey } = item;
		if (
			!(signature instanceof Uint8Array && message instanceof Uint8Array && publicKey instanceof Uint8Array) ||
			signature.byteLength !== 64 ||
			publicKey.byteLength !== 32 ||
			message.byteLength > MEMO_MAX_MESSAGE_BYTES
		) {
			continue;
		}
		const key = bytesKey(signature, message, publicKey);
		if (memo.has(key) || seen.has(key)) continue;
		seen.add(key);
		tasks.push(
			verifyEd25519StrictAsyncTraced(signature, message, publicKey).then((traced) => {
				memoize(key, traced.answer);
			})
		);
	}
	if (tasks.length > 0) await Promise.all(tasks);
}
