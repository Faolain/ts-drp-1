import { compareBytes, decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";

import type { ArchiveSchemaVersion } from "./archive-columnar.js";
import type { ArchiveChunk, ArchiveSegment } from "./archive.js";
import { buildMerkleTree, inclusionProof, verifyInclusion } from "./ct-merkle.js";
import { copyExactByteCarrier } from "./exact-byte-carrier.js";
import type { InclusionProof } from "./types.js";

const DIGEST_RE = /^[0-9a-f]{64}$/u;
const DEK_BYTES = 32;
const IV_BYTES = 12;
const ENVELOPE_LIMITS = Object.freeze({ maxBytes: 16 * 1024 * 1024, maxDepth: 8, maxItems: 64 });
const ENTRY_LIMITS = Object.freeze({ maxBytes: 4096, maxDepth: 4, maxItems: 64 });
const KEYRING_EXPORT_LIMITS = Object.freeze({ maxBytes: 4 * 1024 * 1024, maxDepth: 8, maxItems: 100_000 });
// Encoding counts the items of each list, decoding every item of the whole ring. An item takes at least a byte,
// so every ring that can be written can be read back.
const KEYRING_IMPORT_LIMITS = Object.freeze({ ...KEYRING_EXPORT_LIMITS, maxItems: KEYRING_EXPORT_LIMITS.maxBytes });

export const ARCHIVE_SEGMENT_ENVELOPE_DOMAIN = "ts-drp/archive-segment-envelope/v1" as const;
export const ARCHIVE_SEGMENT_CIPHERTEXT_DOMAIN = "ts-drp/archive-segment-ciphertext/v1" as const;
export const ARCHIVE_SEGMENT_AAD_DOMAIN = "ts-drp/archive-segment-aad/v1" as const;
export const ARCHIVE_SEGMENT_HKDF_INFO_DOMAIN = "ts-drp/archive-segment-dek/v1" as const;
export const ARCHIVE_DEK_WRAP_AAD_DOMAIN = "ts-drp/archive-dek-wrap/v1" as const;
export const ARCHIVE_CHUNK_AAD_DOMAIN = "ts-drp/archive-chunk-aad/v2" as const;
export const ARCHIVE_COLUMNAR_ENVELOPE_DOMAIN = "ts-drp/archive-columnar-envelope/v2" as const;
export const ARCHIVE_COLUMNAR_CIPHERTEXT_DOMAIN = "ts-drp/archive-columnar-ciphertext/v2" as const;

function getWebCrypto(): Crypto {
	const cryptoObj = globalThis.crypto;
	if (cryptoObj === undefined || cryptoObj.subtle === undefined) {
		throw new Error("WebCrypto API (globalThis.crypto.subtle) is unavailable in this runtime");
	}
	return cryptoObj;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return copy.buffer;
}

function bytesToHex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array {
	if (!DIGEST_RE.test(hex)) throw new TypeError("expected 64-char hex digest");
	return Uint8Array.from(hex.match(/../gu) as string[], (part) => Number.parseInt(part, 16));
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

function isRoomId(value: unknown): value is string {
	return typeof value === "string" && value.length >= 1 && value.length <= 1024;
}

function segmentKeyMapId(roomId: string, epoch: number, segmentIndex: number): string {
	return JSON.stringify([roomId, epoch, segmentIndex]);
}

function epochKeyMapId(roomId: string, epoch: number): string {
	return JSON.stringify([roomId, epoch]);
}

/**
 * Generates a fresh 256-bit (32-byte) CSPRNG per-segment DEK using isomorphic WebCrypto.
 * @returns 32-byte random DEK.
 */
export function generateSegmentDek(): Uint8Array {
	const dek = new Uint8Array(DEK_BYTES);
	getWebCrypto().getRandomValues(dek);
	return dek;
}

/**
 * Deterministically derives a 256-bit per-segment DEK via WebCrypto HKDF-SHA-256 bound to
 * `(roomId, epoch, segmentIndex)`.
 * @param input - Master key material, salt, and segment coordinates.
 * @returns 32-byte derived DEK.
 */
export async function deriveSegmentDekFromMaster(
	input: Readonly<{
		masterKey: Uint8Array;
		salt: Uint8Array;
		roomId: string;
		epoch: number;
		segmentIndex: number;
	}>
): Promise<Uint8Array> {
	if (!isRoomId(input.roomId) || !isSafeInt(input.epoch, 0) || !isSafeInt(input.segmentIndex, 0)) {
		throw new TypeError("invalid segment coordinates for HKDF DEK derivation");
	}
	const masterBytes = copyExactByteCarrier(input.masterKey, "masterKey", { maxBytes: 1024 });
	if (masterBytes.byteLength < 16) throw new TypeError("masterKey must be at least 16 bytes");
	const saltBytes = copyExactByteCarrier(input.salt, "salt", { maxBytes: 1024 });
	const info = encodeCanonical({
		domain: ARCHIVE_SEGMENT_HKDF_INFO_DOMAIN,
		roomId: input.roomId,
		epoch: input.epoch,
		segmentIndex: input.segmentIndex,
	});
	const subtle = getWebCrypto().subtle;
	const baseKey = await subtle.importKey("raw", toArrayBuffer(masterBytes), "HKDF", false, ["deriveBits"]);
	const bits = await subtle.deriveBits(
		{
			name: "HKDF",
			hash: "SHA-256",
			salt: toArrayBuffer(saltBytes),
			info: toArrayBuffer(info),
		},
		baseKey,
		DEK_BYTES * 8
	);
	return new Uint8Array(bits);
}

/**
 * Wrapped per-segment DEK encrypted under a 256-bit KEK via AES-256-GCM.
 */
export interface WrappedSegmentDek {
	readonly roomId: string;
	readonly epoch: number;
	readonly segmentIndex: number;
	readonly iv: Uint8Array;
	readonly wrappedDek: Uint8Array;
}

/**
 * Wraps a 32-byte segment DEK under a 32-byte KEK using AES-256-GCM with AAD bound to `(roomId, epoch, segmentIndex)`.
 * @param input - Segment coordinates, KEK, and plaintext DEK.
 * @returns Wrapped DEK envelope.
 */
export async function wrapSegmentDek(
	input: Readonly<{
		kek: Uint8Array;
		dek: Uint8Array;
		roomId: string;
		epoch: number;
		segmentIndex: number;
	}>
): Promise<WrappedSegmentDek> {
	if (!isRoomId(input.roomId) || !isSafeInt(input.epoch, 0) || !isSafeInt(input.segmentIndex, 0)) {
		throw new TypeError("invalid coordinates for DEK wrap");
	}
	const kekBytes = copyExactByteCarrier(input.kek, "kek", { maxBytes: DEK_BYTES });
	const dekBytes = copyExactByteCarrier(input.dek, "dek", { maxBytes: DEK_BYTES });
	if (kekBytes.byteLength !== DEK_BYTES || dekBytes.byteLength !== DEK_BYTES) {
		throw new TypeError("kek and dek must be 32 bytes");
	}
	const cryptoObj = getWebCrypto();
	const iv = new Uint8Array(IV_BYTES);
	cryptoObj.getRandomValues(iv);
	const aad = encodeCanonical({
		domain: ARCHIVE_DEK_WRAP_AAD_DOMAIN,
		roomId: input.roomId,
		epoch: input.epoch,
		segmentIndex: input.segmentIndex,
	});
	const key = await cryptoObj.subtle.importKey("raw", toArrayBuffer(kekBytes), { name: "AES-GCM" }, false, ["encrypt"]);
	const ciphertext = new Uint8Array(
		await cryptoObj.subtle.encrypt(
			{ name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
			key,
			toArrayBuffer(dekBytes)
		)
	);
	dekBytes.fill(0);
	return Object.freeze({
		roomId: input.roomId,
		epoch: input.epoch,
		segmentIndex: input.segmentIndex,
		iv,
		wrappedDek: ciphertext,
	});
}

/**
 * Unwraps a previously wrapped 32-byte segment DEK using AES-256-GCM with AAD binding.
 * @param input - KEK and wrapped DEK envelope.
 * @returns Plaintext 32-byte segment DEK.
 */
export async function unwrapSegmentDek(
	input: Readonly<{ kek: Uint8Array; wrapped: WrappedSegmentDek }>
): Promise<Uint8Array> {
	const kekBytes = copyExactByteCarrier(input.kek, "kek", { maxBytes: DEK_BYTES });
	if (kekBytes.byteLength !== DEK_BYTES) throw new TypeError("kek must be 32 bytes");
	const iv = copyExactByteCarrier(input.wrapped.iv, "wrapped iv", { maxBytes: IV_BYTES });
	if (iv.byteLength !== IV_BYTES) throw new TypeError("wrapped iv must be 12 bytes");
	const wrappedDek = copyExactByteCarrier(input.wrapped.wrappedDek, "wrappedDek", { maxBytes: 128 });
	const aad = encodeCanonical({
		domain: ARCHIVE_DEK_WRAP_AAD_DOMAIN,
		roomId: input.wrapped.roomId,
		epoch: input.wrapped.epoch,
		segmentIndex: input.wrapped.segmentIndex,
	});
	const subtle = getWebCrypto().subtle;
	const key = await subtle.importKey("raw", toArrayBuffer(kekBytes), { name: "AES-GCM" }, false, ["decrypt"]);
	const plaintext = new Uint8Array(
		await subtle.decrypt(
			{ name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
			key,
			toArrayBuffer(wrappedDek)
		)
	);
	if (plaintext.byteLength !== DEK_BYTES) throw new TypeError("unwrapped DEK length mismatch");
	return plaintext;
}

/**
 * Builds canonical AES-256-GCM AAD bytes binding `(roomId, epoch, segmentIndex, schemaVersion)`.
 * @param input - Segment envelope identity fields.
 * @returns Canonical AAD byte buffer.
 */
export function buildArchiveSegmentAad(
	input: Readonly<{ roomId: string; epoch: number; segmentIndex: number; schemaVersion: number }>
): Uint8Array {
	if (
		!isRoomId(input.roomId) ||
		!isSafeInt(input.epoch, 0) ||
		!isSafeInt(input.segmentIndex, 0) ||
		!isSafeInt(input.schemaVersion, 1)
	) {
		throw new TypeError("invalid archive segment AAD fields");
	}
	return encodeCanonical({
		domain: ARCHIVE_SEGMENT_AAD_DOMAIN,
		roomId: input.roomId,
		epoch: input.epoch,
		segmentIndex: input.segmentIndex,
		schemaVersion: input.schemaVersion,
	});
}

/**
 * Per-segment AES-256-GCM encrypted envelope committed into the archive Merkle tree.
 * Mirrors verify `ciphertextDigest` and `envelopeDigest` without possessing plaintext keys.
 */
export interface EncryptedArchiveSegmentEnvelope {
	readonly kind: "drp-encrypted-archive-segment";
	readonly schemaVersion: 1;
	readonly cipher: "aes-256-gcm";
	readonly roomId: string;
	readonly epoch: number;
	readonly segmentIndex: number;
	readonly iv: Uint8Array;
	readonly ciphertext: Uint8Array;
	readonly plaintextByteLength: number;
	readonly ciphertextDigest: string;
	readonly exactCanonicalEnvelopeBytes: Uint8Array;
	readonly envelopeDigest: string;
}

function computeCiphertextDigest(
	input: Readonly<{
		roomId: string;
		epoch: number;
		segmentIndex: number;
		schemaVersion: number;
		iv: Uint8Array;
		ciphertext: Uint8Array;
	}>
): string {
	return bytesToHex(
		hashDomain(
			ARCHIVE_SEGMENT_CIPHERTEXT_DOMAIN,
			buildArchiveSegmentAad({
				roomId: input.roomId,
				epoch: input.epoch,
				segmentIndex: input.segmentIndex,
				schemaVersion: input.schemaVersion,
			}),
			input.iv,
			input.ciphertext
		)
	);
}

/**
 * Encrypts one archive segment payload using AES-256-GCM with canonical AAD binding
 * `(roomId, epoch, segmentIndex, schemaVersion)`.
 * @param input - Segment coordinates, plaintext bytes, 32-byte DEK, optional 12-byte IV.
 * @returns Immutable encrypted segment envelope ready for blind Merkle commitment.
 */
export async function encryptArchiveSegment(
	input: Readonly<{
		roomId: string;
		epoch: number;
		segmentIndex: number;
		plaintextBytes: Uint8Array;
		dek: Uint8Array;
		schemaVersion?: 1 | undefined;
		iv?: Uint8Array | undefined;
	}>
): Promise<EncryptedArchiveSegmentEnvelope> {
	const schemaVersion = input.schemaVersion ?? 1;
	if (
		!isRoomId(input.roomId) ||
		!isSafeInt(input.epoch, 0) ||
		!isSafeInt(input.segmentIndex, 0) ||
		schemaVersion !== 1
	) {
		throw new TypeError("invalid archive segment encryption metadata");
	}
	const dekBytes = copyExactByteCarrier(input.dek, "segment DEK", { maxBytes: DEK_BYTES });
	if (dekBytes.byteLength !== DEK_BYTES) {
		throw new TypeError("segment DEK must be exactly 32 bytes");
	}
	const plaintext = copyExactByteCarrier(input.plaintextBytes, "segment plaintext", {
		maxBytes: ENVELOPE_LIMITS.maxBytes,
	});
	const cryptoObj = getWebCrypto();
	const iv =
		input.iv === undefined
			? ((): Uint8Array<ArrayBuffer> => {
					const fresh = new Uint8Array(IV_BYTES);
					cryptoObj.getRandomValues(fresh);
					return fresh;
				})()
			: copyExactByteCarrier(input.iv, "AES-GCM IV", { maxBytes: IV_BYTES });
	if (iv.byteLength !== IV_BYTES) {
		throw new TypeError("AES-256-GCM IV must be exactly 12 bytes");
	}

	const aad = buildArchiveSegmentAad({
		roomId: input.roomId,
		epoch: input.epoch,
		segmentIndex: input.segmentIndex,
		schemaVersion,
	});
	const cryptoKey = await cryptoObj.subtle.importKey("raw", toArrayBuffer(dekBytes), { name: "AES-GCM" }, false, [
		"encrypt",
	]);
	dekBytes.fill(0);
	const ciphertext = new Uint8Array(
		await cryptoObj.subtle.encrypt(
			{ name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
			cryptoKey,
			toArrayBuffer(plaintext)
		)
	);
	const ciphertextDigest = computeCiphertextDigest({
		roomId: input.roomId,
		epoch: input.epoch,
		segmentIndex: input.segmentIndex,
		schemaVersion,
		iv,
		ciphertext,
	});
	const envelopeRecord = {
		kind: "drp-encrypted-archive-segment" as const,
		schemaVersion: 1 as const,
		cipher: "aes-256-gcm" as const,
		roomId: input.roomId,
		epoch: input.epoch,
		segmentIndex: input.segmentIndex,
		iv,
		ciphertext,
		plaintextByteLength: plaintext.byteLength,
		ciphertextDigest,
	};
	const exactCanonicalEnvelopeBytes = encodeCanonical(envelopeRecord, ENVELOPE_LIMITS);
	const envelopeDigest = bytesToHex(hashDomain(ARCHIVE_SEGMENT_ENVELOPE_DOMAIN, exactCanonicalEnvelopeBytes));

	return Object.freeze({
		...envelopeRecord,
		exactCanonicalEnvelopeBytes,
		envelopeDigest,
	});
}

/**
 * Builds the canonical Merkle index leaf entry committing an encrypted segment envelope's ciphertext digest.
 * @param envelope - Encrypted segment envelope.
 * @returns Canonical index leaf bytes committed in the RFC 9162 archive Merkle tree.
 */
export function buildEncryptedArchiveIndexEntry(envelope: EncryptedArchiveSegmentEnvelope): Uint8Array {
	return encodeCanonical(
		{
			kind: "drp-encrypted-archive-index-entry",
			schemaVersion: envelope.schemaVersion,
			roomId: envelope.roomId,
			epoch: envelope.epoch,
			segmentIndex: envelope.segmentIndex,
			ciphertextDigest: envelope.ciphertextDigest,
			envelopeDigest: envelope.envelopeDigest,
			ciphertextByteLength: envelope.ciphertext.byteLength,
		},
		ENTRY_LIMITS
	);
}

/**
 * Result of committing encrypted segment envelopes into an RFC 9162 Merkle archive tree.
 */
export interface CommittedEncryptedArchiveTree {
	readonly archiveRootDigest: string;
	readonly treeSize: number;
	readonly entries: readonly Uint8Array[];
	readonly proofs: readonly InclusionProof[];
}

/**
 * Commits a sequence of encrypted segment envelopes into an RFC 9162 Merkle tree.
 * @param envelopes - Ordered encrypted segment envelopes.
 * @returns Archive Merkle root digest, leaf entries, and per-leaf inclusion proofs.
 */
export async function commitEncryptedArchiveSegments(
	envelopes: readonly EncryptedArchiveSegmentEnvelope[]
): Promise<CommittedEncryptedArchiveTree> {
	if (!Array.isArray(envelopes) || envelopes.length === 0) {
		throw new TypeError("at least one encrypted archive segment is required");
	}
	const entries = envelopes.map((env) => buildEncryptedArchiveIndexEntry(env));
	const tree = await buildMerkleTree(entries);
	const proofs = entries.map((_, idx) => inclusionProof(tree, idx));
	return Object.freeze({
		archiveRootDigest: bytesToHex(tree.root),
		treeSize: tree.size,
		entries: Object.freeze(entries),
		proofs: Object.freeze(proofs),
	});
}

/**
 * Verifies an encrypted segment envelope's internal ciphertext integrity and RFC 9162 Merkle inclusion
 * against a pinned `expectedArchiveRootDigest` WITHOUT possessing any decryption keys (blind mirror verification).
 * @param input - Encrypted envelope, canonical Merkle index entry, inclusion proof, and pinned archive root digest.
 * @returns True if and only if canonical encoding, ciphertext digest, envelope digest, and Merkle proof all verify.
 */
export function verifyEncryptedArchiveSegmentBlind(
	input: Readonly<{
		envelope: EncryptedArchiveSegmentEnvelope;
		exactCanonicalEntryBytes: Uint8Array;
		proof: InclusionProof;
		expectedArchiveRootDigest: string;
	}>
): boolean {
	try {
		const env = input.envelope;
		if (
			!isPlainRecord(env) ||
			env.kind !== "drp-encrypted-archive-segment" ||
			env.schemaVersion !== 1 ||
			env.cipher !== "aes-256-gcm" ||
			!isRoomId(env.roomId) ||
			!isSafeInt(env.epoch, 0) ||
			!isSafeInt(env.segmentIndex, 0) ||
			!isSafeInt(env.plaintextByteLength, 0) ||
			!DIGEST_RE.test(env.ciphertextDigest) ||
			!DIGEST_RE.test(env.envelopeDigest) ||
			!DIGEST_RE.test(input.expectedArchiveRootDigest)
		) {
			return false;
		}
		const iv = copyExactByteCarrier(env.iv, "iv", { maxBytes: IV_BYTES });
		if (iv.byteLength !== IV_BYTES) return false;
		const ciphertext = copyExactByteCarrier(env.ciphertext, "ciphertext", { maxBytes: ENVELOPE_LIMITS.maxBytes });
		const exactEnvelopeBytes = copyExactByteCarrier(env.exactCanonicalEnvelopeBytes, "envelope bytes", {
			maxBytes: ENVELOPE_LIMITS.maxBytes,
		});
		const computedCtDigest = computeCiphertextDigest({
			roomId: env.roomId,
			epoch: env.epoch,
			segmentIndex: env.segmentIndex,
			schemaVersion: env.schemaVersion,
			iv,
			ciphertext,
		});
		if (computedCtDigest !== env.ciphertextDigest) return false;

		const expectedEnvelopeBytes = encodeCanonical(
			{
				kind: "drp-encrypted-archive-segment",
				schemaVersion: 1,
				cipher: "aes-256-gcm",
				roomId: env.roomId,
				epoch: env.epoch,
				segmentIndex: env.segmentIndex,
				iv,
				ciphertext,
				plaintextByteLength: env.plaintextByteLength,
				ciphertextDigest: env.ciphertextDigest,
			},
			ENVELOPE_LIMITS
		);
		if (compareBytes(expectedEnvelopeBytes, exactEnvelopeBytes) !== 0) return false;

		const computedEnvelopeDigest = bytesToHex(hashDomain(ARCHIVE_SEGMENT_ENVELOPE_DOMAIN, exactEnvelopeBytes));
		if (computedEnvelopeDigest !== env.envelopeDigest) return false;

		const entryBytes = copyExactByteCarrier(input.exactCanonicalEntryBytes, "entry bytes", {
			maxBytes: ENTRY_LIMITS.maxBytes,
		});
		const expectedEntryBytes = buildEncryptedArchiveIndexEntry(env);
		if (compareBytes(expectedEntryBytes, entryBytes) !== 0) return false;

		return verifyInclusion(entryBytes, input.proof, hexToBytes(input.expectedArchiveRootDigest));
	} catch {
		return false;
	}
}

/** Monotonic cryptographic erasure tombstone for a segment (or epoch-level erasure). */
export interface ArchiveErasureTombstone {
	readonly roomId: string;
	readonly epoch: number;
	readonly segmentIndex: number;
	readonly erasedAtMs: number;
}

export type ArchiveKeyImportResult =
	| Readonly<{ ok: true }>
	| Readonly<{ ok: false; code: "KEY_ERASED_MONOTONIC" | "INVALID_KEY"; detail: string }>;

export interface ArchiveKeyErasureOutcome {
	readonly erasedCount: number;
	readonly tombstones: readonly ArchiveErasureTombstone[];
}

/**
 * Serializable snapshot of active (non-erased) keys and monotonic erasure tombstones/cutoffs.
 */
export interface ExportedArchiveKeyRing {
	readonly version: 1;
	readonly kind: "drp-archive-key-ring";
	readonly activeKeys: readonly Readonly<{
		roomId: string;
		epoch: number;
		segmentIndex: number;
		dek: Uint8Array;
	}>[];
	readonly erasedSegments: readonly ArchiveErasureTombstone[];
	readonly erasedEpochs: readonly Readonly<{ roomId: string; epoch: number; erasedAtMs: number }>[];
	readonly erasedBeforeEpoch: readonly Readonly<{ roomId: string; beforeEpoch: number; erasedAtMs: number }>[];
}

/**
 * Per-segment / per-epoch DEK key ring with monotonic cryptographic erasure and zeroization (`Uint8Array.fill(0)`).
 */
export class ArchiveKeyRing {
	readonly #activeKeys = new Map<string, { roomId: string; epoch: number; segmentIndex: number; dek: Uint8Array }>();
	readonly #erasedSegments = new Map<string, ArchiveErasureTombstone>();
	readonly #erasedEpochs = new Map<string, { roomId: string; epoch: number; erasedAtMs: number }>();
	readonly #erasedBeforeEpoch = new Map<string, { roomId: string; beforeEpoch: number; erasedAtMs: number }>();

	/**
	 * Imports a 32-byte DEK for `(roomId, epoch, segmentIndex)`.
	 * Monotonically refuses re-import if the segment, its epoch, or an epoch cutoff already erased it.
	 * @param input - Segment coordinates and 32-byte DEK.
	 * @returns Acceptance result or monotonic erasure refusal.
	 */
	importSegmentKey(
		input: Readonly<{ roomId: string; epoch: number; segmentIndex: number; dek: Uint8Array }>
	): ArchiveKeyImportResult {
		if (!isRoomId(input.roomId) || !isSafeInt(input.epoch, 0) || !isSafeInt(input.segmentIndex, 0)) {
			return Object.freeze({ ok: false, code: "INVALID_KEY", detail: "invalid segment key coordinates" });
		}
		if (!(input.dek instanceof Uint8Array) || input.dek.byteLength !== DEK_BYTES) {
			return Object.freeze({ ok: false, code: "INVALID_KEY", detail: "DEK must be a 32-byte Uint8Array" });
		}
		const existingTombstone = this.getErasureTombstone({
			roomId: input.roomId,
			epoch: input.epoch,
			segmentIndex: input.segmentIndex,
		});
		if (existingTombstone !== undefined) {
			return Object.freeze({
				ok: false,
				code: "KEY_ERASED_MONOTONIC",
				detail: `cannot re-import key for erased segment (${input.roomId}, epoch=${input.epoch}, seg=${input.segmentIndex})`,
			});
		}
		const id = segmentKeyMapId(input.roomId, input.epoch, input.segmentIndex);
		const existing = this.#activeKeys.get(id);
		if (existing !== undefined) {
			existing.dek.fill(0);
		}
		this.#activeKeys.set(id, {
			roomId: input.roomId,
			epoch: input.epoch,
			segmentIndex: input.segmentIndex,
			dek: new Uint8Array(input.dek),
		});
		return Object.freeze({ ok: true });
	}

	/**
	 * Returns a defensive copy of the active 32-byte DEK, or `undefined` if missing or erased.
	 * @param input - Segment coordinates.
	 * @returns Defensive 32-byte DEK copy or undefined.
	 */
	getSegmentKey(input: Readonly<{ roomId: string; epoch: number; segmentIndex: number }>): Uint8Array | undefined {
		if (this.getErasureTombstone(input) !== undefined) return undefined;
		const entry = this.#activeKeys.get(segmentKeyMapId(input.roomId, input.epoch, input.segmentIndex));
		return entry === undefined ? undefined : new Uint8Array(entry.dek);
	}

	/**
	 * Checks whether `(roomId, epoch, segmentIndex)` has been cryptographically erased.
	 * @param input - Segment coordinates.
	 * @returns Erasure tombstone if erased, or undefined.
	 */
	getErasureTombstone(
		input: Readonly<{ roomId: string; epoch: number; segmentIndex: number }>
	): ArchiveErasureTombstone | undefined {
		const segTombstone = this.#erasedSegments.get(segmentKeyMapId(input.roomId, input.epoch, input.segmentIndex));
		if (segTombstone !== undefined) return segTombstone;
		const epTombstone = this.#erasedEpochs.get(epochKeyMapId(input.roomId, input.epoch));
		if (epTombstone !== undefined) {
			return Object.freeze({
				roomId: input.roomId,
				epoch: input.epoch,
				segmentIndex: input.segmentIndex,
				erasedAtMs: epTombstone.erasedAtMs,
			});
		}
		const cutoff = this.#erasedBeforeEpoch.get(input.roomId);
		if (cutoff !== undefined && input.epoch < cutoff.beforeEpoch) {
			return Object.freeze({
				roomId: input.roomId,
				epoch: input.epoch,
				segmentIndex: input.segmentIndex,
				erasedAtMs: cutoff.erasedAtMs,
			});
		}
		return undefined;
	}

	/**
	 * Cryptographically erases one segment DEK, zeroizing key material in place (`Uint8Array.fill(0)`)
	 * and recording a monotonic tombstone that prevents future key resurrection.
	 * @param input - Segment coordinates and erasure timestamp.
	 * @returns Count of active keys zeroized and recorded tombstones.
	 */
	eraseSegmentKey(
		input: Readonly<{ roomId: string; epoch: number; segmentIndex: number; erasedAtMs: number }>
	): ArchiveKeyErasureOutcome {
		if (
			!isRoomId(input.roomId) ||
			!isSafeInt(input.epoch, 0) ||
			!isSafeInt(input.segmentIndex, 0) ||
			!isSafeInt(input.erasedAtMs, 0)
		) {
			throw new TypeError("invalid eraseSegmentKey arguments");
		}
		const id = segmentKeyMapId(input.roomId, input.epoch, input.segmentIndex);
		let erasedCount = 0;
		const existing = this.#activeKeys.get(id);
		if (existing !== undefined) {
			existing.dek.fill(0);
			this.#activeKeys.delete(id);
			erasedCount = 1;
		}
		let tombstone = this.#erasedSegments.get(id);
		if (tombstone === undefined) {
			tombstone = Object.freeze({
				roomId: input.roomId,
				epoch: input.epoch,
				segmentIndex: input.segmentIndex,
				erasedAtMs: input.erasedAtMs,
			});
			this.#erasedSegments.set(id, tombstone);
		}
		return Object.freeze({ erasedCount, tombstones: Object.freeze([tombstone]) });
	}

	/**
	 * Cryptographically erases all DEKs in `(roomId, epoch)`, zeroizing key bytes in place and
	 * recording monotonic segment + epoch tombstones.
	 * @param input - Room id, epoch height, and erasure timestamp.
	 * @returns Count of active keys zeroized and recorded tombstones.
	 */
	eraseEpochKeys(input: Readonly<{ roomId: string; epoch: number; erasedAtMs: number }>): ArchiveKeyErasureOutcome {
		if (!isRoomId(input.roomId) || !isSafeInt(input.epoch, 0) || !isSafeInt(input.erasedAtMs, 0)) {
			throw new TypeError("invalid eraseEpochKeys arguments");
		}
		const tombstones: ArchiveErasureTombstone[] = [];
		let erasedCount = 0;
		for (const [id, entry] of [...this.#activeKeys.entries()]) {
			if (entry.roomId === input.roomId && entry.epoch === input.epoch) {
				entry.dek.fill(0);
				this.#activeKeys.delete(id);
				erasedCount++;
				const tombstone = Object.freeze({
					roomId: entry.roomId,
					epoch: entry.epoch,
					segmentIndex: entry.segmentIndex,
					erasedAtMs: input.erasedAtMs,
				});
				const prior = this.#erasedSegments.get(id);
				if (prior === undefined) this.#erasedSegments.set(id, tombstone);
				tombstones.push(prior ?? tombstone);
			}
		}
		const epId = epochKeyMapId(input.roomId, input.epoch);
		if (!this.#erasedEpochs.has(epId)) {
			this.#erasedEpochs.set(
				epId,
				Object.freeze({ roomId: input.roomId, epoch: input.epoch, erasedAtMs: input.erasedAtMs })
			);
		}
		return Object.freeze({ erasedCount, tombstones: Object.freeze(tombstones) });
	}

	/**
	 * Cryptographically erases all DEKs in `roomId` with `epoch < beforeEpoch`, zeroizing key material
	 * in place and advancing the room's monotonic erasure cutoff watermark.
	 * @param input - Room id, exclusive epoch cutoff, and erasure timestamp.
	 * @returns Count of active keys zeroized and recorded tombstones.
	 */
	eraseBeforeEpoch(
		input: Readonly<{ roomId: string; beforeEpoch: number; erasedAtMs: number }>
	): ArchiveKeyErasureOutcome {
		if (!isRoomId(input.roomId) || !isSafeInt(input.beforeEpoch, 0) || !isSafeInt(input.erasedAtMs, 0)) {
			throw new TypeError("invalid eraseBeforeEpoch arguments");
		}
		const tombstones: ArchiveErasureTombstone[] = [];
		let erasedCount = 0;
		for (const [id, entry] of [...this.#activeKeys.entries()]) {
			if (entry.roomId === input.roomId && entry.epoch < input.beforeEpoch) {
				entry.dek.fill(0);
				this.#activeKeys.delete(id);
				erasedCount++;
				const tombstone = Object.freeze({
					roomId: entry.roomId,
					epoch: entry.epoch,
					segmentIndex: entry.segmentIndex,
					erasedAtMs: input.erasedAtMs,
				});
				const prior = this.#erasedSegments.get(id);
				if (prior === undefined) this.#erasedSegments.set(id, tombstone);
				tombstones.push(prior ?? tombstone);
			}
		}
		const prev = this.#erasedBeforeEpoch.get(input.roomId);
		if (prev === undefined || input.beforeEpoch > prev.beforeEpoch) {
			this.#erasedBeforeEpoch.set(
				input.roomId,
				Object.freeze({
					roomId: input.roomId,
					beforeEpoch: input.beforeEpoch,
					erasedAtMs: input.erasedAtMs,
				})
			);
		}
		return Object.freeze({ erasedCount, tombstones: Object.freeze(tombstones) });
	}

	/** Number of currently active (non-erased) segment DEKs held in the ring. */
	get activeKeyCount(): number {
		return this.#activeKeys.size;
	}

	/**
	 * Exports ONLY active (non-erased) keys plus all monotonic erasure tombstones/cutoffs.
	 * @returns Structured snapshot suitable for canonical persistence.
	 */
	exportActiveKeyRing(): ExportedArchiveKeyRing {
		const activeKeys = [...this.#activeKeys.values()]
			.sort((a, b) => a.roomId.localeCompare(b.roomId) || a.epoch - b.epoch || a.segmentIndex - b.segmentIndex)
			.map((entry) =>
				Object.freeze({
					roomId: entry.roomId,
					epoch: entry.epoch,
					segmentIndex: entry.segmentIndex,
					dek: new Uint8Array(entry.dek),
				})
			);
		const erasedSegments = [...this.#erasedSegments.values()].sort(
			(a, b) => a.roomId.localeCompare(b.roomId) || a.epoch - b.epoch || a.segmentIndex - b.segmentIndex
		);
		const erasedEpochs = [...this.#erasedEpochs.values()].sort(
			(a, b) => a.roomId.localeCompare(b.roomId) || a.epoch - b.epoch
		);
		const erasedBeforeEpoch = [...this.#erasedBeforeEpoch.values()].sort((a, b) => a.roomId.localeCompare(b.roomId));
		return Object.freeze({
			version: 1,
			kind: "drp-archive-key-ring",
			activeKeys: Object.freeze(activeKeys),
			erasedSegments: Object.freeze(erasedSegments),
			erasedEpochs: Object.freeze(erasedEpochs),
			erasedBeforeEpoch: Object.freeze(erasedBeforeEpoch),
		});
	}

	/**
	 * Serializes the active key ring and monotonic erasure tombstones into exact canonical bytes.
	 * @returns Canonical byte representation of active keys and tombstones.
	 */
	serialize(): Uint8Array {
		return encodeCanonical(this.exportActiveKeyRing(), KEYRING_EXPORT_LIMITS);
	}

	/**
	 * Reconstructs an `ArchiveKeyRing` from a canonical serialized byte buffer.
	 * Tombstones are restored BEFORE active keys so no erased key can ever be resurrected via snapshot tampering.
	 * @param bytes - Canonical serialized key ring bytes.
	 * @returns Restored key ring instance.
	 */
	static deserialize(bytes: Uint8Array): ArchiveKeyRing {
		const copied = copyExactByteCarrier(bytes, "serialized key ring", { maxBytes: KEYRING_EXPORT_LIMITS.maxBytes });
		const decoded = decodeCanonical(copied, KEYRING_IMPORT_LIMITS);
		if (
			!isPlainRecord(decoded) ||
			compareBytes(encodeCanonical(decoded, KEYRING_EXPORT_LIMITS), copied) !== 0 ||
			decoded.version !== 1 ||
			decoded.kind !== "drp-archive-key-ring" ||
			!Array.isArray(decoded.activeKeys) ||
			!Array.isArray(decoded.erasedSegments) ||
			!Array.isArray(decoded.erasedEpochs) ||
			!Array.isArray(decoded.erasedBeforeEpoch)
		) {
			throw new TypeError("serialized archive key ring is malformed or non-canonical");
		}
		const ring = new ArchiveKeyRing();
		for (const item of decoded.erasedBeforeEpoch) {
			if (
				!isPlainRecord(item) ||
				!isRoomId(item.roomId) ||
				!isSafeInt(item.beforeEpoch, 0) ||
				!isSafeInt(item.erasedAtMs, 0)
			) {
				throw new TypeError("invalid erasedBeforeEpoch entry in key ring snapshot");
			}
			ring.eraseBeforeEpoch({ roomId: item.roomId, beforeEpoch: item.beforeEpoch, erasedAtMs: item.erasedAtMs });
		}
		for (const item of decoded.erasedEpochs) {
			if (
				!isPlainRecord(item) ||
				!isRoomId(item.roomId) ||
				!isSafeInt(item.epoch, 0) ||
				!isSafeInt(item.erasedAtMs, 0)
			) {
				throw new TypeError("invalid erasedEpochs entry in key ring snapshot");
			}
			ring.eraseEpochKeys({ roomId: item.roomId, epoch: item.epoch, erasedAtMs: item.erasedAtMs });
		}
		for (const item of decoded.erasedSegments) {
			if (
				!isPlainRecord(item) ||
				!isRoomId(item.roomId) ||
				!isSafeInt(item.epoch, 0) ||
				!isSafeInt(item.segmentIndex, 0) ||
				!isSafeInt(item.erasedAtMs, 0)
			) {
				throw new TypeError("invalid erasedSegments entry in key ring snapshot");
			}
			ring.eraseSegmentKey({
				roomId: item.roomId,
				epoch: item.epoch,
				segmentIndex: item.segmentIndex,
				erasedAtMs: item.erasedAtMs,
			});
		}
		for (const item of decoded.activeKeys) {
			if (
				!isPlainRecord(item) ||
				!isRoomId(item.roomId) ||
				!isSafeInt(item.epoch, 0) ||
				!isSafeInt(item.segmentIndex, 0) ||
				!(item.dek instanceof Uint8Array)
			) {
				throw new TypeError("invalid activeKey entry in key ring snapshot");
			}
			const imported = ring.importSegmentKey({
				roomId: item.roomId,
				epoch: item.epoch,
				segmentIndex: item.segmentIndex,
				dek: item.dek,
			});
			if (!imported.ok) {
				throw new TypeError(`refused active key in snapshot: ${imported.detail}`);
			}
		}
		return ring;
	}
}

/**
 * Standalone helper delegating single-segment cryptographic key erasure to an `ArchiveKeyRing`.
 * @param keyRing - Target key ring.
 * @param input - Segment coordinates and erasure timestamp.
 * @returns Erasure outcome.
 */
export function eraseSegmentKey(
	keyRing: ArchiveKeyRing,
	input: Readonly<{ roomId: string; epoch: number; segmentIndex: number; erasedAtMs: number }>
): ArchiveKeyErasureOutcome {
	return keyRing.eraseSegmentKey(input);
}

/**
 * Standalone helper delegating epoch-wide cryptographic key erasure to an `ArchiveKeyRing`.
 * @param keyRing - Target key ring.
 * @param input - Room id, epoch, and erasure timestamp.
 * @returns Erasure outcome.
 */
export function eraseEpochKeys(
	keyRing: ArchiveKeyRing,
	input: Readonly<{ roomId: string; epoch: number; erasedAtMs: number }>
): ArchiveKeyErasureOutcome {
	return keyRing.eraseEpochKeys(input);
}

/**
 * Standalone helper delegating range cryptographic key erasure (`epoch < beforeEpoch`) to an `ArchiveKeyRing`.
 * @param keyRing - Target key ring.
 * @param input - Room id, exclusive epoch cutoff, and erasure timestamp.
 * @returns Erasure outcome.
 */
export function eraseBeforeEpoch(
	keyRing: ArchiveKeyRing,
	input: Readonly<{ roomId: string; beforeEpoch: number; erasedAtMs: number }>
): ArchiveKeyErasureOutcome {
	return keyRing.eraseBeforeEpoch(input);
}

/**
 * Result of decrypting an encrypted archive segment envelope through an `ArchiveKeyRing`.
 * Erased segments yield a clean `{ status: "erased", ..., merkleVerified: true }` tombstone result
 * so apps render "Historical segment erased (integrity verified)" without crashing or failing Merkle checks.
 */
export type DecryptArchiveSegmentResult =
	| Readonly<{
			status: "ok";
			roomId: string;
			epoch: number;
			segmentIndex: number;
			plaintextBytes: Uint8Array;
			merkleVerified: boolean;
	  }>
	| Readonly<{
			status: "erased";
			roomId: string;
			epoch: number;
			segmentIndex: number;
			erasedAtMs: number;
			merkleVerified: boolean;
			message: string;
	  }>
	| Readonly<{
			status: "error";
			code: "MERKLE_VERIFICATION_FAILED" | "ENVELOPE_INVALID" | "DECRYPT_AUTH_FAILED" | "KEY_MISSING";
			detail: string;
			merkleVerified: boolean;
	  }>;

/**
 * Verifies an encrypted segment envelope (and optional Merkle inclusion proof against a pinned archive root)
 * and decrypts it using `keyRing`, returning a clean tombstone result for cryptographically erased segments.
 * @param input - Encrypted envelope, key ring, and optional Merkle inclusion verification bundle.
 * @returns Decrypted plaintext, clean erased tombstone, or fail-closed error result.
 */
export async function decryptArchiveSegment(
	input: Readonly<{
		envelope: EncryptedArchiveSegmentEnvelope;
		keyRing: ArchiveKeyRing;
		merkleVerification?:
			| Readonly<{
					exactCanonicalEntryBytes: Uint8Array;
					proof: InclusionProof;
					expectedArchiveRootDigest: string;
			  }>
			| undefined;
	}>
): Promise<DecryptArchiveSegmentResult> {
	const env = input.envelope;
	let merkleVerified = false;
	if (input.merkleVerification !== undefined) {
		merkleVerified = verifyEncryptedArchiveSegmentBlind({
			envelope: env,
			exactCanonicalEntryBytes: input.merkleVerification.exactCanonicalEntryBytes,
			proof: input.merkleVerification.proof,
			expectedArchiveRootDigest: input.merkleVerification.expectedArchiveRootDigest,
		});
		if (!merkleVerified) {
			return Object.freeze({
				status: "error",
				code: "MERKLE_VERIFICATION_FAILED",
				detail: "encrypted segment envelope failed blind Merkle inclusion verification",
				merkleVerified: false,
			});
		}
	} else {
		// Validate envelope internal consistency even when Merkle proof is omitted.
		try {
			const computedCtDigest = computeCiphertextDigest({
				roomId: env.roomId,
				epoch: env.epoch,
				segmentIndex: env.segmentIndex,
				schemaVersion: env.schemaVersion,
				iv: env.iv,
				ciphertext: env.ciphertext,
			});
			if (computedCtDigest !== env.ciphertextDigest) {
				return Object.freeze({
					status: "error",
					code: "ENVELOPE_INVALID",
					detail: "encrypted segment ciphertext digest mismatch",
					merkleVerified: false,
				});
			}
		} catch {
			return Object.freeze({
				status: "error",
				code: "ENVELOPE_INVALID",
				detail: "encrypted segment envelope is malformed",
				merkleVerified: false,
			});
		}
	}

	const tombstone = input.keyRing.getErasureTombstone({
		roomId: env.roomId,
		epoch: env.epoch,
		segmentIndex: env.segmentIndex,
	});
	if (tombstone !== undefined) {
		return Object.freeze({
			status: "erased",
			roomId: env.roomId,
			epoch: env.epoch,
			segmentIndex: env.segmentIndex,
			erasedAtMs: tombstone.erasedAtMs,
			merkleVerified,
			message: merkleVerified ? "Historical segment erased (integrity verified)" : "Historical segment erased",
		});
	}

	const dek = input.keyRing.getSegmentKey({
		roomId: env.roomId,
		epoch: env.epoch,
		segmentIndex: env.segmentIndex,
	});
	if (dek === undefined) {
		return Object.freeze({
			status: "error",
			code: "KEY_MISSING",
			detail: `no active DEK available for (${env.roomId}, epoch=${env.epoch}, seg=${env.segmentIndex})`,
			merkleVerified,
		});
	}

	try {
		const aad = buildArchiveSegmentAad({
			roomId: env.roomId,
			epoch: env.epoch,
			segmentIndex: env.segmentIndex,
			schemaVersion: env.schemaVersion,
		});
		const subtle = getWebCrypto().subtle;
		const cryptoKey = await subtle.importKey("raw", toArrayBuffer(dek), { name: "AES-GCM" }, false, ["decrypt"]);
		dek.fill(0);
		const plaintextBytes = new Uint8Array(
			await subtle.decrypt(
				{ name: "AES-GCM", iv: toArrayBuffer(env.iv), additionalData: toArrayBuffer(aad) },
				cryptoKey,
				toArrayBuffer(env.ciphertext)
			)
		);
		if (plaintextBytes.byteLength !== env.plaintextByteLength) {
			return Object.freeze({
				status: "error",
				code: "DECRYPT_AUTH_FAILED",
				detail: "decrypted plaintext length disagrees with envelope metadata",
				merkleVerified,
			});
		}
		return Object.freeze({
			status: "ok",
			roomId: env.roomId,
			epoch: env.epoch,
			segmentIndex: env.segmentIndex,
			plaintextBytes,
			merkleVerified,
		});
	} catch {
		dek.fill(0);
		return Object.freeze({
			status: "error",
			code: "DECRYPT_AUTH_FAILED",
			detail: "AES-256-GCM authentication or AAD verification failed",
			merkleVerified,
		});
	}
}

// ============================================================================
// Phase 7c Compress-Before-AEAD for Columnar Archive Segments (`schemaVersion: 2`)
// Encrypts already-compressed columnar `contentChunk` + raw `signatureChunk`
// with distinct per-chunk IVs and distinct per-chunk AAD binding
// `(objectId, epoch, startOrdinal, chunkIndex, schemaVersion)`.
// ============================================================================

/**
 * Builds canonical AES-256-GCM per-chunk AAD bytes binding
 * `(objectId, epoch, startOrdinal, chunkIndex, schemaVersion)`.
 * Prevents swapping `contentChunk` <-> `signatureChunk`, cross-segment/cross-epoch replay,
 * and `schemaVersion: 2 -> 1` downgrade attacks.
 */
export function buildArchiveChunkAad(
	input: Readonly<{
		objectId: string;
		epoch: number;
		startOrdinal: number;
		chunkIndex: number;
		schemaVersion: ArchiveSchemaVersion;
	}>
): Uint8Array {
	if (
		!isRoomId(input.objectId) ||
		!isSafeInt(input.epoch, 0) ||
		!isSafeInt(input.startOrdinal, 0) ||
		!isSafeInt(input.chunkIndex, 0) ||
		(input.schemaVersion !== 1 && input.schemaVersion !== 2)
	) {
		throw new TypeError("invalid archive chunk AAD fields");
	}
	return encodeCanonical({
		domain: ARCHIVE_CHUNK_AAD_DOMAIN,
		objectId: input.objectId,
		epoch: input.epoch,
		startOrdinal: input.startOrdinal,
		chunkIndex: input.chunkIndex,
		schemaVersion: input.schemaVersion,
	});
}

/** One AES-256-GCM encrypted chunk inside a `schemaVersion: 2` columnar segment envelope. */
export interface EncryptedArchiveChunk {
	readonly index: number;
	readonly iv: Uint8Array;
	readonly ciphertext: Uint8Array;
	readonly plaintextByteLength: number;
	readonly ciphertextDigest: string;
}

/**
 * Per-segment compress-before-AEAD encrypted envelope for `schemaVersion: 2` (`drp-columnar-v1`)
 * segments. Encrypts compact compressed `contentChunk`(s) and raw `signatureChunk`(s) directly
 * under distinct per-chunk IVs and per-chunk AADs so ciphertext shrinks 8–10× and encrypt/decrypt
 * runs 2.5–10× faster, while blind mirrors still verify Merkle inclusion without keys.
 */
export interface EncryptedArchiveSegmentV2Envelope {
	readonly kind: "drp-encrypted-archive-segment-v2";
	readonly schemaVersion: 2;
	readonly cipher: "aes-256-gcm";
	readonly roomId: string;
	readonly objectId: string;
	readonly epoch: number;
	readonly segmentIndex: number;
	readonly startOrdinal: number;
	readonly endOrdinal: number;
	readonly recordCount: number;
	readonly contentChunkCount: number;
	readonly encryptedChunks: readonly EncryptedArchiveChunk[];
	readonly ciphertextDigest: string;
	readonly exactCanonicalEnvelopeBytes: Uint8Array;
	readonly envelopeDigest: string;
}

const V2_ENVELOPE_LIMITS = Object.freeze({ maxBytes: 16 * 1024 * 1024, maxDepth: 8, maxItems: 4096 });
const AES_GCM_TAG_BYTES = 16;

/**
 * Captures an isolated, immutable owned copy of a `schemaVersion: 2` encrypted envelope BEFORE
 * verification or asynchronous WebCrypto decryption, enforcing AES-GCM tag length invariants and
 * cumulative plaintext byte ceilings so caller mutations across `await` or forged plaintext lengths
 * cannot cause OOM or TOCTOU integrity drift.
 */
function captureV2Envelope(raw: unknown): EncryptedArchiveSegmentV2Envelope | null {
	try {
		if (
			!isPlainRecord(raw) ||
			raw.kind !== "drp-encrypted-archive-segment-v2" ||
			raw.schemaVersion !== 2 ||
			raw.cipher !== "aes-256-gcm" ||
			!isRoomId(raw.roomId) ||
			!isRoomId(raw.objectId) ||
			!isSafeInt(raw.epoch, 0) ||
			!isSafeInt(raw.segmentIndex, 0) ||
			!isSafeInt(raw.startOrdinal, 0) ||
			!isSafeInt(raw.recordCount, 1) ||
			raw.endOrdinal !== raw.startOrdinal + raw.recordCount - 1 ||
			!Array.isArray(raw.encryptedChunks) ||
			raw.encryptedChunks.length < 2 ||
			raw.encryptedChunks.length > V2_ENVELOPE_LIMITS.maxItems ||
			!isSafeInt(raw.contentChunkCount, 1) ||
			raw.contentChunkCount >= raw.encryptedChunks.length ||
			typeof raw.ciphertextDigest !== "string" ||
			!DIGEST_RE.test(raw.ciphertextDigest) ||
			typeof raw.envelopeDigest !== "string" ||
			!DIGEST_RE.test(raw.envelopeDigest)
		) {
			return null;
		}
		const exactCanonicalEnvelopeBytes = copyExactByteCarrier(
			raw.exactCanonicalEnvelopeBytes as Uint8Array,
			"v2 envelope bytes",
			{ maxBytes: V2_ENVELOPE_LIMITS.maxBytes }
		);
		const normalizedChunks: EncryptedArchiveChunk[] = [];
		const seenIvs = new Set<string>();
		let cumulativePlaintextBytes = 0;
		let sigPlaintextBytes = 0;
		for (let i = 0; i < raw.encryptedChunks.length; i++) {
			const ch = raw.encryptedChunks[i];
			if (
				!isPlainRecord(ch) ||
				ch.index !== i ||
				!isSafeInt(ch.plaintextByteLength, 1) ||
				typeof ch.ciphertextDigest !== "string" ||
				!DIGEST_RE.test(ch.ciphertextDigest)
			) {
				return null;
			}
			const iv = copyExactByteCarrier(ch.iv as Uint8Array, "v2 iv", { maxBytes: IV_BYTES });
			if (iv.byteLength !== IV_BYTES) return null;
			const ivHex = bytesToHex(iv);
			if (seenIvs.has(ivHex)) return null;
			seenIvs.add(ivHex);
			const ciphertext = copyExactByteCarrier(ch.ciphertext as Uint8Array, "v2 ciphertext", {
				maxBytes: V2_ENVELOPE_LIMITS.maxBytes,
			});
			// AES-256-GCM ciphertext is always plaintext + 16-byte authentication tag.
			if (
				ciphertext.byteLength < AES_GCM_TAG_BYTES + 1 ||
				ch.plaintextByteLength !== ciphertext.byteLength - AES_GCM_TAG_BYTES
			) {
				return null;
			}
			cumulativePlaintextBytes += ch.plaintextByteLength;
			if (cumulativePlaintextBytes > V2_ENVELOPE_LIMITS.maxBytes) return null;
			if (i >= raw.contentChunkCount) sigPlaintextBytes += ch.plaintextByteLength;
			normalizedChunks.push(
				Object.freeze({
					index: i,
					iv,
					ciphertext,
					plaintextByteLength: ch.plaintextByteLength,
					ciphertextDigest: ch.ciphertextDigest,
				})
			);
		}
		if (sigPlaintextBytes !== raw.recordCount * 64) return null;
		return Object.freeze({
			kind: "drp-encrypted-archive-segment-v2" as const,
			schemaVersion: 2 as const,
			cipher: "aes-256-gcm" as const,
			roomId: raw.roomId,
			objectId: raw.objectId,
			epoch: raw.epoch,
			segmentIndex: raw.segmentIndex,
			startOrdinal: raw.startOrdinal,
			endOrdinal: raw.endOrdinal,
			recordCount: raw.recordCount,
			contentChunkCount: raw.contentChunkCount,
			encryptedChunks: Object.freeze(normalizedChunks),
			ciphertextDigest: raw.ciphertextDigest,
			exactCanonicalEnvelopeBytes,
			envelopeDigest: raw.envelopeDigest,
		});
	} catch {
		return null;
	}
}

function computeV2ChunkCiphertextDigest(
	input: Readonly<{
		objectId: string;
		epoch: number;
		startOrdinal: number;
		chunkIndex: number;
		schemaVersion: ArchiveSchemaVersion;
		iv: Uint8Array;
		ciphertext: Uint8Array;
	}>
): string {
	return bytesToHex(
		hashDomain(
			ARCHIVE_COLUMNAR_CIPHERTEXT_DOMAIN,
			buildArchiveChunkAad({
				objectId: input.objectId,
				epoch: input.epoch,
				startOrdinal: input.startOrdinal,
				chunkIndex: input.chunkIndex,
				schemaVersion: input.schemaVersion,
			}),
			input.iv,
			input.ciphertext
		)
	);
}

function computeV2SegmentCiphertextDigest(
	input: Readonly<{
		roomId: string;
		objectId: string;
		epoch: number;
		segmentIndex: number;
		startOrdinal: number;
		contentChunkCount: number;
		chunkCiphertextDigests: readonly string[];
	}>
): string {
	return bytesToHex(
		hashDomain(
			ARCHIVE_COLUMNAR_CIPHERTEXT_DOMAIN,
			encodeCanonical({
				roomId: input.roomId,
				objectId: input.objectId,
				epoch: input.epoch,
				segmentIndex: input.segmentIndex,
				startOrdinal: input.startOrdinal,
				schemaVersion: 2,
				contentChunkCount: input.contentChunkCount,
				chunkCiphertextDigests: input.chunkCiphertextDigests,
			})
		)
	);
}

/**
 * Encrypts a `schemaVersion: 2` (`drp-columnar-v1`) archive segment's already-compressed
 * `contentChunk`(s) and raw `signatureChunk`(s) via WebCrypto AES-256-GCM (compress-before-AEAD),
 * binding `(objectId, epoch, startOrdinal, chunkIndex, schemaVersion: 2)` into each chunk's AAD.
 */
export async function encryptArchiveSegmentV2(
	input: Readonly<{
		roomId: string;
		objectId: string;
		epoch: number;
		segmentIndex: number;
		segment: Pick<ArchiveSegment, "startOrdinal" | "endOrdinal" | "recordCount" | "chunks">;
		dek: Uint8Array;
		ivs?: readonly Uint8Array[] | undefined;
	}>
): Promise<EncryptedArchiveSegmentV2Envelope> {
	if (
		!isRoomId(input.roomId) ||
		!isRoomId(input.objectId) ||
		!isSafeInt(input.epoch, 0) ||
		!isSafeInt(input.segmentIndex, 0) ||
		!isSafeInt(input.segment.startOrdinal, 0) ||
		!isSafeInt(input.segment.recordCount, 1) ||
		input.segment.endOrdinal !== input.segment.startOrdinal + input.segment.recordCount - 1 ||
		!Array.isArray(input.segment.chunks) ||
		input.segment.chunks.length < 2
	) {
		throw new TypeError("invalid v2 archive segment encryption metadata");
	}
	const dekBytes = copyExactByteCarrier(input.dek, "segment DEK", { maxBytes: DEK_BYTES });
	if (dekBytes.byteLength !== DEK_BYTES) {
		throw new TypeError("segment DEK must be exactly 32 bytes");
	}
	const chunks: readonly ArchiveChunk[] = input.segment.chunks;
	const signatureTotalBytes = input.segment.recordCount * 64;
	let totalPlaintextBytes = 0;
	for (let i = 0; i < chunks.length; i++) {
		const ch = chunks[i];
		if (ch.index !== i) throw new TypeError("v2 archive chunks must be contiguous from index 0");
		totalPlaintextBytes += ch.bytes.byteLength;
	}
	const contentTotalBytes = totalPlaintextBytes - signatureTotalBytes;
	if (contentTotalBytes < 1) {
		throw new TypeError("v2 archive segment chunks must carry split content and signature chunks");
	}
	let contentChunkCount = -1;
	let acc = 0;
	for (let i = 0; i < chunks.length; i++) {
		acc += chunks[i].bytes.byteLength;
		if (contentChunkCount === -1) {
			if (acc === contentTotalBytes) contentChunkCount = i + 1;
			else if (acc > contentTotalBytes) throw new TypeError("v2 archive chunk straddles content/signature boundary");
		}
	}
	if (contentChunkCount < 1 || contentChunkCount >= chunks.length) {
		throw new TypeError("v2 archive chunks do not cleanly split content and signature chunks");
	}
	if (input.ivs !== undefined && input.ivs.length !== chunks.length) {
		throw new TypeError("explicit IV count must match chunk count");
	}

	const roomId = input.roomId;
	const objectId = input.objectId;
	const epoch = input.epoch;
	const segmentIndex = input.segmentIndex;
	const startOrdinal = input.segment.startOrdinal;
	const endOrdinal = input.segment.endOrdinal;
	const recordCount = input.segment.recordCount;

	// Synchronously capture ALL chunk plaintexts and IVs BEFORE awaiting WebCrypto so caller
	// buffer reuse or mutation during `await` cannot alter the encrypted envelope.
	const cryptoObj = getWebCrypto();
	const capturedChunks: Array<{ readonly index: number; readonly plaintext: Uint8Array; readonly iv: Uint8Array }> = [];
	const seenIvs = new Set<string>();
	let cumulativePlaintextBytes = 0;
	for (let i = 0; i < chunks.length; i++) {
		const ch = chunks[i];
		const plaintext = copyExactByteCarrier(ch.bytes, "v2 chunk plaintext", { maxBytes: V2_ENVELOPE_LIMITS.maxBytes });
		cumulativePlaintextBytes += plaintext.byteLength;
		if (cumulativePlaintextBytes > V2_ENVELOPE_LIMITS.maxBytes) {
			throw new RangeError("v2 archive segment plaintext exceeds envelope bound");
		}
		const iv =
			input.ivs === undefined
				? ((): Uint8Array<ArrayBuffer> => {
						const fresh = new Uint8Array(IV_BYTES);
						cryptoObj.getRandomValues(fresh);
						return fresh;
					})()
				: copyExactByteCarrier(input.ivs[i], "v2 chunk IV", { maxBytes: IV_BYTES });
		if (iv.byteLength !== IV_BYTES) throw new TypeError("AES-256-GCM IV must be exactly 12 bytes");
		const ivHex = bytesToHex(iv);
		if (seenIvs.has(ivHex)) throw new TypeError("duplicate AES-256-GCM IV across chunks in the same segment");
		seenIvs.add(ivHex);
		capturedChunks.push({ index: i, plaintext, iv });
	}

	const cryptoKey = await cryptoObj.subtle.importKey("raw", toArrayBuffer(dekBytes), { name: "AES-GCM" }, false, [
		"encrypt",
	]);
	dekBytes.fill(0);

	const encryptedChunks: EncryptedArchiveChunk[] = [];
	for (let i = 0; i < capturedChunks.length; i++) {
		const { plaintext, iv } = capturedChunks[i];
		const aad = buildArchiveChunkAad({
			objectId,
			epoch,
			startOrdinal,
			chunkIndex: i,
			schemaVersion: 2,
		});
		const ciphertext = new Uint8Array(
			await cryptoObj.subtle.encrypt(
				{ name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
				cryptoKey,
				toArrayBuffer(plaintext)
			)
		);
		const chunkCtDigest = computeV2ChunkCiphertextDigest({
			objectId,
			epoch,
			startOrdinal,
			chunkIndex: i,
			schemaVersion: 2,
			iv,
			ciphertext,
		});
		encryptedChunks.push(
			Object.freeze({
				index: i,
				iv,
				ciphertext,
				plaintextByteLength: plaintext.byteLength,
				ciphertextDigest: chunkCtDigest,
			})
		);
	}

	const ciphertextDigest = computeV2SegmentCiphertextDigest({
		roomId,
		objectId,
		epoch,
		segmentIndex,
		startOrdinal,
		contentChunkCount,
		chunkCiphertextDigests: encryptedChunks.map((c) => c.ciphertextDigest),
	});
	const envelopeRecord = {
		kind: "drp-encrypted-archive-segment-v2" as const,
		schemaVersion: 2 as const,
		cipher: "aes-256-gcm" as const,
		roomId,
		objectId,
		epoch,
		segmentIndex,
		startOrdinal,
		endOrdinal,
		recordCount,
		contentChunkCount,
		encryptedChunks: Object.freeze(encryptedChunks),
		ciphertextDigest,
	};
	const exactCanonicalEnvelopeBytes = encodeCanonical(envelopeRecord, V2_ENVELOPE_LIMITS);
	const envelopeDigest = bytesToHex(hashDomain(ARCHIVE_COLUMNAR_ENVELOPE_DOMAIN, exactCanonicalEnvelopeBytes));

	return Object.freeze({
		...envelopeRecord,
		exactCanonicalEnvelopeBytes,
		envelopeDigest,
	});
}

/** Builds the canonical Merkle index leaf entry for a `schemaVersion: 2` encrypted columnar segment. */
export function buildEncryptedArchiveIndexEntryV2(envelope: EncryptedArchiveSegmentV2Envelope): Uint8Array {
	const ciphertextByteLength = envelope.encryptedChunks.reduce((sum, ch) => sum + ch.ciphertext.byteLength, 0);
	return encodeCanonical(
		{
			kind: "drp-encrypted-archive-index-entry",
			schemaVersion: envelope.schemaVersion,
			roomId: envelope.roomId,
			objectId: envelope.objectId,
			epoch: envelope.epoch,
			segmentIndex: envelope.segmentIndex,
			startOrdinal: envelope.startOrdinal,
			endOrdinal: envelope.endOrdinal,
			recordCount: envelope.recordCount,
			ciphertextDigest: envelope.ciphertextDigest,
			envelopeDigest: envelope.envelopeDigest,
			ciphertextByteLength,
		},
		ENTRY_LIMITS
	);
}

/** Commits a sequence of `schemaVersion: 2` encrypted columnar envelopes into an RFC 9162 Merkle tree. */
export async function commitEncryptedArchiveSegmentsV2(
	envelopes: readonly EncryptedArchiveSegmentV2Envelope[]
): Promise<CommittedEncryptedArchiveTree> {
	if (!Array.isArray(envelopes) || envelopes.length === 0) {
		throw new TypeError("at least one encrypted v2 archive segment is required");
	}
	const entries = envelopes.map((env) => buildEncryptedArchiveIndexEntryV2(env));
	const tree = await buildMerkleTree(entries);
	const proofs = entries.map((_, idx) => inclusionProof(tree, idx));
	return Object.freeze({
		archiveRootDigest: bytesToHex(tree.root),
		treeSize: tree.size,
		entries: Object.freeze(entries),
		proofs: Object.freeze(proofs),
	});
}

function verifyCapturedV2EnvelopeInternal(env: EncryptedArchiveSegmentV2Envelope): boolean {
	try {
		for (let i = 0; i < env.encryptedChunks.length; i++) {
			const ch = env.encryptedChunks[i];
			const computedChunkDigest = computeV2ChunkCiphertextDigest({
				objectId: env.objectId,
				epoch: env.epoch,
				startOrdinal: env.startOrdinal,
				chunkIndex: i,
				schemaVersion: 2,
				iv: ch.iv,
				ciphertext: ch.ciphertext,
			});
			if (computedChunkDigest !== ch.ciphertextDigest) return false;
		}
		const computedSegCtDigest = computeV2SegmentCiphertextDigest({
			roomId: env.roomId,
			objectId: env.objectId,
			epoch: env.epoch,
			segmentIndex: env.segmentIndex,
			startOrdinal: env.startOrdinal,
			contentChunkCount: env.contentChunkCount,
			chunkCiphertextDigests: env.encryptedChunks.map((c) => c.ciphertextDigest),
		});
		if (computedSegCtDigest !== env.ciphertextDigest) return false;

		const expectedEnvelopeBytes = encodeCanonical(
			{
				kind: "drp-encrypted-archive-segment-v2",
				schemaVersion: 2,
				cipher: "aes-256-gcm",
				roomId: env.roomId,
				objectId: env.objectId,
				epoch: env.epoch,
				segmentIndex: env.segmentIndex,
				startOrdinal: env.startOrdinal,
				endOrdinal: env.endOrdinal,
				recordCount: env.recordCount,
				contentChunkCount: env.contentChunkCount,
				encryptedChunks: env.encryptedChunks,
				ciphertextDigest: env.ciphertextDigest,
			},
			V2_ENVELOPE_LIMITS
		);
		if (compareBytes(expectedEnvelopeBytes, env.exactCanonicalEnvelopeBytes) !== 0) return false;
		return (
			bytesToHex(hashDomain(ARCHIVE_COLUMNAR_ENVELOPE_DOMAIN, env.exactCanonicalEnvelopeBytes)) === env.envelopeDigest
		);
	} catch {
		return false;
	}
}

/**
 * Verifies a `schemaVersion: 2` encrypted columnar segment envelope's per-chunk ciphertext digests,
 * canonical envelope digest, and RFC 9162 Merkle inclusion WITHOUT possessing decryption keys.
 */
export function verifyEncryptedArchiveSegmentV2Blind(
	input: Readonly<{
		envelope: EncryptedArchiveSegmentV2Envelope;
		exactCanonicalEntryBytes: Uint8Array;
		proof: InclusionProof;
		expectedArchiveRootDigest: string;
	}>
): boolean {
	try {
		if (!DIGEST_RE.test(input.expectedArchiveRootDigest)) return false;
		const env = captureV2Envelope(input.envelope);
		if (env === null || !verifyCapturedV2EnvelopeInternal(env)) return false;
		const entryBytes = copyExactByteCarrier(input.exactCanonicalEntryBytes, "v2 entry bytes", {
			maxBytes: ENTRY_LIMITS.maxBytes,
		});
		if (compareBytes(buildEncryptedArchiveIndexEntryV2(env), entryBytes) !== 0) return false;
		return verifyInclusion(entryBytes, input.proof, hexToBytes(input.expectedArchiveRootDigest));
	} catch {
		return false;
	}
}

export type DecryptArchiveSegmentV2Result =
	| Readonly<{
			status: "ok";
			mode: "full" | "content-only";
			roomId: string;
			objectId: string;
			epoch: number;
			segmentIndex: number;
			startOrdinal: number;
			contentChunkBytes: Uint8Array;
			signatureChunkBytes: Uint8Array | null;
			merkleVerified: boolean;
	  }>
	| Readonly<{
			status: "erased";
			roomId: string;
			epoch: number;
			segmentIndex: number;
			erasedAtMs: number;
			merkleVerified: boolean;
			message: string;
	  }>
	| Readonly<{
			status: "error";
			code: "MERKLE_VERIFICATION_FAILED" | "ENVELOPE_INVALID" | "DECRYPT_AUTH_FAILED" | "KEY_MISSING";
			detail: string;
			merkleVerified: boolean;
	  }>;

/**
 * Verifies and decrypts a `schemaVersion: 2` (`drp-columnar-v1`) encrypted archive segment.
 * Supports `"content-only"` mode (decrypting ONLY the compact compressed `contentChunk` for fast
 * UI scrollback) and `"full"` mode (decrypting both `contentChunk` and `signatureChunk`).
 * Cryptographic key erasure renders BOTH chunks permanently irrecoverable while returning a clean
 * `{ status: "erased", merkleVerified }` tombstone.
 */
export async function decryptArchiveSegmentV2(
	input: Readonly<{
		envelope: EncryptedArchiveSegmentV2Envelope;
		keyRing: ArchiveKeyRing;
		mode?: "full" | "content-only" | undefined;
		merkleVerification?:
			| Readonly<{
					exactCanonicalEntryBytes: Uint8Array;
					proof: InclusionProof;
					expectedArchiveRootDigest: string;
			  }>
			| undefined;
	}>
): Promise<DecryptArchiveSegmentV2Result> {
	// Capture an isolated, immutable owned copy BEFORE verification & async WebCrypto decryption
	// so caller mutations during await cannot cause TOCTOU drift or OOM allocations.
	const env = captureV2Envelope(input.envelope);
	const mode = input.mode ?? "full";
	let merkleVerified = false;
	if (input.merkleVerification !== undefined) {
		if (env !== null) {
			merkleVerified = verifyEncryptedArchiveSegmentV2Blind({
				envelope: env,
				exactCanonicalEntryBytes: input.merkleVerification.exactCanonicalEntryBytes,
				proof: input.merkleVerification.proof,
				expectedArchiveRootDigest: input.merkleVerification.expectedArchiveRootDigest,
			});
		}
		if (!merkleVerified || env === null) {
			return Object.freeze({
				status: "error",
				code: "MERKLE_VERIFICATION_FAILED",
				detail: "encrypted v2 segment envelope failed blind Merkle inclusion verification",
				merkleVerified: false,
			});
		}
	} else {
		if (env === null || !verifyCapturedV2EnvelopeInternal(env)) {
			return Object.freeze({
				status: "error",
				code: "ENVELOPE_INVALID",
				detail: "encrypted v2 segment envelope is malformed or failed integrity validation",
				merkleVerified: false,
			});
		}
	}

	const tombstone = input.keyRing.getErasureTombstone({
		roomId: env.roomId,
		epoch: env.epoch,
		segmentIndex: env.segmentIndex,
	});
	if (tombstone !== undefined) {
		return Object.freeze({
			status: "erased",
			roomId: env.roomId,
			epoch: env.epoch,
			segmentIndex: env.segmentIndex,
			erasedAtMs: tombstone.erasedAtMs,
			merkleVerified,
			message: merkleVerified ? "Historical segment erased (integrity verified)" : "Historical segment erased",
		});
	}

	const dek = input.keyRing.getSegmentKey({
		roomId: env.roomId,
		epoch: env.epoch,
		segmentIndex: env.segmentIndex,
	});
	if (dek === undefined) {
		return Object.freeze({
			status: "error",
			code: "KEY_MISSING",
			detail: `no active DEK available for (${env.roomId}, epoch=${env.epoch}, seg=${env.segmentIndex})`,
			merkleVerified,
		});
	}

	try {
		const subtle = getWebCrypto().subtle;
		const cryptoKey = await subtle.importKey("raw", toArrayBuffer(dek), { name: "AES-GCM" }, false, ["decrypt"]);
		dek.fill(0);

		const decryptRange = async (fromIdx: number, toIdx: number): Promise<Uint8Array> => {
			let totalLen = 0;
			for (let i = fromIdx; i < toIdx; i++) totalLen += env.encryptedChunks[i].plaintextByteLength;
			const assembled = new Uint8Array(totalLen);
			let offset = 0;
			for (let i = fromIdx; i < toIdx; i++) {
				const ch = env.encryptedChunks[i];
				const aad = buildArchiveChunkAad({
					objectId: env.objectId,
					epoch: env.epoch,
					startOrdinal: env.startOrdinal,
					chunkIndex: i,
					schemaVersion: 2,
				});
				const plain = new Uint8Array(
					await subtle.decrypt(
						{ name: "AES-GCM", iv: toArrayBuffer(ch.iv), additionalData: toArrayBuffer(aad) },
						cryptoKey,
						toArrayBuffer(ch.ciphertext)
					)
				);
				if (plain.byteLength !== ch.plaintextByteLength) {
					throw new TypeError("decrypted v2 chunk length mismatch");
				}
				assembled.set(plain, offset);
				offset += plain.byteLength;
			}
			return assembled;
		};

		const contentChunkBytes = await decryptRange(0, env.contentChunkCount);
		const signatureChunkBytes =
			mode === "full" ? await decryptRange(env.contentChunkCount, env.encryptedChunks.length) : null;
		if (signatureChunkBytes !== null && signatureChunkBytes.byteLength !== env.recordCount * 64) {
			return Object.freeze({
				status: "error",
				code: "DECRYPT_AUTH_FAILED",
				detail: "decrypted v2 signature chunk length disagrees with recordCount * 64",
				merkleVerified,
			});
		}

		return Object.freeze({
			status: "ok",
			mode,
			roomId: env.roomId,
			objectId: env.objectId,
			epoch: env.epoch,
			segmentIndex: env.segmentIndex,
			startOrdinal: env.startOrdinal,
			contentChunkBytes,
			signatureChunkBytes,
			merkleVerified,
		});
	} catch {
		dek.fill(0);
		return Object.freeze({
			status: "error",
			code: "DECRYPT_AUTH_FAILED",
			detail: "AES-256-GCM authentication or per-chunk AAD verification failed",
			merkleVerified,
		});
	}
}
