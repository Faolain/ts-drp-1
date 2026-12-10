import { compareBytes, hashDomain } from "@ts-drp/canonical";
import type {
	DeriveLatchedSignerSetResult,
	LatchedAclGroup,
	LatchedAclMember,
	LatchedAclOperation,
	LatchedAclSnapshot,
} from "./latched-acl.js";

/** Magic header bytes identifying a Binary-Digest ACL v4 carrier (`'A'`, `0x04`). */
export const BINARY_ACL_V4_MAGIC_0 = 0x41 as const;
export const BINARY_ACL_V4_MAGIC_1 = 0x04 as const;
export const BINARY_ACL_V4_DOMAIN = "ts-drp/latched-acl/v4" as const;
export const BINARY_ACL_V4_MAX_MEMBERS = 1024 as const;
/** Covers worst-case 1,024 members × 65 B (distinct explicit finality keys) + 271 B max header = 66,831 B. */
export const BINARY_ACL_V4_DEFAULT_MAX_BYTES = 73_728 as const;

export const BINARY_ACL_V4_ROLE_ADMIN = 0x01 as const;
export const BINARY_ACL_V4_ROLE_FINALITY = 0x02 as const;
export const BINARY_ACL_V4_ROLE_REFEREE = 0x04 as const;
export const BINARY_ACL_V4_ROLE_WRITER = 0x08 as const;
export const BINARY_ACL_V4_FLAG_EXPLICIT_FINALITY_KEY = 0x10 as const;
export const BINARY_ACL_V4_FLAG_FINALITY_KEY_EQUALS_AUTHOR = 0x20 as const;

const VALID_ROLE_BITS =
	BINARY_ACL_V4_ROLE_ADMIN | BINARY_ACL_V4_ROLE_FINALITY | BINARY_ACL_V4_ROLE_REFEREE | BINARY_ACL_V4_ROLE_WRITER;
const VALID_ROLE_MASK_BITS =
	VALID_ROLE_BITS | BINARY_ACL_V4_FLAG_EXPLICIT_FINALITY_KEY | BINARY_ACL_V4_FLAG_FINALITY_KEY_EQUALS_AUTHOR;

const HEADER_FLAG_PERMISSIONLESS = 0x01;
const HEADER_FLAG_COMPAT_VERSION_SHIFT = 1;
const HEADER_FLAG_COMPAT_VERSION_MASK = 0x06; // 2 bits: 0=native v4, 1=v1, 2=v2, 3=v3
const HEADER_FLAG_RESERVED_MASK = 0xf8;

const AUTHOR_HEX_RE = /^[0-9a-f]{64}$/u;
const OBJECT_ID_RE = /^[A-Za-z0-9._:-]{1,256}$/u;
const HEX_TABLE: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });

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

export type BinaryAclV4CompatVersion = 0 | 1 | 2 | 3;

export interface BinaryAclV4MemberInput {
	readonly author: string | Uint8Array;
	readonly finalityKey?: string | Uint8Array | null;
	readonly groups?: readonly LatchedAclGroup[];
	readonly roleMask?: number;
}

export interface BinaryAclV4Input {
	readonly compatVersion?: BinaryAclV4CompatVersion;
	readonly epoch: number;
	readonly members: readonly BinaryAclV4MemberInput[];
	readonly objectId: string;
	readonly permissionless: boolean;
}

export interface BinaryAclV4Member {
	readonly author: string;
	readonly authorBytes: Uint8Array;
	readonly finalityKey: string | null;
	readonly finalityKeyBytes: Uint8Array | null;
	readonly groups: readonly LatchedAclGroup[];
	readonly index: number;
	readonly roleMask: number;
}

export interface BinaryAclV4 {
	readonly aclDigest: string;
	readonly byteLength: number;
	readonly compatVersion: BinaryAclV4CompatVersion;
	readonly epoch: number;
	readonly memberCount: number;
	readonly members: readonly BinaryAclV4Member[];
	readonly objectId: string;
	readonly permissionless: boolean;
}

export type BinaryAclV4DecodeFailureReason =
	| "malformed-input"
	| "invalid-magic"
	| "invalid-flags"
	| "invalid-varint"
	| "truncated"
	| "trailing-bytes"
	| "invalid-object-id"
	| "invalid-member-count"
	| "unsorted-or-duplicate-pubkey"
	| "invalid-role-mask"
	| "missing-admin"
	| "digest-mismatch"
	| "epoch-mismatch"
	| "object-id-mismatch"
	| "size-limit-exceeded";

