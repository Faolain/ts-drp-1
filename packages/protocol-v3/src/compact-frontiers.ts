import { compareBytes, hashDomain } from "@ts-drp/canonical";
import {
	BINARY_ACL_V4_MAX_MEMBERS,
	type BinaryAclV4,
	lookupBinaryAclV4Index,
} from "./binary-acl-v4.js";
import type {
	CreatorAuthorIssuanceFrontier,
	CreatorAuthorSettlementFrontier,
} from "./creator-author-issuance-frontiers.js";

/** Magic header bytes identifying a Compact ACL-Indexed Frontiers v4 carrier (`'F'`, `0x04`). */
export const COMPACT_FRONTIERS_V4_MAGIC_0 = 0x46 as const;
export const COMPACT_FRONTIERS_V4_MAGIC_1 = 0x04 as const;
export const COMPACT_FRONTIERS_V4_DOMAIN = "ts-drp/compact-frontiers/v4" as const;
export const COMPACT_FRONTIERS_V4_DEFAULT_MAX_BYTES = 65_536 as const;

const FLAG_HAS_HEAD_DIGESTS = 0x01;
const FLAG_DENSE_BITMASK_MODE = 0x02;
const FLAG_HAS_ADMISSION_EPOCHS = 0x04;
const FLAG_RESERVED_MASK = 0xf8;

const HEX64_RE = /^[0-9a-f]{64}$/u;
const HEX_TABLE: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const BI_ZERO = BigInt(0);
const BI_ONE = BigInt(1);
const BI_SEVEN = BigInt(7);
const BI_0X7F = BigInt(0x7f);
const BI_0X80 = BigInt(0x80);
const BI_MAX_SAFE_PLUS_ONE = BigInt(Number.MAX_SAFE_INTEGER) + BI_ONE;

const ArrayBufferPrototype = ArrayBuffer.prototype;
const ArrayBufferByteLengthGetter = Object.getOwnPropertyDescriptor(ArrayBufferPrototype, "byteLength")?.get as
	| ((this: ArrayBuffer) => number)
	| undefined;
const ArrayBufferResizableGetter = Object.getOwnPropertyDescriptor(ArrayBufferPrototype, "resizable")?.get as
	| ((this: ArrayBuffer) => boolean)
	| undefined;
const TypedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const TypedArrayBufferGetter = Object.getOwnPropertyDescriptor(TypedArrayPrototype, "buffer")?.get as (
	this: Uint8Array
) => ArrayBufferLike;
const TypedArrayByteLengthGetter = Object.getOwnPropertyDescriptor(TypedArrayPrototype, "byteLength")?.get as (
	this: Uint8Array
) => number;
const TypedArrayByteOffsetGetter = Object.getOwnPropertyDescriptor(TypedArrayPrototype, "byteOffset")?.get as (
	this: Uint8Array
) => number;

export type CompactFrontiersEncodingMode = "auto" | "sparse" | "dense";

export interface CompactFrontierEntryInput {
	readonly admissionEpoch?: number;
	readonly admittedAuthorSequence: number | null;
	readonly author: string;
	readonly headDigest?: string | null;
}

export interface DecodedCompactFrontierEntry {
	readonly aclIndex: number;
	readonly admissionEpoch: number | null;
	readonly admittedAuthorSequence: number | null;
	readonly author: string;
	readonly headDigest: string | null;
}

export interface DecodedCompactFrontiers {
	readonly aclDigest: string;
	readonly byteLength: number;
	readonly denseBitmaskMode: boolean;
	readonly digest: string;
	readonly entries: readonly DecodedCompactFrontierEntry[];
	readonly epoch: number;
	readonly frontiers: readonly CreatorAuthorIssuanceFrontier[];
	readonly hasAdmissionEpochs: boolean;
	readonly hasHeadDigests: boolean;
	readonly settlementFrontiers: readonly CreatorAuthorSettlementFrontier[] | null;
}

export type DecodeCompactFrontiersFailureReason =
	| "malformed-input"
	| "size-limit-exceeded"
	| "truncated"
	| "invalid-magic"
	| "invalid-flags"
	| "invalid-varint"
	| "acl-digest-mismatch"
	| "epoch-mismatch"
	| "invalid-entry-count"
	| "oob-acl-index"
	| "invalid-head-digest-flag"
	| "trailing-bytes"
	| "digest-mismatch";

