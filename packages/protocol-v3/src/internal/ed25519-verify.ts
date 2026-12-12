import { type Ed25519VerifyPath, verifyEd25519StrictTraced } from "./ed25519-strict-native.js";

/**
 * Acceptance profile ts-drp-ed25519-acceptance-v2 (docs/protocol/ed25519-acceptance-profile-v3-successor-v2.md):
 * the accepted set is exactly noble 2.2.0 `ed25519.verify(signature, message, publicKey, { zip215: false })`, computed
 * by ./ed25519-strict-native.ts (a byte pre-check, the Node/OpenSSL fast path for accepts, and noble for every other
 * answer). Strict (non-ZIP-215) verification is a pure function of its exact bytes.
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
 * Optional browser async pre-warmer registered by `./ed25519-webcrypto.ts` when loaded outside the
 * zero-effects core graph. Purely populates the exact-byte memo with identical strict verdicts.
 */
export type Ed25519AsyncPrewarmHook = (
	signature: Uint8Array,
	message: Uint8Array,
	publicKey: Uint8Array
) => Promise<void>;
let asyncPrewarmHook: Ed25519AsyncPrewarmHook | undefined;

/**
 * Installs (or, with undefined, removes) the verification observer.
 * @param observer - Called once per verifyEd25519 call; never alters a result.
 */
export function observeEd25519Verifications(observer: Ed25519VerifyObserver | undefined): void {
	verifyObserver = observer;
}

/**
 * Registers (or clears) the optional browser async memo pre-warmer.
 * @param hook - Async pre-warmer populating the exact-byte memo.
 */
export function registerEd25519AsyncPrewarmHook(hook: Ed25519AsyncPrewarmHook | undefined): void {
	asyncPrewarmHook = hook;
}

/**
 * Reports whether an async memo pre-warmer has been registered on this host.
 * @returns True when a browser async pre-warmer is active.
 */
export function hasEd25519AsyncPrewarmHook(): boolean {
	return asyncPrewarmHook !== undefined;
}

/**
 * Runs the registered async memo pre-warmer if present; no-op otherwise.
 * @param signature - Exact 64-byte signature.
 * @param message - Exact signed message bytes.
 * @param publicKey - Exact 32-byte public key.
 */
export async function prewarmEd25519VerifyViaHook(
	signature: Uint8Array,
	message: Uint8Array,
	publicKey: Uint8Array
): Promise<void> {
	if (asyncPrewarmHook !== undefined) await asyncPrewarmHook(signature, message, publicKey);
}

/**
 * Computes the exact-byte memo key when inputs qualify for memoization.
 * @param signature - Exact signature bytes.
 * @param message - Exact signed message bytes.
 * @param publicKey - Exact public key bytes.
 * @returns Memo key, or undefined if inputs are not memoizable.
 */
export function ed25519VerifyMemoKey(
	signature: Uint8Array,
	message: Uint8Array,
	publicKey: Uint8Array
): string | undefined {
	if (
		!(signature instanceof Uint8Array && message instanceof Uint8Array && publicKey instanceof Uint8Array) ||
		message.byteLength > MEMO_MAX_MESSAGE_BYTES
	) {
		return undefined;
	}
	let key = `${signature.byteLength}.${message.byteLength}.${publicKey.byteLength}:`;
	for (const part of [signature, message, publicKey])
		for (let index = 0; index < part.byteLength; index++) key += String.fromCharCode(part[index]);
	return key;
}

/**
 * Reads a cached verdict from the exact-byte memo.
 * @param key - Key produced by `ed25519VerifyMemoKey`.
 * @returns Cached boolean or undefined.
 */
export function ed25519VerifyMemoLookup(key: string): boolean | undefined {
	return memo.get(key);
}

/**
 * Stores a verified exact-byte verdict in the bounded memo.
 * @param key - Key produced by `ed25519VerifyMemoKey`.
 * @param verified - Exact noble-equivalent verdict.
 */
export function ed25519VerifyMemoStore(key: string, verified: boolean): void {
	if (memo.size >= MEMO_LIMIT) {
		const oldest = memo.keys().next();
		if (!oldest.done) memo.delete(oldest.value);
	}
	memo.set(key, verified);
}

/**
 * Reports an external strict verification event to the installed measurement observer.
 * @param outcome - Whether the verdict came from computation or the exact-byte memo.
 * @param path - Verification branch when computed.
 */
export function ed25519VerifyReportObserver(outcome: "computed" | "memo", path?: Ed25519VerifyPath): void {
	if (verifyObserver !== undefined) verifyObserver(outcome, path);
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
	const key = ed25519VerifyMemoKey(signature, message, publicKey);
	if (key === undefined) {
		return computed(signature, message, publicKey);
	}
	const known = memo.get(key);
	if (known !== undefined) {
		if (verifyObserver !== undefined) verifyObserver("memo");
		return known;
	}
	const verified = computed(signature, message, publicKey);
	ed25519VerifyMemoStore(key, verified);
	return verified;
}
