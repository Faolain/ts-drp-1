import { compareBytes, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { decodeCanonicalExactness } from "@ts-drp/canonical/exact";

import {
	type ArchiveLimits,
	readArchiveSegmentWithDescriptor,
	verifyAndDecodeArchiveIndexEntry,
	verifyArchiveSegmentDigestIntegrity,
} from "./archive.js";
import { copyExactByteCarrier } from "./exact-byte-carrier.js";
import type { InclusionProof } from "./types.js";
import { type Ed25519BatchVerifyOptions, verifyArchiveSignatureBatchStrict } from "./wasm-accelerator/index.js";

const DIGEST_RE = /^[0-9a-f]{64}$/u;
const RECEIPT_LIMITS = Object.freeze({ maxBytes: 4096, maxDepth: 4, maxItems: 64 });
const HEX_TABLE: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const MAX_ED25519_VERIFY_KEY_CACHE = 256;
const ed25519VerifyKeyCaches = new WeakMap<SubtleCrypto, Map<string, CryptoKey>>();

/** Domain separation tag for Phase 7b-r Ed25519-signed availability receipts. */
export const ARCHIVE_AVAILABILITY_RECEIPT_DOMAIN = "ts-drp/archive-availability-receipt/v1" as const;

/** Profile-agnostic receipt format identifier (works identically across all settlement profiles). */
export const ARCHIVE_AVAILABILITY_RECEIPT_PROFILE_ID = "archive-availability-receipt-v1" as const;

/** Wire format version for compact Phase 7b RLE availability bitmaps in `probeManifest`. */
export const RLE_AVAILABILITY_BITMAP_VERSION = 1 as const;

/** Hard DoS cap on total segments decoded by `decodeRleAvailabilityBitmap`. */
export const MAX_RLE_AVAILABILITY_SEGMENTS = 1_000_000;

/** Hard DoS cap on encoded byte length of an RLE availability bitmap frame. */
export const MAX_RLE_AVAILABILITY_BITMAP_BYTES = 65_536;

const RLE_FLAG_INITIAL_PRESENT = 0x10;
const RLE_RESERVED_MASK = 0xe0;

/**
 * Decoded, DoS-bounded Phase 7b RLE availability bitmap.
 * Represents the exact same available segment set as `availableLeafIndices` in O(runs) memory.
 */
export interface DecodedRleAvailabilityBitmap {
	readonly version: typeof RLE_AVAILABILITY_BITMAP_VERSION;
	readonly totalSegments: number;
	/** Strictly sorted, disjoint, non-adjacent half-open ranges `[start, end)` of available leaves. */
	readonly presentRanges: readonly Readonly<{ start: number; end: number }>[];
	readonly availableCount: number;
	has(leafIndex: number): boolean;
	toLeafIndices(): readonly number[];
}

function pushRleVarUint(out: number[], value: number): void {
	let remaining = value;
	while (remaining >= 0x80) {
		out.push(remaining % 0x80 | 0x80);
		remaining = Math.floor(remaining / 128);
	}
	out.push(remaining);
}

function readRleVarUint(
	bytes: Uint8Array,
	startOffset: number
): Readonly<{ value: number; nextOffset: number }> | null {
	let offset = startOffset;
	let value = 0;
	let multiplier = 1;
	for (let byteIndex = 0; byteIndex < 8; byteIndex++) {
		if (offset >= bytes.byteLength) return null;
		const byte = bytes[offset++] as number;
		const lowBits = byte & 0x7f;
		const hasMore = (byte & 0x80) !== 0;
		if (byteIndex === 7 && (hasMore || lowBits > 0x0f)) return null;
		if (!hasMore && byteIndex > 0 && lowBits === 0) return null;
		value += lowBits * multiplier;
		if (!hasMore) return { value, nextOffset: offset };
		multiplier *= 128;
	}
	return null;
}

/**
 * Encodes a mirror's available archive leaf indices into a compact canonical RLE availability bitmap.
 * For 10,000 contiguous segments, encodes in 5 bytes (vs ~40 KiB raw index arrays / digests).
 * @param totalSegments - Total segment count (`archiveIndexSize`) in `[0, MAX_RLE_AVAILABILITY_SEGMENTS]`.
 * @param availableLeafIndices - Available leaf indices, each in `[0, totalSegments)`.
 * @returns Compact canonical RLE-encoded availability bitmap bytes.
 */
export function encodeRleAvailabilityBitmap(totalSegments: number, availableLeafIndices: Iterable<number>): Uint8Array {
	if (!isSafeInt(totalSegments, 0) || totalSegments > MAX_RLE_AVAILABILITY_SEGMENTS) {
		throw new RangeError(`totalSegments must be a safe integer in 0..${MAX_RLE_AVAILABILITY_SEGMENTS}`);
	}
	if (totalSegments === 0) {
		for (const leaf of availableLeafIndices) {
			throw new RangeError(`leaf index ${String(leaf)} is out of bounds for empty archive`);
		}
		return Uint8Array.of(RLE_AVAILABILITY_BITMAP_VERSION, 0);
	}

	const bitset = new Uint8Array(Math.ceil(totalSegments / 8));
	for (const leaf of availableLeafIndices) {
		if (!isSafeInt(leaf, 0) || leaf >= totalSegments) {
			throw new RangeError(`leaf index ${String(leaf)} out of range 0..${totalSegments - 1}`);
		}
		bitset[leaf >>> 3] = (bitset[leaf >>> 3] as number) | (1 << (leaf & 7));
	}

	const firstBit = ((bitset[0] as number) & 1) !== 0;
	const out: number[] = [RLE_AVAILABILITY_BITMAP_VERSION | (firstBit ? RLE_FLAG_INITIAL_PRESENT : 0)];
	pushRleVarUint(out, totalSegments);

	let currentBit = firstBit;
	let runLength = 0;
	for (let leaf = 0; leaf < totalSegments; leaf++) {
		const bit = (((bitset[leaf >>> 3] as number) >>> (leaf & 7)) & 1) !== 0;
		if (bit === currentBit) {
			runLength++;
		} else {
			pushRleVarUint(out, runLength);
			currentBit = bit;
			runLength = 1;
		}
	}
	if (runLength > 0) {
		pushRleVarUint(out, runLength);
	}
	if (out.length > MAX_RLE_AVAILABILITY_BITMAP_BYTES) {
		throw new RangeError(
			`encoded RLE availability bitmap (${out.length} bytes) exceeds ${MAX_RLE_AVAILABILITY_BITMAP_BYTES} byte cap`
		);
	}
	return Uint8Array.from(out);
}

/**
 * Strictly decodes a Phase 7b RLE availability bitmap with hard DoS caps (`maxSegments`, `maxBytes`).
 * Rejects malformed headers, reserved bits, non-minimal varints, zero-length runs, truncated buffers,
 * trailing garbage, and any expansion beyond `maxSegments`.
 * @param bytes - Encoded RLE availability bitmap bytes.
 * @param options - Optional strict `maxSegments` and `maxBytes` decode caps.
 * @returns Frozen decoded availability bitmap view.
 */
export function decodeRleAvailabilityBitmap(
	bytes: Uint8Array,
	options?: Readonly<{ maxSegments?: number | undefined; maxBytes?: number | undefined }>
): DecodedRleAvailabilityBitmap {
	const maxBytes = options?.maxBytes ?? MAX_RLE_AVAILABILITY_BITMAP_BYTES;
	if (!isSafeInt(maxBytes, 2) || maxBytes > MAX_RLE_AVAILABILITY_BITMAP_BYTES) {
		throw new RangeError(`maxBytes must be within 2..${MAX_RLE_AVAILABILITY_BITMAP_BYTES}`);
	}
	const maxSegments = options?.maxSegments ?? MAX_RLE_AVAILABILITY_SEGMENTS;
	if (!isSafeInt(maxSegments, 0) || maxSegments > MAX_RLE_AVAILABILITY_SEGMENTS) {
		throw new RangeError(`maxSegments must be within 0..${MAX_RLE_AVAILABILITY_SEGMENTS}`);
	}

	const copied = copyExactByteCarrier(bytes, "RLE availability bitmap", { maxBytes });
	if (copied.byteLength < 2) {
		throw new TypeError("RLE availability bitmap is truncated");
	}
	const header = copied[0] as number;
	if ((header & 0x0f) !== RLE_AVAILABILITY_BITMAP_VERSION || (header & RLE_RESERVED_MASK) !== 0) {
		throw new TypeError("RLE availability bitmap header is invalid");
	}
	const initialBit = (header & RLE_FLAG_INITIAL_PRESENT) !== 0;

	const totalRes = readRleVarUint(copied, 1);
	if (totalRes === null) {
		throw new TypeError("RLE availability bitmap totalSegments is malformed");
	}
	const totalSegments = totalRes.value;
	if (totalSegments > maxSegments) {
		throw new RangeError(
			`RLE availability bitmap totalSegments (${totalSegments}) exceeds maxSegments cap (${maxSegments})`
		);
	}

	let offset = totalRes.nextOffset;
	if (totalSegments === 0) {
		if (initialBit || offset !== copied.byteLength) {
			throw new TypeError("empty RLE availability bitmap must have initialBit=0 and no runs");
		}
		return Object.freeze({
			version: RLE_AVAILABILITY_BITMAP_VERSION,
			totalSegments: 0,
			presentRanges: Object.freeze([]),
			availableCount: 0,
			has: () => false,
			toLeafIndices: () => Object.freeze([]),
		});
	}

	const presentRanges: Array<Readonly<{ start: number; end: number }>> = [];
	let accumulated = 0;
	let availableCount = 0;
	let currentBit = initialBit;

	while (offset < copied.byteLength) {
		const runRes = readRleVarUint(copied, offset);
		if (runRes === null || runRes.value < 1) {
			throw new TypeError("RLE availability bitmap contains malformed or zero-length run");
		}
		offset = runRes.nextOffset;
		if (runRes.value > totalSegments - accumulated) {
			throw new RangeError("RLE availability bitmap run sum exceeds declared totalSegments");
		}
		const nextAccumulated = accumulated + runRes.value;
		if (currentBit) {
			presentRanges.push(Object.freeze({ start: accumulated, end: nextAccumulated }));
			availableCount += runRes.value;
		}
		accumulated = nextAccumulated;
		currentBit = !currentBit;
	}

	if (accumulated !== totalSegments) {
		throw new TypeError("RLE availability bitmap run sum does not match totalSegments");
	}

	const frozenRanges = Object.freeze(presentRanges);
	const has = (leafIndex: number): boolean => {
		if (!isSafeInt(leafIndex, 0) || leafIndex >= totalSegments) return false;
		let lo = 0;
		let hi = frozenRanges.length - 1;
		while (lo <= hi) {
			const mid = (lo + hi) >>> 1;
			const range = frozenRanges[mid] as Readonly<{ start: number; end: number }>;
			if (leafIndex < range.start) hi = mid - 1;
			else if (leafIndex >= range.end) lo = mid + 1;
			else return true;
		}
		return false;
	};
	const toLeafIndices = (): readonly number[] => {
		const indices = new Array<number>(availableCount);
		let pos = 0;
		for (const range of frozenRanges) {
			for (let leaf = range.start; leaf < range.end; leaf++) {
				indices[pos++] = leaf;
			}
		}
		return Object.freeze(indices);
	};

	return Object.freeze({
		version: RLE_AVAILABILITY_BITMAP_VERSION,
		totalSegments,
		presentRanges: frozenRanges,
		availableCount,
		has,
		toLeafIndices,
	});
}

/** Settlement profiles supported uniformly by 7b-r availability receipts. */
export type ArchiveSettlementProfile = "creator-trusted-settlement-v1" | "delegated-trusted-v1" | "attested-bft-v1";

/** RFC 8410 PKCS#8 DER prefix wrapping a raw 32-byte Ed25519 private key seed. */
const ED25519_PKCS8_PREFIX = Uint8Array.of(
	0x30,
	0x2e,
	0x02,
	0x01,
	0x00,
	0x30,
	0x05,
	0x06,
	0x03,
	0x2b,
	0x65,
	0x70,
	0x04,
	0x22,
	0x04,
	0x20
);

/** p = 2^255 - 19, little-endian (strict non-malleable Ed25519 check). */
const P_LE: readonly number[] = [0xed, ...new Array<number>(30).fill(0xff), 0x7f];

/** L = 2^252 + 27742317777372353535851937790883648493, little-endian. */
const L_LE: readonly number[] = [
	0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14, 0, 0, 0, 0, 0, 0, 0,
	0, 0, 0, 0, 0, 0, 0, 0, 0x10,
];

/** The 8 small-order Ed25519 points by strict canonical encoding (hex). */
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

const SMALL_ORDER = new Set(SMALL_ORDER_HEX);

function getSubtleCrypto(): SubtleCrypto {
	const subtle = globalThis.crypto?.subtle;
	if (subtle === undefined) {
		throw new Error("WebCrypto SubtleCrypto is unavailable in this runtime");
	}
	return subtle;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer) {
		return bytes.buffer;
	}
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return copy.buffer;
}

