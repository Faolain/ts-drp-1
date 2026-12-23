import type { TrustedBlueprintCatalog } from "@ts-drp/blueprint-catalog/bytes";
import { compareBytes, decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { canonicalValuesEqual, canonicalWidth } from "@ts-drp/canonical/exact";
import type { V3OperationAdmissionPolicy, V3OperationAdmissionReservation } from "@ts-drp/node/v3-live";
import type { V3RoomApplication } from "@ts-drp/node/v3-room";
import { prepareBlueprintAdmission, prepareBlueprintRuntime } from "@ts-drp/protocol-v3";

import type { ShippingChatApplication, ShippingChatProjection } from "./v3-chat-application.js";
import { SHIPPING_CHAT_CAPACITY_STATE_LIMITS, shippingChatWriters } from "./v3-chat-capacity.js";
import { captureShippingChatOperation, type ShippingChatMessage } from "./v3-chat-message.js";
import { shippingChatProjector } from "./v3-chat-projection-fold.js";
import { shippingChatCeilingResourceBound } from "./v3-chat-resource-bound.js";
import type { ShippingChatResourceBoundBases } from "./v3-chat-window.js";

// Track W2: the shipped Chat's membership-aware format (state version 5, artifact
// `v3-shipping-chat.v5`, examples/chat/shares-blueprint), the owner's "guarantee and borrow"
// rule. The replicated state is a rolling window within one budget (`windowBytes`):
// - allowance: v5/v6 use the fixed room allowance. In v7 it is a floor, and holders may
//   add up to their checkpoint-base guarantee capped at the v6 allowance;
// - guarantee: an equal split of the budget among current holders (never below the allowance);
// - borrowing: the window keeps any messages up to the budget; when one does not fit, departed
//   members' messages leave first, oldest first, then the oldest message of an author above
//   their guarantee (the compiled reducer owns this rule);
// - membership: an admin's share update (`capacityAllocation`), a pure idempotent function of
//   the checkpoint's latched ACL and the current rows, keeps rows of ACL members, adds rows for
//   new Writers from the next checkpoint (while shares remain) and drops the rest. It
//   expires when it misses its checkpoint (it has an identity), and the admin's page issues it
//   again in the next one.
// This module owns the state's validation, the genesis, the share formula, the native admission
// policy and the application wiring. Rooms whose genesis signed version 3 or 4 keep
// v3-chat-capacity.ts and v3-chat-window.ts unchanged; nothing migrates between formats.

export const SHIPPING_CHAT_SHARES_ARTIFACT_ID = "v3-shipping-chat.v5" as const;
/**
 * Row 183 / Vertical Slice H (rows 321-324): `v3-shipping-chat.v6` (examples/chat/shares-v6-blueprint) keeps v5's
 * exact product semantics under the shared-state runtime profile using per-author chunked lanes (`lanes`, `seq`,
 * `charges: { total }`) so per-move fold, adoption, continuation, and admission stay O(1) in the window size.
 * Locked owner byte-budget condition: every row continues to be charged its exact flat canonical record bytes
 * (including the hoisted 64-byte author field and key), and its share record is version 3.
 */
export const SHIPPING_CHAT_SHARED_ARTIFACT_ID = "v3-shipping-chat.v6" as const;
/** The most share holders a v5 or v6 room has at once (the owner's N_max); the allowance is sized for it. */
export const SHIPPING_CHAT_SHARE_HOLDERS = 16;
export const SHIPPING_CHAT_V7_ARTIFACT_ID = "v3-shipping-chat.v7" as const;
export const SHIPPING_CHAT_SHARE_HOLDERS_V7 = 64;
// Four full 64-writer epochs must fit the native creator issuance proof.
// At 128 KiB the second epoch required 1,346,333 of 1,310,720 bytes.
// At 64 KiB the third epoch required 1,311,245 bytes before all writers had contributed.
// At 40 KiB the fourth epoch exhausted the closed rollback proof.
export const SHIPPING_CHAT_RETAINED_BYTES_V7 = 32_768;
// Bound departed lanes too. At most floor(32768/124) = 264 messages.
// Adjacent chunks have at least nine rows together, so C <= 72 + 2*264/9.
// Items <= 64 header + 8*64 allocations + 26*72 lanes + 2*C + 12*264 < 16384.
const MAX_LANES_V7 = 72;

/** The shares state versions: 5 (flat), 6 and 7 (per-author chunked lanes). */
export type ShippingChatSharesStateVersion = 5 | 6 | 7;
/**
 * The share record version of each state version: 2 for state 5, 3 for state 6, 4 for state 7.
 * @param version - The shares state version.
 * @returns The share record version.
 */
const capacityVersionOf = (version: ShippingChatSharesStateVersion): 2 | 3 | 4 =>
	version === 7 ? 4 : version === 6 ? 3 : 2;
const stateVersionOf = (recordVersion: ShippingChatShares["version"]): ShippingChatSharesStateVersion =>
	recordVersion === 4 ? 7 : recordVersion === 3 ? 6 : 5;
const holderLimit = (version: ShippingChatSharesStateVersion): number =>
	version === 7 ? SHIPPING_CHAT_SHARE_HOLDERS_V7 : SHIPPING_CHAT_SHARE_HOLDERS;

/** One share row: the holder, its guarantee, and the first checkpoint whose base holds the row. */
export type ShippingChatShareRow = readonly [author: string, guaranteeBytes: number, sinceEpoch: number];
export interface ShippingChatShares {
	/** 2 in a version-5 state, 3 in v6, 4 in v7. */
	readonly version: 2 | 3 | 4;
	readonly basisObjectId: string;
	/** Fixed per-checkpoint allowance in v5/v6, minimum holder allowance in v7. */
	readonly allowanceBytes: number;
	/** The window budget for this many rows: canonical message records never exceed it. */
	readonly windowBytes: number;
	/** Bounded by the signed format, sorted by author; the guarantees are the equal split of `windowBytes`. */
	readonly allocations: readonly ShippingChatShareRow[];
}
/** Version 6: exact sum of flat per-row canonical message record bytes across all lanes. */
export interface ShippingChatSharesCharges {
	readonly total: number;
	/** Present only on legacy flat v6 records. */
	readonly byHolder?: readonly number[];
}
/** Version 6 row tuple inside a chunk: `[clientOperationId, displayTimeMs, text, seq]`. */
export type ShippingChatLaneRow = readonly [
	clientOperationId: string,
	displayTimeMs: number,
	text: string,
	seq: number,
];
/** Version 6 chunk: 1..16 rows in ascending `seq` order. */
export type ShippingChatLaneChunk = readonly ShippingChatLaneRow[];
/** Version 6 per-author lane: `[author, charge, rows, index]`. */
export type ShippingChatLane = readonly [
	author: string,
	charge: number,
	rows: readonly ShippingChatLaneChunk[],
	index: readonly (readonly number[])[],
];
/** Pure canonical wire shape of a v6/v7 lanes state (no extra properties). */
export interface ShippingChatSharesV6Wire {
	readonly version: 6 | 7;
	readonly capacity: ShippingChatShares;
	readonly charges: Readonly<{ total: number }>;
	readonly lanes: readonly ShippingChatLane[];
	readonly seq: number;
}
export interface ShippingChatSharesState {
	readonly version: ShippingChatSharesStateVersion;
	/** The window, in application order (oldest first); identities are unique (lazily materialized for v6 lanes). */
	readonly messages: readonly ShippingChatMessage[];
	readonly capacity: ShippingChatShares;
	/** Versions 6 and 7 only. */
	readonly charges?: ShippingChatSharesCharges;
	/** Versions 6 and 7 only: per-author chunked lanes sorted by author. */
	readonly lanes?: readonly ShippingChatLane[];
	/** Versions 6 and 7 only: next sequence number to assign. */
	readonly seq?: number;
}
// A type alias (not an interface), so an update passes as a room operation record as it is.
export type ShippingChatShareUpdate = Readonly<{
	action: "capacityAllocation";
	capacity: ShippingChatShares;
	epoch: number;
	aclDigest: string;
}>;

// The same state limits as the v3 and v4 formats (32,768 bytes, 16,384 items, depth 16): Track
// Q's approved ordinary resource bound rests on every Chat state passing a capture under them.
const LIMITS = SHIPPING_CHAT_CAPACITY_STATE_LIMITS;
const V7_LIMITS = Object.freeze({ ...LIMITS, maxBytes: SHIPPING_CHAT_RETAINED_BYTES_V7 });
const limitsFor = (version: ShippingChatSharesStateVersion): typeof LIMITS | typeof V7_LIMITS =>
	version === 7 ? V7_LIMITS : LIMITS;
type ResourceBoundReader = NonNullable<V3RoomApplication["readOrdinaryApplicationResourceBound"]>;
type ResourceCatalog = Parameters<ResourceBoundReader>[0]["catalog"];
const OPERATION_LIMITS = Object.freeze({ maxBytes: 65_536, maxDepth: 16, maxItems: 16_384 });
const AUTHOR = /^[0-9a-f]{64}$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const CLIENT_OPERATION_ID = /^[A-Za-z0-9._:-]{1,128}$/u;

const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const rejected = (reason?: "capacity"): V3OperationAdmissionReservation =>
	Object.freeze(reason === undefined ? { kind: "rejected" as const } : { kind: "rejected" as const, reason });

function record(value: unknown, keys: readonly string[]): Readonly<Record<string, unknown>> {
	if (
		value === null ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(value) as object | null)
	)
		throw new TypeError("Chat shares record is invalid");
	const own = Reflect.ownKeys(value);
	if (
		own.length !== keys.length ||
		own.some((key) => typeof key !== "string" || !keys.includes(key)) ||
		keys.some((key) => {
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			return descriptor?.enumerable !== true || !("value" in descriptor);
		})
	)
		throw new TypeError("Chat shares fields are invalid");
	return value as Readonly<Record<string, unknown>>;
}
function integer(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
		throw new TypeError("Chat shares integer is invalid");
	return value === 0 ? 0 : value;
}
function dense(value: unknown): readonly unknown[] {
	if (
		!Array.isArray(value) ||
		Object.getPrototypeOf(value) !== Array.prototype ||
		Reflect.ownKeys(value).length !== value.length + 1
	)
		throw new TypeError("Chat shares array is invalid");
	return value;
}
function objectId(value: unknown): string {
	if (typeof value !== "string" || value.length === 0 || value.length > 1024)
		throw new TypeError("Chat shares basis object is invalid");
	return value;
}
const identityOf = (message: Readonly<{ author: string; clientOperationId: string }>): string =>
	`${message.author}\u0000${message.clientOperationId}`;
const recordBytes = (message: ShippingChatMessage): number => canonicalWidth(message);
const sameValue = (left: unknown, right: unknown): boolean => canonicalValuesEqual(left, right);

// The window budget depends only on the basis and the row count; cached per (count, basis).
const budgets = new Map<string, number>();
/**
 * Subtract the widest empty state and two bytes from the signed format's ceiling.
 * Legacy formats retain their exact framing reserves. In v7 the two spare bytes
 * ensure a strict bound, since the lanes array count always fits one byte.
 * @param basisObjectId - The room's object id (the capacity basis).
 * @param holders - The number of share rows.
 * @param version - The state version (5 unless given).
 * @returns The budget in canonical message-record bytes.
 */
export function shippingChatSharesWindowBytes(
	basisObjectId: string,
	holders: number,
	version: ShippingChatSharesStateVersion = 5
): number {
	const key = `${version}\u0000${holders}\u0000${basisObjectId}`;
	const cached = budgets.get(key);
	if (cached !== undefined) return cached;
	// V7 uses the actual lane header at maximum widths. The lanes count stays
	// below 128. For n >= 1 rows a lane costs <= 93 fixed bytes (array 2,
	// author 66, charge 4, chunks 3, index 2 and eight bucket headers 16)
	// plus <= 23 per row (chunk 2, tuple and tags 6, seq 8, hash 6, one
	// bucket count extension), plus the same variable bytes charged flat.
	// 93 + 23n <= 119n, so flat charges dominate even singleton lanes.
	const widest = limitsFor(version).maxBytes;
	const empty = canonicalWidth(
		{
			version,
			...(version === 7 ? { lanes: [], seq: Number.MAX_SAFE_INTEGER, charges: { total: widest } } : { messages: [] }),
			capacity: {
				version: capacityVersionOf(version),
				basisObjectId: objectId(basisObjectId),
				allowanceBytes: widest,
				windowBytes: widest,
				allocations: Array.from({ length: holders }, () => ["0".repeat(64), widest, Number.MAX_SAFE_INTEGER]),
			},
			...(version === 6 ? { charges: { total: widest, byHolder: Array.from({ length: holders }, () => widest) } } : {}),
		},
		limitsFor(version)
	);
	const budget = widest - 2 - empty;
	if (budgets.size > 256) budgets.clear();
	budgets.set(key, budget);
	return budget;
}
/**
 * The room's fixed allowance: the guarantee at the holder limit, so every
 * guarantee (at most that many holders) is at least the allowance.
 * @param basisObjectId - The room's object id.
 * @param version - The state version (5 unless given).
 * @returns The fixed allowance for v5/v6, or the minimum holder allowance for v7.
 */
export function shippingChatSharesAllowanceBytes(
	basisObjectId: string,
	version: ShippingChatSharesStateVersion = 5
): number {
	return Math.floor(shippingChatSharesWindowBytes(basisObjectId, holderLimit(version), version) / holderLimit(version));
}
/**
 * The equal split of the budget for these rows, already sorted by author.
 * @param basisObjectId - The room's object id.
 * @param rows - The rows' authors and first checkpoints.
 * @param version - The state version the record belongs to.
 * @returns The share record.
 */
function split(
	basisObjectId: string,
	rows: readonly (readonly [author: string, sinceEpoch: number])[],
	version: ShippingChatSharesStateVersion
): ShippingChatShares {
	const budget = shippingChatSharesWindowBytes(basisObjectId, rows.length, version);
	const share = rows.length === 0 ? 0 : Math.floor(budget / rows.length);
	const remainder = rows.length === 0 ? 0 : budget % rows.length;
	return Object.freeze({
		version: capacityVersionOf(version),
		basisObjectId,
		allowanceBytes: shippingChatSharesAllowanceBytes(basisObjectId, version),
		windowBytes: budget,
		allocations: Object.freeze(
			rows.map(([author, since], index) => Object.freeze([author, share + (index < remainder ? 1 : 0), since] as const))
		),
	});
}

/**
 * Validates a share record: bounded rows sorted by author, the allowance and budget of the
 * formula, and the exact equal split.
 * @param value - Untrusted capacity record.
 * @returns The captured, frozen record.
 */
function captureShares(value: unknown): ShippingChatShares {
	const capacity = record(value, ["version", "basisObjectId", "allowanceBytes", "windowBytes", "allocations"]);
	if (capacity.version !== 2 && capacity.version !== 3 && capacity.version !== 4)
		throw new TypeError("Chat shares version is invalid");
	const version = stateVersionOf(capacity.version);
	const basisObjectId = objectId(capacity.basisObjectId);
	const rows: (readonly [string, number, number])[] = [];
	let previous = "";
	for (const value of dense(capacity.allocations)) {
		const row = dense(value);
		if (row.length !== 3 || typeof row[0] !== "string" || !AUTHOR.test(row[0]) || row[0] <= previous)
			throw new TypeError("Chat share row is invalid");
		previous = row[0];
		rows.push([row[0], integer(row[1]), integer(row[2])]);
	}
	if (rows.length > holderLimit(version)) throw new TypeError("Chat shares have too many holders");
	const expected = split(
		basisObjectId,
		rows.map(([author, , since]) => [author, since] as const),
		version
	);
	if (
		integer(capacity.allowanceBytes) !== expected.allowanceBytes ||
		integer(capacity.windowBytes) !== expected.windowBytes ||
		rows.some((row, index) => row[1] !== expected.allocations[index]?.[1])
	)
		throw new TypeError("Chat shares differ from the equal split");
	return expected;
}

function captureSharesMessage(value: unknown): ShippingChatMessage {
	const row = record(value, ["author", "clientOperationId", "displayTimeMs", "text"]);
	if (
		typeof row.author !== "string" ||
		!AUTHOR.test(row.author) ||
		typeof row.clientOperationId !== "string" ||
		!CLIENT_OPERATION_ID.test(row.clientOperationId) ||
		typeof row.text !== "string" ||
		row.text.length === 0
	)
		throw new TypeError("Chat shares message is invalid");
	return Object.freeze({
		author: row.author,
		clientOperationId: row.clientOperationId,
		displayTimeMs: integer(row.displayTimeMs),
		text: row.text,
	});
}

