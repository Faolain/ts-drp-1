import type { LiveJournalFailureKind } from "./types.js";

export const ownKeys = Reflect.ownKeys.bind(Reflect);
export const getPrototypeOf = Object.getPrototypeOf.bind(Object);
export const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor.bind(Object);
export const arrayIsArray = Array.isArray.bind(Array);
export const numberIsSafeInteger = Number.isSafeInteger.bind(Number);
export const objectFreeze = Object.freeze.bind(Object);

const typedArrayPrototype = getPrototypeOf(Uint8Array.prototype) as object;
export const intrinsicByteLength = getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")?.get as (
	this: unknown
) => unknown;
export const intrinsicByteOffset = getOwnPropertyDescriptor(typedArrayPrototype, "byteOffset")?.get as (
	this: unknown
) => unknown;
export const intrinsicBuffer = getOwnPropertyDescriptor(typedArrayPrototype, "buffer")?.get as (
	this: unknown
) => unknown;
export const intrinsicArrayKind = getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)?.get as (
	this: unknown
) => unknown;
export const intrinsicArrayBufferLength = getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")?.get as (
	this: unknown
) => unknown;
export const intrinsicArrayBufferResizable = getOwnPropertyDescriptor(ArrayBuffer.prototype, "resizable")?.get;

export const RECEIVED_KEYS = [
	"detachedSignature",
	"exactCanonicalPreimageBytes",
	"scope",
	"sourceKind",
	"vertexDigest",
] as const;
export const LOCAL_KEYS = ["author", "authorSequence", "scope", "sourceKind", "vertexDigest"] as const;

export function failure(
	kind: LiveJournalFailureKind
): Readonly<{ readonly ok: false; readonly kind: LiveJournalFailureKind }> {
	return objectFreeze({ kind, ok: false });
}

export function snapshotRecord(
	value: unknown,
	keys: readonly string[],
	requireOrdinaryPrototype = false
): Readonly<Record<string, unknown>> | undefined {
	try {
		if (typeof value !== "object" || value === null || arrayIsArray(value)) return undefined;
		const prototype = getPrototypeOf(value);
		if (prototype !== Object.prototype && (requireOrdinaryPrototype || prototype !== null)) return undefined;
		const actual = ownKeys(value);
		if (actual.length !== keys.length || actual.some((key) => typeof key !== "string" || !keys.includes(key))) {
			return undefined;
		}
		const captured: Record<string, unknown> = {};
		for (const key of keys) {
			const descriptor = getOwnPropertyDescriptor(value, key);
			if (descriptor === undefined || !("value" in descriptor) || !descriptor.enumerable) return undefined;
			captured[key] = descriptor.value;
		}
		return captured;
	} catch {
		return undefined;
	}
}

export function isDigest(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

export function isSafeIntegerBetween(
	value: unknown,
	minimum: number,
	maximum = Number.MAX_SAFE_INTEGER
): value is number {
	return numberIsSafeInteger(value) && (value as number) >= minimum && (value as number) <= maximum;
}