export type DecodeBinaryAclV4Result =
	| Readonly<{ readonly ok: false; readonly reason: BinaryAclV4DecodeFailureReason }>
	| Readonly<{ readonly ok: true; readonly acl: BinaryAclV4 }>;

export type BinaryAclV4Action = "envelope" | "application-write" | LatchedAclGroup;

export type BinaryAclV4AuthorityResult =
	| Readonly<{ readonly ok: false; readonly reason: "malformed-input" | "untrusted-acl" }>
	| Readonly<{ readonly authorized: boolean; readonly ok: true }>;

export type AclFormatVersion = "v3" | "v4";

export type VerifyAclV4ActivationFailureReason =
	| "malformed-input"
	| "mid-epoch-switch-forbidden"
	| "activation-epoch-not-reached"
	| "acl-format-downgrade-forbidden"
	| "non-adjacent-epoch";

export type VerifyAclV4ActivationResult =
	| Readonly<{ readonly ok: false; readonly reason: VerifyAclV4ActivationFailureReason }>
	| Readonly<{ readonly ok: true; readonly activeFormat: AclFormatVersion; readonly activatedOnBoundary: boolean }>;

interface BinaryAclV4InternalIndex {
	readonly byHex: ReadonlyMap<string, BinaryAclV4Member>;
	readonly rawPubkeySlab: Uint8Array;
}

const verifiedAclIndices = new WeakMap<BinaryAclV4, BinaryAclV4InternalIndex>();

function bytesToHex(bytes: Uint8Array, offset = 0, length = bytes.byteLength - offset): string {
	let out = "";
	for (let i = 0; i < length; i++) {
		out += HEX_TABLE[bytes[offset + i]!]!;
	}
	return out;
}