const STATE_KEYS = Object.freeze({
	5: Object.freeze(["version", "messages", "capacity"]),
	6: Object.freeze(["version", "capacity", "charges", "lanes", "seq"]),
});
const CHUNK_MAX = 16;
const CHUNK_MIN = 8;
const BUCKET_COUNT = 8;
const MAX_SAFE = 9_007_199_254_740_991;

/**
 * Deterministic 32-bit FNV-1a hash of a `clientOperationId` (matches `shares-v6-blueprint/blueprint.ts`).
 * @param id - Client operation id.
 * @returns Unsigned 32-bit hash.
 */
function hashId(id: string): number {
	let hash = 2166136261;
	for (let index = 0; index < id.length; index += 1) {
		hash ^= id.charCodeAt(index);
		hash = Math.imul(hash, 16777619) >>> 0;
	}
	return hash;
}
function varintBytes(value: number): number {
	let bytes = 1;
	let rest = value;
	while (rest >= 128) {
		rest = Math.floor(rest / 128);
		bytes += 1;
	}
	return bytes;
}
function utf8Bytes(text: string): number {
	let bytes = 0;
	for (let index = 0; index < text.length; index += 1) {
		const unit = text.charCodeAt(index);
		if (unit < 0x80) bytes += 1;
		else if (unit < 0x800) bytes += 2;
		else if (unit >= 0xd800 && unit <= 0xdbff) {
			const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
			if (next < 0xdc00 || next > 0xdfff) throw new TypeError("Chat shares text has an unpaired surrogate");
			bytes += 4;
			index += 1;
		} else if (unit >= 0xdc00 && unit <= 0xdfff) throw new TypeError("Chat shares text has an unpaired surrogate");
		else bytes += 3;
	}
	return bytes;
}
/**
 * Locked owner byte-budget condition: exact canonical byte length of one flat message record
 * (`{ author, clientOperationId, displayTimeMs, text }`), including the hoisted 64-byte author field and key.
 * @param clientOperationId - Client operation id.
 * @param displayTimeMs - Display timestamp.
 * @param text - Message text.
 * @returns Exact flat canonical record bytes.
 */
function flatRecordBytes(clientOperationId: string, displayTimeMs: number, text: string): number {
	const id = utf8Bytes(clientOperationId);
	const body = utf8Bytes(text);
	return 119 + varintBytes(id) + id + varintBytes(displayTimeMs * 2) + varintBytes(body) + body;
}
function intWireBytes(value: number): number {
	return 1 + varintBytes(value * 2);
}
function findLane(lanes: readonly ShippingChatLane[], author: string): number {
	let lo = 0;
	let hi = lanes.length - 1;
	while (lo <= hi) {
		const mid = Math.floor((lo + hi) / 2);
		const candidate = (lanes[mid] as ShippingChatLane)[0];
		if (candidate === author) return mid;
		if (candidate < author) lo = mid + 1;
		else hi = mid - 1;
	}
	return -lo - 1;
}
const EMPTY_BUCKET: readonly number[] = Object.freeze([]);
const EMPTY_INDEX: readonly (readonly number[])[] = Object.freeze([
	EMPTY_BUCKET,
	EMPTY_BUCKET,
	EMPTY_BUCKET,
	EMPTY_BUCKET,
	EMPTY_BUCKET,
	EMPTY_BUCKET,
	EMPTY_BUCKET,
	EMPTY_BUCKET,
]);
function indexHas(index: readonly (readonly number[])[], hash: number): boolean {
	const bucket = index[hash & 7] as readonly number[];
	let lo = 0;
	let hi = bucket.length - 1;
	while (lo <= hi) {
		const mid = Math.floor((lo + hi) / 2);
		const current = bucket[mid] as number;
		if (current === hash) return true;
		if (current < hash) lo = mid + 1;
		else hi = mid - 1;
	}
	return false;
}
function countHashInBucket(bucket: readonly number[], hash: number): number {
	let lo = 0;
	let hi = bucket.length;
	while (lo < hi) {
		const mid = Math.floor((lo + hi) / 2);
		if ((bucket[mid] as number) < hash) lo = mid + 1;
		else hi = mid;
	}
	let count = 0;
	while (lo + count < bucket.length && bucket[lo + count] === hash) count += 1;
	return count;
}
function insertIntoIndex(index: readonly (readonly number[])[], hash: number): readonly (readonly number[])[] {
	const slot = hash & 7;
	const bucket = index[slot] as readonly number[];
	let at = bucket.length;
	for (let pos = 0; pos < bucket.length; pos += 1) {
		if ((bucket[pos] as number) >= hash) {
			at = pos;
			break;
		}
	}
	const nextBucket = [...bucket];
	nextBucket.splice(at, 0, hash);
	const nextIndex = [...index];
	nextIndex[slot] = Object.freeze(nextBucket);
	return Object.freeze(nextIndex);
}
function removeFromIndex(index: readonly (readonly number[])[], hash: number): readonly (readonly number[])[] {
	const slot = hash & 7;
	const bucket = index[slot] as readonly number[];
	const at = bucket.indexOf(hash);
	if (at < 0) throw new TypeError("Chat shares lane index missing hash");
	const nextBucket = [...bucket];
	nextBucket.splice(at, 1);
	const nextIndex = [...index];
	nextIndex[slot] = nextBucket.length === 0 ? EMPTY_BUCKET : Object.freeze(nextBucket);
	return Object.freeze(nextIndex);
}
function appendToChunks(
	chunks: readonly ShippingChatLaneChunk[],
	row: ShippingChatLaneRow
): readonly ShippingChatLaneChunk[] {
	if (chunks.length === 0) return Object.freeze([Object.freeze([row])]);
	const lastIndex = chunks.length - 1;
	const last = chunks[lastIndex] as ShippingChatLaneChunk;
	const next = [...chunks];
	if (last.length < CHUNK_MAX) {
		next[lastIndex] = Object.freeze([...last, row]);
	} else {
		next.push(Object.freeze([row]));
	}
	return Object.freeze(next);
}
function removeFromChunks(
	chunks: readonly ShippingChatLaneChunk[],
	chunkIndex: number,
	rowIndex: number
): readonly ShippingChatLaneChunk[] {
	const chunk = chunks[chunkIndex] as ShippingChatLaneChunk;
	const next = [...chunks];
	if (chunk.length === 1) {
		next.splice(chunkIndex, 1);
		if (chunkIndex > 0 && chunkIndex < next.length) {
			const left = next[chunkIndex - 1] as ShippingChatLaneChunk;
			const right = next[chunkIndex] as ShippingChatLaneChunk;
			if (left.length < CHUNK_MIN && right.length < CHUNK_MIN) {
				next[chunkIndex - 1] = Object.freeze([...left, ...right]);
				next.splice(chunkIndex, 1);
			}
		}
		return Object.freeze(next);
	}
	const updated = [...chunk];
	updated.splice(rowIndex, 1);
	const frozenUpdated = Object.freeze(updated);
	next[chunkIndex] = frozenUpdated;
	if (frozenUpdated.length < CHUNK_MIN) {
		const right = next[chunkIndex + 1];
		const left = chunkIndex > 0 ? next[chunkIndex - 1] : undefined;
		if (right !== undefined && right.length < CHUNK_MIN) {
			next[chunkIndex] = Object.freeze([...frozenUpdated, ...right]);
			next.splice(chunkIndex + 1, 1);
		} else if (left !== undefined && left.length < CHUNK_MIN) {
			next[chunkIndex - 1] = Object.freeze([...left, ...frozenUpdated]);
			next.splice(chunkIndex, 1);
		}
	}
	return Object.freeze(next);
}

const mergedMessagesCache = new WeakMap<readonly ShippingChatLane[], readonly ShippingChatMessage[]>();
/**
 * Merges per-author lanes into application (`seq`) order, memoized per frozen lanes array.
 * Only called lazily when a caller reads `.messages` (never on `fold` or `reserve`).
 * @param lanes - Frozen per-author lanes.
 * @returns Frozen messages in `seq` order.
 */
function mergeLanesMessages(lanes: readonly ShippingChatLane[]): readonly ShippingChatMessage[] {
	const cached = mergedMessagesCache.get(lanes);
	if (cached !== undefined) return cached;
	if (lanes.length === 0) {
		const empty = Object.freeze([] as ShippingChatMessage[]);
		mergedMessagesCache.set(lanes, empty);
		return empty;
	}
	const entries: { readonly seq: number; readonly message: ShippingChatMessage }[] = [];
	for (const lane of lanes) {
		const author = lane[0];
		for (const chunk of lane[2]) {
			for (const row of chunk) {
				entries.push({
					seq: row[3],
					message: Object.freeze({
						author,
						clientOperationId: row[0],
						displayTimeMs: row[1],
						text: row[2],
					}),
				});
			}
		}
	}
	entries.sort((left, right) => left.seq - right.seq);
	const merged = Object.freeze(entries.map((entry) => entry.message));
	mergedMessagesCache.set(lanes, merged);
	return merged;
}

/**
 * Builds a canonical frozen v6/v7 lanes state from an ordered list of flat messages and a matching share record.
 * @param input - Ordered messages (oldest first) and share record.
 * @returns Pure canonical v6 lanes wire state.
 */
export function shippingChatV6LanesState(
	input: Readonly<{ messages: readonly ShippingChatMessage[]; capacity: ShippingChatShares }>
): ShippingChatSharesV6Wire {
	const byAuthor = new Map<string, { charge: number; rows: ShippingChatLaneRow[]; buckets: number[][] }>();
	let total = 0;
	let seq = 1;
	for (const message of input.messages) {
		const bytes = flatRecordBytes(message.clientOperationId, message.displayTimeMs, message.text);
		total += bytes;
		let entry = byAuthor.get(message.author);
		if (entry === undefined) {
			entry = { charge: 0, rows: [], buckets: Array.from({ length: BUCKET_COUNT }, () => []) };
			byAuthor.set(message.author, entry);
		}
		entry.charge += bytes;
		entry.rows.push(Object.freeze([message.clientOperationId, message.displayTimeMs, message.text, seq] as const));
		const hash = hashId(message.clientOperationId);
		(entry.buckets[hash & 7] as number[]).push(hash);
		seq += 1;
	}
	const sortedAuthors = [...byAuthor.keys()].sort();
	const lanes: ShippingChatLane[] = sortedAuthors.map((author) => {
		const entry = byAuthor.get(author) as { charge: number; rows: ShippingChatLaneRow[]; buckets: number[][] };
		const chunks: ShippingChatLaneChunk[] = [];
		for (let offset = 0; offset < entry.rows.length; offset += CHUNK_MAX) {
			chunks.push(Object.freeze(entry.rows.slice(offset, offset + CHUNK_MAX)));
		}
		const index = Object.freeze(
			entry.buckets.map((bucket) =>
				bucket.length === 0 ? EMPTY_BUCKET : Object.freeze([...bucket].sort((a, b) => a - b))
			)
		);
		return Object.freeze([author, entry.charge, Object.freeze(chunks), index] as const);
	});
	return Object.freeze({
		version: input.capacity.version === 4 ? 7 : 6,
		capacity: input.capacity,
		charges: Object.freeze({ total }),
		lanes: Object.freeze(lanes),
		seq,
	});
}

/**
 * The state version an untrusted value claims, checked against the expected one.
 * @param value - Untrusted state.
 * @param expected - The version the caller's format holds, if it holds one.
 * @returns The version.
 */
function claimedVersion(value: unknown, expected?: ShippingChatSharesStateVersion): ShippingChatSharesStateVersion {
	const descriptor =
		value !== null && typeof value === "object" ? Object.getOwnPropertyDescriptor(value, "version") : undefined;
	const version = descriptor !== undefined && "value" in descriptor ? (descriptor.value as unknown) : undefined;
	if ((version !== 5 && version !== 6 && version !== 7) || (expected !== undefined && version !== expected))
		throw new TypeError("Chat shares version is invalid");
	return version;
}

interface LaneRowProof {
	readonly row: ShippingChatLaneRow;
	readonly charge: number;
	readonly hash: number;
	readonly rawBytes: number;
}
interface LaneChunkProof {
	readonly chunk: ShippingChatLaneChunk;
	readonly charge: number;
	readonly minSeq: number;
	readonly maxSeq: number;
	readonly count: number;
	readonly hashes: readonly number[];
	readonly rawBytes: number;
	readonly items: number;
}
interface LaneProof {
	readonly lane: ShippingChatLane;
	readonly author: string;
	readonly charge: number;
	readonly minSeq: number;
	readonly maxSeq: number;
	readonly rowCount: number;
	readonly indexRawBytes: number;
	readonly indexItems: number;
	readonly rawBytes: number;
	readonly items: number;
}
const laneRowProofs = new WeakMap<object, LaneRowProof>();
const laneChunkProofs = new WeakMap<object, LaneChunkProof>();
const laneProofs = new WeakMap<object, LaneProof>();
const v6WireMap = new WeakMap<object, ShippingChatSharesV6Wire>();

function bucketWireBytes(bucket: readonly number[]): number {
	let bytes = 1 + varintBytes(bucket.length);
	for (const hash of bucket) bytes += intWireBytes(hash);
	return bytes;
}
function laneIndexWireBytes(index: readonly (readonly number[])[]): number {
	let bytes = 2;
	for (const bucket of index) bytes += bucketWireBytes(bucket);
	return bytes;
}
function laneWireOverhead(charge: number, chunkCount: number, indexRawBytes: number): number {
	// Lane array header (2) + author string (66) + charge int + rows array header + index wire bytes.
	return 2 + 66 + intWireBytes(charge) + (1 + varintBytes(chunkCount)) + indexRawBytes;
}
function laneIndexItems(index: readonly (readonly number[])[]): number {
	let items = 1 + BUCKET_COUNT;
	for (const bucket of index) items += 1 + 2 * bucket.length;
	return items;
}
function sameLaneRow(raw: unknown, known: ShippingChatLaneRow): boolean {
	if (!Array.isArray(raw) || raw.length !== 4 || Object.getPrototypeOf(raw) !== Array.prototype) return false;
	return raw[0] === known[0] && Object.is(raw[1], known[1]) && raw[2] === known[2] && Object.is(raw[3], known[3]);
}
function sameChunkRows(raw: unknown, known: ShippingChatLaneChunk): boolean {
	if (!Array.isArray(raw) || raw.length !== known.length) return false;
	// O(1) quick reject on first/last row sequence before calling Reflect.ownKeys.
	const first = raw[0];
	const knownFirst = known[0];
	if (!Array.isArray(first) || knownFirst === undefined || first[3] !== knownFirst[3]) return false;
	if (raw.length > 1) {
		const last = raw[raw.length - 1];
		const knownLast = known[known.length - 1];
		if (!Array.isArray(last) || knownLast === undefined || last[3] !== knownLast[3]) return false;
	}
	if (Object.getPrototypeOf(raw) !== Array.prototype || Reflect.ownKeys(raw).length !== raw.length + 1) return false;
	for (let index = 0; index < known.length; index += 1) {
		if (!sameLaneRow(raw[index], known[index] as ShippingChatLaneRow)) return false;
	}
	return true;
}
function sameBucket(raw: unknown, known: readonly number[]): boolean {
	if (
		!Array.isArray(raw) ||
		raw.length !== known.length ||
		Object.getPrototypeOf(raw) !== Array.prototype ||
		Reflect.ownKeys(raw).length !== raw.length + 1
	)
		return false;
	for (let index = 0; index < known.length; index += 1) {
		if (!Object.is(raw[index], known[index])) return false;
	}
	return true;
}
function captureLaneRow(
	raw: unknown,
	stateSeq: number,
	version: ShippingChatSharesStateVersion,
	trustedFrozen = false
): LaneRowProof {
	const fields = trustedFrozen && Array.isArray(raw) ? (raw as readonly unknown[]) : dense(raw);
	if (
		fields.length !== 4 ||
		typeof fields[0] !== "string" ||
		!CLIENT_OPERATION_ID.test(fields[0]) ||
		typeof fields[2] !== "string" ||
		fields[2].length === 0 ||
		fields[2].charCodeAt(0) === 0xfeff
	)
		throw new TypeError("Chat shares message is invalid");
	const id = fields[0];
	const displayTimeMs = integer(fields[1]);
	const text = fields[2];
	const rowSeq = integer(fields[3]);
	if (rowSeq < 1 || rowSeq >= stateSeq) throw new TypeError("Chat shares sequence is invalid");
	// CLIENT_OPERATION_ID restricts `id` to 1..128 ASCII chars; utf8Bytes validates zero unpaired surrogates in `text`.
	const idBytes = id.length;
	const textBytes = utf8Bytes(text);
	const idVarint = varintBytes(idBytes);
	const displayTimeVarint = varintBytes(displayTimeMs * 2);
	const textVarint = varintBytes(textBytes);
	const charge = 119 + idVarint + idBytes + displayTimeVarint + textVarint + textBytes;
	const rawBytes = 6 + idVarint + idBytes + displayTimeVarint + textVarint + textBytes + varintBytes(rowSeq * 2);
	if (rawBytes > limitsFor(version).maxBytes) throw new TypeError("Chat shares row is not canonical");
	const reuseRaw = trustedFrozen && Object.isFrozen(raw) && !Object.is(fields[1], -0) && !Object.is(fields[3], -0);
	const row: ShippingChatLaneRow = reuseRaw
		? (raw as ShippingChatLaneRow)
		: Object.freeze([id, displayTimeMs, text, rowSeq] as const);
	const proof: LaneRowProof = { row, charge, hash: hashId(id), rawBytes };
	if (
		!reuseRaw &&
		raw !== null &&
		typeof raw === "object" &&
		Object.isFrozen(raw) &&
		laneRowProofs.get(raw)?.row !== raw
	)
		laneRowProofs.set(raw, proof);
	laneRowProofs.set(row, proof);
	return proof;
}