function bytesToHex(bytes: Uint8Array): string {
	let out = "";
	for (let i = 0; i < bytes.byteLength; i++) out += HEX_TABLE[bytes[i] as number] as string;
	return out;
}

async function getCachedEd25519VerifyKey(subtle: SubtleCrypto, publicKey: Uint8Array): Promise<CryptoKey> {
	const cacheKey = bytesToHex(publicKey);
	let cache = ed25519VerifyKeyCaches.get(subtle);
	if (cache !== undefined) {
		const hit = cache.get(cacheKey);
		if (hit !== undefined) {
			cache.delete(cacheKey);
			cache.set(cacheKey, hit);
			return hit;
		}
	} else {
		cache = new Map<string, CryptoKey>();
		ed25519VerifyKeyCaches.set(subtle, cache);
	}
	const imported = await subtle.importKey("raw", toArrayBuffer(publicKey), { name: "Ed25519" }, false, ["verify"]);
	if (cache.has(cacheKey)) {
		cache.delete(cacheKey);
	} else if (cache.size >= MAX_ED25519_VERIFY_KEY_CACHE) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(cacheKey, imported);
	return imported;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		[Object.prototype, null].includes(Object.getPrototypeOf(value))
	);
}

function isSafeInt(value: unknown, min = 0): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

function isDigest(value: unknown): value is string {
	return typeof value === "string" && DIGEST_RE.test(value);
}

function isNonEmptyId(value: unknown, maxLen = 1024): value is string {
	return typeof value === "string" && value.length >= 1 && value.length <= maxLen;
}

function compareLe(bytes: Uint8Array, start: number, limit: readonly number[], topMask: number): number {
	for (let index = 31; index >= 0; index--) {
		const value = index === 31 ? (bytes[start + 31] ?? 0) & topMask : (bytes[start + index] ?? 0);
		const bound = limit[index] ?? 0;
		if (value !== bound) return value < bound ? -1 : 1;
	}
	return 0;
}

function pointEncodingRefused(bytes: Uint8Array, start: number): boolean {
	if (compareLe(bytes, start, P_LE, 0x7f) >= 0) return true;
	if (((bytes[start + 31] ?? 0) & 0x80) === 0) return false;
	let yIsOne = bytes[start] === 1;
	let yIsPMinusOne = bytes[start] === 0xec;
	for (let index = 1; index < 31 && (yIsOne || yIsPMinusOne); index++) {
		yIsOne &&= bytes[start + index] === 0;
		yIsPMinusOne &&= bytes[start + index] === 0xff;
	}
	if (yIsOne) return ((bytes[start + 31] ?? 0) & 0x7f) === 0;
	if (yIsPMinusOne) return ((bytes[start + 31] ?? 0) & 0x7f) === 0x7f;
	return false;
}

/** Strict Ed25519 byte pre-check matching `ts-drp-ed25519-acceptance-v2` (non-malleable, no small-order A). */
function ed25519StrictPreRefused(signature: Uint8Array, publicKey: Uint8Array): boolean {
	if (signature.byteLength !== 64 || publicKey.byteLength !== 32) return true;
	if (pointEncodingRefused(publicKey, 0) || pointEncodingRefused(signature, 0)) return true;
	if (compareLe(signature, 32, L_LE, 0xff) >= 0) return true;
	return SMALL_ORDER.has(bytesToHex(publicKey));
}

function wrapEd25519SeedPkcs8(seed: Uint8Array): ArrayBuffer {
	if (seed.byteLength !== 32) {
		throw new TypeError("Ed25519 private key seed must be exactly 32 bytes");
	}
	const pkcs8 = new Uint8Array(ED25519_PKCS8_PREFIX.byteLength + 32);
	pkcs8.set(ED25519_PKCS8_PREFIX, 0);
	pkcs8.set(seed, ED25519_PKCS8_PREFIX.byteLength);
	return pkcs8.buffer;
}

/**
 * Generates an isomorphic Ed25519 key pair (raw 32-byte public key and 32-byte seed) for archive mirrors.
 * @returns Raw 32-byte public key and 32-byte private key seed.
 */
export async function generateArchiveMirrorKeyPair(): Promise<
	Readonly<{ publicKey: Uint8Array; privateKeySeed: Uint8Array }>