function hexToBytes32(value: string): Uint8Array | undefined {
	if (typeof value !== "string" || !AUTHOR_HEX_RE.test(value)) return undefined;
	const out = new Uint8Array(32);
	for (let i = 0; i < 32; i++) {
		out[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
	}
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

function normalizePubkey32(value: unknown): Uint8Array | undefined {
	if (typeof value === "string") return hexToBytes32(value);
	const raw = copySafeBytes(value, 32);
	return raw !== undefined && raw.byteLength === 32 ? raw : undefined;
}

function writeVarUint(out: number[], value: number): void {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new RangeError("binary-acl-v4 varUint requires a non-negative safe integer");
	}
	let v = value;
	while (v >= 0x80) {
		out.push(v % 0x80 | 0x80);
		v = Math.floor(v / 0x80);
	}
	out.push(v);
}

function readVarUintStrict(bytes: Uint8Array, offset: number): { value: number; nextOffset: number } | undefined {
	let result = 0;
	let multiplier = 1;
	let pos = offset;
	for (let i = 0; i < 8; i++) {
		if (pos >= bytes.byteLength) return undefined;
		const b = bytes[pos++]!;
		// Reject non-minimal (overlong) varint encodings where the final byte is 0x00 after continuation bytes.
		if (i > 0 && b === 0) return undefined;
		const low = b & 0x7f;
		const next = result + low * multiplier;
		if (!Number.isSafeInteger(next)) return undefined;
		result = next;
		if ((b & 0x80) === 0) {
			return { value: result, nextOffset: pos };
		}
		multiplier *= 128;
	}
	return undefined;
}

function roleMaskToGroups(roleMask: number): readonly LatchedAclGroup[] {
	const groups: LatchedAclGroup[] = [];
	if ((roleMask & BINARY_ACL_V4_ROLE_ADMIN) !== 0) groups.push("admin");
	if ((roleMask & BINARY_ACL_V4_ROLE_FINALITY) !== 0) groups.push("finality");
	if ((roleMask & BINARY_ACL_V4_ROLE_REFEREE) !== 0) groups.push("referee");
	if ((roleMask & BINARY_ACL_V4_ROLE_WRITER) !== 0) groups.push("writer");
	return Object.freeze(groups);
}

function groupsToRoleBits(
	groups: readonly LatchedAclGroup[],
	compatVersion: BinaryAclV4CompatVersion
): number | undefined {
	if (!Array.isArray(groups) || groups.length === 0) return undefined;
	let mask = 0;
	for (const g of groups) {
		let bit = 0;
		if (g === "admin") bit = BINARY_ACL_V4_ROLE_ADMIN;
		else if (g === "finality") bit = BINARY_ACL_V4_ROLE_FINALITY;
		else if (g === "referee") {
			if (compatVersion === 1) return undefined;
			bit = BINARY_ACL_V4_ROLE_REFEREE;
		} else if (g === "writer") bit = BINARY_ACL_V4_ROLE_WRITER;
		else return undefined;
		if ((mask & bit) !== 0) return undefined; // reject duplicate groups
		mask |= bit;
	}
	return mask;
}

/**
 * Computes the domain-separated Binary-Digest ACL v4 digest (`ts-drp/latched-acl/v4`).
 */
export function binaryAclV4Digest(bytes: Uint8Array): string {
	const safe = copySafeBytes(bytes, 4 * 1024 * 1024);
	if (safe === undefined || safe.byteLength === 0) {
		throw new TypeError("binaryAclV4Digest requires a non-empty unshared Uint8Array");
	}
	return bytesToHex(hashDomain(BINARY_ACL_V4_DOMAIN, safe));
}

function isLatchedAclV3Input(input: LatchedAclSnapshot | BinaryAclV4Input): input is LatchedAclSnapshot {
	return "kind" in input && (input as LatchedAclSnapshot).kind === "drp-v3-latched-acl";
}

/**
 * Encodes a `drp-v3-latched-acl` snapshot or native `BinaryAclV4Input` into deterministic
 * Binary-Digest ACL v4 bytes:
 *   - `0x41 0x04` magic/version
 *   - `1 B` header flags (`permissionless` + compat version)
 *   - `varUint(epoch)` + `varUint(objectIdLen)` + UTF-8 `objectId`
 *   - `varUint(memberCount)`
 *   - sorted `[32 B raw Ed25519 pubkey || 1 B roleMask (|| optional 32 B explicit finalityKey)]`
 *
 * Strictly rejects duplicates, malformed keys, unknown role bits, invalid finality keys,
 * and ACLs without at least one admin.
 */
export function encodeBinaryAclV4(input: LatchedAclSnapshot | BinaryAclV4Input): Uint8Array {
	if (input === null || typeof input !== "object") {
		throw new TypeError("encodeBinaryAclV4 input must be an object");
	}
	const compatVersion: BinaryAclV4CompatVersion = isLatchedAclV3Input(input)
		? input.version
		: (input.compatVersion ?? 3);
	if (compatVersion !== 0 && compatVersion !== 1 && compatVersion !== 2 && compatVersion !== 3) {
		throw new RangeError("invalid Binary ACL v4 compatVersion");
	}
	if (typeof input.epoch !== "number" || !Number.isSafeInteger(input.epoch) || input.epoch < 0) {
		throw new RangeError("epoch must be a non-negative safe integer");
	}
	if (typeof input.objectId !== "string" || !OBJECT_ID_RE.test(input.objectId)) {
		throw new TypeError("objectId is invalid");
	}
	if (typeof input.permissionless !== "boolean") {
		throw new TypeError("permissionless must be a boolean");
	}
	if (!Array.isArray(input.members) || input.members.length === 0 || input.members.length > BINARY_ACL_V4_MAX_MEMBERS) {
		throw new RangeError(`members count must be in [1, ${BINARY_ACL_V4_MAX_MEMBERS}]`);
	}

	interface NormalizedEntry {
		readonly pubkey: Uint8Array;
		readonly roleMask: number;
		readonly explicitFinalityKey: Uint8Array | null;
	}

	const entries: NormalizedEntry[] = [];
	let hasAdmin = false;

	for (const rawMember of input.members) {
		if (rawMember === null || typeof rawMember !== "object") {
			throw new TypeError("ACL member must be an object");
		}
		const pubkey = normalizePubkey32(rawMember.author);
		if (pubkey === undefined) {
			throw new TypeError("ACL member author must be a 32-byte raw key or 64-char lowercase hex");
		}
		let roleBits: number;
		const member = rawMember as BinaryAclV4MemberInput;
		if (member.groups !== undefined) {
			const derived = groupsToRoleBits(member.groups, compatVersion);
			if (derived === undefined) throw new TypeError("ACL member groups are invalid");
			if (member.roleMask !== undefined) {
				if (
					typeof member.roleMask !== "number" ||
					!Number.isSafeInteger(member.roleMask) ||
					member.roleMask < 1 ||
					member.roleMask > VALID_ROLE_BITS ||
					member.roleMask !== derived
				) {
					throw new TypeError("ACL member roleMask conflicts with groups or has invalid bits");
				}
			}
			roleBits = derived;
		} else if (typeof member.roleMask === "number") {
			if (
				!Number.isSafeInteger(member.roleMask) ||
				member.roleMask < 1 ||
				member.roleMask > VALID_ROLE_BITS ||
				(member.roleMask & ~VALID_ROLE_BITS) !== 0
			) {
				throw new TypeError("ACL member roleMask has invalid or zero role bits");
			}
			if (compatVersion === 1 && (member.roleMask & BINARY_ACL_V4_ROLE_REFEREE) !== 0) {
				throw new TypeError("referee role is invalid for compatVersion 1");
			}
			roleBits = member.roleMask;
		} else {
			throw new TypeError("ACL member must provide groups or roleMask");
		}

		if ((roleBits & BINARY_ACL_V4_ROLE_ADMIN) !== 0) hasAdmin = true;

		let finalMask = roleBits;
		let explicitFinalityKey: Uint8Array | null = null;
		const rawFinalityKey = member.finalityKey ?? null;
		if (rawFinalityKey !== null) {
			if ((roleBits & BINARY_ACL_V4_ROLE_FINALITY) === 0) {
				throw new TypeError("finalityKey requires the finality role");
			}
			const fkBytes = normalizePubkey32(rawFinalityKey);
			if (fkBytes === undefined) {
				throw new TypeError("finalityKey must be a 32-byte raw key or 64-char lowercase hex");
			}
			if (compareBytes(fkBytes, pubkey) === 0) {
				finalMask |= BINARY_ACL_V4_FLAG_FINALITY_KEY_EQUALS_AUTHOR;
			} else {
				finalMask |= BINARY_ACL_V4_FLAG_EXPLICIT_FINALITY_KEY;
				explicitFinalityKey = fkBytes;
			}
		}

		entries.push({ pubkey, roleMask: finalMask, explicitFinalityKey });
	}

	if (!hasAdmin) {
		throw new TypeError("Binary ACL v4 requires at least one admin member");
	}

	// Deterministic canonical ascending sort on raw 32-byte Ed25519 pubkey (identical to lowercase hex order).
	entries.sort((a, b) => compareBytes(a.pubkey, b.pubkey));

	for (let i = 1; i < entries.length; i++) {
		if (compareBytes(entries[i - 1]!.pubkey, entries[i]!.pubkey) === 0) {
			throw new TypeError("Binary ACL v4 contains duplicate member public keys");
		}
	}

	const objectIdBytes = TEXT_ENCODER.encode(input.objectId);
	const header: number[] = [
		BINARY_ACL_V4_MAGIC_0,
		BINARY_ACL_V4_MAGIC_1,
		(input.permissionless ? HEADER_FLAG_PERMISSIONLESS : 0) | (compatVersion << HEADER_FLAG_COMPAT_VERSION_SHIFT),
	];
	writeVarUint(header, input.epoch);
	writeVarUint(header, objectIdBytes.byteLength);
	for (let i = 0; i < objectIdBytes.byteLength; i++) header.push(objectIdBytes[i]!);
	writeVarUint(header, entries.length);

	let bodyLength = 0;
	for (const entry of entries) {
		bodyLength += 33 + (entry.explicitFinalityKey !== null ? 32 : 0);
	}

	const out = new Uint8Array(header.length + bodyLength);
	out.set(header, 0);
	let pos = header.length;
	for (const entry of entries) {
		out.set(entry.pubkey, pos);
		pos += 32;
		out[pos++] = entry.roleMask;
		if (entry.explicitFinalityKey !== null) {
			out.set(entry.explicitFinalityKey, pos);
			pos += 32;
		}
	}
	return out;
}

/**
 * Decodes and strictly validates a Binary-Digest ACL v4 byte carrier.
 * Rejects duplicates, unsorted pubkeys, unknown flags/role bits, missing admin,
 * non-minimal varints, truncated streams, trailing bytes, or mismatched expectations.
 */
export function decodeBinaryAclV4(
	bytes: Uint8Array,
	options?: Readonly<{
		readonly expectedAclDigest?: string;
		readonly expectedEpoch?: number;
		readonly expectedObjectId?: string;
		readonly maxBytes?: number;
	}>
): DecodeBinaryAclV4Result {
	const maxBytes = options?.maxBytes ?? BINARY_ACL_V4_DEFAULT_MAX_BYTES;
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	if (options?.expectedAclDigest !== undefined && !AUTHOR_HEX_RE.test(options.expectedAclDigest)) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	if (
		options?.expectedEpoch !== undefined &&
		(typeof options.expectedEpoch !== "number" ||
			!Number.isSafeInteger(options.expectedEpoch) ||
			options.expectedEpoch < 0)
	) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	if (options?.expectedObjectId !== undefined && !OBJECT_ID_RE.test(options.expectedObjectId)) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}

	const raw = copySafeBytes(bytes, maxBytes + 1);
	if (raw === undefined) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	if (raw.byteLength > maxBytes) {
		return Object.freeze({ ok: false, reason: "size-limit-exceeded" });
	}
	if (raw.byteLength < 6) {
		return Object.freeze({ ok: false, reason: "truncated" });
	}
	if (raw[0] !== BINARY_ACL_V4_MAGIC_0 || raw[1] !== BINARY_ACL_V4_MAGIC_1) {
		return Object.freeze({ ok: false, reason: "invalid-magic" });
	}
	const flags = raw[2]!;
	if ((flags & HEADER_FLAG_RESERVED_MASK) !== 0) {
		return Object.freeze({ ok: false, reason: "invalid-flags" });
	}
	const permissionless = (flags & HEADER_FLAG_PERMISSIONLESS) !== 0;
	const compatVersion = ((flags & HEADER_FLAG_COMPAT_VERSION_MASK) >>
		HEADER_FLAG_COMPAT_VERSION_SHIFT) as BinaryAclV4CompatVersion;

	let pos = 3;
	const epochRes = readVarUintStrict(raw, pos);
	if (epochRes === undefined) return Object.freeze({ ok: false, reason: "invalid-varint" });
	const epoch = epochRes.value;
	pos = epochRes.nextOffset;

	const objLenRes = readVarUintStrict(raw, pos);
	if (objLenRes === undefined) return Object.freeze({ ok: false, reason: "invalid-varint" });
	const objectIdLen = objLenRes.value;
	pos = objLenRes.nextOffset;
	if (objectIdLen < 1 || objectIdLen > 256) {
		return Object.freeze({ ok: false, reason: "invalid-object-id" });
	}
	if (pos + objectIdLen > raw.byteLength) {
		return Object.freeze({ ok: false, reason: "truncated" });
	}
	let objectId: string;
	try {
		objectId = TEXT_DECODER.decode(raw.subarray(pos, pos + objectIdLen));
	} catch {
		return Object.freeze({ ok: false, reason: "invalid-object-id" });
	}
	if (!OBJECT_ID_RE.test(objectId)) {
		return Object.freeze({ ok: false, reason: "invalid-object-id" });
	}
	pos += objectIdLen;

	const countRes = readVarUintStrict(raw, pos);
	if (countRes === undefined) return Object.freeze({ ok: false, reason: "invalid-varint" });
	const memberCount = countRes.value;
	pos = countRes.nextOffset;
	if (memberCount < 1 || memberCount > BINARY_ACL_V4_MAX_MEMBERS) {
		return Object.freeze({ ok: false, reason: "invalid-member-count" });
	}
	// Minimum remaining bytes: 33 bytes per member.
	if (raw.byteLength - pos < memberCount * 33) {
		return Object.freeze({ ok: false, reason: "truncated" });
	}

	const members: BinaryAclV4Member[] = [];
	const byHex = new Map<string, BinaryAclV4Member>();
	const rawPubkeySlab = new Uint8Array(memberCount * 32);
	let prevPubkey: Uint8Array | null = null;
	let hasAdmin = false;

	for (let index = 0; index < memberCount; index++) {
		if (pos + 33 > raw.byteLength) {
			return Object.freeze({ ok: false, reason: "truncated" });
		}
		const pubkey = raw.slice(pos, pos + 32);
		pos += 32;
		if (prevPubkey !== null && compareBytes(prevPubkey, pubkey) >= 0) {
			return Object.freeze({ ok: false, reason: "unsorted-or-duplicate-pubkey" });
		}
		prevPubkey = pubkey;
		rawPubkeySlab.set(pubkey, index * 32);

		const roleMask = raw[pos++]!;
		if ((roleMask & ~VALID_ROLE_MASK_BITS) !== 0) {
			return Object.freeze({ ok: false, reason: "invalid-role-mask" });
		}
		const roleBits = roleMask & VALID_ROLE_BITS;
		if (roleBits === 0) {
			return Object.freeze({ ok: false, reason: "invalid-role-mask" });
		}
		if (compatVersion === 1 && (roleBits & BINARY_ACL_V4_ROLE_REFEREE) !== 0) {
			return Object.freeze({ ok: false, reason: "invalid-role-mask" });
		}
		const hasExplicitFk = (roleMask & BINARY_ACL_V4_FLAG_EXPLICIT_FINALITY_KEY) !== 0;
		const fkSameAsAuthor = (roleMask & BINARY_ACL_V4_FLAG_FINALITY_KEY_EQUALS_AUTHOR) !== 0;
		if (hasExplicitFk && fkSameAsAuthor) {
			return Object.freeze({ ok: false, reason: "invalid-role-mask" });
		}
		if ((hasExplicitFk || fkSameAsAuthor) && (roleBits & BINARY_ACL_V4_ROLE_FINALITY) === 0) {
			return Object.freeze({ ok: false, reason: "invalid-role-mask" });
		}
		if ((roleBits & BINARY_ACL_V4_ROLE_ADMIN) !== 0) hasAdmin = true;

		let finalityKeyBytes: Uint8Array | null = null;
		let finalityKey: string | null = null;
		const author = bytesToHex(pubkey);
		if (fkSameAsAuthor) {
			finalityKeyBytes = pubkey.slice();
			finalityKey = author;
		} else if (hasExplicitFk) {
			if (pos + 32 > raw.byteLength) {
				return Object.freeze({ ok: false, reason: "truncated" });
			}
			finalityKeyBytes = raw.slice(pos, pos + 32);
			pos += 32;
			// Non-canonical explicit finality key equal to author must use FLAG_FINALITY_KEY_EQUALS_AUTHOR.
			if (compareBytes(finalityKeyBytes, pubkey) === 0) {
				return Object.freeze({ ok: false, reason: "invalid-role-mask" });
			}
			finalityKey = bytesToHex(finalityKeyBytes);
		}

		const member: BinaryAclV4Member = Object.freeze({
			author,
			authorBytes: pubkey,
			finalityKey,
			finalityKeyBytes,
			groups: roleMaskToGroups(roleBits),
			index,
			roleMask: roleBits,
		});
		members.push(member);
		byHex.set(author, member);
	}

	if (pos !== raw.byteLength) {
		return Object.freeze({ ok: false, reason: "trailing-bytes" });
	}
	if (!hasAdmin) {
		return Object.freeze({ ok: false, reason: "missing-admin" });
	}

	const aclDigest = bytesToHex(hashDomain(BINARY_ACL_V4_DOMAIN, raw));
	if (options?.expectedAclDigest !== undefined && aclDigest !== options.expectedAclDigest) {
		return Object.freeze({ ok: false, reason: "digest-mismatch" });
	}
	if (options?.expectedEpoch !== undefined && epoch !== options.expectedEpoch) {
		return Object.freeze({ ok: false, reason: "epoch-mismatch" });
	}
	if (options?.expectedObjectId !== undefined && objectId !== options.expectedObjectId) {
		return Object.freeze({ ok: false, reason: "object-id-mismatch" });
	}

	const acl: BinaryAclV4 = Object.freeze({
		aclDigest,
		byteLength: raw.byteLength,
		compatVersion,
		epoch,
		memberCount,
		members: Object.freeze(members),
		objectId,
		permissionless,
	});
	verifiedAclIndices.set(acl, Object.freeze({ byHex, rawPubkeySlab }));
	return Object.freeze({ ok: true, acl });
}