function wrapV6State(wire: ShippingChatSharesV6Wire): ShippingChatSharesState {
	const view = {
		version: wire.version,
		capacity: wire.capacity,
		charges: wire.charges,
		lanes: wire.lanes,
		seq: wire.seq,
	};
	Object.defineProperty(view, "messages", {
		enumerable: false,
		configurable: false,
		get(): readonly ShippingChatMessage[] {
			return mergeLanesMessages(wire.lanes);
		},
	});
	const frozen = Object.freeze(view) as unknown as ShippingChatSharesState;
	v6WireMap.set(frozen, wire);
	return frozen;
}

function captureV6StateWire(value: unknown, trustedFrozen = false): ShippingChatSharesV6Wire {
	const existing = value !== null && typeof value === "object" ? v6WireMap.get(value) : undefined;
	if (existing !== undefined) return existing;
	const state = record(value, STATE_KEYS[6]);
	if (state.version !== 6 && state.version !== 7) throw new TypeError("Chat shares version is invalid");
	const capacity = captureShares(state.capacity);
	if (capacity.version !== capacityVersionOf(state.version))
		throw new TypeError("Chat shares record version is invalid");
	const rawCharges = record(state.charges, ["total"]);
	const claimedTotal = integer(rawCharges.total);
	const stateSeq = integer(state.seq);
	if (stateSeq < 1) throw new TypeError("Chat shares sequence is invalid");
	const rawLanes = dense(state.lanes);
	if (state.version === 7 && rawLanes.length > MAX_LANES_V7) throw new TypeError("Too many Chat lanes");
	const seenSeq = new Set<number>();
	const lanes: ShippingChatLane[] = [];
	let previousAuthor = "";
	let total = 0;
	for (const rawLane of rawLanes) {
		const fields = dense(rawLane);
		if (fields.length !== 4 || typeof fields[0] !== "string" || !AUTHOR.test(fields[0]) || fields[0] <= previousAuthor)
			throw new TypeError("Chat shares lane is invalid");
		const author = fields[0];
		previousAuthor = author;
		const claimedLaneCharge = integer(fields[1]);
		if (claimedLaneCharge < 1) throw new TypeError("Chat shares lane charge is invalid");
		const rawChunks = dense(fields[2]);
		if (rawChunks.length === 0) throw new TypeError("Chat shares lane is empty");
		const rawIndex = dense(fields[3]);
		if (rawIndex.length !== BUCKET_COUNT) throw new TypeError("Chat shares lane index is invalid");
		const seenId = new Set<string>();
		const chunks: ShippingChatLaneChunk[] = [];
		let allChunksReused = trustedFrozen && Object.isFrozen(rawChunks);
		const bucketLists: number[][] = Array.from({ length: BUCKET_COUNT }, () => []);
		let laneCharge = 0;
		let prevSeq = 0;
		let prevChunkLen = CHUNK_MAX;
		let laneRowCount = 0;
		let laneChunksBytes = 0;
		let laneChunksItems = 1 + rawChunks.length;
		let laneMinSeq = 0;
		let laneMaxSeq = 0;
		for (const rawChunk of rawChunks) {
			const chunkEntries = dense(rawChunk);
			if (chunkEntries.length === 0 || chunkEntries.length > CHUNK_MAX)
				throw new TypeError("Chat shares chunk is invalid");
			if (prevChunkLen < CHUNK_MIN && chunkEntries.length < CHUNK_MIN)
				throw new TypeError("Chat shares chunk merge invariant violated");
			prevChunkLen = chunkEntries.length;
			const chunkRows: ShippingChatLaneRow[] = [];
			let allRowsReused = trustedFrozen && Object.isFrozen(rawChunk);
			const chunkHashes: number[] = [];
			let chunkCharge = 0;
			let chunkBytes = 1 + varintBytes(chunkEntries.length);
			for (const rawRow of chunkEntries) {
				const proof = captureLaneRow(rawRow, stateSeq, state.version, trustedFrozen);
				const row = proof.row;
				if (row !== rawRow) allRowsReused = false;
				if (row[3] <= prevSeq) throw new TypeError("Chat shares lane sequence order is invalid");
				if (seenId.has(row[0])) throw new TypeError("Chat shares identities repeat");
				if (seenSeq.has(row[3])) throw new TypeError("Chat shares sequence repeats");
				seenId.add(row[0]);
				seenSeq.add(row[3]);
				prevSeq = row[3];
				if (laneMinSeq === 0) laneMinSeq = row[3];
				laneMaxSeq = row[3];
				chunkRows.push(row);
				chunkHashes.push(proof.hash);
				(bucketLists[proof.hash & 7] as number[]).push(proof.hash);
				chunkCharge += proof.charge;
				chunkBytes += proof.rawBytes;
			}
			const chunk: ShippingChatLaneChunk = allRowsReused
				? (rawChunk as ShippingChatLaneChunk)
				: Object.freeze(chunkRows);
			if (chunk !== rawChunk) allChunksReused = false;
			const chunkItems = 1 + chunk.length * 10;
			const chunkProof: LaneChunkProof = {
				chunk,
				charge: chunkCharge,
				minSeq: (chunk[0] as ShippingChatLaneRow)[3],
				maxSeq: (chunk[chunk.length - 1] as ShippingChatLaneRow)[3],
				count: chunk.length,
				hashes: chunkHashes,
				rawBytes: chunkBytes,
				items: chunkItems,
			};
			if (
				chunk !== rawChunk &&
				Object.isFrozen(rawChunk) &&
				laneChunkProofs.get(rawChunk as object)?.chunk !== rawChunk
			)
				laneChunkProofs.set(rawChunk as object, chunkProof);
			laneChunkProofs.set(chunk, chunkProof);
			chunks.push(chunk);
			laneCharge += chunkCharge;
			laneRowCount += chunk.length;
			laneChunksBytes += chunkBytes;
			laneChunksItems += chunkItems;
		}
		if (laneCharge !== claimedLaneCharge) throw new TypeError("Chat shares charges differ from the window");
		const frozenIndexBuckets: (readonly number[])[] = [];
		let allBucketsReused = trustedFrozen && Object.isFrozen(rawIndex);
		for (let slot = 0; slot < BUCKET_COUNT; slot += 1) {
			const expected = (bucketLists[slot] as number[]).sort((a, b) => a - b);
			const rawBucket = dense(rawIndex[slot]);
			if (rawBucket.length !== expected.length) throw new TypeError("Chat shares lane index differs");
			let hasNegZero = false;
			for (let pos = 0; pos < expected.length; pos += 1) {
				if (Object.is(rawBucket[pos], -0)) hasNegZero = true;
				if (integer(rawBucket[pos]) !== expected[pos]) throw new TypeError("Chat shares lane index differs");
			}
			const bucket: readonly number[] =
				trustedFrozen && !hasNegZero && Object.isFrozen(rawBucket)
					? (rawBucket as readonly number[])
					: expected.length === 0
						? EMPTY_BUCKET
						: Object.freeze(expected);
			if (bucket !== rawBucket) allBucketsReused = false;
			frozenIndexBuckets.push(bucket);
		}
		const index: readonly (readonly number[])[] = allBucketsReused
			? (rawIndex as readonly (readonly number[])[])
			: Object.freeze(frozenIndexBuckets);
		const frozenChunks: readonly ShippingChatLaneChunk[] = allChunksReused
			? (rawChunks as readonly ShippingChatLaneChunk[])
			: Object.freeze(chunks);
		const lane: ShippingChatLane =
			allChunksReused && allBucketsReused && trustedFrozen && Object.isFrozen(rawLane) && !Object.is(fields[1], -0)
				? (rawLane as ShippingChatLane)
				: Object.freeze([author, laneCharge, frozenChunks, index] as const);
		const indexRawBytes = laneIndexWireBytes(index);
		const indexItems = laneIndexItems(index);
		const laneProof: LaneProof = {
			lane,
			author,
			charge: laneCharge,
			minSeq: laneMinSeq,
			maxSeq: laneMaxSeq,
			rowCount: laneRowCount,
			indexRawBytes,
			indexItems,
			rawBytes: laneWireOverhead(laneCharge, frozenChunks.length, indexRawBytes) + laneChunksBytes,
			items: 1 + 4 + 2 + laneChunksItems + indexItems,
		};
		if (lane !== rawLane && Object.isFrozen(rawLane) && laneProofs.get(rawLane as object)?.lane !== rawLane)
			laneProofs.set(rawLane as object, laneProof);
		laneProofs.set(lane, laneProof);
		lanes.push(lane);
		total += laneCharge;
	}
	if (total > capacity.windowBytes) throw new TypeError("Chat shares window exceeds its budget");
	if (claimedTotal !== total) throw new TypeError("Chat shares charges differ from the window");
	const wire: ShippingChatSharesV6Wire = Object.freeze({
		version: state.version,
		capacity,
		charges:
			trustedFrozen && Object.isFrozen(rawCharges) && !Object.is(rawCharges.total, -0)
				? (rawCharges as Readonly<{ total: number }>)
				: Object.freeze({ total }),
		lanes:
			trustedFrozen && Object.isFrozen(rawLanes) && lanes.every((lane, idx) => lane === rawLanes[idx])
				? (rawLanes as readonly ShippingChatLane[])
				: Object.freeze(lanes),
		seq: stateSeq,
	});
	canonicalWidth(wire, limitsFor(wire.version));
	v6WireMap.set(wire, wire);
	return wire;
}

/**
 * Validates a complete version-5, version-6 or version-7 state; no capacity authority is inferred from
 * unverified bytes. Messages of authors without a row (departed members) are allowed, within the
 * budget. A version-6 state's lanes, chunks, charges, sequences, and hash indexes are checked in full.
 * @param value - Untrusted state.
 * @param expected - The version the caller's format holds; either when absent.
 * @returns The captured, frozen state.
 */
export function captureShippingChatSharesState(
	value: unknown,
	expected?: ShippingChatSharesStateVersion
): ShippingChatSharesState {
	const version = claimedVersion(value, expected);
	if (version !== 5) return wrapV6State(captureV6StateWire(value));
	return captureV5State(value);
}
function captureV5State(value: unknown): ShippingChatSharesState {
	const state = record(value, STATE_KEYS[5]);
	if (state.version !== 5) throw new TypeError("Chat shares version is invalid");
	const capacity = captureShares(state.capacity);
	if (capacity.version !== 2) throw new TypeError("Chat shares record version is invalid");
	const messages: ShippingChatMessage[] = [];
	const identities = new Set<string>();
	let total = 0;
	for (const row of dense(state.messages)) {
		const message = captureSharesMessage(row);
		const identity = identityOf(message);
		if (identities.has(identity)) throw new TypeError("Chat shares identities repeat");
		identities.add(identity);
		total += recordBytes(message);
		messages.push(message);
	}
	if (total > capacity.windowBytes) throw new TypeError("Chat shares window exceeds its budget");
	const result: ShippingChatSharesState = Object.freeze({
		version: 5 as const,
		messages: Object.freeze(messages),
		capacity,
	});
	canonicalWidth(result, LIMITS);
	return result;
}
/**
 * What a shares capture proved about the messages it produced, kept beside that frozen messages array (in memory,
 * never authority): each message's exact canonical byte length and its index by identity (row 183, as P2's window
 * memo, v3-chat-window.ts).
 */
interface SharesCaptureMemo {
	readonly sizes: readonly number[];
	readonly byIdentity: ReadonlyMap<string, number>;
}
const sharesCaptureMemos = new WeakMap<readonly ShippingChatMessage[], SharesCaptureMemo>();
function sharesCaptureMemo(messages: readonly ShippingChatMessage[]): SharesCaptureMemo {
	const known = sharesCaptureMemos.get(messages);
	if (known !== undefined) return known;
	const memo: SharesCaptureMemo = Object.freeze({
		sizes: Object.freeze(messages.map((message) => recordBytes(message))),
		byIdentity: new Map(messages.map((message, index) => [identityOf(message), index] as const)),
	});
	sharesCaptureMemos.set(messages, memo);
	return memo;
}
/**
 * Whether an untrusted share record equals a captured one field by field; a malformed record is not equal.
 * @param value - Untrusted share record.
 * @param captured - A captured share record.
 * @returns Whether they are equal.
 */
function sameShares(value: unknown, captured: ShippingChatShares): boolean {
	if (value === captured) return true;
	let capacity: Readonly<Record<string, unknown>>;
	let allocations: readonly unknown[];
	try {
		capacity = record(value, ["version", "basisObjectId", "allowanceBytes", "windowBytes", "allocations"]);
		allocations = dense(capacity.allocations);
	} catch {
		return false;
	}
	if (
		capacity.version !== captured.version ||
		capacity.basisObjectId !== captured.basisObjectId ||
		capacity.allowanceBytes !== captured.allowanceBytes ||
		capacity.windowBytes !== captured.windowBytes
	)
		return false;
	if (allocations.length !== captured.allocations.length) return false;
	return allocations.every((value, index) => {
		if (
			!Array.isArray(value) ||
			Object.getPrototypeOf(value) !== Array.prototype ||
			Reflect.ownKeys(value).length !== value.length + 1
		)
			return false;
		const known = captured.allocations[index];
		return (
			known !== undefined &&
			value.length === 3 &&
			value[0] === known[0] &&
			value[1] === known[1] &&
			value[2] === known[2]
		);
	});
}
const emptySharesBytesByCapacity = new WeakMap<ShippingChatShares, number>();
/**
 * The empty state's canonical size for a captured share record (a version-6 state's charges at their widest).
 * @param capacity - A captured share record.
 * @returns The bytes.
 */
function emptySharesBytes(capacity: ShippingChatShares): number {
	const known = emptySharesBytesByCapacity.get(capacity);
	if (known !== undefined) return known;
	const bytes = canonicalWidth(
		capacity.version !== 2
			? {
					version: stateVersionOf(capacity.version),
					capacity,
					charges: { total: limitsFor(stateVersionOf(capacity.version)).maxBytes },
					lanes: [],
					seq: MAX_SAFE,
				}
			: { version: 5, messages: [], capacity },
		LIMITS
	);
	emptySharesBytesByCapacity.set(capacity, bytes);
	return bytes;
}
const debugFull = (): boolean => {
	const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
	return env?.TS_DRP_DEBUG_PROJECTION_FOLD === "1" || env?.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT === "1";
};

function restoreV6Wire(bytes: Uint8Array, version: 6 | 7): ShippingChatSharesV6Wire {
	const limits = limitsFor(version);
	const wire = captureV6StateWire(decodeCanonical(bytes, limits));
	if (wire.version !== version || compareBytes(encodeCanonical(wire, limits), bytes) !== 0)
		throw new TypeError("Chat shares state is not canonical");
	return wire;
}

/**
 * Applies a sorted multiset diff (`removed` and `added` hashes) to a sorted bucket array.
 * @param base - Prior sorted bucket.
 * @param removed - Hashes leaving this bucket.
 * @param added - Hashes entering this bucket.
 * @returns The expected next sorted bucket.
 */
function applyBucketDiff(base: readonly number[], removed: readonly number[], added: readonly number[]): number[] {
	const out = [...base];
	for (const hash of removed) {
		const at = out.indexOf(hash);
		if (at < 0) throw new TypeError("Chat shares lane index differs");
		out.splice(at, 1);
	}
	for (const hash of added) {
		let at = out.length;
		for (let pos = 0; pos < out.length; pos += 1) {
			if ((out[pos] as number) >= hash) {
				at = pos;
				break;
			}
		}
		out.splice(at, 0, hash);
	}
	return out;
}