> {
	const subtle = getSubtleCrypto();
	const generated = (await subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
	const publicKey = new Uint8Array(await subtle.exportKey("raw", generated.publicKey));
	const pkcs8 = new Uint8Array(await subtle.exportKey("pkcs8", generated.privateKey));
	if (publicKey.byteLength !== 32 || pkcs8.byteLength < 32) {
		throw new Error("unexpected Ed25519 key export length");
	}
	const privateKeySeed = pkcs8.slice(pkcs8.byteLength - 32);
	return Object.freeze({ publicKey, privateKeySeed });
}

/**
 * Configurable Phase 7b availability and mirror-repair policy (k-of-n replicas, TTL, concurrency, byte & pin budgets).
 */
export interface ArchiveAvailabilityPolicy {
	/** Minimum verified mirror receipts (`k`) required for availability quorum. */
	readonly minReplicas: number;
	/** Target replica count (`n >= k`) sought by audit and repair. */
	readonly targetReplicas: number;
	/** Maximum validity window (ms) accepted for signed availability receipts. */
	readonly receiptTtlMs: number;
	/** Maximum concurrent repair fetches executed in one repair pass. */
	readonly maxRepairConcurrency: number;
	/** Maximum total segment bytes repaired in a single repair pass. */
	readonly maxRepairBytesPerPass: number;
	/** Maximum total local pinned archive bytes permitted under pin budget enforcement. */
	readonly maxPinBudgetBytes: number;
}

/**
 * Validates and freezes an `ArchiveAvailabilityPolicy`.
 * @param policy - Policy fields to validate.
 * @returns Frozen validated availability policy.
 */
export function validateArchiveAvailabilityPolicy(policy: ArchiveAvailabilityPolicy): ArchiveAvailabilityPolicy {
	if (!isPlainRecord(policy)) throw new TypeError("availability policy must be a plain record");
	if (!isSafeInt(policy.minReplicas, 0)) throw new RangeError("minReplicas must be a non-negative safe integer");
	if (!isSafeInt(policy.targetReplicas, policy.minReplicas)) {
		throw new RangeError("targetReplicas must be a safe integer >= minReplicas");
	}
	if (!isSafeInt(policy.receiptTtlMs, 1)) throw new RangeError("receiptTtlMs must be a positive safe integer");
	if (!isSafeInt(policy.maxRepairConcurrency, 1)) {
		throw new RangeError("maxRepairConcurrency must be a positive safe integer");
	}
	if (!isSafeInt(policy.maxRepairBytesPerPass, 1)) {
		throw new RangeError("maxRepairBytesPerPass must be a positive safe integer");
	}
	if (!isSafeInt(policy.maxPinBudgetBytes, 1)) {
		throw new RangeError("maxPinBudgetBytes must be a positive safe integer");
	}
	return Object.freeze({
		minReplicas: policy.minReplicas,
		targetReplicas: policy.targetReplicas,
		receiptTtlMs: policy.receiptTtlMs,
		maxRepairConcurrency: policy.maxRepairConcurrency,
		maxRepairBytesPerPass: policy.maxRepairBytesPerPass,
		maxPinBudgetBytes: policy.maxPinBudgetBytes,
	});
}

/**
 * Canonical Phase 7b-r signed availability receipt payload (`archive-availability-receipt-v1`).
 */
export interface ArchiveAvailabilityReceiptPayload {
	readonly version: 1;
	readonly kind: "drp-archive-availability-receipt";
	readonly roomId: string;
	readonly archiveRootDigest: string;
	readonly fromEpoch: number;
	readonly toEpoch: number;
	/** The newest segments under the root that the mirror holds, without a gap: fewer than the index size when the
	 * archive had deleted older ones on purpose. */
	readonly segmentCount: number;
	readonly totalBytes: number;
	readonly mirrorPeerId: string;
	readonly issuedAtMs: number;
	readonly expiresAtMs: number;
}

/**
 * Profile-agnostic Ed25519-signed availability receipt (`7b-r`, `archive-availability-receipt-v1`).
 */
export interface SignedArchiveAvailabilityReceipt {
	readonly profileId: typeof ARCHIVE_AVAILABILITY_RECEIPT_PROFILE_ID;
	readonly payload: ArchiveAvailabilityReceiptPayload;
	readonly exactCanonicalPayloadBytes: Uint8Array;
	readonly signature: Uint8Array;
	readonly mirrorPublicKey: Uint8Array;
}

export type ArchiveAvailabilityReceiptErrorCode =
	| "RECEIPT_MALFORMED"
	| "RECEIPT_NON_CANONICAL"
	| "RECEIPT_WRONG_ROOM"
	| "RECEIPT_WRONG_ROOT"
	| "RECEIPT_WRONG_RANGE"
	| "RECEIPT_UNAUTHORIZED_MIRROR"
	| "RECEIPT_EXPIRED"
	| "RECEIPT_NOT_YET_VALID"
	| "RECEIPT_TTL_EXCEEDED"
	| "RECEIPT_INVALID_SIGNATURE";

export type ArchiveAvailabilityReceiptVerificationResult =
	| Readonly<{
			ok: true;
			receipt: SignedArchiveAvailabilityReceipt;
			settlementProfile: ArchiveSettlementProfile | "profile-agnostic";
	  }>
	| Readonly<{
			ok: false;
			code: ArchiveAvailabilityReceiptErrorCode;
			detail: string;
	  }>;

function captureReceiptPayload(value: unknown): ArchiveAvailabilityReceiptPayload | null {
	if (!isPlainRecord(value)) return null;
	const expectedKeys = [
		"version",
		"kind",
		"roomId",
		"archiveRootDigest",
		"fromEpoch",
		"toEpoch",
		"segmentCount",
		"totalBytes",
		"mirrorPeerId",
		"issuedAtMs",
		"expiresAtMs",
	];
	const ownKeys = Reflect.ownKeys(value);
	if (
		ownKeys.length !== expectedKeys.length ||
		ownKeys.some((k) => typeof k !== "string" || !expectedKeys.includes(k))
	) {
		return null;
	}
	if (
		value.version !== 1 ||
		value.kind !== "drp-archive-availability-receipt" ||
		!isNonEmptyId(value.roomId) ||
		!isDigest(value.archiveRootDigest) ||
		!isSafeInt(value.fromEpoch, 0) ||
		!isSafeInt(value.toEpoch, 0) ||
		value.fromEpoch > value.toEpoch ||
		!isSafeInt(value.segmentCount, 1) ||
		!isSafeInt(value.totalBytes, 1) ||
		!isNonEmptyId(value.mirrorPeerId) ||
		!isSafeInt(value.issuedAtMs, 0) ||
		!isSafeInt(value.expiresAtMs, 1) ||
		value.expiresAtMs <= value.issuedAtMs
	) {
		return null;
	}
	return Object.freeze({
		version: 1,
		kind: "drp-archive-availability-receipt",
		roomId: value.roomId,
		archiveRootDigest: value.archiveRootDigest,
		fromEpoch: value.fromEpoch,
		toEpoch: value.toEpoch,
		segmentCount: value.segmentCount,
		totalBytes: value.totalBytes,
		mirrorPeerId: value.mirrorPeerId,
		issuedAtMs: value.issuedAtMs,
		expiresAtMs: value.expiresAtMs,
	});
}

function sameReceiptPayload(
	left: ArchiveAvailabilityReceiptPayload,
	right: ArchiveAvailabilityReceiptPayload
): boolean {
	return (
		left.version === right.version &&
		left.kind === right.kind &&
		left.roomId === right.roomId &&
		left.archiveRootDigest === right.archiveRootDigest &&
		left.fromEpoch === right.fromEpoch &&
		left.toEpoch === right.toEpoch &&
		left.segmentCount === right.segmentCount &&
		left.totalBytes === right.totalBytes &&
		left.mirrorPeerId === right.mirrorPeerId &&
		left.issuedAtMs === right.issuedAtMs &&
		left.expiresAtMs === right.expiresAtMs
	);
}

/**
 * Encodes an availability receipt payload with `@ts-drp/canonical`.
 * @param payload - Receipt payload fields to encode.
 * @returns Exact canonical byte encoding.
 */
export function encodeArchiveAvailabilityReceiptPayload(payload: ArchiveAvailabilityReceiptPayload): Uint8Array {
	const validated = captureReceiptPayload(payload);
	if (validated === null) {
		throw new TypeError("archive availability receipt payload is invalid");
	}
	return encodeCanonical(validated, RECEIPT_LIMITS);
}

/**
 * Computes the domain-separated digest signed by Ed25519 for a 7b-r availability receipt.
 * @param exactCanonicalPayloadBytes - Canonical payload bytes.
 * @returns 32-byte SHA-256 domain digest.
 */
export function digestArchiveAvailabilityReceipt(exactCanonicalPayloadBytes: Uint8Array): Uint8Array {
	const copied = copyExactByteCarrier(exactCanonicalPayloadBytes, "availability receipt payload", {
		maxBytes: RECEIPT_LIMITS.maxBytes,
	});
	return hashDomain(ARCHIVE_AVAILABILITY_RECEIPT_DOMAIN, copied);
}

/**
 * Signs a canonical Phase 7b-r availability receipt using Ed25519 with domain separation
 * `"ts-drp/archive-availability-receipt/v1"`.
 * @param input - Receipt payload, mirror private key (32-byte seed or WebCrypto CryptoKey), and 32-byte public key.
 * @returns Signed availability receipt.
 */
export async function signArchiveAvailabilityReceipt(
	input: Readonly<{
		payload: ArchiveAvailabilityReceiptPayload;
		privateKey: Uint8Array | CryptoKey;
		publicKey: Uint8Array;
	}>
): Promise<SignedArchiveAvailabilityReceipt> {
	const payload = captureReceiptPayload(input.payload);
	if (payload === null) {
		throw new TypeError("archive availability receipt payload is invalid");
	}
	const publicKey = copyExactByteCarrier(input.publicKey, "mirror public key", { maxBytes: 32 });
	if (publicKey.byteLength !== 32) {
		throw new TypeError("mirror public key must be exactly 32 bytes");
	}
	const exactCanonicalPayloadBytes = encodeCanonical(payload, RECEIPT_LIMITS);
	const digest = hashDomain(ARCHIVE_AVAILABILITY_RECEIPT_DOMAIN, exactCanonicalPayloadBytes);
	const subtle = getSubtleCrypto();
	const cryptoPrivateKey =
		input.privateKey instanceof Uint8Array
			? await subtle.importKey("pkcs8", wrapEd25519SeedPkcs8(input.privateKey), { name: "Ed25519" }, false, ["sign"])
			: input.privateKey;
	const signature = new Uint8Array(await subtle.sign("Ed25519", cryptoPrivateKey, toArrayBuffer(digest)));
	if (signature.byteLength !== 64) {
		throw new Error("Ed25519 signature must be 64 bytes");
	}
	return Object.freeze({
		profileId: ARCHIVE_AVAILABILITY_RECEIPT_PROFILE_ID,
		payload,
		exactCanonicalPayloadBytes,
		signature,
		mirrorPublicKey: publicKey,
	});
}

export interface VerifyArchiveAvailabilityReceiptInput {
	readonly receipt: SignedArchiveAvailabilityReceipt;
	readonly expectedRoomId: string;
	readonly expectedArchiveRootDigest: string;
	readonly expectedFromEpoch?: number | undefined;
	readonly expectedToEpoch?: number | undefined;
	readonly expectedSegmentCount?: number | undefined;
	readonly authorizedMirrors: ReadonlyMap<string, Uint8Array>;
	readonly nowMs: number;
	readonly maxReceiptTtlMs?: number | undefined;
	readonly settlementProfile?: ArchiveSettlementProfile | undefined;
}

/**
 * Verifies a Phase 7b-r signed availability receipt fail-closed across all settlement profiles
 * (`creator-trusted-settlement-v1`, `delegated-trusted-v1`, `attested-bft-v1`).
 * @param input - Candidate receipt, pinned room/root/range expectations, authorized mirror key map, and current time.
 * @returns Verified receipt or typed fail-closed rejection code.
 */
export async function verifyArchiveAvailabilityReceipt(
	input: VerifyArchiveAvailabilityReceiptInput
): Promise<ArchiveAvailabilityReceiptVerificationResult> {
	if (
		!isPlainRecord(input) ||
		!isNonEmptyId(input.expectedRoomId) ||
		!isDigest(input.expectedArchiveRootDigest) ||
		!isSafeInt(input.nowMs, 0) ||
		!(input.authorizedMirrors instanceof Map)
	) {
		return Object.freeze({
			ok: false,
			code: "RECEIPT_MALFORMED",
			detail: "invalid verification input parameters",
		});
	}
	const raw = input.receipt;
	if (!isPlainRecord(raw) || raw.profileId !== ARCHIVE_AVAILABILITY_RECEIPT_PROFILE_ID) {
		return Object.freeze({
			ok: false,
			code: "RECEIPT_MALFORMED",
			detail: "receipt envelope or profileId is invalid",
		});
	}

	let exactCanonicalPayloadBytes: Uint8Array;
	let signature: Uint8Array;
	let mirrorPublicKey: Uint8Array;
	try {
		exactCanonicalPayloadBytes = copyExactByteCarrier(raw.exactCanonicalPayloadBytes, "receipt payload bytes", {
			maxBytes: RECEIPT_LIMITS.maxBytes,
		});
		signature = copyExactByteCarrier(raw.signature, "receipt signature", { maxBytes: 64 });
		mirrorPublicKey = copyExactByteCarrier(raw.mirrorPublicKey, "receipt public key", { maxBytes: 32 });
	} catch {
		return Object.freeze({
			ok: false,
			code: "RECEIPT_MALFORMED",
			detail: "receipt byte carriers are malformed",
		});
	}
	if (signature.byteLength !== 64 || mirrorPublicKey.byteLength !== 32) {
		return Object.freeze({
			ok: false,
			code: "RECEIPT_MALFORMED",
			detail: "receipt signature or public key has invalid byte length",
		});
	}

	const declaredPayload = captureReceiptPayload(raw.payload);
	if (declaredPayload === null) {
		return Object.freeze({
			ok: false,
			code: "RECEIPT_MALFORMED",
			detail: "receipt payload fields are invalid",
		});
	}

	let decodedPayload: ArchiveAvailabilityReceiptPayload | null;
	try {
		const { value: decoded, exact } = decodeCanonicalExactness(exactCanonicalPayloadBytes, RECEIPT_LIMITS);
		if (!exact && compareBytes(encodeCanonical(decoded, RECEIPT_LIMITS), exactCanonicalPayloadBytes) !== 0) {
			return Object.freeze({
				ok: false,
				code: "RECEIPT_NON_CANONICAL",
				detail: "receipt payload bytes are not canonical",
			});
		}
		decodedPayload = captureReceiptPayload(decoded);
	} catch {
		return Object.freeze({
			ok: false,
			code: "RECEIPT_NON_CANONICAL",
			detail: "receipt payload failed canonical decoding",
		});
	}
	if (decodedPayload === null || !sameReceiptPayload(decodedPayload, declaredPayload)) {
		return Object.freeze({
			ok: false,
			code: "RECEIPT_NON_CANONICAL",
			detail: "receipt payload object disagrees with exactCanonicalPayloadBytes",
		});
	}

	if (decodedPayload.roomId !== input.expectedRoomId) {
		return Object.freeze({
			ok: false,
			code: "RECEIPT_WRONG_ROOM",
			detail: `receipt roomId ${decodedPayload.roomId} does not match expected ${input.expectedRoomId}`,
		});
	}
	if (decodedPayload.archiveRootDigest !== input.expectedArchiveRootDigest) {
		return Object.freeze({
			ok: false,
			code: "RECEIPT_WRONG_ROOT",
			detail: "receipt archiveRootDigest does not match pinned archive root",
		});
	}
	if (
		(input.expectedFromEpoch !== undefined && decodedPayload.fromEpoch !== input.expectedFromEpoch) ||
		(input.expectedToEpoch !== undefined && decodedPayload.toEpoch !== input.expectedToEpoch) ||
		(input.expectedSegmentCount !== undefined && decodedPayload.segmentCount !== input.expectedSegmentCount)
	) {
		return Object.freeze({
			ok: false,
			code: "RECEIPT_WRONG_RANGE",
			detail: "receipt epoch range or segmentCount does not match pinned archive range",
		});
	}

	const authorizedKey = input.authorizedMirrors.get(decodedPayload.mirrorPeerId);
	if (
		authorizedKey === undefined ||
		!(authorizedKey instanceof Uint8Array) ||
		authorizedKey.byteLength !== 32 ||
		compareBytes(authorizedKey, mirrorPublicKey) !== 0
	) {
		return Object.freeze({
			ok: false,
			code: "RECEIPT_UNAUTHORIZED_MIRROR",
			detail: `mirror ${decodedPayload.mirrorPeerId} is not authorized or public key mismatches`,
		});
	}

	if (decodedPayload.expiresAtMs <= input.nowMs) {
		return Object.freeze({
			ok: false,
			code: "RECEIPT_EXPIRED",
			detail: `receipt expired at ${decodedPayload.expiresAtMs} <= now ${input.nowMs}`,
		});
	}
	if (decodedPayload.issuedAtMs > input.nowMs) {
		return Object.freeze({
			ok: false,
			code: "RECEIPT_NOT_YET_VALID",
			detail: `receipt issuedAtMs ${decodedPayload.issuedAtMs} is in the future relative to ${input.nowMs}`,
		});
	}
	if (
		input.maxReceiptTtlMs !== undefined &&
		isSafeInt(input.maxReceiptTtlMs, 1) &&
		decodedPayload.expiresAtMs - decodedPayload.issuedAtMs > input.maxReceiptTtlMs
	) {
		return Object.freeze({
			ok: false,
			code: "RECEIPT_TTL_EXCEEDED",
			detail: "receipt TTL exceeds policy maxReceiptTtlMs",
		});
	}

	if (ed25519StrictPreRefused(signature, mirrorPublicKey)) {
		return Object.freeze({
			ok: false,
			code: "RECEIPT_INVALID_SIGNATURE",
			detail: "Ed25519 signature or public key failed strict byte validation",
		});
	}

	try {
		const digest = hashDomain(ARCHIVE_AVAILABILITY_RECEIPT_DOMAIN, exactCanonicalPayloadBytes);
		const subtle = getSubtleCrypto();
		const cryptoPub = await getCachedEd25519VerifyKey(subtle, mirrorPublicKey);
		const verified = await subtle.verify("Ed25519", cryptoPub, toArrayBuffer(signature), toArrayBuffer(digest));
		if (!verified) {
			// Maintain exact `ts-drp-ed25519-acceptance-v2` (`zip215: false`) parity with
			// `verifyArchiveAvailabilityReceiptBatch` when WebCrypto rejects valid cofactored
			// mixed-order or small-order-R signatures.
			const strictRes = await verifyArchiveSignatureBatchStrict(
				[{ signature, message: digest, publicKey: mirrorPublicKey }],
				{ minBatchSize: 2 }
			);
			if (!strictRes.allValid) {
				return Object.freeze({
					ok: false,
					code: "RECEIPT_INVALID_SIGNATURE",
					detail: "Ed25519 signature verification failed",
				});
			}
		}
	} catch {
		return Object.freeze({
			ok: false,
			code: "RECEIPT_INVALID_SIGNATURE",
			detail: "Ed25519 signature verification threw",
		});
	}

	return Object.freeze({
		ok: true,
		receipt: Object.freeze({
			profileId: ARCHIVE_AVAILABILITY_RECEIPT_PROFILE_ID,
			payload: decodedPayload,
			exactCanonicalPayloadBytes,
			signature,
			mirrorPublicKey,
		}),
		settlementProfile: input.settlementProfile ?? "profile-agnostic",
	});
}

const WEBCRYPTO_ED25519_PROBE_KEY = Uint8Array.from([
	0x3d, 0x40, 0x17, 0xc3, 0xe8, 0x43, 0x89, 0x5a, 0x92, 0xb7, 0x0a, 0xa7, 0x4d, 0x1b, 0x7e, 0xbc, 0x9c, 0x98, 0x2c,
	0xcf, 0x2e, 0xc4, 0x96, 0x8c, 0xc0, 0xcd, 0x55, 0xf1, 0x2a, 0xf4, 0x66, 0x0c,
]);

/**
 * Verifies a batch of Phase 7b-r availability receipts fail-closed using the coarse single-call
 * WASM Ed25519 batch verifier (`zip215: false` strictly pre-checked) with mandatory per-receipt
 * fallback on any invalid signature.
 * @param inputs - Candidate availability receipt verification inputs.
 * @param options - Optional batch verification tuning (for example `minBatchSize`).
 * @returns Per-input verification results in input order, identical to `verifyArchiveAvailabilityReceipt`.
 */
export async function verifyArchiveAvailabilityReceiptBatch(
	inputs: readonly VerifyArchiveAvailabilityReceiptInput[],
	options?: Ed25519BatchVerifyOptions
): Promise<readonly ArchiveAvailabilityReceiptVerificationResult[]> {
	const count = inputs.length;
	if (count === 0) return Object.freeze([]);

	const results = new Array<ArchiveAvailabilityReceiptVerificationResult | undefined>(count);
	const pendingSigIndices: number[] = [];
	const pendingReceipts: SignedArchiveAvailabilityReceipt[] = [];
	const pendingProfiles: Array<ArchiveSettlementProfile | "profile-agnostic"> = [];
	const batchItems: Array<Readonly<{ signature: Uint8Array; message: Uint8Array; publicKey: Uint8Array }>> = [];

	// Phase 1: Validate all structural, canonical, room/root/range, mirror authorization, TTL,
	// and strict `zip215: false` Ed25519 byte pre-checks BEFORE batch signature verification.
	for (let i = 0; i < count; i++) {
		const input = inputs[i];
		if (
			!isPlainRecord(input) ||
			!isNonEmptyId(input.expectedRoomId) ||
			!isDigest(input.expectedArchiveRootDigest) ||
			!isSafeInt(input.nowMs, 0) ||
			!(input.authorizedMirrors instanceof Map)
		) {
			results[i] = Object.freeze({
				ok: false,
				code: "RECEIPT_MALFORMED",
				detail: "invalid verification input parameters",
			});
			continue;
		}
		const raw = input.receipt;
		if (!isPlainRecord(raw) || raw.profileId !== ARCHIVE_AVAILABILITY_RECEIPT_PROFILE_ID) {
			results[i] = Object.freeze({
				ok: false,
				code: "RECEIPT_MALFORMED",
				detail: "receipt envelope or profileId is invalid",
			});
			continue;
		}
		let exactCanonicalPayloadBytes: Uint8Array;
		let signature: Uint8Array;
		let mirrorPublicKey: Uint8Array;
		try {
			exactCanonicalPayloadBytes = copyExactByteCarrier(raw.exactCanonicalPayloadBytes, "receipt payload bytes", {
				maxBytes: RECEIPT_LIMITS.maxBytes,
			});
			signature = copyExactByteCarrier(raw.signature, "receipt signature", { maxBytes: 64 });
			mirrorPublicKey = copyExactByteCarrier(raw.mirrorPublicKey, "receipt public key", { maxBytes: 32 });
		} catch {
			results[i] = Object.freeze({
				ok: false,
				code: "RECEIPT_MALFORMED",
				detail: "receipt byte carriers are malformed",
			});
			continue;
		}
		if (signature.byteLength !== 64 || mirrorPublicKey.byteLength !== 32) {
			results[i] = Object.freeze({
				ok: false,
				code: "RECEIPT_MALFORMED",
				detail: "receipt signature or public key has invalid byte length",
			});
			continue;
		}
		const declaredPayload = captureReceiptPayload(raw.payload);
		if (declaredPayload === null) {
			results[i] = Object.freeze({
				ok: false,
				code: "RECEIPT_MALFORMED",
				detail: "receipt payload fields are invalid",
			});
			continue;
		}
		let decodedPayload: ArchiveAvailabilityReceiptPayload | null;
		try {
			const { value: decoded, exact } = decodeCanonicalExactness(exactCanonicalPayloadBytes, RECEIPT_LIMITS);
			if (!exact && compareBytes(encodeCanonical(decoded, RECEIPT_LIMITS), exactCanonicalPayloadBytes) !== 0) {
				results[i] = Object.freeze({
					ok: false,
					code: "RECEIPT_NON_CANONICAL",
					detail: "receipt payload bytes are not canonical",
				});
				continue;
			}
			decodedPayload = captureReceiptPayload(decoded);
		} catch {
			results[i] = Object.freeze({
				ok: false,
				code: "RECEIPT_NON_CANONICAL",
				detail: "receipt payload failed canonical decoding",
			});
			continue;
		}
		if (decodedPayload === null || !sameReceiptPayload(decodedPayload, declaredPayload)) {
			results[i] = Object.freeze({
				ok: false,
				code: "RECEIPT_NON_CANONICAL",
				detail: "receipt payload object disagrees with exactCanonicalPayloadBytes",
			});
			continue;
		}
		if (decodedPayload.roomId !== input.expectedRoomId) {
			results[i] = Object.freeze({
				ok: false,
				code: "RECEIPT_WRONG_ROOM",
				detail: `receipt roomId ${decodedPayload.roomId} does not match expected ${input.expectedRoomId}`,
			});
			continue;
		}
		if (decodedPayload.archiveRootDigest !== input.expectedArchiveRootDigest) {
			results[i] = Object.freeze({
				ok: false,
				code: "RECEIPT_WRONG_ROOT",
				detail: "receipt archiveRootDigest does not match pinned archive root",
			});
			continue;
		}
		if (
			(input.expectedFromEpoch !== undefined && decodedPayload.fromEpoch !== input.expectedFromEpoch) ||
			(input.expectedToEpoch !== undefined && decodedPayload.toEpoch !== input.expectedToEpoch) ||
			(input.expectedSegmentCount !== undefined && decodedPayload.segmentCount !== input.expectedSegmentCount)
		) {
			results[i] = Object.freeze({
				ok: false,
				code: "RECEIPT_WRONG_RANGE",
				detail: "receipt epoch range or segmentCount does not match pinned archive range",
			});
			continue;
		}
		const authorizedKey = input.authorizedMirrors.get(decodedPayload.mirrorPeerId);
		if (
			authorizedKey === undefined ||
			!(authorizedKey instanceof Uint8Array) ||
			authorizedKey.byteLength !== 32 ||
			compareBytes(authorizedKey, mirrorPublicKey) !== 0
		) {
			results[i] = Object.freeze({
				ok: false,
				code: "RECEIPT_UNAUTHORIZED_MIRROR",
				detail: `mirror ${decodedPayload.mirrorPeerId} is not authorized or public key mismatches`,
			});
			continue;
		}
		if (decodedPayload.expiresAtMs <= input.nowMs) {
			results[i] = Object.freeze({
				ok: false,
				code: "RECEIPT_EXPIRED",
				detail: `receipt expired at ${decodedPayload.expiresAtMs} <= now ${input.nowMs}`,
			});
			continue;
		}
		if (decodedPayload.issuedAtMs > input.nowMs) {
			results[i] = Object.freeze({
				ok: false,
				code: "RECEIPT_NOT_YET_VALID",
				detail: `receipt issuedAtMs ${decodedPayload.issuedAtMs} is in the future relative to ${input.nowMs}`,
			});
			continue;
		}
		if (
			input.maxReceiptTtlMs !== undefined &&
			isSafeInt(input.maxReceiptTtlMs, 1) &&
			decodedPayload.expiresAtMs - decodedPayload.issuedAtMs > input.maxReceiptTtlMs
		) {
			results[i] = Object.freeze({
				ok: false,
				code: "RECEIPT_TTL_EXCEEDED",
				detail: "receipt TTL exceeds policy maxReceiptTtlMs",
			});
			continue;
		}
		if (ed25519StrictPreRefused(signature, mirrorPublicKey)) {
			results[i] = Object.freeze({
				ok: false,
				code: "RECEIPT_INVALID_SIGNATURE",
				detail: "Ed25519 signature or public key failed strict byte validation",
			});
			continue;
		}

		const digest = hashDomain(ARCHIVE_AVAILABILITY_RECEIPT_DOMAIN, exactCanonicalPayloadBytes);
		pendingSigIndices.push(i);
		pendingReceipts.push(
			Object.freeze({
				profileId: ARCHIVE_AVAILABILITY_RECEIPT_PROFILE_ID,
				payload: decodedPayload,
				exactCanonicalPayloadBytes,
				signature,
				mirrorPublicKey,
			})
		);
		pendingProfiles.push(input.settlementProfile ?? "profile-agnostic");
		batchItems.push({ signature, message: digest, publicKey: mirrorPublicKey });
	}

	// Phase 2: Coarse single-call strict batch Ed25519 verification with mandatory per-signature fallback.
	// Preserve exact parity with `verifyArchiveAvailabilityReceipt` on hosts where WebCrypto SubtleCrypto
	// is missing or does not support Ed25519 key import.
	if (batchItems.length > 0) {
		let webCryptoEd25519Supported = false;
		const subtle = globalThis.crypto?.subtle;
		if (subtle !== undefined) {
			try {
				await getCachedEd25519VerifyKey(subtle, WEBCRYPTO_ED25519_PROBE_KEY);
				webCryptoEd25519Supported = true;
			} catch {
				webCryptoEd25519Supported = false;
			}
		}
		if (!webCryptoEd25519Supported) {
			for (let b = 0; b < batchItems.length; b++) {
				results[pendingSigIndices[b]] = Object.freeze({
					ok: false,
					code: "RECEIPT_INVALID_SIGNATURE",
					detail: "Ed25519 signature verification threw",
				});
			}
		} else {
			const batchRes = await verifyArchiveSignatureBatchStrict(batchItems, options);
			const failedSet = new Set(batchRes.failedIndices);
			for (let b = 0; b < batchItems.length; b++) {
				const origIdx = pendingSigIndices[b];
				if (failedSet.has(b)) {
					results[origIdx] = Object.freeze({
						ok: false,
						code: "RECEIPT_INVALID_SIGNATURE",
						detail: "Ed25519 signature verification failed",
					});
				} else {
					results[origIdx] = Object.freeze({
						ok: true,
						receipt: pendingReceipts[b],
						settlementProfile: pendingProfiles[b],
					});
				}
			}
		}
	}

	return Object.freeze(results as ArchiveAvailabilityReceiptVerificationResult[]);
}

/**
 * Self-contained segment bundle exchanged between local archive stores and mirrors during audit/repair.
 */
export interface ArchiveSegmentBlob {
	readonly leafIndex: number;
	readonly segmentDigest: string;
	readonly exactCanonicalEntryBytes: Uint8Array;
	readonly proof: InclusionProof;
	readonly exactCanonicalDescriptorBytes: Uint8Array;
	readonly chunks: ReadonlyMap<string, Uint8Array>;
	readonly byteLength: number;
}

export interface ArchiveMirrorLocalStore {
	getSegment(leafIndex: number): Promise<ArchiveSegmentBlob | undefined>;
	putSegmentAtomic(segment: ArchiveSegmentBlob): Promise<void>;
	totalPinnedBytes(): Promise<number>;
}

export interface ArchiveMirrorProbeResponse {
	/** Backwards-compatible v1 explicit available leaf list (optional when `availabilityBitmapRle` is supplied). */
	readonly availableLeafIndices?: readonly number[] | undefined;
	/** Compact Phase 7b v2 RLE-encoded availability bitmap (decodes to exact leaf set with strict DoS bounds). */
	readonly availabilityBitmapRle?: Uint8Array | undefined;
	readonly receipt?: SignedArchiveAvailabilityReceipt | undefined;
}

export interface ArchiveMirrorRemotePeer {
	readonly mirrorPeerId: string;
	readonly publicKey: Uint8Array;
	probeManifest(input: Readonly<{ roomId: string; archiveRootDigest: string }>): Promise<ArchiveMirrorProbeResponse>;
	fetchSegment(
		input: Readonly<{ roomId: string; archiveRootDigest: string; leafIndex: number }>
	): Promise<ArchiveSegmentBlob | undefined>;
	issueReceipt?(
		input: Readonly<{
			roomId: string;
			archiveRootDigest: string;
			fromEpoch: number;
			toEpoch: number;
			segmentCount: number;
			totalBytes: number;
			nowMs: number;
			ttlMs: number;
		}>
	): Promise<SignedArchiveAvailabilityReceipt | undefined>;
}

export interface ArchiveAvailabilityAuditResult {
	readonly roomId: string;
	readonly archiveRootDigest: string;
	readonly archiveIndexSize: number;
	readonly verifiedReceipts: readonly SignedArchiveAvailabilityReceipt[];
	readonly rejectedReceipts: readonly Readonly<{
		mirrorPeerId: string;
		code: ArchiveAvailabilityReceiptErrorCode;
		detail: string;
	}>[];
	readonly healthyMirrorIds: readonly string[];
	readonly localMissingLeaves: readonly number[];
	readonly localCorruptLeaves: readonly number[];
	readonly underReplicatedLeaves: readonly Readonly<{ leafIndex: number; replicaCount: number; deficit: number }>[];
	readonly quorumSatisfied: boolean;
	readonly targetSatisfied: boolean;
	readonly pinBudgetUsedBytes: number;
	readonly pinBudgetExceeded: boolean;
}

export interface ArchiveRepairPassResult {
	readonly audit: ArchiveAvailabilityAuditResult;
	readonly repairedLeaves: readonly number[];
	readonly skippedBudgetLeaves: readonly number[];
	readonly failedLeaves: readonly Readonly<{ leafIndex: number; reason: string }>[];
	readonly rejectedCorruptPayloads: readonly Readonly<{ leafIndex: number; mirrorPeerId: string; reason: string }>[];
	readonly bytesRepaired: number;
	readonly maxObservedConcurrency: number;
	readonly refreshedReceipts: readonly SignedArchiveAvailabilityReceipt[];
	readonly rejectedRefreshedReceipts: readonly Readonly<{
		mirrorPeerId: string;
		code: ArchiveAvailabilityReceiptErrorCode;
		detail: string;
	}>[];
}

export interface ArchiveMirrorRepairInput {
	readonly roomId: string;
	readonly archiveRootDigest: string;
	readonly archiveIndexSize: number;
	readonly fromEpoch: number;
	readonly toEpoch: number;
	readonly limits: ArchiveLimits;
	readonly localStore: ArchiveMirrorLocalStore;
	readonly mirrors: readonly ArchiveMirrorRemotePeer[];
	readonly nowMs: number;
	readonly settlementProfile?: ArchiveSettlementProfile | undefined;
	/**
	 * Optional custom payload verifier (for example blind encrypted-segment verification).
	 * Defaults to `verifyArchiveSegmentIntegrityFast` (RFC 9162 Merkle inclusion + descriptor/chunk/payload digests).
	 */
	readonly verifySegmentBlob?:
		| ((
				input: Readonly<{
					roomId: string;
					archiveRootDigest: string;
					archiveIndexSize: number;
					leafIndex: number;
					blob: ArchiveSegmentBlob;
					limits: ArchiveLimits;
				}>
		  ) => boolean)
		| undefined;
}

/**
 * Digest-only segment integrity verifier for local mirror availability audits and repair:
 * checks RFC 9162 Merkle inclusion against `archiveRootDigest`, exact `descriptorDigest`,
 * canonical descriptor-vs-entry consistency, every `chunkDigest` and `byteLength`, and streaming
 * `payloadDigest` with zero inner vertex decodes. Fails closed on any single-bit flip in proof,
 * index entry, descriptor, chunk, or payload.
 * @param input - Room identity, pinned archive root, leaf index, candidate blob, and archive limits.
 * @returns True if and only if Merkle inclusion and every descriptor/chunk/payload digest match.
 */
export function verifyArchiveSegmentIntegrityFast(
	input: Readonly<{
		roomId: string;
		archiveRootDigest: string;
		archiveIndexSize: number;
		leafIndex: number;
		blob: ArchiveSegmentBlob;
		limits: ArchiveLimits;
	}>
): boolean {
	try {
		const { blob } = input;
		if (
			blob.leafIndex !== input.leafIndex ||
			blob.proof.leafIndex !== input.leafIndex ||
			blob.proof.treeSize !== input.archiveIndexSize ||
			!isSafeInt(blob.byteLength, 1) ||
			!isDigest(blob.segmentDigest)
		) {
			return false;
		}
		const entry = verifyAndDecodeArchiveIndexEntry(blob.exactCanonicalEntryBytes, blob.proof, input.archiveRootDigest);
		if (entry === null || entry.objectId !== input.roomId || entry.segmentDigest !== blob.segmentDigest) {
			return false;
		}
		verifyArchiveSegmentDigestIntegrity({
			exactCanonicalDescriptorBytes: blob.exactCanonicalDescriptorBytes,
			expectedSegmentDigest: blob.segmentDigest,
			expectedEntry: entry,
			chunks: blob.chunks,
			limits: input.limits,
		});
		return true;
	} catch {
		return false;
	}
}

/**
 * Verifies a candidate `ArchiveSegmentBlob` against the pinned `archiveRootDigest` (Merkle inclusion + full segment decode).
 * @param input - Room identity, pinned archive root, leaf index, candidate blob, and archive limits.
 * @returns True if and only if Merkle inclusion, descriptor/chunk/payload digests, and inner vertex preimages all match.
 */
export function verifyArchiveSegmentBlobAgainstRoot(
	input: Readonly<{
		roomId: string;
		archiveRootDigest: string;
		archiveIndexSize: number;
		leafIndex: number;
		blob: ArchiveSegmentBlob;
		limits: ArchiveLimits;
	}>
): boolean {
	try {
		const { blob } = input;
		if (
			blob.leafIndex !== input.leafIndex ||
			blob.proof.leafIndex !== input.leafIndex ||
			blob.proof.treeSize !== input.archiveIndexSize ||
			!isSafeInt(blob.byteLength, 1) ||
			!isDigest(blob.segmentDigest)
		) {
			return false;
		}
		const entry = verifyAndDecodeArchiveIndexEntry(blob.exactCanonicalEntryBytes, blob.proof, input.archiveRootDigest);
		if (entry === null || entry.objectId !== input.roomId || entry.segmentDigest !== blob.segmentDigest) {
			return false;
		}
		const { descriptor, records } = readArchiveSegmentWithDescriptor({
			exactCanonicalDescriptorBytes: blob.exactCanonicalDescriptorBytes,
			expectedSegmentDigest: blob.segmentDigest,
			chunks: blob.chunks,
			limits: input.limits,
		});
		if (
			descriptor.objectId !== entry.objectId ||
			descriptor.startOrdinal !== entry.startOrdinal ||
			descriptor.endOrdinal !== entry.endOrdinal ||
			descriptor.recordCount !== entry.recordCount ||
			descriptor.payloadDigest !== entry.payloadDigest ||
			records.length !== entry.recordCount
		) {
			return false;
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * Deterministic Phase 7b availability auditor and bounded Merkle-verified mirror repair loop.
 */
export class ArchiveMirrorRepairController {
	readonly #policy: ArchiveAvailabilityPolicy;

	constructor(policy: ArchiveAvailabilityPolicy) {
		this.#policy = validateArchiveAvailabilityPolicy(policy);
	}

	get policy(): ArchiveAvailabilityPolicy {
		return this.#policy;
	}

	/**
	 * Audits local segment health and remote mirror availability receipts against policy.
	 * @param input - Room context, pinned root, local store, mirrors, and current clock.
	 * @returns Structured availability audit report.
	 */
	async auditAvailability(input: ArchiveMirrorRepairInput): Promise<ArchiveAvailabilityAuditResult> {
		const verifier = input.verifySegmentBlob ?? verifyArchiveSegmentIntegrityFast;
		const authorizedMirrors = new Map<string, Uint8Array>();
		for (const mirror of input.mirrors) {
			authorizedMirrors.set(mirror.mirrorPeerId, new Uint8Array(mirror.publicKey));
		}

		const localMissingLeaves: number[] = [];
		const localCorruptLeaves: number[] = [];
		const localHealthyLeaves = new Set<number>();

		for (let leafIndex = 0; leafIndex < input.archiveIndexSize; leafIndex++) {
			const blob = await input.localStore.getSegment(leafIndex);
			if (blob === undefined) {
				localMissingLeaves.push(leafIndex);
				continue;
			}
			const valid = verifier({
				roomId: input.roomId,
				archiveRootDigest: input.archiveRootDigest,
				archiveIndexSize: input.archiveIndexSize,
				leafIndex,
				blob,
				limits: input.limits,
			});
			if (valid) {
				localHealthyLeaves.add(leafIndex);
			} else {
				localCorruptLeaves.push(leafIndex);
			}
		}

		const verifiedReceipts: SignedArchiveAvailabilityReceipt[] = [];
		const rejectedReceipts: Array<{
			mirrorPeerId: string;
			code: ArchiveAvailabilityReceiptErrorCode;
			detail: string;
		}> = [];
		const healthyMirrorIds: string[] = [];
		const leafMirrorCoverage = new Map<number, Set<string>>();

		for (const mirror of input.mirrors) {
			let probe: ArchiveMirrorProbeResponse;
			try {
				probe = await mirror.probeManifest({
					roomId: input.roomId,
					archiveRootDigest: input.archiveRootDigest,
				});
			} catch {
				continue;
			}
			if (probe.receipt !== undefined) {
				const check = await verifyArchiveAvailabilityReceipt({
					receipt: probe.receipt,
					expectedRoomId: input.roomId,
					expectedArchiveRootDigest: input.archiveRootDigest,
					expectedFromEpoch: input.fromEpoch,
					expectedToEpoch: input.toEpoch,
					expectedSegmentCount: input.archiveIndexSize,
					authorizedMirrors,
					nowMs: input.nowMs,
					maxReceiptTtlMs: this.#policy.receiptTtlMs,
					settlementProfile: input.settlementProfile,
				});
				if (check.ok) {
					if (check.receipt.payload.mirrorPeerId === mirror.mirrorPeerId) {
						verifiedReceipts.push(check.receipt);
						healthyMirrorIds.push(mirror.mirrorPeerId);
						const recordLeafCoverage = (leaf: number): void => {
							if (isSafeInt(leaf, 0) && leaf < input.archiveIndexSize) {
								let set = leafMirrorCoverage.get(leaf);
								if (set === undefined) {
									set = new Set<string>();
									leafMirrorCoverage.set(leaf, set);
								}
								set.add(mirror.mirrorPeerId);
							}
						};
						if (probe.availabilityBitmapRle !== undefined) {
							try {
								const decoded = decodeRleAvailabilityBitmap(probe.availabilityBitmapRle, {
									maxSegments: input.archiveIndexSize,
								});
								for (const range of decoded.presentRanges) {
									for (let leaf = range.start; leaf < range.end; leaf++) {
										recordLeafCoverage(leaf);
									}
								}
							} catch {
								// Fail closed on malformed or DoS-oversized RLE availability bitmap: credit 0 leaves.
							}
						} else if (Array.isArray(probe.availableLeafIndices)) {
							for (const leaf of probe.availableLeafIndices) {
								recordLeafCoverage(leaf);
							}
						}
					} else {
						rejectedReceipts.push(
							Object.freeze({
								mirrorPeerId: mirror.mirrorPeerId,
								code: "RECEIPT_UNAUTHORIZED_MIRROR",
								detail: "mirror returned a receipt signed for a different mirrorPeerId",
							})
						);
					}
				} else {
					rejectedReceipts.push(
						Object.freeze({
							mirrorPeerId: mirror.mirrorPeerId,
							code: check.code,
							detail: check.detail,
						})
					);
				}
			}
		}

		const underReplicatedLeaves: Array<{ leafIndex: number; replicaCount: number; deficit: number }> = [];
		for (let leafIndex = 0; leafIndex < input.archiveIndexSize; leafIndex++) {
			const localCount = localHealthyLeaves.has(leafIndex) ? 1 : 0;
			const remoteCount = leafMirrorCoverage.get(leafIndex)?.size ?? 0;
			const replicaCount = localCount + remoteCount;
			if (replicaCount < this.#policy.targetReplicas) {
				underReplicatedLeaves.push(
					Object.freeze({
						leafIndex,
						replicaCount,
						deficit: this.#policy.targetReplicas - replicaCount,
					})
				);
			}
		}

		const pinBudgetUsedBytes = await input.localStore.totalPinnedBytes();
		return Object.freeze({
			roomId: input.roomId,
			archiveRootDigest: input.archiveRootDigest,
			archiveIndexSize: input.archiveIndexSize,
			verifiedReceipts: Object.freeze(verifiedReceipts),
			rejectedReceipts: Object.freeze(rejectedReceipts),
			healthyMirrorIds: Object.freeze(healthyMirrorIds),
			localMissingLeaves: Object.freeze(localMissingLeaves),
			localCorruptLeaves: Object.freeze(localCorruptLeaves),
			underReplicatedLeaves: Object.freeze(underReplicatedLeaves),
			quorumSatisfied: verifiedReceipts.length >= this.#policy.minReplicas,
			targetSatisfied: verifiedReceipts.length >= this.#policy.targetReplicas,
			pinBudgetUsedBytes,
			pinBudgetExceeded: pinBudgetUsedBytes > this.#policy.maxPinBudgetBytes,
		});
	}

	/**
	 * Runs one bounded repair pass: detects missing/corrupt local segments, fetches replacements from mirrors
	 * within concurrency & byte budgets, verifies exact Merkle inclusion proofs before atomic local writes,
	 * and verifies refreshed 7b-r receipts.
	 * @param input - Room context, pinned root, local store, mirrors, and current clock.
	 * @returns Detailed repair pass summary.
	 */
	async runRepairPass(input: ArchiveMirrorRepairInput): Promise<ArchiveRepairPassResult> {
		const verifier = input.verifySegmentBlob ?? verifyArchiveSegmentIntegrityFast;
		const audit = await this.auditAvailability(input);
		const authorizedMirrors = new Map<string, Uint8Array>();
		for (const mirror of input.mirrors) {
			authorizedMirrors.set(mirror.mirrorPeerId, new Uint8Array(mirror.publicKey));
		}

		const leavesToRepair = [...audit.localMissingLeaves, ...audit.localCorruptLeaves].sort((a, b) => a - b);
		const repairedLeaves: number[] = [];
		const skippedBudgetLeaves: number[] = [];
		const failedLeaves: Array<{ leafIndex: number; reason: string }> = [];
		const rejectedCorruptPayloads: Array<{ leafIndex: number; mirrorPeerId: string; reason: string }> = [];

		let bytesRepaired = 0;
		let pinnedBytes = audit.pinBudgetUsedBytes;
		let activeWorkers = 0;
		let maxObservedConcurrency = 0;
		let cursor = 0;

		const repairOneLeaf = async (leafIndex: number): Promise<void> => {
			if (bytesRepaired >= this.#policy.maxRepairBytesPerPass) {
				skippedBudgetLeaves.push(leafIndex);
				return;
			}
			for (const mirror of input.mirrors) {
				let candidate: ArchiveSegmentBlob | undefined;
				try {
					candidate = await mirror.fetchSegment({
						roomId: input.roomId,
						archiveRootDigest: input.archiveRootDigest,
						leafIndex,
					});
				} catch {
					continue;
				}
				if (candidate === undefined) continue;

				const valid = verifier({
					roomId: input.roomId,
					archiveRootDigest: input.archiveRootDigest,
					archiveIndexSize: input.archiveIndexSize,
					leafIndex,
					blob: candidate,
					limits: input.limits,
				});
				if (!valid) {
					rejectedCorruptPayloads.push(
						Object.freeze({
							leafIndex,
							mirrorPeerId: mirror.mirrorPeerId,
							reason: "Merkle inclusion or segment integrity verification failed",
						})
					);
					continue;
				}

				if (bytesRepaired + candidate.byteLength > this.#policy.maxRepairBytesPerPass) {
					skippedBudgetLeaves.push(leafIndex);
					return;
				}
				if (pinnedBytes + candidate.byteLength > this.#policy.maxPinBudgetBytes) {
					skippedBudgetLeaves.push(leafIndex);
					return;
				}

				await input.localStore.putSegmentAtomic(candidate);
				bytesRepaired += candidate.byteLength;
				pinnedBytes += candidate.byteLength;
				repairedLeaves.push(leafIndex);
				return;
			}
			failedLeaves.push(
				Object.freeze({
					leafIndex,
					reason: "no mirror provided a Merkle-verified replacement segment",
				})
			);
		};

		const workerCount = Math.min(this.#policy.maxRepairConcurrency, leavesToRepair.length);
		const workers: Promise<void>[] = [];
		for (let w = 0; w < workerCount; w++) {
			workers.push(
				(async (): Promise<void> => {
					while (cursor < leavesToRepair.length) {
						const nextLeaf = leavesToRepair[cursor++];
						activeWorkers++;
						if (activeWorkers > maxObservedConcurrency) maxObservedConcurrency = activeWorkers;
						try {
							await repairOneLeaf(nextLeaf);
						} finally {
							activeWorkers--;
						}
					}
				})()
			);
		}
		await Promise.all(workers);

		const refreshedReceipts: SignedArchiveAvailabilityReceipt[] = [];
		const rejectedRefreshedReceipts: Array<{
			mirrorPeerId: string;
			code: ArchiveAvailabilityReceiptErrorCode;
			detail: string;
		}> = [];
		const refreshedTotalBytes = Math.max(1, await input.localStore.totalPinnedBytes());

		for (const mirror of input.mirrors) {
			if (mirror.issueReceipt === undefined) continue;
			let candidate: SignedArchiveAvailabilityReceipt | undefined;
			try {
				candidate = await mirror.issueReceipt({
					roomId: input.roomId,
					archiveRootDigest: input.archiveRootDigest,
					fromEpoch: input.fromEpoch,
					toEpoch: input.toEpoch,
					segmentCount: input.archiveIndexSize,
					totalBytes: refreshedTotalBytes,
					nowMs: input.nowMs,
					ttlMs: this.#policy.receiptTtlMs,
				});
			} catch {
				continue;
			}
			if (candidate === undefined) continue;
			const check = await verifyArchiveAvailabilityReceipt({
				receipt: candidate,
				expectedRoomId: input.roomId,
				expectedArchiveRootDigest: input.archiveRootDigest,
				expectedFromEpoch: input.fromEpoch,
				expectedToEpoch: input.toEpoch,
				expectedSegmentCount: input.archiveIndexSize,
				authorizedMirrors,
				nowMs: input.nowMs,
				maxReceiptTtlMs: this.#policy.receiptTtlMs,
				settlementProfile: input.settlementProfile,
			});
			if (check.ok && check.receipt.payload.mirrorPeerId === mirror.mirrorPeerId) {
				refreshedReceipts.push(check.receipt);
			} else {
				rejectedRefreshedReceipts.push(
					Object.freeze({
						mirrorPeerId: mirror.mirrorPeerId,
						code: check.ok ? "RECEIPT_UNAUTHORIZED_MIRROR" : check.code,
						detail: check.ok ? "mirror issued refreshed receipt for different mirrorPeerId" : check.detail,
					})
				);
			}
		}

		return Object.freeze({
			audit,
			repairedLeaves: Object.freeze(repairedLeaves.sort((a, b) => a - b)),
			skippedBudgetLeaves: Object.freeze(skippedBudgetLeaves.sort((a, b) => a - b)),
			failedLeaves: Object.freeze(failedLeaves),
			rejectedCorruptPayloads: Object.freeze(rejectedCorruptPayloads),
			bytesRepaired,
			maxObservedConcurrency,
			refreshedReceipts: Object.freeze(refreshedReceipts),
			rejectedRefreshedReceipts: Object.freeze(rejectedRefreshedReceipts),
		});
	}
}