/**
 * Looks up a member's deterministic ACL index `[0, memberCount - 1]` using either a 64-char hex author
 * or a 32-byte raw Ed25519 pubkey (O(1) map lookup for hex, O(log N) binary search over flat slab for raw bytes).
 */
export function lookupBinaryAclV4Index(acl: BinaryAclV4, author: string | Uint8Array): number {
	const idx = verifiedAclIndices.get(acl);
	if (idx === undefined) return -1;
	if (typeof author === "string") {
		if (!AUTHOR_HEX_RE.test(author)) return -1;
		return idx.byHex.get(author)?.index ?? -1;
	}
	const raw = copySafeBytes(author, 32);
	if (raw === undefined || raw.byteLength !== 32) return -1;
	// Binary search over flat 32-byte sorted slab.
	let lo = 0;
	let hi = acl.memberCount - 1;
	const slab = idx.rawPubkeySlab;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		const base = mid * 32;
		let cmp = 0;
		for (let i = 0; i < 32; i++) {
			const diff = slab[base + i]! - raw[i]!;
			if (diff !== 0) {
				cmp = diff;
				break;
			}
		}
		if (cmp === 0) return mid;
		if (cmp < 0) lo = mid + 1;
		else hi = mid - 1;
	}
	return -1;
}

/**
 * Authorizes an author against a decoded Binary-Digest ACL v4 with exact bijection to `drp-v3-latched-acl`.
 */