function hashesMatchSlice(
	left: readonly number[],
	leftOffset: number,
	right: readonly number[],
	rightOffset: number,
	length: number
): boolean {
	for (let i = 0; i < length; i += 1) {
		if (left[leftOffset + i] !== right[rightOffset + i]) return false;
	}
	return true;
}

function verifyBucketSingleAdd(
	priorBucket: readonly number[],
	rawBucket: readonly unknown[],
	addedHash: number
): boolean {
	if (rawBucket.length !== priorBucket.length + 1) return false;
	let pi = 0;
	let inserted = false;
	for (let ri = 0; ri < rawBucket.length; ri += 1) {
		const rv = rawBucket[ri];
		if (typeof rv !== "number" || Object.is(rv, -0)) return false;
		if (!inserted && (pi === priorBucket.length || addedHash <= (priorBucket[pi] as number))) {
			if (rv !== addedHash) return false;
			inserted = true;
		} else {
			if (rv !== priorBucket[pi]) return false;
			pi += 1;
		}
	}
	return inserted && pi === priorBucket.length;
}

function verifyBucketSingleRemove(
	priorBucket: readonly number[],
	rawBucket: readonly unknown[],
	removedHash: number
): boolean {
	if (rawBucket.length !== priorBucket.length - 1) return false;
	let ri = 0;
	let skipped = false;
	for (let pi = 0; pi < priorBucket.length; pi += 1) {
		const pv = priorBucket[pi] as number;
		if (!skipped && pv === removedHash) {
			skipped = true;
			continue;
		}
		if (ri >= rawBucket.length) return false;
		const rv = rawBucket[ri];
		if (typeof rv !== "number" || Object.is(rv, -0) || rv !== pv) return false;
		ri += 1;
	}
	return skipped && ri === rawBucket.length;
}

function trustedV6StateRecord(value: unknown): Readonly<Record<string, unknown>> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new TypeError("Chat shares record is invalid");
	}
	const proto = Object.getPrototypeOf(value) as object | null;
	if (proto !== null && proto !== Object.prototype) {
		throw new TypeError("Chat shares record is invalid");
	}
	let count = 0;
	for (const key in value) {
		if (key !== "version" && key !== "capacity" && key !== "charges" && key !== "lanes" && key !== "seq") {
			throw new TypeError("Chat shares fields are invalid");
		}
		count += 1;
	}
	if (count !== 5) throw new TypeError("Chat shares fields are invalid");
	return value as Readonly<Record<string, unknown>>;
}

function trustedChargesRecord(value: unknown): Readonly<Record<string, unknown>> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new TypeError("Chat shares record is invalid");
	}
	const proto = Object.getPrototypeOf(value) as object | null;
	if (proto !== null && proto !== Object.prototype) {
		throw new TypeError("Chat shares record is invalid");
	}
	let count = 0;
	for (const key in value) {
		if (key !== "total") throw new TypeError("Chat shares fields are invalid");
		count += 1;
	}
	if (count !== 1) throw new TypeError("Chat shares fields are invalid");
	return value as Readonly<Record<string, unknown>>;
}

/**
 * Vertical Slice H (rows 321-324): O(1) v6/v7 lanes capture continuation.
 * Returns the exact same canonical frozen `ShippingChatSharesV6Wire` as `restoreV6Wire(encodeCanonical(captureV6StateWire(value)))`
 * and throws wherever the full capture throws, while proving untouched lanes and chunks in O(1) via WeakMap proofs
 * and checking only modified chunks and buckets.
 * @param prior - Prior proved v6 wire state.
 * @param value - Untrusted next v6 state (or deep-frozen trusted state from `applyPreparedBlueprintOperationShared` / `applyV6Step`).
 * @param trustedFrozen - Whether `value` is a library-adopted or module-created deep-frozen plain-data tree.
 * @returns Captured, frozen v6 wire state.
 */
