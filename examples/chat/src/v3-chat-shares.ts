import type { TrustedBlueprintCatalog } from "@ts-drp/blueprint-catalog/bytes";
import { compareBytes, decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { canonicalValuesEqual, canonicalWidth } from "@ts-drp/canonical/exact";
import type { V3OperationAdmissionPolicy, V3OperationAdmissionReservation } from "@ts-drp/node/v3-live";
import type { V3RoomApplication } from "@ts-drp/node/v3-room";
import { prepareBlueprintAdmission, prepareBlueprintRuntime } from "@ts-drp/protocol-v3";

import type { ShippingChatApplication, ShippingChatProjection } from "./v3-chat-application.js";
import {
	SHIPPING_CHAT_CAPACITY_STATE_LIMITS,
	SHIPPING_CHAT_RETAINED_BYTES,
	shippingChatWriters,
} from "./v3-chat-capacity.js";
import { captureShippingChatOperation, type ShippingChatMessage } from "./v3-chat-message.js";
import { shippingChatProjector } from "./v3-chat-projection-fold.js";
import { shippingChatCeilingResourceBound } from "./v3-chat-resource-bound.js";
import type { ShippingChatResourceBoundBases } from "./v3-chat-window.js";

// Track W2: the shipped Chat's membership-aware format (state version 5, artifact
// `v3-shipping-chat.v5`, examples/chat/shares-blueprint), the owner's "guarantee and borrow"
// rule. The replicated state is a rolling window within one budget (`windowBytes`):
// - allowance: every share holder may add `allowanceBytes` per checkpoint, fixed for the room
//   from SHIPPING_CHAT_SHARE_HOLDERS holders, so a displaced holder's rebase always re-fits;
// - guarantee: an equal split of the budget among current holders (never below the allowance);
// - borrowing: the window keeps any messages up to the budget; when one does not fit, departed
//   members' messages leave first, oldest first, then the oldest message of an author above
//   their guarantee (the compiled reducer owns this rule);
// - membership: an admin's share update (`capacityAllocation`), a pure idempotent function of
//   the checkpoint's latched ACL and the current rows, keeps rows of ACL members, adds rows for
//   new Writers from the next checkpoint (while there are fewer than 16) and drops the rest. It
//   expires when it misses its checkpoint (it has an identity), and the admin's page issues it
//   again in the next one.
// This module owns the state's validation, the genesis, the share formula, the native admission
// policy and the application wiring. Rooms whose genesis signed version 3 or 4 keep
// v3-chat-capacity.ts and v3-chat-window.ts unchanged; nothing migrates between formats.

export const SHIPPING_CHAT_SHARES_ARTIFACT_ID = "v3-shipping-chat.v5" as const;
/**
 * Row 183: `v3-shipping-chat.v6` (examples/chat/shares-v6-blueprint) keeps v5's rules under the shared-state runtime
 * profile, so the library shares the held state between operations. New rooms sign it. Its state is version 6: the
 * version-5 fields plus the window's charges (`charges.total`, `charges.byHolder` aligned with the share rows), which
 * its reducer moves by each operation's delta instead of recomputing them (row 183 amendment); its share record is
 * version 3, whose budget also reserves the charges at their widest.
 */
export const SHIPPING_CHAT_SHARED_ARTIFACT_ID = "v3-shipping-chat.v6" as const;
/** The most share holders a room has at once (the owner's N_max); the allowance is sized for it. */
export const SHIPPING_CHAT_SHARE_HOLDERS = 16;

/** The shares state versions: 5 (artifact v5) and 6 (artifact v6, which carries the window's charges). */
export type ShippingChatSharesStateVersion = 5 | 6;
/**
 * The share record version of each state version: 2 for state 5, 3 for state 6.
 * @param version - The shares state version.
 * @returns The share record version.
 */
const capacityVersionOf = (version: ShippingChatSharesStateVersion): 2 | 3 => (version === 6 ? 3 : 2);

/** One share row: the holder, its guarantee, and the first checkpoint whose base holds the row. */
export type ShippingChatShareRow = readonly [author: string, guaranteeBytes: number, sinceEpoch: number];
export interface ShippingChatShares {
	/** 2 in a version-5 state, 3 in a version-6 state (whose budget also reserves the charges). */
	readonly version: 2 | 3;
	readonly basisObjectId: string;
	/** What each holder may add per checkpoint, and the largest message; fixed for the room. */
	readonly allowanceBytes: number;
	/** The window budget for this many rows: canonical message records never exceed it. */
	readonly windowBytes: number;
	/** At most 16 rows, sorted by author; the guarantees are the equal split of `windowBytes`. */
	readonly allocations: readonly ShippingChatShareRow[];
}
/** Version 6: the canonical bytes of every message record, and of each share row's author (aligned with the rows). */
export interface ShippingChatSharesCharges {
	readonly total: number;
	readonly byHolder: readonly number[];
}
export interface ShippingChatSharesState {
	readonly version: ShippingChatSharesStateVersion;
	/** The window, in application order (oldest first); identities are unique. */
	readonly messages: readonly ShippingChatMessage[];
	readonly capacity: ShippingChatShares;
	/** Version 6 only. */
	readonly charges?: ShippingChatSharesCharges;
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
type ResourceBoundReader = NonNullable<V3RoomApplication["readOrdinaryApplicationResourceBound"]>;
type ResourceCatalog = Parameters<ResourceBoundReader>[0]["catalog"];
const OPERATION_LIMITS = Object.freeze({ maxBytes: 65_536, maxDepth: 16, maxItems: 16_384 });
const AUTHOR = /^[0-9a-f]{64}$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const CLIENT_OPERATION_ID = /^[A-Za-z0-9._:-]{1,128}$/u;
const WIDEST = SHIPPING_CHAT_RETAINED_BYTES;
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
const sameValue = (left: unknown, right: unknown): boolean =>
	canonicalValuesEqual(left, right);

// The window budget depends only on the basis and the row count; cached per (count, basis).
const budgets = new Map<string, number>();
/**
 * The window budget for `holders` share rows: 32,768 bytes less the empty state with that many
 * rows at their widest values (every integer at its largest; in a version-6 state also the
 * charges, each at most the budget and so at most 32,768), less two bytes for the growth of the
 * messages array's count. Every state with at most that many rows and at most this many bytes of
 * message records therefore encodes within 32,768 bytes.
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
	const empty = canonicalWidth(
		{
			version,
			messages: [],
			capacity: {
				version: capacityVersionOf(version),
				basisObjectId: objectId(basisObjectId),
				allowanceBytes: WIDEST,
				windowBytes: WIDEST,
				allocations: Array.from({ length: holders }, () => ["0".repeat(64), WIDEST, Number.MAX_SAFE_INTEGER]),
			},
			...(version === 6 ? { charges: { total: WIDEST, byHolder: Array.from({ length: holders }, () => WIDEST) } } : {}),
		},
		LIMITS
	);
	const budget = SHIPPING_CHAT_RETAINED_BYTES - 2 - empty;
	if (budgets.size > 256) budgets.clear();
	budgets.set(key, budget);
	return budget;
}
/**
 * The room's fixed allowance: the guarantee at SHIPPING_CHAT_SHARE_HOLDERS holders, so every
 * guarantee (at most that many holders) is at least the allowance.
 * @param basisObjectId - The room's object id.
 * @param version - The state version (5 unless given).
 * @returns What each holder may add per checkpoint, and the largest message record.
 */
export function shippingChatSharesAllowanceBytes(
	basisObjectId: string,
	version: ShippingChatSharesStateVersion = 5
): number {
	return Math.floor(
		shippingChatSharesWindowBytes(basisObjectId, SHIPPING_CHAT_SHARE_HOLDERS, version) / SHIPPING_CHAT_SHARE_HOLDERS
	);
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
 * Validates a share record: at most 16 rows sorted by author, the allowance and budget of the
 * formula, and the exact equal split (version 2 for a version-5 state, 3 for a version-6 state).
 * @param value - Untrusted capacity record.
 * @returns The captured, frozen record.
 */
function captureShares(value: unknown): ShippingChatShares {
	const capacity = record(value, ["version", "basisObjectId", "allowanceBytes", "windowBytes", "allocations"]);
	if (capacity.version !== 2 && capacity.version !== 3) throw new TypeError("Chat shares version is invalid");
	const version: ShippingChatSharesStateVersion = capacity.version === 3 ? 6 : 5;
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
	if (rows.length > SHIPPING_CHAT_SHARE_HOLDERS) throw new TypeError("Chat shares have too many holders");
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
	6: Object.freeze(["version", "messages", "capacity", "charges"]),
});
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
	if ((version !== 5 && version !== 6) || (expected !== undefined && version !== expected))
		throw new TypeError("Chat shares version is invalid");
	return version;
}
/**
 * Validates untrusted carried charges against the charges recomputed from the window.
 * @param value - Untrusted charges record.
 * @param total - The recomputed total.
 * @param byHolder - The recomputed per-row charges.
 * @returns The recomputed charges, frozen.
 */
function capturedCharges(value: unknown, total: number, byHolder: readonly number[]): ShippingChatSharesCharges {
	const charges = record(value, ["total", "byHolder"]);
	const rows = dense(charges.byHolder);
	if (
		integer(charges.total) !== total ||
		rows.length !== byHolder.length ||
		rows.some((row, index) => integer(row) !== byHolder[index])
	)
		throw new TypeError("Chat shares charges differ from the window");
	return Object.freeze({ total, byHolder: Object.freeze([...byHolder]) });
}
/**
 * Each share row's index by author, cached per captured share record.
 * @param capacity - A captured share record.
 * @returns The index of each holder.
 */
const holderIndexes = new WeakMap<ShippingChatShares, ReadonlyMap<string, number>>();
function holderIndex(capacity: ShippingChatShares): ReadonlyMap<string, number> {
	let known = holderIndexes.get(capacity);
	if (known === undefined) {
		known = new Map(capacity.allocations.map(([author], index) => [author, index] as const));
		holderIndexes.set(capacity, known);
	}
	return known;
}

/**
 * What a version-6 capture proved about one frozen message node: its captured message and exact canonical size (in
 * memory, never authority). A frozen plain-data node cannot change, so the proof holds for as long as the node lives
 * (row 183 amendment). A restore proves the messages of the canonical state it returns, and the continuation proves
 * each new row and the captured copy it makes, so the next fold step finds them whichever the held state is built from.
 */
interface SharedRowProof {
	readonly message: ShippingChatMessage;
	readonly size: number;
}
const sharedRowProofs = new WeakMap<object, SharedRowProof>();
const MESSAGE_KEYS = Object.freeze(["author", "clientOperationId", "displayTimeMs", "text"]);
/**
 * True when a message row holds exactly a proved message's value (the canonical bytes, and so the size, are a function
 * of the four fields; -0 is not 0 here, so a row that would be normalized takes the full check).
 * @param fields - The row, checked to be a plain record with exactly the message keys.
 * @param message - A proved message.
 * @returns Whether every field is the same value.
 */
function sameMessage(fields: Readonly<Record<string, unknown>>, message: ShippingChatMessage): boolean {
	return (
		fields.author === message.author &&
		fields.clientOperationId === message.clientOperationId &&
		fields.text === message.text &&
		Object.is(fields.displayTimeMs, message.displayTimeMs)
	);
}

/**
 * Validates a complete version-5 or version-6 state; no capacity authority is inferred from
 * unverified bytes. Messages of authors without a row (departed members) are allowed, within the
 * budget. A version-6 state's charges must equal the charges recomputed from its messages.
 * @param value - Untrusted state.
 * @param expected - The version the caller's format holds; either when absent.
 * @returns The captured, frozen state.
 */
export function captureShippingChatSharesState(
	value: unknown,
	expected?: ShippingChatSharesStateVersion
): ShippingChatSharesState {
	return captureSharesStateSized(value, expected).state;
}
/**
 * The full capture, with each captured message's exact canonical size (aligned with the messages).
 * @param value - Untrusted state.
 * @param expected - The version the caller's format holds; either when absent.
 * @returns The captured, frozen state and the sizes.
 */
function captureSharesStateSized(
	value: unknown,
	expected?: ShippingChatSharesStateVersion
): Readonly<{ state: ShippingChatSharesState; sizes: readonly number[] }> {
	const version = claimedVersion(value, expected);
	const state = record(value, STATE_KEYS[version]);
	if (state.version !== version) throw new TypeError("Chat shares version is invalid");
	const capacity = captureShares(state.capacity);
	if (capacity.version !== capacityVersionOf(version)) throw new TypeError("Chat shares record version is invalid");
	const holders = holderIndex(capacity);
	const byHolder = capacity.allocations.map(() => 0);
	const messages: ShippingChatMessage[] = [];
	const sizes: number[] = [];
	const identities = new Set<string>();
	let total = 0;
	for (const value of dense(state.messages)) {
		const message = captureSharesMessage(value);
		const identity = identityOf(message);
		if (identities.has(identity)) throw new TypeError("Chat shares identities repeat");
		identities.add(identity);
		const bytes = recordBytes(message);
		total += bytes;
		const holder = holders.get(message.author);
		if (holder !== undefined) byHolder[holder] = (byHolder[holder] ?? 0) + bytes;
		messages.push(message);
		sizes.push(bytes);
	}
	if (total > capacity.windowBytes) throw new TypeError("Chat shares window exceeds its budget");
	const charges = version === 6 ? capturedCharges(state.charges, total, byHolder) : undefined;
	const result: ShippingChatSharesState = Object.freeze(
		charges !== undefined
			? {
					version,
					messages: Object.freeze(messages),
					capacity,
					charges,
				}
			: { version, messages: Object.freeze(messages), capacity }
	);
	canonicalWidth(result, LIMITS);
	return { state: result, sizes };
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
	const bytes = encodeCanonical(
		capacity.version === 3
			? {
					version: 6,
					messages: [],
					capacity,
					charges: { total: WIDEST, byHolder: capacity.allocations.map(() => WIDEST) },
				}
			: { version: 5, messages: [], capacity },
		LIMITS
	).byteLength;
	emptySharesBytesByCapacity.set(capacity, bytes);
	return bytes;
}
const debugFull = (): boolean => {
	const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
	return env?.TS_DRP_DEBUG_PROJECTION_FOLD === "1" || env?.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT === "1";
};

/**
 * Row 183 (P2's continuation, for the shares formats v5 and v6): the shares state's capture continued from a state
 * this module captured. It returns exactly what `restoreShippingChatSharesState(shippingChatSharesStateBytes(value))`
 * returns, and throws where that would throw, but encodes only the messages the prior capture did not prove:
 *   - A message whose four fields equal a prior message with the same identity keeps that frozen message and its
 *     measured canonical size. Any other message is captured, encoded, decoded, re-captured and checked canonical.
 *   - Identities and the window total (the sum of the messages' sizes, within windowBytes) are checked over the
 *     whole window, as the full capture does.
 *   - The share record must equal the prior's field by field: it then passed the prior capture's equal-split check
 *     and is reused. Otherwise, or when the state could approach the byte or item limit, the full capture decides.
 * Debug (TS_DRP_DEBUG_PROJECTION_FOLD=1): the full capture also runs, and a different result throws.
 * @param prior - A state this module captured (its messages array keys the memo).
 * @param value - The untrusted next state.
 * @returns The captured, frozen state.
 */
export function continueShippingChatSharesCapture(
	prior: Readonly<{ messages: readonly ShippingChatMessage[]; capacity: ShippingChatShares }>,
	value: unknown
): ShippingChatSharesState {
	if (prior.capacity.version === 3) return continueSharedCapture(prior, value);
	const full = (): ShippingChatSharesState => restoreShippingChatSharesState(shippingChatSharesStateBytes(value, 5), 5);
	const state = record(value, ["version", "messages", "capacity"]);
	if (state.version !== 5 || !sameShares(state.capacity, prior.capacity)) return full();
	const rows = dense(state.messages);
	// Within the limits the full path enforces (the encoder's per-collection item limit, the decoder's cumulative
	// item count) by a generous margin; otherwise the full capture decides.
	if (rows.length > LIMITS.maxItems || 64 + 8 * prior.capacity.allocations.length + 24 * rows.length > LIMITS.maxItems)
		return full();
	const memo = sharesCaptureMemo(prior.messages);
	const messages: ShippingChatMessage[] = [];
	const sizes: number[] = [];
	const byIdentity = new Map<string, number>();
	let total = 0;
	for (const row of rows) {
		const captured = captureSharesMessage(row);
		const index = memo.byIdentity.get(identityOf(captured));
		const known = index === undefined ? undefined : prior.messages[index];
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
		if (compareBytes(encodeCanonical(expected, LIMITS), encodeCanonical(result, LIMITS)) !== 0)
			throw new Error("Chat shares capture continuation diverged from the full capture");
	}
	return result;
}

/**
 * Row 183 amendment: the version-6 state's capture continued from a share record a prior capture proved. It returns
 * exactly what `restoreShippingChatSharesState(shippingChatSharesStateBytes(value, 6), 6)` returns, and throws where
 * that would throw, but checks only the rows no capture proved:
 *   - A frozen message node a capture proved keeps its captured message and size, with no field check. A row that is a
 *     plain record holding exactly the value of the prior projection's next proved message (in order) is that message:
 *     after a rollover the library's copy of the restored state is all new nodes. Any other row is captured, encoded,
 *     decoded, re-captured and checked canonical; a frozen one is remembered.
 *   - A new row's identity is checked against every other row. Proved rows are unique among themselves: a reducer
 *     returns only nodes of its input state, whose rows a capture proved unique, and nodes it made. When any row was
 *     proved as a copy, every identity is checked once.
 *   - The window total and every share row's charge are summed from the rows' sizes and must equal the carried charges.
 *   - The share record must equal the prior's field by field (it then passed the prior capture's equal-split check);
 *     otherwise, or when the state could approach the byte or item limit, the full capture decides.
 * Debug (TS_DRP_DEBUG_PROJECTION_FOLD=1 or TS_DRP_DEBUG_BLUEPRINT_PERSISTENT=1): the full capture also runs, and a
 * different result throws.
 * @param prior - The prior projection's captured messages and its share record (version 3), both from a capture.
 * @param value - The untrusted next state.
 * @returns The captured, frozen state.
 */
function continueSharedCapture(
	prior: Readonly<{ messages: readonly ShippingChatMessage[]; capacity: ShippingChatShares }>,
	value: unknown
): ShippingChatSharesState {
	const capacity = prior.capacity;
	const full = (): ShippingChatSharesState => restoreShippingChatSharesState(shippingChatSharesStateBytes(value, 6), 6);
	const state = record(value, STATE_KEYS[6]);
	if (state.version !== 6 || !sameShares(state.capacity, capacity)) return full();
	const rows = dense(state.messages);
	if (rows.length > LIMITS.maxItems || 64 + 10 * capacity.allocations.length + 24 * rows.length > LIMITS.maxItems)
		return full();
	const holders = holderIndex(capacity);
	const byHolder = capacity.allocations.map(() => 0);
	const messages: ShippingChatMessage[] = [];
	const fresh: number[] = [];
	let total = 0;
	// The next prior message an unproved row may copy: after a rollover the held state is the library's copy of the
	// restored state, so its rows are new nodes holding the prior projection's messages, in order.
	let cursor = 0;
	let copies = false;
	for (const row of rows) {
		let proof = row !== null && typeof row === "object" ? sharedRowProofs.get(row) : undefined;
		if (proof === undefined && row !== null && typeof row === "object") {
			const fields = record(row, MESSAGE_KEYS);
			let at = cursor;
			while (at < prior.messages.length && !sameMessage(fields, prior.messages[at] as ShippingChatMessage)) at++;
			const copied = at < prior.messages.length ? sharedRowProofs.get(prior.messages[at] as object) : undefined;
			if (copied !== undefined) {
				cursor = at + 1;
				copies = true;
				proof = copied;
				if (Object.isFrozen(row)) sharedRowProofs.set(row, proof);
			}
		}
		if (proof === undefined) {
			const bytes = encodeCanonical(captureSharesMessage(row));
			const message = captureSharesMessage(decodeCanonical(bytes));
			if (compareBytes(encodeCanonical(message), bytes) !== 0)
				throw new TypeError("Chat shares state is not canonical");
			proof = Object.freeze({ message, size: bytes.byteLength });
			if (row !== null && typeof row === "object" && Object.isFrozen(row)) sharedRowProofs.set(row, proof);
			sharedRowProofs.set(message, proof);
			fresh.push(messages.length);
		}
		messages.push(proof.message);
		total += proof.size;
		const holder = holders.get(proof.message.author);
		if (holder !== undefined) byHolder[holder] = (byHolder[holder] ?? 0) + proof.size;
	}
	// Rows proved as copies are not nodes of the reducer's input, so the window's identities are checked once, in full.
	if (copies) {
		const identities = new Set<string>();
		for (const message of messages) {
			const identity = identityOf(message);
			if (identities.has(identity)) throw new TypeError("Chat shares identities repeat");
			identities.add(identity);
		}
	}
	for (const index of fresh) {
		const message = messages[index] as ShippingChatMessage;
		for (let other = 0; other < messages.length; other++) {
			const known = messages[other] as ShippingChatMessage;
			if (other !== index && known.clientOperationId === message.clientOperationId && known.author === message.author)
				throw new TypeError("Chat shares identities repeat");
		}
	}
	if (total > capacity.windowBytes) throw new TypeError("Chat shares window exceeds its budget");
	const charges = capturedCharges(state.charges, total, byHolder);
	if (emptySharesBytes(capacity) + 2 + total > LIMITS.maxBytes) return full();
	const result: ShippingChatSharesState = Object.freeze({
		version: 6,
		messages: Object.freeze(messages),
		capacity,
		charges,
	});
	if (debugFull()) {
		const expected = full();
		if (compareBytes(encodeCanonical(expected, LIMITS), encodeCanonical(result, LIMITS)) !== 0)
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
	return encodeCanonical(captureShippingChatSharesState(value, expected), LIMITS);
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
	const { state, sizes } = captureSharesStateSized(decodeCanonical(bytes, LIMITS), expected);
	if (compareBytes(shippingChatSharesStateBytes(state), bytes) !== 0)
		throw new TypeError("Chat shares state is not canonical");
	// Every message of a canonical version-6 state is proved (its round trip was just checked), so a fold step over
	// a restored state finds its rows proved.
	if (state.version === 6)
		for (const [index, message] of state.messages.entries())
			sharedRowProofs.set(message, Object.freeze({ message, size: sizes[index] as number }));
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

/**
 * Sole NEW-genesis owner of the shares formats: a share from checkpoint 0 for each genesis Writer
 * (the first 16 in author order). It grants no portable authentication.
 * @param input - The exact canonical genesis ACL, and the state version (5, artifact v5, unless
 * given; 6 for artifact v6, whose empty window carries zero charges).
 * @returns The exact canonical genesis state.
 */
export function createShippingChatSharesGenesisStateBytes(
	input: Readonly<{ exactCanonicalLatchedAclBytes: Uint8Array; version?: ShippingChatSharesStateVersion }>
): Uint8Array {
	const version = input.version ?? 5;
	const acl = readAcl(input.exactCanonicalLatchedAclBytes);
	const rows = acl.writers.slice(0, SHIPPING_CHAT_SHARE_HOLDERS).map((author) => [author, 0] as const);
	const capacity = split(acl.objectId, rows, version);
	return shippingChatSharesStateBytes(
		version === 6
			? { version, messages: [], capacity, charges: { total: 0, byHolder: rows.map(() => 0) } }
			: { version, messages: [], capacity },
		version
	);
}

/**
 * The share formula for a checkpoint: keep the row of every ACL member (Writer, or a member that
 * lost `writer` and keeps custody of its old work), add a row from the next checkpoint for each
 * Writer without one, in author order, while there are fewer than 16 rows, drop rows of authors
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
	const rows: (readonly [string, number])[] = current.allocations
		.filter(([author]) => acl.members.has(author))
		.map(([author, , since]) => [author, since] as const);
	const held = new Set(rows.map(([author]) => author));
	for (const writer of acl.writers) {
		if (rows.length >= SHIPPING_CHAT_SHARE_HOLDERS) break;
		if (!held.has(writer)) rows.push([writer, acl.epoch + 1]);
	}
	rows.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
	return split(current.basisObjectId, rows, current.version === 3 ? 6 : 5);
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
 * A window message's canonical record size: the capture memo's size for a proved (frozen) node, else measured.
 * @param message - A captured message.
 * @returns Its canonical record bytes.
 */
function windowSize(message: ShippingChatMessage): number {
	return sharedRowProofs.get(message)?.size ?? recordBytes(message);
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
 * exact retries of window messages included). The allowance is at most every guarantee, so the
 * reclaim rule never removes a message admitted in the same checkpoint. A share update is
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
	const base = restoreShippingChatSharesState(
		input.authenticatedApplicationStateBytes ??
			input.authenticatedClosedApplicationStateBytes ??
			input.exactCanonicalGenesisStateBytes,
		version
	);
	// Who may add work in this checkpoint: rows of its base from an earlier checkpoint. (In the
	// creator's check over the closed postimage, rows added in this checkpoint carry the next one.)
	const holders = new Map(base.capacity.allocations.map(([author, , since]) => [author, since]));
	const allowance = base.capacity.allowanceBytes;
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
	// This policy's view of the window after committed work (the joined-state check only), and its account (row 183
	// amendment, admission): every reservation's joined window is the account plus its own steps.
	let window = [...base.messages];
	let account = accountOf(window);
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
							window = [...inherited.messages];
							held = new Map(inherited.messages.map((message) => [identityOf(message), message]));
							account = accountOf(window);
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
					const since = holders.get(author);
					if (since === undefined || since > input.epoch) return rejected("capacity");
					// This checkpoint's charge: every distinct identity of this author reserved in the
					// checkpoint (pending or committed), exact retries of window messages included. The
					// carried charge holds the entries' part; the reservation adds its identities new to it.
					checkCharges();
					let used = checkpointCharges.get(author) ?? 0;
					for (const [key, value] of planned) if (!entries.has(key)) used += value.bytes.byteLength;
					if (used > allowance) return rejected("capacity");
				}
				// The joined window (committed work plus this reservation) passes the state check under
				// LIMITS before anything is admitted. It is the account plus this reservation's steps; for a
				// v6 room with the rows unchanged, the capture continuation checks only the new rows (the
				// committed window's messages are proved nodes), else the full capture decides.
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
				if (version === 6 && joinedCapacity === capacity)
					continueShippingChatSharesCapture({ messages: window, capacity }, joinedState);
				else captureShippingChatSharesState(joinedState, version);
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
 * The v5 application: one genuine compiled kernel (`v3-shipping-chat.v5`); the native policy owns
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
		resolved.artifactId !== SHIPPING_CHAT_SHARED_ARTIFACT_ID
	)
		throw new TypeError("shipping Chat shares artifact differs");
	// v5 holds state version 5; v6 holds state version 6 (the charges ride in the state).
	const version: ShippingChatSharesStateVersion = resolved.artifactId === SHIPPING_CHAT_SHARED_ARTIFACT_ID ? 6 : 5;
	const genesisBytes = createShippingChatSharesGenesisStateBytes({
		exactCanonicalLatchedAclBytes: new Uint8Array(input.exactCanonicalGenesisLatchedAclBytes),
		version,
	});
	const restore = (bytes: Uint8Array): ShippingChatSharesState => restoreShippingChatSharesState(bytes, version);
	const genesis = restore(genesisBytes);
	const projectionOf = (window: ShippingChatSharesState, epoch: number): ShippingChatProjection =>
		Object.freeze({
			messages: window.messages,
			capacity: window.capacity,
			...(window.charges === undefined ? {} : { charges: window.charges }),
			transportPeerAuthors: Object.freeze([]),
			writerAuthors: Object.freeze([]),
			epoch,
		});
	const stateOf = (projection: ShippingChatProjection): ShippingChatSharesState =>
		version === 6
			? {
					version,
					messages: projection.messages,
					capacity: projection.capacity as ShippingChatShares,
					// A projection this format made carries its charges; any other is recomputed by the capture.
					charges:
						projection.charges ??
						sharesState(
							6,
							projection.messages,
							projection.capacity as ShippingChatShares,
							accountOf(projection.messages)
						).charges,
				}
			: { version, messages: projection.messages, capacity: projection.capacity as ShippingChatShares };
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
	// Ordinary resource bound: Track Q's rule and value (approved 2026-10-20), unchanged by v5 and v6.
	// Every v5 and v6 state passes `captureShippingChatSharesState`, which encodes it under
	// SHIPPING_CHAT_CAPACITY_STATE_LIMITS: the reducer keeps the window's message records within
	// `windowBytes`, which is 32,768 bytes less the empty state with that many rows at their widest
	// values (for v6 also the charges, each at most `windowBytes`, at their widest), and there are at
	// most 16 rows; the projection and migration re-capture every state;
	// and the admission policy captures the joined window of every reservation and every inherited
	// state before admitting it. So that ceiling dominates every state, for any material; it reads
	// no operation. Planning only: it grants no validity, admission, authority or credit, and the
	// room re-checks every base under it.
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
		for (const base of bases) restore(base);
		return true;
	}, LIMITS);
	const readOrdinaryApplicationResourceBound = resourceBound.reader;
	const projector = shippingChatProjector<ShippingChatProjection>({
		blueprintDigest,
		runtime,
		genesis,
		restore,
		finish: (state, epoch) => projectionOf(restore(shippingChatSharesStateBytes(state, version)), epoch),
		continueFinish: (prior, state, epoch) =>
			projectionOf(
				continueShippingChatSharesCapture(
					{ messages: prior.messages, capacity: prior.capacity as ShippingChatShares },
					state
				),
				epoch
			),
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
		bootstrapOperation: Object.freeze({ action: "causalJoin", capacity: genesis.capacity }),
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
				const bytes = shippingChatSharesStateBytes(restore(exactCanonicalSourceStateBytes), version);
				return Object.freeze({ exactCanonicalApplicationStateBytes: bytes, importOperations: Object.freeze([]) });
			},
			containsInheritedOperation(
				operation: Readonly<Record<string, unknown>>,
				exactCanonicalStateBytes: Uint8Array,
				context?: Readonly<{ sourceAuthor: string }>
			): boolean {
				if (context === undefined || operation.action !== "message") return false;
				try {
					return restore(exactCanonicalStateBytes).messages.some(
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