export function authorizeBinaryAclV4(
	input: Readonly<{
		readonly acl: BinaryAclV4;
		readonly action: BinaryAclV4Action;
		readonly author: string | Uint8Array;
	}>
): BinaryAclV4AuthorityResult {
	if (input === null || typeof input !== "object") {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	const idx = verifiedAclIndices.get(input.acl);
	if (idx === undefined) {
		return Object.freeze({ ok: false, reason: "untrusted-acl" });
	}
	let authorHex: string;
	if (typeof input.author === "string") {
		if (!AUTHOR_HEX_RE.test(input.author)) return Object.freeze({ ok: false, reason: "malformed-input" });
		authorHex = input.author;
	} else {
		const raw = copySafeBytes(input.author, 32);
		if (raw === undefined || raw.byteLength !== 32) return Object.freeze({ ok: false, reason: "malformed-input" });
		authorHex = bytesToHex(raw);
	}

	const member = idx.byHex.get(authorHex);
	switch (input.action) {
		case "envelope":
			return Object.freeze({ ok: true, authorized: member !== undefined });
		case "application-write":
			return Object.freeze({
				ok: true,
				authorized:
					member !== undefined && (input.acl.permissionless || (member.roleMask & BINARY_ACL_V4_ROLE_WRITER) !== 0),
			});
		case "admin":
			return Object.freeze({
				ok: true,
				authorized: member !== undefined && (member.roleMask & BINARY_ACL_V4_ROLE_ADMIN) !== 0,
			});
		case "finality":
			return Object.freeze({
				ok: true,
				authorized: member !== undefined && (member.roleMask & BINARY_ACL_V4_ROLE_FINALITY) !== 0,
			});
		case "referee":
			return Object.freeze({
				ok: true,
				authorized: member !== undefined && (member.roleMask & BINARY_ACL_V4_ROLE_REFEREE) !== 0,
			});
		case "writer":
			return Object.freeze({
				ok: true,
				authorized: member !== undefined && (member.roleMask & BINARY_ACL_V4_ROLE_WRITER) !== 0,
			});
		default:
			return Object.freeze({ ok: false, reason: "malformed-input" });
	}
}

/**
 * Checks an ACL operation's actor authority against a decoded Binary-Digest ACL v4,
 * matching `authorizeLatchedAclOperation` semantics identically.
 */
export function authorizeBinaryAclV4Operation(
	input: Readonly<{
		readonly acl: BinaryAclV4;
		readonly operation: LatchedAclOperation;
	}>
): BinaryAclV4AuthorityResult {
	if (input === null || typeof input !== "object" || input.operation === null || typeof input.operation !== "object") {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	const idx = verifiedAclIndices.get(input.acl);
	if (idx === undefined) {
		return Object.freeze({ ok: false, reason: "untrusted-acl" });
	}
	const op = input.operation;
	if (typeof op.actor !== "string" || !AUTHOR_HEX_RE.test(op.actor)) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	const actor = idx.byHex.get(op.actor);
	if (op.kind === "set-finality-key") {
		if (typeof op.finalityKey !== "string" || !AUTHOR_HEX_RE.test(op.finalityKey)) {
			return Object.freeze({ ok: false, reason: "malformed-input" });
		}
		return Object.freeze({
			ok: true,
			authorized: actor !== undefined && (actor.roleMask & BINARY_ACL_V4_ROLE_FINALITY) !== 0,
		});
	}
	if (op.kind !== "grant" && op.kind !== "revoke") {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	if (typeof op.target !== "string" || !AUTHOR_HEX_RE.test(op.target)) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	if (
		op.group !== "admin" &&
		op.group !== "finality" &&
		op.group !== "writer" &&
		!(op.group === "referee" && input.acl.compatVersion !== 1)
	) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	if (actor === undefined || (actor.roleMask & BINARY_ACL_V4_ROLE_ADMIN) === 0) {
		return Object.freeze({ ok: true, authorized: false });
	}
	if (input.acl.permissionless && op.group === "writer") {
		return Object.freeze({ ok: true, authorized: false });
	}
	return Object.freeze({ ok: true, authorized: true });
}

/**
 * Derives the ordered next-epoch seal signer set from a decoded Binary-Digest ACL v4,
 * matching `deriveNextLatchedSignerSet` identically.
 */
export function deriveBinaryAclV4SignerSet(acl: BinaryAclV4): DeriveLatchedSignerSetResult {
	if (!verifiedAclIndices.has(acl)) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	const signers: Readonly<{ publicKey: string; signerId: string }>[] = [];
	for (const member of acl.members) {
		if ((member.roleMask & BINARY_ACL_V4_ROLE_FINALITY) !== 0 && member.finalityKey !== null) {
			signers.push(Object.freeze({ publicKey: member.finalityKey, signerId: member.author }));
		}
	}
	return Object.freeze({ ok: true, signers: Object.freeze(signers) });
}

/**
 * Converts a decoded Binary-Digest ACL v4 back to an exact canonical `drp-v3-latched-acl` snapshot
 * (returns `undefined` if `acl` is untrusted or exceeds the v3 member cap of 256 / v1-v2 cap of 64).
 */
export function binaryAclV4ToLatchedAclV3(acl: BinaryAclV4): LatchedAclSnapshot | undefined {
	if (!verifiedAclIndices.has(acl)) return undefined;
	const version: 1 | 2 | 3 = acl.compatVersion === 0 ? 3 : acl.compatVersion;
	const maxMembers = version === 3 ? 256 : 64;
	if (acl.memberCount > maxMembers) return undefined;
	const members: LatchedAclMember[] = acl.members.map((m) =>
		Object.freeze({
			author: m.author,
			finalityKey: m.finalityKey,
			groups: m.groups,
		})
	);
	return Object.freeze({
		epoch: acl.epoch,
		kind: "drp-v3-latched-acl",
		members: Object.freeze(members),
		objectId: acl.objectId,
		permissionless: acl.permissionless,
		version,
	});
}

/**
 * SB9-style epoch-boundary activation gate for Binary-Digest ACL v4:
 *   - Forbids mid-epoch format switches (`v3 <-> v4`).
 *   - Forbids activating `v4` prior to `activationEpoch`.
 *   - Enforces monotonic latching (once `v4` is active, never downgrades back to `v3`).
 *   - Enforces exact adjacent epoch transition (`nextEpoch === currentEpoch + 1`) on boundary switches.
 */
export function verifyAclV4EpochActivation(
	input: Readonly<{
		readonly activationEpoch: number;
		readonly currentEpoch: number;
		readonly currentFormat: AclFormatVersion;
		readonly isMidEpoch: boolean;
		readonly nextEpoch: number;
		readonly nextFormat: AclFormatVersion;
	}>
): VerifyAclV4ActivationResult {
	if (
		input === null ||
		typeof input !== "object" ||
		typeof input.currentEpoch !== "number" ||
		!Number.isSafeInteger(input.currentEpoch) ||
		input.currentEpoch < 0 ||
		typeof input.nextEpoch !== "number" ||
		!Number.isSafeInteger(input.nextEpoch) ||
		input.nextEpoch < 0 ||
		typeof input.activationEpoch !== "number" ||
		!Number.isSafeInteger(input.activationEpoch) ||
		input.activationEpoch < 0 ||
		(input.currentFormat !== "v3" && input.currentFormat !== "v4") ||
		(input.nextFormat !== "v3" && input.nextFormat !== "v4") ||
		typeof input.isMidEpoch !== "boolean"
	) {
		return Object.freeze({ ok: false, reason: "malformed-input" });
	}
	if (input.isMidEpoch) {
		if (input.nextFormat !== input.currentFormat || input.nextEpoch !== input.currentEpoch) {
			return Object.freeze({ ok: false, reason: "mid-epoch-switch-forbidden" });
		}
		if (input.currentFormat === "v4" && input.currentEpoch < input.activationEpoch) {
			return Object.freeze({ ok: false, reason: "activation-epoch-not-reached" });
		}
		return Object.freeze({ ok: true, activeFormat: input.currentFormat, activatedOnBoundary: false });
	}
	if (input.nextEpoch !== input.currentEpoch + 1) {
		return Object.freeze({ ok: false, reason: "non-adjacent-epoch" });
	}
	if (input.currentFormat === "v4" && input.nextFormat === "v3") {
		return Object.freeze({ ok: false, reason: "acl-format-downgrade-forbidden" });
	}
	if (input.nextFormat === "v4" && input.nextEpoch < input.activationEpoch) {
		return Object.freeze({ ok: false, reason: "activation-epoch-not-reached" });
	}
	return Object.freeze({
		ok: true,
		activeFormat: input.nextFormat,
		activatedOnBoundary: input.currentFormat === "v3" && input.nextFormat === "v4",
	});
}