function continueSharedCaptureWire(
	prior: ShippingChatSharesV6Wire,
	value: unknown,
	trustedFrozen = false
): ShippingChatSharesV6Wire {
	const capacity = prior.capacity;
	const full = (): ShippingChatSharesV6Wire =>
		restoreV6Wire(shippingChatSharesStateBytes(value, prior.version), prior.version);
	const state = trustedFrozen ? trustedV6StateRecord(value) : record(value, STATE_KEYS[6]);
	if (state.version !== prior.version || !sameShares(state.capacity, capacity)) return full();
	const rawCharges = trustedFrozen ? trustedChargesRecord(state.charges) : record(state.charges, ["total"]);
	const claimedTotal = integer(rawCharges.total);
	if (Object.is(rawCharges.total, -0)) return full();
	const stateSeq = integer(state.seq);
	if (stateSeq < 1 || Object.is(state.seq, -0)) return full();
	const rawLanes =
		trustedFrozen && Array.isArray(state.lanes) ? (state.lanes as readonly unknown[]) : dense(state.lanes);
	if (prior.version === 7 && rawLanes.length > MAX_LANES_V7) throw new TypeError("Too many Chat lanes");
	const canReuseLanes = trustedFrozen && Object.isFrozen(rawLanes);
	let lanes: ShippingChatLane[] | undefined = canReuseLanes ? undefined : [];
	let freshSeq0 = -1;
	let freshSeqs: number[] | undefined;
	let previousAuthor = "";
	let totalCharge = 0;
	let totalRawBytes = emptySharesBytes(capacity) + varintBytes(rawLanes.length);
	let totalItems = 64 + 10 * capacity.allocations.length + rawLanes.length;
	let priorCursor = 0;

	for (let laneIdx = 0; laneIdx < rawLanes.length; laneIdx += 1) {
		const rawLane = rawLanes[laneIdx];
		const cachedLane = rawLane !== null && typeof rawLane === "object" ? laneProofs.get(rawLane) : undefined;
		if (cachedLane !== undefined) {
			if (cachedLane.author <= previousAuthor || cachedLane.maxSeq >= stateSeq) return full();
			while (priorCursor < prior.lanes.length && (prior.lanes[priorCursor] as ShippingChatLane)[0] < cachedLane.author)
				priorCursor += 1;
			const priorLane = prior.lanes[priorCursor];
			if (priorLane === rawLane || (priorLane !== undefined && priorLane === cachedLane.lane)) {
				priorCursor += 1;
				previousAuthor = cachedLane.author;
				totalCharge += cachedLane.charge;
				totalRawBytes += cachedLane.rawBytes;
				totalItems += cachedLane.items;
				const chosenLane = cachedLane.lane;
				if (lanes === undefined) {
					if (chosenLane !== rawLane) {
						lanes = rawLanes.slice(0, laneIdx) as ShippingChatLane[];
						lanes.push(chosenLane);
					}
				} else {
					lanes.push(chosenLane);
				}
				continue;
			}
			return full();
		}
		const fields = trustedFrozen && Array.isArray(rawLane) ? (rawLane as readonly unknown[]) : dense(rawLane);
		if (fields.length !== 4 || typeof fields[0] !== "string") throw new TypeError("Chat shares lane is invalid");
		const author = fields[0];
		if (author <= previousAuthor) throw new TypeError("Chat shares lane order is invalid");
		while (priorCursor < prior.lanes.length && (prior.lanes[priorCursor] as ShippingChatLane)[0] < author)
			priorCursor += 1;
		const priorLane =
			priorCursor < prior.lanes.length && (prior.lanes[priorCursor] as ShippingChatLane)[0] === author
				? (prior.lanes[priorCursor++] as ShippingChatLane)
				: undefined;
		if (priorLane === undefined && !AUTHOR.test(author)) throw new TypeError("Chat shares lane author is invalid");
		const claimedLaneCharge = integer(fields[1]);
		if (claimedLaneCharge < 1 || Object.is(fields[1], -0)) return full();
		const rawChunks = trustedFrozen && Array.isArray(fields[2]) ? (fields[2] as readonly unknown[]) : dense(fields[2]);
		if (rawChunks.length === 0) throw new TypeError("Chat shares lane is empty");
		const rawIndex = trustedFrozen && Array.isArray(fields[3]) ? (fields[3] as readonly unknown[]) : dense(fields[3]);
		if (rawIndex.length !== BUCKET_COUNT) throw new TypeError("Chat shares lane index is invalid");

		const priorChunks = priorLane === undefined ? [] : priorLane[2];
		const canReuseChunks = trustedFrozen && Object.isFrozen(rawChunks);
		let chunks: ShippingChatLaneChunk[] | undefined = canReuseChunks ? undefined : [];
		const addedChunks: LaneChunkProof[] = [];
		const useBitmask = priorChunks.length <= 30;
		let matchedPriorMask = 0;
		const matchedPrior = useBitmask ? undefined : new Uint8Array(priorChunks.length);
		let freshId0: string | undefined;
		let freshHash0 = 0;
		let freshIds: { readonly id: string; readonly hash: number }[] | undefined;
		let prevChunkLen = CHUNK_MAX;
		let prevSeq = 0;
		let laneCharge = 0;
		let laneRowCount = 0;
		let laneChunksBytes = 0;
		let laneChunksItems = 1 + rawChunks.length;
		let laneMinSeq = 0;
		let laneMaxSeq = 0;
		let pScan = 0;

		for (let chunkIdx = 0; chunkIdx < rawChunks.length; chunkIdx += 1) {
			const rawChunk = rawChunks[chunkIdx];
			let cp = rawChunk !== null && typeof rawChunk === "object" ? laneChunkProofs.get(rawChunk) : undefined;
			let matchedIdx = -1;
			if (cp !== undefined) {
				while (pScan < priorChunks.length && (priorChunks[pScan] as ShippingChatLaneChunk) !== cp.chunk) {
					const pProof = laneChunkProofs.get(priorChunks[pScan] as object);
					if (pProof !== undefined && pProof.minSeq > cp.minSeq) break;
					pScan += 1;
				}
				if (pScan < priorChunks.length && priorChunks[pScan] === cp.chunk) {
					matchedIdx = pScan;
					if (useBitmask) matchedPriorMask |= 1 << pScan;
					else (matchedPrior as Uint8Array)[pScan] = 1;
					pScan += 1;
				} else {
					return full();
				}
			} else if (priorLane !== undefined) {
				// Rollover copy check: match against the next prior chunk by exact value (zero RegExp).
				let probe = pScan;
				while (probe < priorChunks.length) {
					const candidate = priorChunks[probe] as ShippingChatLaneChunk;
					if (sameChunkRows(rawChunk, candidate)) {
						const candidateProof = laneChunkProofs.get(candidate);
						if (candidateProof !== undefined) {
							cp = candidateProof;
							matchedIdx = probe;
							if (useBitmask) matchedPriorMask |= 1 << probe;
							else (matchedPrior as Uint8Array)[probe] = 1;
							pScan = probe + 1;
							if (rawChunk !== null && typeof rawChunk === "object" && Object.isFrozen(rawChunk))
								laneChunkProofs.set(rawChunk, cp);
						}
						break;
					}
					probe += 1;
					if (probe - pScan > 2) break;
				}
			}

			if (cp !== undefined) {
				if (prevChunkLen < CHUNK_MIN && cp.count < CHUNK_MIN)
					throw new TypeError("Chat shares chunk merge invariant violated");
				if (cp.minSeq <= prevSeq || cp.maxSeq >= stateSeq) return full();
				prevChunkLen = cp.count;
				prevSeq = cp.maxSeq;
				if (laneMinSeq === 0) laneMinSeq = cp.minSeq;
				laneMaxSeq = cp.maxSeq;
				const chosenChunk = cp.chunk;
				if (chunks === undefined) {
					if (chosenChunk !== rawChunk) {
						chunks = rawChunks.slice(0, chunkIdx) as ShippingChatLaneChunk[];
						chunks.push(chosenChunk);
					}
				} else {
					chunks.push(chosenChunk);
				}
				laneCharge += cp.charge;
				laneRowCount += cp.count;
				laneChunksBytes += cp.rawBytes;
				laneChunksItems += cp.items;
				continue;
			}

			// Unproved chunk (at most CHUNK_MAX = 16 rows).
			const chunkEntries =
				trustedFrozen && Array.isArray(rawChunk) ? (rawChunk as readonly unknown[]) : dense(rawChunk);
			if (chunkEntries.length === 0 || chunkEntries.length > CHUNK_MAX)
				throw new TypeError("Chat shares chunk is invalid");
			if (prevChunkLen < CHUNK_MIN && chunkEntries.length < CHUNK_MIN)
				throw new TypeError("Chat shares chunk merge invariant violated");
			prevChunkLen = chunkEntries.length;

			const canReuseChunk = trustedFrozen && Object.isFrozen(rawChunk);
			let chunkRows: ShippingChatLaneRow[] | undefined = canReuseChunk ? undefined : [];
			const chunkHashes: number[] = new Array<number>(chunkEntries.length);
			let chunkCharge = 0;
			let chunkBytes = 1 + varintBytes(chunkEntries.length);

			for (let ri = 0; ri < chunkEntries.length; ri += 1) {
				const rawRow = chunkEntries[ri];
				let rp = rawRow !== null && typeof rawRow === "object" ? laneRowProofs.get(rawRow) : undefined;
				let isFresh = false;
				if (
					rp === undefined &&
					priorLane !== undefined &&
					pScan < priorChunks.length &&
					!(Array.isArray(rawRow) && typeof rawRow[3] === "number" && rawRow[3] >= prior.seq)
				) {
					// Check nearby unmatched prior chunk (rollover + append/remove on the same chunk).
					const nearby = priorChunks[pScan] as ShippingChatLaneChunk;
					const rawRowSeq = Array.isArray(rawRow) ? rawRow[3] : undefined;
					for (const knownRow of nearby) {
						if (knownRow[3] === rawRowSeq && sameLaneRow(rawRow, knownRow)) {
							const knownProof = laneRowProofs.get(knownRow);
							if (knownProof !== undefined) {
								rp = knownProof;
								if (rawRow !== null && typeof rawRow === "object" && Object.isFrozen(rawRow))
									laneRowProofs.set(rawRow, rp);
							}
							break;
						}
					}
				}
				if (rp === undefined) {
					if (Array.isArray(rawRow) && (Object.is(rawRow[1], -0) || Object.is(rawRow[3], -0))) return full();
					rp = captureLaneRow(rawRow, stateSeq, prior.version, trustedFrozen);
					isFresh = true;
				}
				const row = rp.row;
				if (row[3] <= prevSeq || row[3] >= stateSeq) return full();
				if (isFresh) {
					if (row[3] < prior.seq) return full();
					if (freshSeq0 < 0) {
						freshSeq0 = row[3];
					} else {
						if (freshSeqs === undefined) freshSeqs = [freshSeq0, row[3]];
						else freshSeqs.push(row[3]);
					}
					if (freshId0 === undefined) {
						freshId0 = row[0];
						freshHash0 = rp.hash;
					} else {
						if (freshIds === undefined)
							freshIds = [
								{ id: freshId0, hash: freshHash0 },
								{ id: row[0], hash: rp.hash },
							];
						else freshIds.push({ id: row[0], hash: rp.hash });
					}
				}
				prevSeq = row[3];
				if (laneMinSeq === 0) laneMinSeq = row[3];
				laneMaxSeq = row[3];
				if (chunkRows === undefined) {
					if (row !== rawRow) {
						chunkRows = chunkEntries.slice(0, ri) as ShippingChatLaneRow[];
						chunkRows.push(row);
					}
				} else {
					chunkRows.push(row);
				}
				chunkHashes[ri] = rp.hash;
				chunkCharge += rp.charge;
				chunkBytes += rp.rawBytes;
			}
			const chunk: ShippingChatLaneChunk =
				chunkRows === undefined ? (rawChunk as ShippingChatLaneChunk) : Object.freeze(chunkRows);
			const chunkItems = 1 + chunk.length * 10;
			const newChunkProof: LaneChunkProof = {
				chunk,
				charge: chunkCharge,
				minSeq: (chunk[0] as ShippingChatLaneRow)[3],
				maxSeq: (chunk[chunk.length - 1] as ShippingChatLaneRow)[3],
				count: chunk.length,
				hashes: chunkHashes,
				rawBytes: chunkBytes,
				items: chunkItems,
			};
			if (
				chunk !== rawChunk &&
				rawChunk !== null &&
				typeof rawChunk === "object" &&
				Object.isFrozen(rawChunk) &&
				laneChunkProofs.get(rawChunk)?.chunk !== rawChunk
			)
				laneChunkProofs.set(rawChunk, newChunkProof);
			laneChunkProofs.set(chunk, newChunkProof);
			if (chunks === undefined) {
				if (chunk !== rawChunk) {
					chunks = rawChunks.slice(0, chunkIdx) as ShippingChatLaneChunk[];
					chunks.push(chunk);
				}
			} else {
				chunks.push(chunk);
			}
			if (matchedIdx < 0) addedChunks.push(newChunkProof);
			laneCharge += chunkCharge;
			laneRowCount += chunk.length;
			laneChunksBytes += chunkBytes;
			laneChunksItems += chunkItems;
		}
		if (laneCharge !== claimedLaneCharge) throw new TypeError("Chat shares charges differ from the window");

		const frozenChunks: readonly ShippingChatLaneChunk[] =
			chunks === undefined ? (rawChunks as readonly ShippingChatLaneChunk[]) : Object.freeze(chunks);

		// Verify hash index incrementally against priorLane's index and changed chunks.
		let frozenIndex: readonly (readonly number[])[];
		let indexRawBytes = -1;
		let indexItems = -1;
		if (priorLane === undefined) {
			const bucketLists: number[][] = Array.from({ length: BUCKET_COUNT }, () => []);
			for (const cp of addedChunks) {
				for (const hash of cp.hashes) (bucketLists[hash & 7] as number[]).push(hash);
			}
			const canReuseIndex = trustedFrozen && Object.isFrozen(rawIndex);
			let built: (readonly number[])[] | undefined = canReuseIndex ? undefined : [];
			for (let slot = 0; slot < BUCKET_COUNT; slot += 1) {
				const expected = (bucketLists[slot] as number[]).sort((a, b) => a - b);
				const rawBucket =
					trustedFrozen && Array.isArray(rawIndex[slot])
						? (rawIndex[slot] as readonly unknown[])
						: dense(rawIndex[slot]);
				if (rawBucket.length !== expected.length) throw new TypeError("Chat shares lane index differs");
				for (let pos = 0; pos < expected.length; pos += 1) {
					if (Object.is(rawBucket[pos], -0) || integer(rawBucket[pos]) !== expected[pos])
						throw new TypeError("Chat shares lane index differs");
				}
				const chosen: readonly number[] =
					trustedFrozen && Object.isFrozen(rawBucket)
						? (rawBucket as readonly number[])
						: expected.length === 0
							? EMPTY_BUCKET
							: Object.freeze(expected);
				if (built === undefined) {
					if (chosen !== rawIndex[slot]) {
						built = rawIndex.slice(0, slot) as (readonly number[])[];
						built.push(chosen);
					}
				} else {
					built.push(chosen);
				}
			}
			frozenIndex = built === undefined ? (rawIndex as readonly (readonly number[])[]) : Object.freeze(built);
		} else {
			const unmatchedPriorProofs: LaneChunkProof[] = [];
			for (let pi = 0; pi < priorChunks.length; pi += 1) {
				const isMatched = useBitmask ? (matchedPriorMask & (1 << pi)) !== 0 : (matchedPrior as Uint8Array)[pi] === 1;
				if (isMatched) continue;
				if (unmatchedPriorProofs.length >= 4) return full();
				const pProof = laneChunkProofs.get(priorChunks[pi] as object);
				if (pProof === undefined) return full();
				unmatchedPriorProofs.push(pProof);
			}
			if (addedChunks.length > 4) return full();

			// Detect common single-change net hash diffs (append, head-evict, and head-evict + tail-append) to avoid
			// allocating 16 scratch bucket arrays and splicing unchanged hashes.
			let fastDiff = false;
			let singleRemove = -1;
			let singleAdd = -1;
			const uLen = unmatchedPriorProofs.length;
			const aLen = addedChunks.length;
			if (uLen === 0 && aLen === 0) {
				fastDiff = true;
			} else if (uLen === 0 && aLen === 1 && (addedChunks[0] as LaneChunkProof).hashes.length === 1) {
				singleAdd = (addedChunks[0] as LaneChunkProof).hashes[0] as number;
				fastDiff = true;
			} else if (uLen === 1 && aLen === 0 && (unmatchedPriorProofs[0] as LaneChunkProof).hashes.length === 1) {
				singleRemove = (unmatchedPriorProofs[0] as LaneChunkProof).hashes[0] as number;
				fastDiff = true;
			} else if (uLen === 1 && aLen === 1) {
				const oldH = (unmatchedPriorProofs[0] as LaneChunkProof).hashes;
				const newH = (addedChunks[0] as LaneChunkProof).hashes;
				if (newH.length === oldH.length + 1 && hashesMatchSlice(oldH, 0, newH, 0, oldH.length)) {
					singleAdd = newH[oldH.length] as number;
					fastDiff = true;
				} else if (newH.length + 1 === oldH.length && hashesMatchSlice(oldH, 1, newH, 0, newH.length)) {
					singleRemove = oldH[0] as number;
					fastDiff = true;
				} else if (
					newH.length === oldH.length &&
					oldH.length >= 1 &&
					hashesMatchSlice(oldH, 1, newH, 0, oldH.length - 1)
				) {
					const remH = oldH[0] as number;
					const addH = newH[newH.length - 1] as number;
					if (remH !== addH) {
						singleRemove = remH;
						singleAdd = addH;
					}
					fastDiff = true;
				}
			} else if (uLen === 2 && aLen === 2) {
				const old0 = (unmatchedPriorProofs[0] as LaneChunkProof).hashes;
				const new0 = (addedChunks[0] as LaneChunkProof).hashes;
				const old1 = (unmatchedPriorProofs[1] as LaneChunkProof).hashes;
				const new1 = (addedChunks[1] as LaneChunkProof).hashes;
				if (
					new0.length + 1 === old0.length &&
					hashesMatchSlice(old0, 1, new0, 0, new0.length) &&
					new1.length === old1.length + 1 &&
					hashesMatchSlice(old1, 0, new1, 0, old1.length)
				) {
					const remH = old0[0] as number;
					const addH = new1[old1.length] as number;
					if (remH !== addH) {
						singleRemove = remH;
						singleAdd = addH;
					}
					fastDiff = true;
				}
			} else if (uLen === 1 && aLen === 2) {
				const old0 = (unmatchedPriorProofs[0] as LaneChunkProof).hashes;
				const new0 = (addedChunks[0] as LaneChunkProof).hashes;
				const new1 = (addedChunks[1] as LaneChunkProof).hashes;
				if (new0.length + 1 === old0.length && hashesMatchSlice(old0, 1, new0, 0, new0.length) && new1.length === 1) {
					const remH = old0[0] as number;
					const addH = new1[0] as number;
					if (remH !== addH) {
						singleRemove = remH;
						singleAdd = addH;
					}
					fastDiff = true;
				}
			} else if (uLen === 2 && aLen === 1) {
				const old0 = (unmatchedPriorProofs[0] as LaneChunkProof).hashes;
				const old1 = (unmatchedPriorProofs[1] as LaneChunkProof).hashes;
				const new0 = (addedChunks[0] as LaneChunkProof).hashes;
				if (old0.length === 1 && new0.length === old1.length + 1 && hashesMatchSlice(old1, 0, new0, 0, old1.length)) {
					const remH = old0[0] as number;
					const addH = new0[old1.length] as number;
					if (remH !== addH) {
						singleRemove = remH;
						singleAdd = addH;
					}
					fastDiff = true;
				}
			}

			const canReuseIndex = trustedFrozen && Object.isFrozen(rawIndex);
			let built: (readonly number[])[] | undefined = canReuseIndex ? undefined : [];

			if (fastDiff) {
				const addSlot = singleAdd >= 0 ? singleAdd & 7 : -1;
				const remSlot = singleRemove >= 0 ? singleRemove & 7 : -1;
				const priorLaneProof = laneProofs.get(priorLane);
				if (priorLaneProof !== undefined) {
					indexRawBytes = priorLaneProof.indexRawBytes;
					indexItems = priorLaneProof.indexItems;
				}
				for (let slot = 0; slot < BUCKET_COUNT; slot += 1) {
					const priorBucket = priorLane[3][slot] as readonly number[];
					const rawSlot = rawIndex[slot];
					let chosen: readonly number[];
					if (slot !== addSlot && slot !== remSlot) {
						if (rawSlot === priorBucket) {
							chosen = priorBucket;
						} else if (sameBucket(rawSlot, priorBucket)) {
							chosen = trustedFrozen && Object.isFrozen(rawSlot) ? (rawSlot as readonly number[]) : priorBucket;
						} else {
							throw new TypeError("Chat shares lane index differs");
						}
					} else if (slot === addSlot && slot !== remSlot) {
						const rawBucket =
							trustedFrozen && Array.isArray(rawSlot) ? (rawSlot as readonly unknown[]) : dense(rawSlot);
						if (!verifyBucketSingleAdd(priorBucket, rawBucket, singleAdd)) {
							throw new TypeError("Chat shares lane index differs");
						}
						if (indexRawBytes >= 0) {
							indexRawBytes +=
								intWireBytes(singleAdd) + varintBytes(rawBucket.length) - varintBytes(priorBucket.length);
							indexItems += 2;
						}
						chosen =
							trustedFrozen && Object.isFrozen(rawBucket)
								? (rawBucket as readonly number[])
								: Object.freeze((rawBucket as readonly number[]).slice());
					} else if (slot === remSlot && slot !== addSlot) {
						const rawBucket =
							trustedFrozen && Array.isArray(rawSlot) ? (rawSlot as readonly unknown[]) : dense(rawSlot);
						if (!verifyBucketSingleRemove(priorBucket, rawBucket, singleRemove)) {
							throw new TypeError("Chat shares lane index differs");
						}
						if (indexRawBytes >= 0) {
							indexRawBytes +=
								-intWireBytes(singleRemove) + varintBytes(rawBucket.length) - varintBytes(priorBucket.length);
							indexItems -= 2;
						}
						chosen =
							trustedFrozen && Object.isFrozen(rawBucket)
								? (rawBucket as readonly number[])
								: rawBucket.length === 0
									? EMPTY_BUCKET
									: Object.freeze((rawBucket as readonly number[]).slice());
					} else {
						// Both remove and add fall in the same single slot.
						const expected = applyBucketDiff(priorBucket, [singleRemove], [singleAdd]);
						const rawBucket =
							trustedFrozen && Array.isArray(rawSlot) ? (rawSlot as readonly unknown[]) : dense(rawSlot);
						if (rawBucket.length !== expected.length) throw new TypeError("Chat shares lane index differs");
						for (let pos = 0; pos < expected.length; pos += 1) {
							if (Object.is(rawBucket[pos], -0) || integer(rawBucket[pos]) !== expected[pos])
								throw new TypeError("Chat shares lane index differs");
						}
						if (indexRawBytes >= 0) {
							indexRawBytes += intWireBytes(singleAdd) - intWireBytes(singleRemove);
						}
						chosen =
							trustedFrozen && Object.isFrozen(rawBucket)
								? (rawBucket as readonly number[])
								: expected.length === 0
									? EMPTY_BUCKET
									: Object.freeze(expected);
					}
					if (built === undefined) {
						if (chosen !== rawSlot) {
							built = rawIndex.slice(0, slot) as (readonly number[])[];
							built.push(chosen);
						}
					} else {
						built.push(chosen);
					}
				}
			} else {
				const removedBySlot: number[][] = Array.from({ length: BUCKET_COUNT }, () => []);
				const addedBySlot: number[][] = Array.from({ length: BUCKET_COUNT }, () => []);
				for (const pProof of unmatchedPriorProofs) {
					for (const hash of pProof.hashes) (removedBySlot[hash & 7] as number[]).push(hash);
				}
				for (const cp of addedChunks) {
					for (const hash of cp.hashes) (addedBySlot[hash & 7] as number[]).push(hash);
				}
				for (let slot = 0; slot < BUCKET_COUNT; slot += 1) {
					const priorBucket = priorLane[3][slot] as readonly number[];
					const rem = removedBySlot[slot] as number[];
					const add = addedBySlot[slot] as number[];
					const rawSlot = rawIndex[slot];
					let chosen: readonly number[];
					if (rem.length === 0 && add.length === 0) {
						if (rawSlot === priorBucket) {
							chosen = priorBucket;
						} else if (sameBucket(rawSlot, priorBucket)) {
							chosen = trustedFrozen && Object.isFrozen(rawSlot) ? (rawSlot as readonly number[]) : priorBucket;
						} else {
							throw new TypeError("Chat shares lane index differs");
						}
					} else {
						const expected = applyBucketDiff(priorBucket, rem, add);
						const rawBucket =
							trustedFrozen && Array.isArray(rawSlot) ? (rawSlot as readonly unknown[]) : dense(rawSlot);
						if (rawBucket.length !== expected.length) throw new TypeError("Chat shares lane index differs");
						for (let pos = 0; pos < expected.length; pos += 1) {
							if (Object.is(rawBucket[pos], -0) || integer(rawBucket[pos]) !== expected[pos])
								throw new TypeError("Chat shares lane index differs");
						}
						chosen =
							trustedFrozen && Object.isFrozen(rawBucket)
								? (rawBucket as readonly number[])
								: expected.length === 0
									? EMPTY_BUCKET
									: Object.freeze(expected);
					}
					if (built === undefined) {
						if (chosen !== rawSlot) {
							built = rawIndex.slice(0, slot) as (readonly number[])[];
							built.push(chosen);
						}
					} else {
						built.push(chosen);
					}
				}
			}
			frozenIndex = built === undefined ? (rawIndex as readonly (readonly number[])[]) : Object.freeze(built);
		}

		// Verify identity uniqueness for every fresh row via its verified hash bucket count (O(1) unless 32-bit collision).
		if (freshId0 !== undefined) {
			if (freshIds === undefined) {
				const count = countHashInBucket(frozenIndex[freshHash0 & 7] as readonly number[], freshHash0);
				if (count > 1) {
					let matches = 0;
					for (const chunk of frozenChunks) {
						for (const row of chunk) {
							if (row[0] === freshId0) matches += 1;
						}
					}
					if (matches !== 1) throw new TypeError("Chat shares identities repeat");
				}
			} else {
				for (const item of freshIds) {
					const count = countHashInBucket(frozenIndex[item.hash & 7] as readonly number[], item.hash);
					if (count > 1) {
						let matches = 0;
						for (const chunk of frozenChunks) {
							for (const row of chunk) {
								if (row[0] === item.id) matches += 1;
							}
						}
						if (matches !== 1) throw new TypeError("Chat shares identities repeat");
					}
				}
			}
		}

		const reuseLane =
			trustedFrozen && Object.isFrozen(rawLane) && frozenChunks === rawChunks && frozenIndex === rawIndex;
		const lane: ShippingChatLane = reuseLane
			? (rawLane as ShippingChatLane)
			: Object.freeze([author, laneCharge, frozenChunks, frozenIndex] as const);
		if (indexRawBytes < 0) indexRawBytes = laneIndexWireBytes(frozenIndex);
		if (indexItems < 0) indexItems = laneIndexItems(frozenIndex);
		const laneRawBytes = laneWireOverhead(laneCharge, frozenChunks.length, indexRawBytes) + laneChunksBytes;
		const laneItems = 1 + 4 + 2 + laneChunksItems + indexItems;
		const newLaneProof: LaneProof = {
			lane,
			author,
			charge: laneCharge,
			minSeq: laneMinSeq,
			maxSeq: laneMaxSeq,
			rowCount: laneRowCount,
			indexRawBytes,
			indexItems,
			rawBytes: laneRawBytes,
			items: laneItems,
		};
		if (
			!reuseLane &&
			rawLane !== null &&
			typeof rawLane === "object" &&
			Object.isFrozen(rawLane) &&
			laneProofs.get(rawLane)?.lane !== rawLane
		)
			laneProofs.set(rawLane, newLaneProof);
		laneProofs.set(lane, newLaneProof);
		previousAuthor = author;
		totalCharge += laneCharge;
		totalRawBytes += laneRawBytes;
		totalItems += laneItems;
		if (lanes === undefined) {
			if (lane !== rawLane) {
				lanes = rawLanes.slice(0, laneIdx) as ShippingChatLane[];
				lanes.push(lane);
			}
		} else {
			lanes.push(lane);
		}
	}

	if (freshSeqs !== undefined) {
		for (let i = 0; i < freshSeqs.length; i += 1) {
			for (let j = i + 1; j < freshSeqs.length; j += 1) {
				if (freshSeqs[i] === freshSeqs[j]) throw new TypeError("Chat shares sequence repeats");
			}
		}
	}
	if (totalCharge !== claimedTotal) throw new TypeError("Chat shares charges differ from the window");
	if (totalCharge > capacity.windowBytes) throw new TypeError("Chat shares window exceeds its budget");
	if (totalRawBytes + 8 > limitsFor(prior.version).maxBytes || totalItems + 64 > LIMITS.maxItems) return full();

	const frozenLanes: readonly ShippingChatLane[] =
		lanes === undefined ? (rawLanes as readonly ShippingChatLane[]) : Object.freeze(lanes);
	const frozenCharges: Readonly<{ total: number }> =
		trustedFrozen && Object.isFrozen(rawCharges)
			? (rawCharges as Readonly<{ total: number }>)
			: Object.freeze({ total: totalCharge });

	const result: ShippingChatSharesV6Wire =
		trustedFrozen &&
		Object.isFrozen(value) &&
		state.capacity === capacity &&
		frozenCharges === rawCharges &&
		frozenLanes === rawLanes
			? (value as ShippingChatSharesV6Wire)
			: Object.freeze({
					version: prior.version,
					capacity,
					charges: frozenCharges,
					lanes: frozenLanes,
					seq: stateSeq,
				});
	if (debugFull()) {
		const expected = full();
		if (!canonicalValuesEqual(expected, result, limitsFor(prior.version)))
			throw new Error("Chat shares capture continuation diverged from the full capture");
	}
	v6WireMap.set(result, result);
	return result;
}