export type DecodeCompactFrontiersResult =
	| Readonly<{ readonly ok: false; readonly reason: DecodeCompactFrontiersFailureReason }>
	| Readonly<{ readonly ok: true; readonly decoded: DecodedCompactFrontiers }>;

function bytesToHex(bytes: Uint8Array, offset = 0, length = bytes.byteLength - offset): string {
	let out = "";
	for (let i = 0; i < length; i++) out += HEX_TABLE[bytes[offset + i]!]!;
	return out;
}

function hexToBytes32(value: string): Uint8Array | undefined {
	if (typeof value !== "string" || !HEX64_RE.test(value)) return undefined;
	const out = new Uint8Array(32);
	for (let i = 0; i < 32; i++) out[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
	return out;
}

function copySafeBytes(value: unknown, maxBytes: number): Uint8Array | undefined {
	try {
		if (!(value instanceof Uint8Array) || Object.getPrototypeOf(value) !== Uint8Array.prototype) return undefined;
		const byteLength = Reflect.apply(TypedArrayByteLengthGetter, value, []);
		const byteOffset = Reflect.apply(TypedArrayByteOffsetGetter, value, []);
		const buffer = Reflect.apply(TypedArrayBufferGetter, value, []);
		if (Object.getPrototypeOf(buffer) !== ArrayBufferPrototype) return undefined;
		if (ArrayBufferByteLengthGetter !== undefined) {
			const bufLen = Reflect.apply(ArrayBufferByteLengthGetter, buffer, []);
			if (byteOffset < 0 || byteLength < 0 || byteOffset + byteLength > bufLen) return undefined;
		}
		if (ArrayBufferResizableGetter !== undefined && Reflect.apply(ArrayBufferResizableGetter, buffer, [])) {
			return undefined;
		}
		if (byteLength > maxBytes) return undefined;
		const view = new Uint8Array(buffer, byteOffset, byteLength);
		const copy = new Uint8Array(byteLength);
		copy.set(view);
		return copy;
	} catch {
		return undefined;
	}
}

function writeVarUint(out: number[], value: number): void {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new RangeError("compact-frontiers varUint requires a non-negative safe integer");
	}
	let v = value;
	while (v >= 0x80) {
		out.push((v % 0x80) | 0x80);
		v = Math.floor(v / 0x80);
	}
	out.push(v);
}

function varUintByteLength(value: number): number {
	let len = 1;
	let v = value;
	while (v >= 0x80) {
		len += 1;
		v = Math.floor(v / 0x80);
	}
	return len;
}

function writeBigVarUint(out: number[], value: bigint): void {
	let v = value;
	while (v >= BI_0X80) {
		out.push(Number(v & BI_0X7F) | 0x80);
		v >>= BI_SEVEN;
	}
	out.push(Number(v));
}

function readVarUintStrict(bytes: Uint8Array, offset: number): { value: number; nextOffset: number } | undefined {
	let result = 0;
	let multiplier = 1;
	let pos = offset;
	for (let i = 0; i < 8; i++) {
		if (pos >= bytes.byteLength) return undefined;
		const b = bytes[pos++]!;
		if (i > 0 && b === 0) return undefined;
		const next = result + (b & 0x7f) * multiplier;
		if (!Number.isSafeInteger(next)) return undefined;
		result = next;
		if ((b & 0x80) === 0) return { value: result, nextOffset: pos };
		multiplier *= 128;
	}
	return undefined;
}

function readBigVarUintStrict(bytes: Uint8Array, offset: number): { value: bigint; nextOffset: number } | undefined {
	let result = BI_ZERO;
	let shift = BI_ZERO;
	let pos = offset;
	for (let i = 0; i < 9; i++) {
		if (pos >= bytes.byteLength) return undefined;
		const b = bytes[pos++]!;
		if (i > 0 && b === 0) return undefined;
		result |= BigInt(b & 0x7f) << shift;
		if (result > BI_MAX_SAFE_PLUS_ONE) return undefined;
		if ((b & 0x80) === 0) return { value: result, nextOffset: pos };
		shift += BI_SEVEN;
	}
	return undefined;
}