/**
 * Row 183 / Vertical Slice H: the shares state's capture continued from a state this module captured.
 * @param prior - A state this module captured.
 * @param value - The untrusted next state.
 * @returns The captured, frozen state.
 */
export function continueShippingChatSharesCapture(
	prior: Readonly<{
		messages?: readonly ShippingChatMessage[];
		capacity: ShippingChatShares;
		lanes?: readonly ShippingChatLane[];
		seq?: number;
	}>,
	value: unknown
): ShippingChatSharesState {
	if (prior.capacity.version !== 2) {
		const version: 6 | 7 = prior.capacity.version === 4 ? 7 : 6;
		const priorWire =
			v6WireMap.get(prior as object) ??
			(prior.lanes !== undefined && prior.seq !== undefined
				? Object.freeze({
						version,
						capacity: prior.capacity,
						charges: Object.freeze({
							total: prior.lanes.reduce((sum, lane) => sum + lane[1], 0),
						}),
						lanes: prior.lanes,
						seq: prior.seq,
					})
				: undefined);
		if (priorWire !== undefined) return wrapV6State(continueSharedCaptureWire(priorWire, value));
		return restoreShippingChatSharesState(shippingChatSharesStateBytes(value, version), version);
	}
	const full = (): ShippingChatSharesState => restoreShippingChatSharesState(shippingChatSharesStateBytes(value, 5), 5);
	const state = record(value, ["version", "messages", "capacity"]);
	if (state.version !== 5 || !sameShares(state.capacity, prior.capacity)) return full();
	const rows = dense(state.messages);
	if (rows.length > LIMITS.maxItems || 64 + 8 * prior.capacity.allocations.length + 24 * rows.length > LIMITS.maxItems)
		return full();
	const priorMessages = prior.messages ?? [];
	const memo = sharesCaptureMemo(priorMessages);
	const messages: ShippingChatMessage[] = [];
	const sizes: number[] = [];
	const byIdentity = new Map<string, number>();
	let total = 0;
	for (const row of rows) {
		const captured = captureSharesMessage(row);
		const index = memo.byIdentity.get(identityOf(captured));
		const known = index === undefined ? undefined : priorMessages[index];
		const knownSize = index === undefined ? undefined : memo.sizes[index];
		let message: ShippingChatMessage;
		let size: number;
		if (
			known !== undefined &&
			knownSize !== undefined &&
			known.displayTimeMs === captured.displayTimeMs &&
			known.text === captured.text
		) {
			message = known;
			size = knownSize;
		} else {
			const bytes = encodeCanonical(captured);
			message = captureSharesMessage(decodeCanonical(bytes));
			if (compareBytes(encodeCanonical(message), bytes) !== 0)
				throw new TypeError("Chat shares state is not canonical");
			size = bytes.byteLength;
		}
		const identity = identityOf(message);
		if (byIdentity.has(identity)) throw new TypeError("Chat shares identities repeat");
		byIdentity.set(identity, messages.length);
		messages.push(message);
		sizes.push(size);
		total += size;
	}
	if (total > prior.capacity.windowBytes) throw new TypeError("Chat shares window exceeds its budget");
	if (emptySharesBytes(prior.capacity) + 2 + total > LIMITS.maxBytes) return full();
	const result: ShippingChatSharesState = Object.freeze({
		version: 5,
		messages: Object.freeze(messages),
		capacity: prior.capacity,
	});
	sharesCaptureMemos.set(result.messages, Object.freeze({ sizes: Object.freeze(sizes), byIdentity }));
	if (debugFull()) {
		const expected = full();
		if (!canonicalValuesEqual(expected, result, LIMITS))
			throw new Error("Chat shares capture continuation diverged from the full capture");
	}
	return result;
}

/**
 * @param value - Untrusted state.
 * @param expected - The version the caller's format holds; either when absent.
 * @returns Its exact canonical bytes.
 */
export function shippingChatSharesStateBytes(value: unknown, expected?: ShippingChatSharesStateVersion): Uint8Array {
	const existingV6 = value !== null && typeof value === "object" ? v6WireMap.get(value) : undefined;
	if (existingV6 !== undefined) {
		if (expected !== undefined && expected !== existingV6.version)
			throw new TypeError("Chat shares version is invalid");
		return encodeCanonical(existingV6, limitsFor(existingV6.version));
	}
	const version = claimedVersion(value, expected);
	if (version !== 5) return encodeCanonical(captureV6StateWire(value), limitsFor(version));
	return encodeCanonical(captureV5State(value), LIMITS);
}
/**
 * @param bytes - Exact canonical state bytes.
 * @param expected - The version the caller's format holds; either when absent.
 * @returns The captured state.
 */
export function restoreShippingChatSharesState(
	bytes: Uint8Array,
	expected?: ShippingChatSharesStateVersion
): ShippingChatSharesState {
	const decoded = decodeCanonical(bytes, limitsFor(expected ?? 7));
	const version = claimedVersion(decoded, expected);
	if (version !== 5) {
		const wire = captureV6StateWire(decoded);
		if (compareBytes(encodeCanonical(wire, limitsFor(version)), bytes) !== 0)
			throw new TypeError("Chat shares state is not canonical");
		return wrapV6State(wire);
	}
	const state = captureV5State(decoded);
	if (compareBytes(encodeCanonical(state, LIMITS), bytes) !== 0)
		throw new TypeError("Chat shares state is not canonical");
	return state;
}

interface ChatAcl {
	readonly bytes: Uint8Array;
	readonly digest: string;
	readonly epoch: number;
	readonly objectId: string;
	readonly members: ReadonlySet<string>;
	readonly admins: ReadonlySet<string>;
	/** Writers in author order. */
	readonly writers: readonly string[];
}
function readAcl(exactCanonicalLatchedAclBytes: Uint8Array): ChatAcl {
	const bytes = new Uint8Array(exactCanonicalLatchedAclBytes);
	// Canonical, sorted and well formed (the lifetime format's reader); it lists the Writers.
	const writers = shippingChatWriters(bytes);
	const acl = decodeCanonical(bytes) as Readonly<Record<string, unknown>>;
	const members = new Set<string>();
	const admins = new Set<string>();
	for (const value of dense(acl.members)) {
		const member = record(value, ["author", "finalityKey", "groups"]);
		members.add(member.author as string);
		if (dense(member.groups).includes("admin")) admins.add(member.author as string);
	}
	return Object.freeze({
		bytes,
		digest: hex(hashDomain("ts-drp/latched-acl/v3", bytes)),
		epoch: integer(acl.epoch),
		objectId: objectId(acl.objectId),
		members,
		admins,
		writers,
	});
}

// Existing members retain custody even after losing Writer. Departures free slots
// before the remaining writers are considered in canonical ACL order.
function shareQueue(
	capacity: ShippingChatShares,
	members: ReadonlySet<string>,
	writers: readonly string[]
): { retained: readonly ShippingChatShareRow[]; next: readonly string[]; overflow: readonly string[] } {
	const retained = capacity.allocations.filter(([author]) => members.has(author));
	const held = new Set(retained.map(([author]) => author));
	const waiting = writers.filter((author) => !held.has(author));
	const slots = holderLimit(stateVersionOf(capacity.version)) - retained.length;
	return { retained, next: waiting.slice(0, slots), overflow: waiting.slice(slots) };
}

export interface ChatShareTelemetry {
	readonly shareHoldersCount: number;
	readonly maxShareHolders: number;
	readonly unsharedWriters: readonly string[];
	readonly overflowWriters: readonly string[];
	readonly shareCapReached: boolean;
}

/**
 * Count installed shares, including custody rows retained by non-writers.
 * @param capacity - Current shares, absent before open and on lifetime or fixed-window rooms.
 * @param acl - Current latched ACL.
 * @returns Current occupancy and writers without installed shares.
 */
export function chatShareTelemetry(capacity: ShippingChatShares | undefined, acl: unknown): ChatShareTelemetry {
	const held = new Set(capacity?.allocations.map(([author]) => author));
	const maxShareHolders = capacity === undefined ? 0 : holderLimit(stateVersionOf(capacity.version));
	const members: unknown = acl && typeof acl === "object" ? Reflect.get(acl, "members") : undefined;
	const active = new Set<string>();
	const writers: string[] = [];
	if (capacity && acl && typeof acl === "object" && Array.isArray(members)) {
		for (const member of members) {
			if (!member || typeof member !== "object") continue;
			const author: unknown = Reflect.get(member, "author"),
				groups: unknown = Reflect.get(member, "groups");
			if (typeof author === "string") active.add(author);
			if (
				typeof author === "string" &&
				(Reflect.get(acl, "permissionless") === true || (Array.isArray(groups) && groups.includes("writer")))
			)
				writers.push(author);
		}
	}
	const overflowWriters = Object.freeze(capacity ? shareQueue(capacity, active, writers.sort()).overflow : []);
	return {
		overflowWriters,
		shareHoldersCount: held.size,
		maxShareHolders,
		unsharedWriters: Object.freeze(writers.filter((author) => !held.has(author))),
		shareCapReached: maxShareHolders > 0 && (held.size === maxShareHolders || overflowWriters.length > 0),
	};
}

/**
 * Sole NEW-genesis owner of the shares formats: a share from checkpoint 0 for each genesis Writer
 * (in author order up to the format limit). It grants no portable authentication.
 * @param input - The exact canonical genesis ACL, and the state version (5, artifact v5, unless
 * given; 6 or 7 for the lane formats).
 * @returns The exact canonical genesis state.
 */
export function createShippingChatSharesGenesisStateBytes(
	input: Readonly<{ exactCanonicalLatchedAclBytes: Uint8Array; version?: ShippingChatSharesStateVersion }>
): Uint8Array {
	const version = input.version ?? 5;
	const acl = readAcl(input.exactCanonicalLatchedAclBytes);
	const rows = acl.writers.slice(0, holderLimit(version)).map((author) => [author, 0] as const);
	const capacity = split(acl.objectId, rows, version);
	return shippingChatSharesStateBytes(
		version !== 5
			? { version, capacity, charges: { total: 0 }, lanes: [], seq: 1 }
			: { version: 5, messages: [], capacity },
		version
	);
}

/**
 * The share formula for a checkpoint: keep the row of every ACL member (Writer, or a member that
 * lost `writer` and keeps custody of its old work), add a row from the next checkpoint for each
 * Writer without one, in author order, while shares remain, drop rows of authors
 * absent from the ACL, and split the budget equally. It reads no messages, and it is idempotent:
 * applied to its own result it returns that result, so every share update admitted in a
 * checkpoint has the same content.
 * @param input - The current rows and the checkpoint's exact latched ACL.
 * @returns The rows for the checkpoint's share update.
 */
export function shareShippingChatWindow(
	input: Readonly<{ capacity: ShippingChatShares; exactCanonicalLatchedAclBytes: Uint8Array }>
): ShippingChatShares {
	const current = captureShares(input.capacity);
	const acl = readAcl(input.exactCanonicalLatchedAclBytes);
	if (acl.objectId !== current.basisObjectId) throw new TypeError("Chat shares basis differs from the ACL");
	const { retained, next } = shareQueue(current, acl.members, acl.writers);
	const rows: (readonly [string, number])[] = retained.map(([author, , since]) => [author, since] as const);
	for (const writer of next) rows.push([writer, acl.epoch + 1]);
	rows.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
	return split(current.basisObjectId, rows, stateVersionOf(current.version));
}

/**
 * The share update an admin's page issues in a checkpoint, or undefined when the rows already
 * match the checkpoint's ACL.
 * @param input - The current rows and the checkpoint's exact latched ACL.
 * @returns The `capacityAllocation` operation, bound to the checkpoint's epoch and ACL digest.
 */
export function shippingChatShareUpdate(
	input: Readonly<{ capacity: ShippingChatShares; exactCanonicalLatchedAclBytes: Uint8Array }>
): ShippingChatShareUpdate | undefined {
	const next = shareShippingChatWindow(input);
	if (sameValue(next, captureShares(input.capacity))) return undefined;
	const acl = readAcl(input.exactCanonicalLatchedAclBytes);
	return Object.freeze({ action: "capacityAllocation", capacity: next, epoch: acl.epoch, aclDigest: acl.digest });
}

/**
 * A window message's canonical record size (version 5 admission helper).
 * @param message - A captured message.
 * @returns Its canonical record bytes.
 */
function windowSize(message: ShippingChatMessage): number {
	return recordBytes(message);
}

/**
 * Reclaims lane heads while `total > capacity.windowBytes`: departed lanes first (lowest head `seq`), then
 * over-guarantee holder lanes (lowest head `seq`). Mutates the copied `lanes` array only at evicted lane slots,
 * keeping every untouched frozen lane, chunk, and bucket node intact.
 * @param lanes - Mutable copy of the lanes array.
 * @param capacity - Share record in force.
 * @param total - Starting total flat record bytes.
 * @returns Remaining total bytes.
 */
function reclaimV6Lanes(lanes: ShippingChatLane[], capacity: ShippingChatShares, total: number): number {
	const allocs = capacity.allocations;
	let currentTotal = total;
	while (currentTotal > capacity.windowBytes || (capacity.version === 4 && lanes.length > MAX_LANES_V7)) {
		let depIdx = -1;
		let depSeq = MAX_SAFE + 1;
		let surIdx = -1;
		let surSeq = MAX_SAFE + 1;
		let allocIdx = 0;
		for (let laneIdx = 0; laneIdx < lanes.length; laneIdx += 1) {
			const lane = lanes[laneIdx] as ShippingChatLane;
			const author = lane[0];
			while (allocIdx < allocs.length && (allocs[allocIdx] as ShippingChatShareRow)[0] < author) allocIdx += 1;
			const headSeq = ((lane[2][0] as ShippingChatLaneChunk)[0] as ShippingChatLaneRow)[3];
			const alloc = allocs[allocIdx];
			if (alloc !== undefined && alloc[0] === author) {
				if (lane[1] > alloc[1] && headSeq < surSeq) {
					surSeq = headSeq;
					surIdx = laneIdx;
				}
			} else if (headSeq < depSeq) {
				depSeq = headSeq;
				depIdx = laneIdx;
			}
		}
		const victimIdx = depIdx >= 0 ? depIdx : surIdx;
		if (victimIdx < 0) throw new TypeError("Chat shares window cannot fit");
		const victim = lanes[victimIdx] as ShippingChatLane;
		const removed = (victim[2][0] as ShippingChatLaneChunk)[0] as ShippingChatLaneRow;
		const bytes = flatRecordBytes(removed[0], removed[1], removed[2]);
		currentTotal -= bytes;
		const nextCharge = victim[1] - bytes;
		const nextRows = removeFromChunks(victim[2], 0, 0);
		if (nextRows.length === 0) {
			lanes.splice(victimIdx, 1);
		} else {
			lanes[victimIdx] = Object.freeze([
				victim[0],
				nextCharge,
				nextRows,
				removeFromIndex(victim[3], hashId(removed[0])),
			] as const);
		}
	}
	return currentTotal;
}

/**
 * Applies one admission step (`message` or `update`) to a proved v6 wire state, returning a new frozen v6 wire state
 * sharing every untouched lane, chunk, and bucket node (O(1) in the window size).
 * @param state - Current v6 wire state.
 * @param step - Message or share update step.
 * @returns Next v6 wire state.
 */
function applyV6Step(state: ShippingChatSharesV6Wire, step: Step): ShippingChatSharesV6Wire {
	if (step.kind === "update") {
		if (state.charges.total <= step.capacity.windowBytes) {
			return Object.freeze({
				version: state.version,
				capacity: step.capacity,
				charges: state.charges,
				lanes: state.lanes,
				seq: state.seq,
			});
		}
		const lanes = [...state.lanes];
		const total = reclaimV6Lanes(lanes, step.capacity, state.charges.total);
		return Object.freeze({
			version: state.version,
			capacity: step.capacity,
			charges: Object.freeze({ total }),
			lanes: Object.freeze(lanes),
			seq: state.seq,
		});
	}
	const message = step.message;
	if (state.seq >= MAX_SAFE) throw new TypeError("Chat shares sequence exhausted");
	const hash = hashId(message.clientOperationId);
	const lanePos = findLane(state.lanes, message.author);
	if (lanePos >= 0) {
		const lane = state.lanes[lanePos] as ShippingChatLane;
		if (indexHas(lane[3], hash)) {
			const chunks = lane[2];
			for (let ci = 0; ci < chunks.length; ci += 1) {
				const chunk = chunks[ci] as ShippingChatLaneChunk;
				for (let ri = 0; ri < chunk.length; ri += 1) {
					const prior = chunk[ri] as ShippingChatLaneRow;
					if (prior[0] === message.clientOperationId) {
						const refreshedRow: ShippingChatLaneRow = Object.freeze([prior[0], prior[1], prior[2], state.seq] as const);
						const refreshed = appendToChunks(removeFromChunks(chunks, ci, ri), refreshedRow);
						const nextLanes = [...state.lanes];
						nextLanes[lanePos] = Object.freeze([lane[0], lane[1], refreshed, lane[3]] as const);
						return Object.freeze({
							version: state.version,
							capacity: state.capacity,
							charges: state.charges,
							lanes: Object.freeze(nextLanes),
							seq: state.seq + 1,
						});
					}
				}
			}
		}
	}
	const bytes = flatRecordBytes(message.clientOperationId, message.displayTimeMs, message.text);
	if (state.version === 7) {
		const share = state.capacity.allocations.find(([author]) => author === message.author);
		if (share === undefined || bytes > share[1]) throw new TypeError("Chat message exceeds the current share");
	}
	const row: ShippingChatLaneRow = Object.freeze([
		message.clientOperationId,
		message.displayTimeMs,
		message.text,
		state.seq,
	] as const);
	const nextLanes = [...state.lanes];
	if (lanePos >= 0) {
		const lane = nextLanes[lanePos] as ShippingChatLane;
		nextLanes[lanePos] = Object.freeze([
			lane[0],
			lane[1] + bytes,
			appendToChunks(lane[2], row),
			insertIntoIndex(lane[3], hash),
		] as const);
	} else {
		const insertAt = -lanePos - 1;
		nextLanes.splice(
			insertAt,
			0,
			Object.freeze([
				message.author,
				bytes,
				Object.freeze([Object.freeze([row])]),
				insertIntoIndex(EMPTY_INDEX, hash),
			] as const)
		);
	}
	const total = reclaimV6Lanes(nextLanes, state.capacity, state.charges.total + bytes);
	return Object.freeze({
		version: state.version,
		capacity: state.capacity,
		charges: Object.freeze({ total }),
		lanes: Object.freeze(nextLanes),
		seq: state.seq + 1,
	});
}

/**
 * The admission policy's account of a window (row 183 amendment, admission): the window's total canonical record
 * bytes, each author's bytes, and the identities it holds. It moves by each applied step's delta; the debug
 * cross-check (`TS_DRP_DEBUG_PROJECTION_FOLD=1` or `TS_DRP_DEBUG_BLUEPRINT_PERSISTENT=1`) compares it with a full
 * recomputation.
 */
interface WindowAccount {
	total: number;
	readonly charges: Map<string, number>;
	readonly identities: Set<string>;
}
function accountOf(messages: readonly ShippingChatMessage[]): WindowAccount {
	const account: WindowAccount = { total: 0, charges: new Map(), identities: new Set() };
	for (const message of messages) {
		const bytes = windowSize(message);
		account.total += bytes;
		account.charges.set(message.author, (account.charges.get(message.author) ?? 0) + bytes);
		account.identities.add(identityOf(message));
	}
	return account;
}
function cloneAccount(account: WindowAccount): WindowAccount {
	return { total: account.total, charges: new Map(account.charges), identities: account.identities };
}
function checkAccount(messages: readonly ShippingChatMessage[], account: WindowAccount, owned: boolean): void {
	if (!debugFull()) return;
	let total = 0;
	const charges = new Map<string, number>();
	for (const message of messages) {
		const bytes = recordBytes(message);
		total += bytes;
		charges.set(message.author, (charges.get(message.author) ?? 0) + bytes);
	}
	// The account holds exactly the window's authors (an author whose rows all left is dropped, so the account never
	// grows with the room's history), and the committed account exactly the window's identities.
	if (
		total !== account.total ||
		charges.size !== account.charges.size ||
		[...charges].some(([author, bytes]) => account.charges.get(author) !== bytes) ||
		(owned &&
			(account.identities.size !== messages.length ||
				messages.some((message) => !account.identities.has(identityOf(message)))))
	)
		throw new Error("Chat shares admission account diverged from the window");
}

/**
 * The reducer's reclaim rule, mirrored for the admission policy's own view of the window (the
 * joined-state check only). The compiled reducer remains the only owner of the replicated state.
 * The account carries the window's charges, so a step reads only the messages it removes (and scans
 * for the oldest departed or surplus message only while the window is over budget).
 * @param messages - The window, mutated in place.
 * @param capacity - The rows in force.
 * @param account - The window's account, moved in place.
 * @param owned - Whether `account.identities` may be changed (the committed account), or is shared.
 */
function reclaim(
	messages: ShippingChatMessage[],
	capacity: ShippingChatShares,
	account: WindowAccount,
	owned: boolean
): void {
	const guarantees = new Map(capacity.allocations.map(([author, guarantee]) => [author, guarantee]));
	while (account.total > capacity.windowBytes) {
		let holders = 0;
		for (const [author] of capacity.allocations) holders += account.charges.get(author) ?? 0;
		let index = account.total > holders ? messages.findIndex((message) => !guarantees.has(message.author)) : -1;
		if (index < 0)
			index = messages.findIndex(
				(message) => (account.charges.get(message.author) ?? 0) > (guarantees.get(message.author) ?? 0)
			);
		if (index < 0) throw new TypeError("Chat shares window cannot fit");
		const [removed] = messages.splice(index, 1) as [ShippingChatMessage];
		const bytes = windowSize(removed);
		account.total -= bytes;
		const left = (account.charges.get(removed.author) ?? 0) - bytes;
		if (left === 0) account.charges.delete(removed.author);
		else account.charges.set(removed.author, left);
		if (owned) account.identities.delete(identityOf(removed));
	}
}
function applyMessage(
	messages: ShippingChatMessage[],
	capacity: ShippingChatShares,
	message: ShippingChatMessage,
	account: WindowAccount,
	owned: boolean,
	maybeHeld: boolean
): void {
	// Only an identity the window may hold (the account's, or one this reservation placed) is looked up.
	const held = maybeHeld ? messages.findIndex((row) => identityOf(row) === identityOf(message)) : -1;
	if (held >= 0) {
		messages.push(...messages.splice(held, 1));
		return;
	}
	messages.push(message);
	const bytes = windowSize(message);
	account.total += bytes;
	account.charges.set(message.author, (account.charges.get(message.author) ?? 0) + bytes);
	if (owned) account.identities.add(identityOf(message));
	reclaim(messages, capacity, account, owned);
}

/**
 * A state of the given version over a window and share record (version 6 with the account's charges), for the
 * admission policy's joined-state check.
 * @param version - The room's state version.
 * @param messages - The window.
 * @param capacity - The rows in force.
 * @param account - The window's account.
 * @returns The state record.
 */
function sharesState(
	version: ShippingChatSharesStateVersion,
	messages: readonly ShippingChatMessage[],
	capacity: ShippingChatShares,
	account: WindowAccount
): ShippingChatSharesState {
	if (version === 5) return { version, messages, capacity };
	const byHolder = capacity.allocations.map(([author]) => account.charges.get(author) ?? 0);
	return { version, messages, capacity, charges: { total: account.total, byHolder } };
}

interface EpochEntry {
	readonly message: ShippingChatMessage;
	readonly bytes: Uint8Array;
	committed: boolean;
	owners: number;
}
type Step =
	| Readonly<{ kind: "message"; message: ShippingChatMessage }>
	| Readonly<{ kind: "update"; capacity: ShippingChatShares }>;

/**
 * One exact native reservation owner per checkpoint. Writer identity, signatures and causal order
 * stay native. A holder whose row is in the checkpoint's base (from an earlier checkpoint) may add
 * at most the allowance in canonical message bytes within the checkpoint (distinct identities,
 * exact retries of window messages included). Each allowance fits its holder's base guarantee. A share update is
 * admitted from an admin, for this checkpoint's epoch and ACL, with exactly the formula's rows;
 * the formula reads no messages and is idempotent, so the result never depends on order, and
 * journal replay and the creator's closed-postimage transcript check accept what was admitted.
 * @param input - The native policy context and the exact genesis state.
 * @returns The admission policy.
 */
export function createShippingChatSharesAdmissionPolicy(
	input: Readonly<{
		aclDigest: string;
		epoch: number;
		exactCanonicalLatchedAclBytes?: Uint8Array;
		authenticatedApplicationStateBytes?: Uint8Array;
		authenticatedClosedApplicationStateBytes?: Uint8Array;
		authenticatedSettlementFrontiers?: unknown;
		exactCanonicalGenesisStateBytes: Uint8Array;
	}>
): V3OperationAdmissionPolicy {
	if (input.exactCanonicalLatchedAclBytes === undefined)
		throw new TypeError("Chat shares require the native-selected current ACL");
	const acl = readAcl(input.exactCanonicalLatchedAclBytes);
	if (acl.digest !== input.aclDigest || acl.epoch !== input.epoch) throw new TypeError("Chat shares ACL scope differs");
	// The room's format: its genesis state's version; every base must hold the same one.
	const version = restoreShippingChatSharesState(input.exactCanonicalGenesisStateBytes).version;
	const closedPostimage =
		input.authenticatedClosedApplicationStateBytes === undefined
			? undefined
			: restoreShippingChatSharesState(input.authenticatedClosedApplicationStateBytes, version);
	const baseBytes =
		input.authenticatedApplicationStateBytes ??
		input.authenticatedClosedApplicationStateBytes ??
		input.exactCanonicalGenesisStateBytes;
	const baseV6Wire = version !== 5 ? restoreV6Wire(baseBytes, version) : undefined;
	const base = baseV6Wire !== undefined ? wrapV6State(baseV6Wire) : restoreShippingChatSharesState(baseBytes, version);
	// Who may add work in this checkpoint: rows of its base from an earlier checkpoint. (In the
	// creator's check over the closed postimage, rows added in this checkpoint carry the next one.)
	const holders = new Map(base.capacity.allocations.map((row) => [row[0], row]));
	const ceiling =
		version === 7 ? shippingChatSharesAllowanceBytes(base.capacity.basisObjectId, 6) : base.capacity.allowanceBytes;
	// The only share update this checkpoint admits.
	let updateRows: ShippingChatShares | undefined;
	let updateBytes: Uint8Array | undefined;
	const expectedUpdate = (): Readonly<{ rows: ShippingChatShares; bytes: Uint8Array }> => {
		updateRows ??= shareShippingChatWindow({ capacity: base.capacity, exactCanonicalLatchedAclBytes: acl.bytes });
		updateBytes ??= encodeCanonical(updateRows);
		return { rows: updateRows, bytes: updateBytes };
	};
	const update = (operation: unknown, author: string | undefined): ShippingChatShares => {
		const candidate = record(operation, ["action", "capacity", "epoch", "aclDigest"]);
		if (
			candidate.action !== "capacityAllocation" ||
			candidate.epoch !== input.epoch ||
			candidate.aclDigest !== input.aclDigest ||
			author === undefined ||
			!acl.admins.has(author)
		)
			throw new TypeError("Chat share update is not this checkpoint's admin update");
		const expected = expectedUpdate();
		if (compareBytes(expected.bytes, encodeCanonical(candidate.capacity, OPERATION_LIMITS)) !== 0)
			throw new TypeError("Chat share update rows differ from the formula");
		return expected.rows;
	};
	let capacity = base.capacity;
	let updated = false;
	// The authenticated base window's messages by identity (conflicts and exact retries; bytes encoded on a match).
	let held = new Map(base.messages.map((message) => [identityOf(message), message]));
	const heldBytes = (key: string): Uint8Array | undefined => {
		const message = held.get(key);
		return message === undefined ? undefined : encodeCanonical(message);
	};
	// Version 6: persistent chunked lanes state (O(1) reserve & commit). Version 5: flat window + account.
	let v6State: ShippingChatSharesV6Wire | undefined = baseV6Wire;
	let window = version === 5 ? [...base.messages] : [];
	let account =
		version === 5 ? accountOf(window) : { total: 0, charges: new Map<string, number>(), identities: new Set<string>() };
	// Every identity reserved in this checkpoint, pending or committed, and each author's checkpoint charge: the bytes
	// of its entries, moved when an entry is created or removed (row 183 amendment, admission), so the allowance check
	// reads one number instead of every reservation made so far in the checkpoint.
	const entries = new Map<string, EpochEntry>();
	const checkpointCharges = new Map<string, number>();
	const charge = (author: string, bytes: number): void => {
		const next = (checkpointCharges.get(author) ?? 0) + bytes;
		if (next === 0) checkpointCharges.delete(author);
		else checkpointCharges.set(author, next);
	};
	const checkCharges = (): void => {
		if (!debugFull()) return;
		const full = new Map<string, number>();
		for (const entry of entries.values())
			full.set(entry.message.author, (full.get(entry.message.author) ?? 0) + entry.bytes.byteLength);
		if (
			full.size !== checkpointCharges.size ||
			[...full].some(([author, bytes]) => checkpointCharges.get(author) !== bytes)
		)
			throw new Error("Chat shares checkpoint charges diverged from the checkpoint's entries");
	};
	const fresh = (commit: () => void, release: () => void = () => undefined): V3OperationAdmissionReservation =>
		Object.freeze({
			kind: "fresh",
			commit: () => {
				commit();
				return "committed";
			},
			release,
		});
	return Object.freeze({
		reserve(
			operation: Readonly<Record<string, unknown>>,
			context?: Readonly<{ author: string }>
		): V3OperationAdmissionReservation {
			try {
				canonicalWidth(operation, OPERATION_LIMITS);
				if (operation.action === "causalJoin") {
					if (operation.capacity !== undefined && !sameValue(operation.capacity, capacity)) return rejected();
					return fresh(() => undefined);
				}
				if (operation.action === "acl" || operation.action === "migrationActivation") return fresh(() => undefined);
				if (operation.action === "migrationRecord") {
					const recordValue = operation.record as Readonly<Record<string, unknown>>;
					if (recordValue?.version !== 2) return rejected();
					// Only a state of the room's own version is inherited: any other is refused here
					// and by the reducer, so no room changes format.
					const inherited = captureShippingChatSharesState(recordValue.applicationState, version);
					// The room wrapper independently authenticates exact source/target and prefix
					// membership. This does not grant ordinary author admission.
					if (held.size !== 0 || entries.size !== 0 || updated) {
						const exactClosedInheritance =
							closedPostimage !== undefined &&
							sameValue(inherited.capacity, closedPostimage.capacity) &&
							inherited.messages.every((message) => {
								const retained = heldBytes(identityOf(message));
								return retained !== undefined && compareBytes(retained, encodeCanonical(message)) === 0;
							});
						return exactClosedInheritance ? fresh(() => undefined) : rejected();
					}
					let released = false;
					return fresh(
						() => {
							if (released) throw new TypeError("Chat shares inheritance was released");
							capacity = inherited.capacity;
							if (version !== 5) {
								v6State = v6WireMap.get(inherited) ?? captureV6StateWire(recordValue.applicationState);
							} else {
								window = [...inherited.messages];
								account = accountOf(window);
							}
							held = new Map(inherited.messages.map((message) => [identityOf(message), message]));
						},
						() => {
							released = true;
						}
					);
				}
				const author = context?.author;
				if (typeof author !== "string" || !AUTHOR.test(author)) return rejected();
				let operations: readonly unknown[] = [operation];
				if (operation.action === "applicationBatch") {
					const outer = record(operation, ["action", "batch"]),
						batch = record(outer.batch, ["version", "entries"]),
						values = dense(batch.entries);
					if (batch.version !== 1 || values.length < 2 || values.length > 16) return rejected();
					let previous = -1;
					operations = values.map((value) => {
						const entry = record(value, ["logicalTime", "operation"]),
							time = integer(entry.logicalTime);
						if (time <= previous) throw new TypeError("Chat batch order is invalid");
						previous = time;
						return entry.operation;
					});
				}
				const steps: Step[] = [];
				const planned = new Map<string, Readonly<{ message: ShippingChatMessage; bytes: Uint8Array }>>();
				for (const value of operations) {
					if (Reflect.get(value as object, "action") === "capacityAllocation") {
						steps.push({ kind: "update", capacity: update(value, author) });
						continue;
					}
					const command = captureShippingChatOperation(value, author),
						message: ShippingChatMessage = Object.freeze({
							author,
							clientOperationId: command.clientOperationId,
							displayTimeMs: command.displayTimeMs,
							text: command.text,
						}),
						key = identityOf(message),
						bytes = encodeCanonical(message),
						prior = planned.get(key)?.bytes ?? entries.get(key)?.bytes ?? heldBytes(key);
					if (prior !== undefined && compareBytes(prior, bytes) !== 0) return Object.freeze({ kind: "conflict" });
					planned.set(key, { message, bytes });
					steps.push({ kind: "message", message });
				}
				if (planned.size > 0) {
					// Only a holder whose row is in this checkpoint's base adds messages.
					const holder = holders.get(author);
					if (holder === undefined || holder[2] > input.epoch) return rejected("capacity");
					// This checkpoint's charge: every distinct identity of this author reserved in the
					// checkpoint (pending or committed), exact retries of window messages included. The
					// carried charge holds the entries' part; the reservation adds its identities new to it.
					checkCharges();
					let used = checkpointCharges.get(author) ?? 0;
					for (const [key, value] of planned) if (!entries.has(key)) used += value.bytes.byteLength;
					if (used > Math.min(holder[1], ceiling)) return rejected("capacity");
				}
				// The joined window (committed work plus this reservation) passes the state check under LIMITS before
				// anything is admitted. For version 6, persistent chunked lanes keep reserve and commit O(1) in the
				// window size (and debugFull cross-checks against the full canonical capture).
				let previewV6Base: ShippingChatSharesV6Wire | undefined;
				let previewV6Next: ShippingChatSharesV6Wire | undefined;
				if (v6State !== undefined) {
					previewV6Base = v6State;
					let candidate = v6State;
					for (const step of steps) candidate = applyV6Step(candidate, step);
					previewV6Next =
						candidate.capacity === v6State.capacity
							? continueSharedCaptureWire(v6State, candidate, true)
							: captureV6StateWire(candidate, true);
				} else {
					const joined = [...window];
					const joinedAccount = cloneAccount(account);
					const placed = new Set<string>();
					let joinedCapacity = capacity;
					for (const step of steps) {
						if (step.kind === "update") {
							joinedCapacity = step.capacity;
							reclaim(joined, joinedCapacity, joinedAccount, false);
						} else {
							const key = identityOf(step.message);
							applyMessage(
								joined,
								joinedCapacity,
								step.message,
								joinedAccount,
								false,
								account.identities.has(key) || placed.has(key)
							);
							placed.add(key);
						}
					}
					checkAccount(joined, joinedAccount, false);
					const joinedState = sharesState(version, joined, joinedCapacity, joinedAccount);
					captureShippingChatSharesState(joinedState, version);
				}
				const owned = [...planned].map(([key, value]) => {
					let entry = entries.get(key);
					if (entry === undefined) {
						entry = { message: value.message, bytes: value.bytes, committed: false, owners: 0 };
						entries.set(key, entry);
						charge(entry.message.author, entry.bytes.byteLength);
					}
					entry.owners++;
					return [key, entry] as const;
				});
				let released = false;
				return fresh(
					() => {
						if (released) throw new TypeError("Chat shares reservation was released");
						for (const [, entry] of owned) entry.committed = true;
						if (v6State !== undefined) {
							for (const step of steps) {
								if (step.kind === "update") {
									capacity = step.capacity;
									updated = true;
								}
							}
							if (v6State === previewV6Base && previewV6Next !== undefined) {
								v6State = previewV6Next;
							} else {
								const prior = v6State;
								let next = prior;
								for (const step of steps) next = applyV6Step(next, step);
								v6State =
									next.capacity === prior.capacity
										? continueSharedCaptureWire(prior, next, true)
										: captureV6StateWire(next, true);
							}
						} else {
							for (const step of steps) {
								if (step.kind === "update") {
									capacity = step.capacity;
									updated = true;
									reclaim(window, capacity, account, true);
								} else
									applyMessage(
										window,
										capacity,
										step.message,
										account,
										true,
										account.identities.has(identityOf(step.message))
									);
							}
							checkAccount(window, account, true);
						}
					},
					() => {
						if (released) return;
						released = true;
						for (const [key, entry] of owned) {
							entry.owners--;
							if (!entry.committed && entry.owners === 0) {
								entries.delete(key);
								charge(entry.message.author, -entry.bytes.byteLength);
							}
						}
						checkCharges();
					}
				);
			} catch {
				return rejected();
			}
		},
	});
}