/**
 * Computes the domain-separated digest of a compact frontiers carrier (`ts-drp/compact-frontiers/v4`).
 */
export function compactFrontiersDigest(bytes: Uint8Array): string {
	const safe = copySafeBytes(bytes, 4 * 1024 * 1024);
	if (safe === undefined || safe.byteLength === 0) {
		throw new TypeError("compactFrontiersDigest requires a non-empty unshared Uint8Array");
	}
	return bytesToHex(hashDomain(COMPACT_FRONTIERS_V4_DOMAIN, safe));
}

/**
 * Encodes `authorIssuanceFrontiers` (with optional per-author 32 B headDigests) into a deterministic
 * ACL-indexed binary carrier cryptographically bound to `acl.aclDigest` and `acl.epoch`.
 *
 * Automatically selects dense presence-bitmap mode vs sparse delta-index mode when `encodingMode` is `"auto"`.
 */
export function encodeCompactFrontiers(
	input: Readonly<{
		readonly acl: BinaryAclV4;
		readonly encodingMode?: CompactFrontiersEncodingMode;
		readonly frontiers: readonly (
			| CreatorAuthorIssuanceFrontier
			| CreatorAuthorSettlementFrontier
			| CompactFrontierEntryInput
		)[];
	}>
): Uint8Array {
	if (input === null || typeof input !== "object") {
		throw new TypeError("encodeCompactFrontiers input must be an object");
	}
	const acl = input.acl;
	if (
		acl === null ||
		typeof acl !== "object" ||
		!Array.isArray(acl.members) ||
		acl.memberCount !== acl.members.length ||
		acl.memberCount < 1 ||
		acl.memberCount > BINARY_ACL_V4_MAX_MEMBERS
	) {
		throw new TypeError("acl must be a valid BinaryAclV4");
	}
	const aclDigestBytes = hexToBytes32(acl.aclDigest);
	if (aclDigestBytes === undefined) {
		throw new TypeError("acl.aclDigest must be a 64-char lowercase hex digest");
	}
	if (!Number.isSafeInteger(acl.epoch) || acl.epoch < 0) {
		throw new RangeError("acl.epoch must be a non-negative safe integer");
	}
	const mode = input.encodingMode ?? "auto";
	if (mode !== "auto" && mode !== "sparse" && mode !== "dense") {
		throw new TypeError("encodingMode must be 'auto', 'sparse', or 'dense'");
	}
	if (!Array.isArray(input.frontiers)) {
		throw new TypeError("frontiers must be an array");
	}

	interface IndexedEntry {
		readonly aclIndex: number;
		readonly admissionEpoch: number | null;
		readonly seq: number | null;
		readonly headDigestBytes: Uint8Array | null;
	}

	const entries: IndexedEntry[] = [];
	let anyHeadDigest = false;
	let anyAdmissionEpoch = false;
	let anyMissingAdmissionEpoch = false;

	for (const raw of input.frontiers) {
		let author: string;
		let admissionEpoch: number | null = null;
		let seq: number | null;
		let headDigest: string | null = null;
		if (Array.isArray(raw)) {
			if (raw.length === 2) {
				author = raw[0] as string;
				seq = raw[1] as number | null;
			} else if (raw.length === 3) {
				author = raw[0] as string;
				admissionEpoch = raw[1] as number;
				seq = raw[2] as number | null;
			} else {
				throw new TypeError("frontier tuple must have length 2 (issuance) or 3 (settlement)");
			}
		} else if (raw !== null && typeof raw === "object") {
			const obj = raw as CompactFrontierEntryInput;
			author = obj.author;
			admissionEpoch = obj.admissionEpoch ?? null;
			seq = obj.admittedAuthorSequence;
			headDigest = obj.headDigest ?? null;
		} else {
			throw new TypeError("frontier entry is malformed");
		}
		if (typeof author !== "string" || !HEX64_RE.test(author)) {
			throw new TypeError("frontier author must be a 64-char lowercase hex pubkey");
		}
		if (admissionEpoch !== null) {
			if (typeof admissionEpoch !== "number" || !Number.isSafeInteger(admissionEpoch) || admissionEpoch < 0) {
				throw new RangeError("frontier admissionEpoch must be a non-negative safe integer");
			}
			anyAdmissionEpoch = true;
		} else {
			anyMissingAdmissionEpoch = true;
		}
		if (seq !== null && (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0)) {
			throw new RangeError("frontier admittedAuthorSequence must be null or a non-negative safe integer");
		}
		let headDigestBytes: Uint8Array | null = null;
		if (headDigest !== null) {
			const parsed = hexToBytes32(headDigest);
			if (parsed === undefined) throw new TypeError("frontier headDigest must be a 64-char lowercase hex digest");
			headDigestBytes = parsed;
			anyHeadDigest = true;
		}
		const aclIndex = lookupBinaryAclV4Index(acl, author);
		if (aclIndex < 0 || aclIndex >= acl.memberCount) {
			throw new RangeError(`frontier author ${author} is not present in the epoch Binary ACL v4`);
		}
		entries.push({ aclIndex, admissionEpoch, seq, headDigestBytes });
	}
	if (anyAdmissionEpoch && anyMissingAdmissionEpoch) {
		throw new TypeError("cannot mix issuance frontiers and settlement frontiers (missing admissionEpoch)");
	}

	// Deterministic ascending order by ACL index (identical to canonical author ascending order).
	entries.sort((a, b) => a.aclIndex - b.aclIndex);
	for (let i = 1; i < entries.length; i++) {
		if (entries[i - 1]!.aclIndex === entries[i]!.aclIndex) {
			throw new TypeError("compact frontiers contain duplicate author entry");
		}
	}

	const bitmapBytes = Math.ceil(acl.memberCount / 8);
	let sparseDeltaBytes = 0;
	for (let i = 0; i < entries.length; i++) {
		const delta = i === 0 ? entries[0]!.aclIndex : entries[i]!.aclIndex - entries[i - 1]!.aclIndex - 1;
		sparseDeltaBytes += varUintByteLength(delta);
	}
	const useDense =
		mode === "dense" || (mode === "auto" && entries.length > 0 && bitmapBytes < sparseDeltaBytes);

	const flags =
		(anyHeadDigest ? FLAG_HAS_HEAD_DIGESTS : 0) |
		(useDense ? FLAG_DENSE_BITMASK_MODE : 0) |
		(anyAdmissionEpoch ? FLAG_HAS_ADMISSION_EPOCHS : 0);
	const out: number[] = [COMPACT_FRONTIERS_V4_MAGIC_0, COMPACT_FRONTIERS_V4_MAGIC_1, flags];
	for (let i = 0; i < 32; i++) out.push(aclDigestBytes[i]!);
	writeVarUint(out, acl.epoch);
	writeVarUint(out, entries.length);

	if (useDense) {
		const bitmap = new Uint8Array(bitmapBytes);
		for (const entry of entries) {
			bitmap[entry.aclIndex >>> 3]! |= 1 << (entry.aclIndex & 7);
		}
		for (let i = 0; i < bitmap.byteLength; i++) out.push(bitmap[i]!);
		for (const entry of entries) {
			if (anyAdmissionEpoch) writeVarUint(out, entry.admissionEpoch!);
			writeBigVarUint(out, entry.seq === null ? BI_ZERO : BigInt(entry.seq) + BI_ONE);
			if (anyHeadDigest) {
				if (entry.headDigestBytes !== null) {
					out.push(0x01);
					for (let k = 0; k < 32; k++) out.push(entry.headDigestBytes[k]!);
				} else {
					out.push(0x00);
				}
			}
		}
	} else {
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i]!;
			const delta = i === 0 ? entry.aclIndex : entry.aclIndex - entries[i - 1]!.aclIndex - 1;
			writeVarUint(out, delta);
			if (anyAdmissionEpoch) writeVarUint(out, entry.admissionEpoch!);
			writeBigVarUint(out, entry.seq === null ? BI_ZERO : BigInt(entry.seq) + BI_ONE);
			if (anyHeadDigest) {
				if (entry.headDigestBytes !== null) {
					out.push(0x01);
					for (let k = 0; k < 32; k++) out.push(entry.headDigestBytes[k]!);
				} else {
					out.push(0x00);
				}
			}
		}
	}

	return Uint8Array.from(out);
}