/**
 * The application's identity for a displaced operation: a message's client operation id, or a
 * share update's checkpoint and ACL (`capacity:<epoch>:<aclDigest>`), so a share update that
 * misses its checkpoint expires instead of ending its author's session.
 * @param operation - A batchable operation.
 * @returns Its identity.
 */
function displacedOperationIdentity(operation: Readonly<Record<string, unknown>>): string {
	if (operation.action === "capacityAllocation") {
		const epoch = operation.epoch,
			digest = operation.aclDigest;
		if (
			typeof epoch !== "number" ||
			!Number.isSafeInteger(epoch) ||
			epoch < 0 ||
			typeof digest !== "string" ||
			!DIGEST.test(digest)
		)
			throw new TypeError("Chat share update identity is invalid");
		return `capacity:${epoch === 0 ? 0 : epoch}:${digest}`;
	}
	const id = operation.clientOperationId;
	if (operation.action !== "message" || typeof id !== "string" || !CLIENT_OPERATION_ID.test(id))
		throw new TypeError("Chat identity is invalid");
	return id;
}

/**
 * The shares application: one genuine compiled kernel per format; the native policy owns
 * per-checkpoint admission and the share-update check.
 * @param input - The shares catalog, its digest and the exact genesis ACL.
 * @param readResourceBases - Track Q's exact catalog-entry and material check for the ordinary
 * resource bound reader (v3-chat-application.ts `resourceBoundBases`).
 * @returns The room application.
 */
export async function createShippingChatSharesApplication(
	input: Readonly<{
		catalog: TrustedBlueprintCatalog;
		blueprintDigest: string;
		exactCanonicalGenesisLatchedAclBytes: Uint8Array;
	}>,
	readResourceBases: ShippingChatResourceBoundBases
): Promise<ShippingChatApplication> {
	const catalog = input.catalog,
		blueprintDigest = input.blueprintDigest;
	const resolved = catalog.resolve(blueprintDigest);
	if (
		resolved.artifactId !== SHIPPING_CHAT_SHARES_ARTIFACT_ID &&
		resolved.artifactId !== SHIPPING_CHAT_SHARED_ARTIFACT_ID &&
		resolved.artifactId !== SHIPPING_CHAT_V7_ARTIFACT_ID
	)
		throw new TypeError("shipping Chat shares artifact differs");
	// Every artifact signs its own state and capacity versions.
	const version: ShippingChatSharesStateVersion =
		resolved.artifactId === SHIPPING_CHAT_V7_ARTIFACT_ID
			? 7
			: resolved.artifactId === SHIPPING_CHAT_SHARED_ARTIFACT_ID
				? 6
				: 5;
	const genesisBytes = createShippingChatSharesGenesisStateBytes({
		exactCanonicalLatchedAclBytes: new Uint8Array(input.exactCanonicalGenesisLatchedAclBytes),
		version,
	});
	const restoreWire = (bytes: Uint8Array): ShippingChatSharesV6Wire | ShippingChatSharesState =>
		version !== 5 ? restoreV6Wire(bytes, version) : restoreShippingChatSharesState(bytes, 5);
	const genesis = restoreWire(genesisBytes);
	const projectionWireStates = new WeakMap<ShippingChatProjection, ShippingChatSharesV6Wire>();
	const EMPTY_LIST: readonly never[] = Object.freeze([]);
	const projectionOfV6 = (wire: ShippingChatSharesV6Wire, epoch: number): ShippingChatProjection => {
		let merged: readonly ShippingChatMessage[] | undefined;
		const projection: Record<string, unknown> = {
			capacity: wire.capacity,
			charges: wire.charges,
			lanes: wire.lanes,
			seq: wire.seq,
			transportPeerAuthors: EMPTY_LIST,
			writerAuthors: EMPTY_LIST,
			epoch,
		};
		Object.defineProperty(projection, "messages", {
			enumerable: true,
			configurable: false,
			get(): readonly ShippingChatMessage[] {
				merged ??= mergeLanesMessages(wire.lanes);
				return merged;
			},
		});
		const frozen = Object.freeze(projection) as unknown as ShippingChatProjection;
		projectionWireStates.set(frozen, wire);
		return frozen;
	};
	const projectionOf = (window: ShippingChatSharesState, epoch: number): ShippingChatProjection =>
		Object.freeze({
			messages: window.messages,
			capacity: window.capacity,
			transportPeerAuthors: EMPTY_LIST,
			writerAuthors: EMPTY_LIST,
			epoch,
		});
	const stateOf = (projection: ShippingChatProjection): ShippingChatSharesV6Wire | ShippingChatSharesState => {
		if (version !== 5) {
			const known = projectionWireStates.get(projection);
			if (known !== undefined) return known;
			if (projection.lanes !== undefined && projection.seq !== undefined && projection.charges !== undefined) {
				return {
					version,
					capacity: projection.capacity as ShippingChatShares,
					charges: { total: projection.charges.total },
					lanes: projection.lanes,
					seq: projection.seq,
				};
			}
			return shippingChatV6LanesState({
				messages: projection.messages,
				capacity: projection.capacity as ShippingChatShares,
			});
		}
		return { version: 5, messages: projection.messages, capacity: projection.capacity as ShippingChatShares };
	};
	const admission = prepareBlueprintAdmission({
		canonicalBlueprintPackageBytes: resolved.canonicalBlueprintPackageBytes,
		expectedBlueprintDigest: blueprintDigest,
	});
	const runtime = await prepareBlueprintRuntime({
		preparedBlueprintAdmission: admission,
		canonicalBlueprintPackageBytes: resolved.canonicalBlueprintPackageBytes,
		expectedBlueprintDigest: blueprintDigest,
		exactArtifactBytes: resolved.exactArtifactBytes,
	});
	// Admission, projection and migration all capture under the format's ceiling.
	// Quote that same bound only for authenticated, canonical bases of this format.
	const resourceCatalog: ResourceCatalog = Object.freeze({
		blueprintDigest: resolved.blueprintDigest,
		artifactId: resolved.artifactId,
		artifactDigest: resolved.artifactDigest,
		catalogDigest: resolved.evidence.catalogDigest,
		runtimeProfile: resolved.runtimeProfile,
		exactArtifactBytes: resolved.exactArtifactBytes.slice(),
		canonicalBlueprintPackageBytes: resolved.canonicalBlueprintPackageBytes.slice(),
	});
	const resourceBound = shippingChatCeilingResourceBound((value, projection) => {
		const bases = readResourceBases(value, resourceCatalog, projection);
		if (bases === undefined) return false;
		// Only authenticated states of this format: captured, canonical, within the ceiling.
		for (const base of bases) restoreWire(base);
		return true;
	}, limitsFor(version));
	const readOrdinaryApplicationResourceBound = resourceBound.reader;
	const projector = shippingChatProjector<ShippingChatProjection>({
		blueprintDigest,
		runtime,
		genesis,
		restore: restoreWire,
		finish: (state, epoch) => {
			if (version !== 5) {
				const wire = captureV6StateWire(state, state !== null && typeof state === "object" && Object.isFrozen(state));
				if (wire.version !== version) throw new TypeError("Chat shares version differs");
				const bytes = encodeCanonical(wire, limitsFor(version));
				if (!canonicalValuesEqual(decodeCanonical(bytes, limitsFor(version)), wire, limitsFor(version)))
					throw new TypeError("Chat shares state is not canonical");
				return projectionOfV6(wire, epoch);
			}
			return projectionOf(restoreShippingChatSharesState(shippingChatSharesStateBytes(state, 5), 5), epoch);
		},
		continueFinish: (prior, state, epoch) => {
			if (version !== 5) {
				const priorWire = projectionWireStates.get(prior);
				const wire =
					priorWire !== undefined
						? continueSharedCaptureWire(
								priorWire,
								state,
								state !== null && typeof state === "object" && Object.isFrozen(state)
							)
						: restoreV6Wire(shippingChatSharesStateBytes(state, version), version);
				return projectionOfV6(wire, epoch);
			}
			return projectionOf(
				continueShippingChatSharesCapture(
					{ messages: prior.messages, capacity: prior.capacity as ShippingChatShares },
					state
				),
				epoch
			);
		},
		stateOf,
		epochOf: (projection) => projection.epoch ?? 0,
	});
	return Object.freeze({
		catalog,
		readOrdinaryApplicationResourceBound,
		createGenesisApplicationStateBytes(
			context: Readonly<{ objectId: string; exactCanonicalLatchedAclBytes: Uint8Array }>
		): Uint8Array {
			const acl = decodeCanonical(context.exactCanonicalLatchedAclBytes);
			if (typeof acl !== "object" || acl === null || Reflect.get(acl, "objectId") !== context.objectId)
				throw new TypeError("Chat signed genesis object differs");
			return createShippingChatSharesGenesisStateBytes({
				exactCanonicalLatchedAclBytes: new Uint8Array(context.exactCanonicalLatchedAclBytes),
				version,
			});
		},
		canonicalBlueprintPackageBytes: resolved.canonicalBlueprintPackageBytes,
		snapshotReadPolicy: "authenticated-public" as const,
		// V7 already authenticates capacity in genesis. Do not replicate the entire roster in every writer’s join.
		bootstrapOperation: Object.freeze(
			version === 7 ? { action: "causalJoin" } : { action: "causalJoin", capacity: genesis.capacity }
		),
		// Share updates are batchable so that they can carry a displacement policy (the room requires
		// the policy keys to be exactly the batchable actions): one that misses its checkpoint
		// expires, and the admin's page issues it again in the next checkpoint.
		batchableOperationActions: Object.freeze(["capacityAllocation", "message"]),
		displacementPolicies: Object.freeze({ capacityAllocation: "expire" as const, message: "rebase" as const }),
		displacedOperationIdentity,
		projectAcceptedOperations: projector.project,
		foldAcceptedOperations: projector.fold,
		createOperationAdmissionPolicy: resourceBound.admissionPolicy((context) =>
			createShippingChatSharesAdmissionPolicy({ ...context, exactCanonicalGenesisStateBytes: genesisBytes })
		),
		migration: Object.freeze({
			inheritAuthenticatedState: true as const,
			canonicalStateBytes(projection: ShippingChatProjection): Uint8Array {
				return shippingChatSharesStateBytes(stateOf(projection), version);
			},
			prepare(_accepted: readonly unknown[], exactCanonicalSourceStateBytes?: Uint8Array) {
				if (exactCanonicalSourceStateBytes === undefined)
					throw new TypeError("Chat shares migration requires authenticated source state");
				const bytes = shippingChatSharesStateBytes(restoreWire(exactCanonicalSourceStateBytes), version);
				return Object.freeze({ exactCanonicalApplicationStateBytes: bytes, importOperations: Object.freeze([]) });
			},
			containsInheritedOperation(
				operation: Readonly<Record<string, unknown>>,
				exactCanonicalStateBytes: Uint8Array,
				context?: Readonly<{ sourceAuthor: string }>
			): boolean {
				if (context === undefined || operation.action !== "message") return false;
				try {
					return restoreShippingChatSharesState(exactCanonicalStateBytes, version).messages.some(
						(message) =>
							message.author === context.sourceAuthor &&
							message.clientOperationId === operation.clientOperationId &&
							message.displayTimeMs === operation.displayTimeMs &&
							message.text === operation.text
					);
				} catch {
					return false;
				}
			},
		}),
	});
}