/**
 * Decodes and strictly validates a Compact ACL-Indexed Frontiers v4 carrier against the
 * authenticated epoch `BinaryAclV4`.
 *
 * Rejects fail-closed on ACL digest mismatch, epoch mismatch, out-of-bounds ACL index,
 * unused set bits in presence bitmaps, non-minimal varints, truncated streams, or trailing bytes.
 */
export function decodeCompactFrontiers(
	input: Readonly<{
		readonly acl: BinaryAclV4;
		readonly bytes: Uint8Array;
		readonly expectedDigest?: string;
		readonly expectedEpoch?: number;
		readonly maxBytes?: number;
	}>
): DecodeCompactFrontiersResult {
	if (input === null || typeof input !== "object") {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	const acl = input.acl;
	if (
		acl === null ||
		typeof acl !== "object" ||
		!Array.isArray(acl.members) ||
		acl.memberCount !== acl.members.length ||
		acl.memberCount < 1 ||
		acl.memberCount > BINARY_ACL_V4_MAX_MEMBERS
	) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	const expectedAclDigestBytes = hexToBytes32(acl.aclDigest);
	if (expectedAclDigestBytes === undefined) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	const maxBytes = input.maxBytes ?? COMPACT_FRONTIERS_V4_DEFAULT_MAX_BYTES;
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	if (input.expectedDigest !== undefined && !HEX64_RE.test(input.expectedDigest)) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	if (
		input.expectedEpoch !== undefined &&
		(typeof input.expectedEpoch !== "number" || !Number.isSafeInteger(input.expectedEpoch) || input.expectedEpoch < 0)
	) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}

	const raw = copySafeBytes(input.bytes, maxBytes + 1);
	if (raw === undefined) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	if (raw.byteLength > maxBytes) {
		return Object.freeze({ ok: false, reason: "size-limit-exceeded" });
	}
	// Minimum header: 2 magic + 1 flags + 32 aclDigest + 1 epoch + 1 count = 37 bytes.
	if (raw.byteLength < 37) {
		return Object.freeze({ ok: false, reason: "truncated" });
	}
	if (raw[0] !== COMPACT_FRONTIERS_V4_MAGIC_0 || raw[1] !== COMPACT_FRONTIERS_V4_MAGIC_1) {
		return Object.freeze({ ok: false, reason: "invalid-magic" });
	}
	const flags = raw[2]!;
	if ((flags & FLAG_RESERVED_MASK) !== 0) {
		return Object.freeze({ ok: false, reason: "invalid-flags" });
	}
	const hasHeadDigests = (flags & FLAG_HAS_HEAD_DIGESTS) !== 0;
	const denseBitmaskMode = (flags & FLAG_DENSE_BITMASK_MODE) !== 0;
	const hasAdmissionEpochs = (flags & FLAG_HAS_ADMISSION_EPOCHS) !== 0;

	const carrierAclDigestBytes = raw.subarray(3, 35);
	if (compareBytes(carrierAclDigestBytes, expectedAclDigestBytes) !== 0) {
		return Object.freeze({ ok: false, reason: "acl-digest-mismatch" });
	}

	let pos = 35;
	const epochRes = readVarUintStrict(raw, pos);
	if (epochRes === undefined) return Object.freeze({ ok: false, reason: "invalid-varint" });
	const epoch = epochRes.value;
	pos = epochRes.nextOffset;

	const expectedEpoch = input.expectedEpoch ?? acl.epoch;
	if (epoch !== acl.epoch || epoch !== expectedEpoch) {
		return Object.freeze({ ok: false, reason: "epoch-mismatch" });
	}

	const countRes = readVarUintStrict(raw, pos);
	if (countRes === undefined) return Object.freeze({ ok: false, reason: "invalid-varint" });
	const entryCount = countRes.value;
	pos = countRes.nextOffset;
	if (entryCount > acl.memberCount) {
		return Object.freeze({ ok: false, reason: "invalid-entry-count" });
	}

	const indices: number[] = [];
	if (denseBitmaskMode) {
		const bitmapBytes = Math.ceil(acl.memberCount / 8);
		if (pos + bitmapBytes > raw.byteLength) {
			return Object.freeze({ ok: false, reason: "truncated" });
		}
		for (let b = 0; b < bitmapBytes; b++) {
			const byteVal = raw[pos + b]!;
			for (let bit = 0; bit < 8; bit++) {
				if ((byteVal & (1 << bit)) !== 0) {
					const idx = b * 8 + bit;
					if (idx >= acl.memberCount) {
						return Object.freeze({ ok: false, reason: "oob-acl-index" });
					}
					indices.push(idx);
				}
			}
		}
		pos += bitmapBytes;
		if (indices.length !== entryCount) {
			return Object.freeze({ ok: false, reason: "invalid-entry-count" });
		}
	}

	const entries: DecodedCompactFrontierEntry[] = [];
	const frontiers: CreatorAuthorIssuanceFrontier[] = [];
	const settlementFrontiers: CreatorAuthorSettlementFrontier[] = [];
	let prevIndex = -1;

	for (let i = 0; i < entryCount; i++) {
		let aclIndex: number;
		if (denseBitmaskMode) {
			aclIndex = indices[i]!;
		} else {
			const deltaRes = readVarUintStrict(raw, pos);
			if (deltaRes === undefined) return Object.freeze({ ok: false, reason: "invalid-varint" });
			pos = deltaRes.nextOffset;
			aclIndex = i === 0 ? deltaRes.value : prevIndex + 1 + deltaRes.value;
			if (!Number.isSafeInteger(aclIndex) || aclIndex < 0 || aclIndex >= acl.memberCount) {
				return Object.freeze({ ok: false, reason: "oob-acl-index" });
			}
			prevIndex = aclIndex;
		}

		let admissionEpoch: number | null = null;
		if (hasAdmissionEpochs) {
			const aeRes = readVarUintStrict(raw, pos);
			if (aeRes === undefined) return Object.freeze({ ok: false, reason: "invalid-varint" });
			admissionEpoch = aeRes.value;
			pos = aeRes.nextOffset;
		}

		const seqRes = readBigVarUintStrict(raw, pos);
		if (seqRes === undefined) return Object.freeze({ ok: false, reason: "invalid-varint" });
		pos = seqRes.nextOffset;
		const admittedAuthorSequence = seqRes.value === BI_ZERO ? null : Number(seqRes.value - BI_ONE);

		let headDigest: string | null = null;
		if (hasHeadDigests) {
			if (pos >= raw.byteLength) return Object.freeze({ ok: false, reason: "truncated" });
			const present = raw[pos++]!;
			if (present === 0x01) {
				if (pos + 32 > raw.byteLength) return Object.freeze({ ok: false, reason: "truncated" });
				headDigest = bytesToHex(raw, pos, 32);
				pos += 32;
			} else if (present !== 0x00) {
				return Object.freeze({ ok: false, reason: "invalid-head-digest-flag" });
			}
		}

		const member = acl.members[aclIndex];
		if (member === undefined) {
			return Object.freeze({ ok: false, reason: "oob-acl-index" });
		}
		entries.push(
			Object.freeze({
				aclIndex,
				admissionEpoch,
				admittedAuthorSequence,
				author: member.author,
				headDigest,
			})
		);
		frontiers.push(Object.freeze([member.author, admittedAuthorSequence] as const));
		if (hasAdmissionEpochs) {
			settlementFrontiers.push(Object.freeze([member.author, admissionEpoch!, admittedAuthorSequence] as const));
		}
	}

	if (pos !== raw.byteLength) {
		return Object.freeze({ ok: false, reason: "trailing-bytes" });
	}

	const digest = bytesToHex(hashDomain(COMPACT_FRONTIERS_V4_DOMAIN, raw));
	if (input.expectedDigest !== undefined && digest !== input.expectedDigest) {
		return Object.freeze({ ok: false, reason: "digest-mismatch" });
	}

	return Object.freeze({
		ok: true,
		decoded: Object.freeze({
			aclDigest: acl.aclDigest,
			byteLength: raw.byteLength,
			denseBitmaskMode,
			digest,
			entries: Object.freeze(entries),
			epoch,
			frontiers: Object.freeze(frontiers),
			hasAdmissionEpochs,
			hasHeadDigests,
			settlementFrontiers: hasAdmissionEpochs ? Object.freeze(settlementFrontiers) : null,
		}),
	});
}
