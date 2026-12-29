import { compareBytes, decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import type {
	V3RoomCreatorCurrencyEvidence,
	V3RoomCreatorMemberView,
	V3RoomCurrencyStatement,
	V3RoomHistoryStorageStatus,
	V3RoomMigrationSource,
	V3RoomSession,
	V3RoomStorageFullReason,
} from "@ts-drp/node/v3-room";
import { Message, MessageType } from "@ts-drp/types";

import type { V3RoomSuccessorOffer } from "./rollover.js";
import { observeV3DeliveryBind, observeV3RolloverStage } from "./worker-observation.js";

/**
 * Successor-offer delivery over the page's existing network node (no new transport): direct
 * `/drp/message` streams carrying `MESSAGE_TYPE_CUSTOM` frames on a per-room queue, the same
 * path the room's settlement-source selection already uses.
 *
 * - The creator announces each adopted offer to the room peers it knows (its live-topic peers and
 *   every peer that asked), and answers a member's request with its latest offer.
 * - A member asks the creator (the room's creator routing hint) when it binds, whenever the creator
 *   (re)connects, while a move of its waits for the next epoch, and on a slow poll. A pull the
 *   transport could not deliver (a typed dial or stream error) is retried after 1, 2, 4 and 8 s,
 *   capped at the poll, and a creator missing from the peer list is pulled all the same (the send
 *   dials it): a creator that goes idle after a lost announcement sends nothing more. Catch-up is
 *   pull-driven by the party that knows it is behind, so a missed announcement, a late join or a
 *   reconnect needs no creator memory of members. The creator serves only its latest successor,
 *   so a member that missed rollovers installs the latest offer directly (the install fetches the
 *   creator's reattachment checkpoint for the gap).
 *   An install that waited (its host's lifecycle queue, a recovery, slow storage) asks the delivery
 *   for its newest offer right before it fetches the material (`newest`), so a member slower than
 *   the creator's rollovers never chases a successor the creator has moved past.
 * - An offer is authenticated only by `installCreatorSuccessor` (its commit QC, trust record and
 *   manifest against the member's own current trust). The envelope's epoch is an untrusted hint
 *   used to skip offers that cannot be newer; a forged or stale offer is refused by the install
 *   with no state change, and is not retried before a backoff. An install whose material did not
 *   arrive within its deadline (V3RoomSuccessorInstallExpired, row 72) is retried at once from the
 *   creator's latest offer, the same one included: the member never stops following.
 * - Material comes from the creator only (members never serve successor material), so the
 *   install's peers are the creator.
 * - A room can adopt a successor its rollover policy never published: its own retry of an
 *   interrupted close seals and adopts by itself, and a creator reopened from storage starts at an
 *   epoch no offer of this page announced. A member pulling from behind the room's epoch, with no
 *   offer for that epoch here, is reported (`onMemberBehind`); the page hands that to its policy's
 *   `publishCurrent`, which exports the successor and publishes it through `publish`. Only a pull
 *   reports it, never a move.
 * - Sync before sending (owner decision B): a member already at the creator's epoch gets the
 *   creator's currency statement instead (its current epoch, anchor and admitted frontiers). The
 *   member hands it to its room (`confirmCurrent`) only when it came from the creator's peer, the
 *   stream's authenticated sender; the room checks the epoch, anchor and its own frontier.
 * - Creator restore currency (user decision 2026-11-10): a creator that reopens from storage asks
 *   its connected peers for their view (`creatorMemberView`, handed to the room at open). A member
 *   answers with creator-signed material its room holds (its current epoch anchor and the highest
 *   creator vertex it received); the creator's room verifies it under its own keys.
 *   Every connected peer except configured bootstrap peers is asked once per connection, as it
 *   connects (and again on a resend, at most VIEW_ASKS_PER_PEER times per connection); the room is
 *   told whom it asked and who answered, and decides how long to wait (v3-room). A request the
 *   transport could not deliver is retried after VIEW_RETRY_MS. The transport's own first
 *   connection attempts failing everywhere (initialReach "unreachable") with nobody connected is
 *   reported to the room. Asking continues until the room stops watching.
 * - A creator that cannot save new messages (its room's `historyStorage`) tells the peers it knows, and tells
 *   them when it can again. Each member's pull says what that member believes, and the creator answers only if it
 *   is wrong: a lost or late notice, a new member and a restarted creator all correct themselves on the next
 *   pull, which comes sooner (V3_ROOM_STORAGE_POLL_MS) while a member believes the creator is full. A member
 *   takes it from the creator's peer only.
 *
 * Size: `/drp/message` and the creator-successor material protocol do not run on limited (relayed)
 * connections, so a member reachable only over a relay waits for a direct connection, as live
 * sync does. Offers are still capped below Circuit Relay v2's 128 KiB per-connection data limit
 * (V3_ROOM_SUCCESSOR_OFFER_MAX_BYTES) so that enabling limited connections later cannot strand them.
 */

/** The largest offer frame sent or accepted: below Circuit Relay v2's 128 KiB data limit. */
export const V3_ROOM_SUCCESSOR_OFFER_MAX_BYTES = 120 * 1024;
/** A member's slow poll for the creator's latest offer. */
export const V3_ROOM_SUCCESSOR_POLL_MS = 15_000;
/** The same poll while the creator said that it cannot save new messages. */
export const V3_ROOM_STORAGE_POLL_MS = 5_000;
const REQUEST_MIN_INTERVAL_MS = 1_000;
const ANSWER_MIN_INTERVAL_MS = 500;
const SEND_DEADLINE_MS = 10_000;
const KNOWN_PEERS_MAX = 64;
const FAILED_OFFERS_MAX = 8;
const RETRY_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000] as const;
/** A member's pull the transport failed to deliver is retried after these, capped at the slow poll. */
const PULL_RETRY_MS = [1_000, 2_000, 4_000, 8_000] as const;
const OFFER_KIND = "ts-drp-v3-successor-offer";
const REQUEST_KIND = "ts-drp-v3-successor-offer-request";
const CURRENCY_KIND = "ts-drp-v3-room-currency";
const STORAGE_KIND = "ts-drp-v3-room-creator-storage";
const VIEW_REQUEST_KIND = "ts-drp-v3-room-creator-view-request";
const VIEW_KIND = "ts-drp-v3-room-creator-view";
const VIEW_RESEND_MS = 1_000;
/** A member-view request the transport failed to send (a connection not yet usable) is retried after this. */
const VIEW_RETRY_MS = 100;
/** A connected peer that never answers (not a room member) is asked at most this many times per connection. */
const VIEW_ASKS_PER_PEER = 3;
// Depth 3: a currency frame's frontiers are [author, sequence] pairs, one per author that wrote in the
// epoch. The decoder counts every item of the frame, not the longest list, so 64 items stopped at six
// authors and the member dropped the frame unread. Room for 1,024 authors (AUTHOR_SV_V2_MAX_AUTHORS).
const FRAME_LIMITS = { maxBytes: V3_ROOM_SUCCESSOR_OFFER_MAX_BYTES, maxDepth: 3, maxItems: 16_384 };
const OFFER_KEYS = ["cut", "kind", "manifest", "qc", "successorEpoch", "trust", "version"];
const REQUEST_KEYS = ["epoch", "full", "kind", "version"];
/** What is full at the creator, or "" when nothing is. */
type StorageNotice = V3RoomStorageFullReason | "";
const STORAGE_NOTICES: readonly unknown[] = ["", "device-storage", "history-limit"] satisfies StorageNotice[];
const STORAGE_KEYS = ["full", "kind", "version"];
const CURRENCY_KEYS = ["anchorDigest", "epoch", "frontiers", "kind", "objectId", "version"];
const VIEW_REQUEST_KEYS = ["kind", "version"];
const VIEW_KEYS = ["anchor", "kind", "objectId", "version", "vertex"];

/** The page's network node as the delivery uses it (a `DRPNode`). */
export interface V3RoomSuccessorNode {
	readonly networkNode: Readonly<{
		peerId: string;
		getAllPeers(): string[];
		sendMessage(peerId: string, message: Message, options?: { readonly signal?: AbortSignal }): Promise<void>;
		subscribeToPeerConnections?(handler: (peerId: string) => void): () => void;
		/** What the node's own first bootstrap dials reached (DRPNetworkNode.initialReach). */
		initialReach?(): Promise<"reached" | "unreachable" | "none">;
		/** The configured bootstrap peers' addresses (infrastructure, never room members). */
		getBootstrapNodes?(): string[];
		/** Relay reservations may change while a creator is asking for member views. */
		getActiveRelayReservations?(): readonly Readonly<{ peerId: string; expiresAtMs: number }>[];
	}>;
	readonly messageQueueManager: Readonly<{
		subscribe(queueId: string, handler: (message: Message) => void | Promise<void>): void;
		close(queueId: string): void;
	}>;
}

/** The byte channel the delivery runs on; `createV3RoomSuccessorChannel` binds it to a node. */
export interface V3RoomSuccessorChannel {
	readonly localPeerId: string;
	/** Peers connected now. */
	peers(): readonly string[];
	send(peerId: string, bytes: Uint8Array, signal: AbortSignal): Promise<void>;
	listen(listener: (sender: string, bytes: Uint8Array) => void): () => void;
	onPeerConnected(listener: (peerId: string) => void): () => void;
	/**
	 * What the transport's own first connection attempts reached (absent: it cannot tell). Only
	 * "unreachable" carries information for a reopened creator: every first attempt failed.
	 */
	initialReach?(): Promise<"reached" | "unreachable" | "none">;
	/** Whether a peer is transport infrastructure (a configured bootstrap peer or reserved relay), never a room member. */
	infrastructure?(peerId: string): boolean;
	close(): void;
}

/**
 * The room's successor channel on the page's node: one message queue per room, frames sent on
 * direct authenticated streams. The sender is the stream's authenticated peer.
 * @param node - The page's started node.
 * @param objectId - The room.
 * @returns The channel; close it with the room.
 */
export function createV3RoomSuccessorChannel(node: V3RoomSuccessorNode, objectId: string): V3RoomSuccessorChannel {
	const queueId = `ts-drp-v3-successor/${objectId}`;
	// A node without a message queue or direct sends (a test stub; every DRPNode has both) gets an
	// inert channel: nothing is announced or received, and the room never follows a successor.
	if (
		typeof Reflect.get(node, "messageQueueManager")?.subscribe !== "function" ||
		typeof Reflect.get(node.networkNode, "sendMessage") !== "function"
	)
		return Object.freeze({
			localPeerId: String(Reflect.get(node.networkNode ?? {}, "peerId") ?? ""),
			peers: () => [],
			send: () => Promise.reject(new TypeError("v3 room successor channel is inert")),
			listen: () => () => undefined,
			onPeerConnected: () => () => undefined,
			close: () => undefined,
		});
	const listeners = new Set<(sender: string, bytes: Uint8Array) => void>();
	let closed = false;
	const bootstrapPeers = new Set(
		(typeof node.networkNode.getBootstrapNodes === "function" ? node.networkNode.getBootstrapNodes() : []).flatMap(
			(address) => {
				const at = address.lastIndexOf("/p2p/");
				return at < 0 ? [] : [address.slice(at + 5)];
			}
		)
	);
	node.messageQueueManager.subscribe(queueId, (message) => {
		if (closed || message.type !== MessageType.MESSAGE_TYPE_CUSTOM || message.objectId !== queueId) return;
		if (!(message.data instanceof Uint8Array) || message.data.byteLength > V3_ROOM_SUCCESSOR_OFFER_MAX_BYTES) return;
		for (const listener of [...listeners]) listener(message.sender, Uint8Array.from(message.data));
	});
	return Object.freeze({
		localPeerId: node.networkNode.peerId,
		peers: () => node.networkNode.getAllPeers(),
		send: (peerId: string, bytes: Uint8Array, signal: AbortSignal): Promise<void> =>
			node.networkNode.sendMessage(
				peerId,
				Message.create({
					sender: node.networkNode.peerId,
					type: MessageType.MESSAGE_TYPE_CUSTOM,
					objectId: queueId,
					data: bytes,
				}),
				{ signal }
			),
		listen: (listener: (sender: string, bytes: Uint8Array) => void): (() => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		onPeerConnected: (listener: (peerId: string) => void): (() => void) =>
			node.networkNode.subscribeToPeerConnections?.(listener) ?? ((): void => undefined),
		...(typeof node.networkNode.initialReach === "function"
			? { initialReach: node.networkNode.initialReach.bind(node.networkNode) }
			: {}),
		infrastructure: (peerId: string): boolean =>
			bootstrapPeers.has(peerId) ||
			node.networkNode
				.getActiveRelayReservations?.()
				.some((reservation) => reservation.peerId === peerId && reservation.expiresAtMs > Date.now()) === true,
		close: (): void => {
			if (closed) return;
			closed = true;
			listeners.clear();
			node.messageQueueManager.close(queueId);
		},
	});
}

/**
 * The creator's peer for a room: its object id's creator routing hint (`<creatorPeer>:<suffix>`).
 * @param objectId - The room.
 * @returns The creator's peer id, or undefined.
 */
export function v3RoomCreatorPeer(objectId: string): string | undefined {
	const separator = objectId.lastIndexOf(":");
	return separator <= 0 ? undefined : objectId.slice(0, separator);
}

export type V3RoomSuccessorDeliveryStats = Readonly<{
	announced: number;
	answered: number;
	requested: number;
	received: number;
	/** Offers whose hint could not be newer than the member's epoch (no install attempted). */
	ignored: number;
	installed: number;
	/** Installs that refused an offer (forged, stale, or the material was unavailable). */
	refused: number;
	oversize: number;
	malformed: number;
	lastError: string | undefined;
	/** Bytes of the largest offer frame sent or received. */
	largestOfferBytes: number;
	/** Creator: currency statements sent to members at its epoch. */
	currencyAnswered: number;
	/** Member: creator statements its room confirmed as current. */
	currencyConfirmed: number;
	/** Creator: pulls from a member behind a successor the room adopted with no offer published for it. */
	behind: number;
	/** Creator: notices sent about its storage, on a change and to members that believed otherwise. */
	storageNotices: number;
}>;

export interface V3RoomSuccessorDeliveryHooks {
	/**
	 * Creator: a member pulled from behind the room's epoch, and no offer for that epoch was published
	 * (the room adopted outside its policy). The page calls its rollover policy's `publishCurrent`.
	 */
	onMemberBehind?(): void;
	onInstalled?(epoch: number): void;
	/** Member: the creator's storage became full, or has room again. */
	onCreatorStorage?(status: V3RoomHistoryStorageStatus): void;
	onRefused?(error: unknown): void;
	onError?(error: unknown): void;
}

type DeliveryRoom = Pick<V3RoomSession, "authority" | "connectedPeers" | "installCreatorSuccessor"> &
	Partial<
		Pick<
			V3RoomSession,
			| "currencyStatement"
			| "confirmCurrent"
			| "localIssueCurrency"
			| "creatorCurrencyEvidence"
			| "historyStorage"
			| "onHistoryStorage"
		>
	>;

export interface V3RoomSuccessorDelivery {
	readonly role: "creator" | "member";
	bind(room: DeliveryRoom): void;
	/**
	 * Creator: how its room, reopened from storage, asks the room's members for their view before it
	 * signs anything (creator restore currency). Hand it to the room at open (`creatorMemberView`);
	 * it needs no bound room.
	 */
	readonly creatorMemberView: V3RoomCreatorMemberView;
	/** Creator: the adopted successor's offer (the rollover policy's `publishSuccessor`). */
	publish(offer: V3RoomSuccessorOffer, successorEpoch: number): Promise<void>;
	/** Member: ask the creator for its latest offer now (rate limited). */
	request(): void;
	/**
	 * Whether the creator is connected on the room's successor channel now (a creator: always). The
	 * rollover policy's `creatorReachable`: with no creator a member cannot follow or settle.
	 */
	creatorReachable(): boolean;
	/** Whether the creator can save new messages, as it last said (a creator: always "ready"; its room knows). */
	creatorStorage(): V3RoomHistoryStorageStatus;
	/** Settles when no install is running or queued (tests and orderly shutdown). */
	idle(): Promise<void>;
	stats(): V3RoomSuccessorDeliveryStats;
	close(): void;
}

function encodeOffer(offer: V3RoomSuccessorOffer, successorEpoch: number): Uint8Array {
	return encodeCanonical(
		{
			kind: OFFER_KIND,
			version: 1,
			successorEpoch,
			cut: offer.exactCanonicalCutValueBytes,
			qc: offer.exactCanonicalCommitQcBytes,
			trust: offer.exactCanonicalTrustStateRecordBytes,
			manifest: offer.exactCanonicalSnapshotManifestBytes,
		},
		FRAME_LIMITS
	);
}

type Frame =
	| Readonly<{ kind: "offer"; offer: V3RoomSuccessorOffer; successorEpoch: number; bytes: Uint8Array }>
	| Readonly<{ kind: "request"; epoch: number; full: StorageNotice }>
	| Readonly<{ kind: "storage"; full: StorageNotice }>
	| Readonly<{ kind: "currency"; statement: V3RoomCurrencyStatement }>
	| Readonly<{ kind: "view-request" }>
	| Readonly<{ kind: "view"; evidence: V3RoomCreatorCurrencyEvidence }>;

const signedPairBytes = (pair: Readonly<{ preimage: Uint8Array; signature: Uint8Array }> | undefined): Uint8Array[] =>
	pair === undefined ? [] : [pair.preimage, pair.signature];

function encodeView(evidence: V3RoomCreatorCurrencyEvidence): Uint8Array {
	const frame = (vertex: boolean): Uint8Array =>
		encodeCanonical(
			{
				kind: VIEW_KIND,
				version: 1,
				objectId: evidence.objectId,
				anchor: signedPairBytes(evidence.anchor),
				vertex: vertex ? signedPairBytes(evidence.creatorVertex) : [],
			},
			FRAME_LIMITS
		);
	// A creator vertex too large for one frame is left out (its anchor still travels).
	try {
		return frame(true);
	} catch {
		return frame(false);
	}
}

function decodeSignedPair(
	value: unknown
): Readonly<{ preimage: Uint8Array; signature: Uint8Array }> | null | undefined {
	if (!Array.isArray(value)) return null;
	if (value.length === 0) return undefined;
	const [preimage, signature] = value as unknown[];
	return value.length === 2 && preimage instanceof Uint8Array && signature instanceof Uint8Array
		? Object.freeze({ preimage, signature })
		: null;
}

function decodeView(record: Record<string, unknown>): Frame | undefined {
	const anchor = decodeSignedPair(record.anchor);
	const vertex = decodeSignedPair(record.vertex);
	if (typeof record.objectId !== "string" || anchor === null || vertex === null) return undefined;
	return {
		kind: "view",
		evidence: Object.freeze({
			objectId: record.objectId,
			...(anchor === undefined ? {} : { anchor }),
			...(vertex === undefined ? {} : { creatorVertex: vertex }),
		}),
	};
}

function encodeCurrency(statement: V3RoomCurrencyStatement): Uint8Array {
	return encodeCanonical(
		{
			kind: CURRENCY_KIND,
			version: 1,
			objectId: statement.objectId,
			epoch: statement.epoch,
			anchorDigest: statement.anchorDigest,
			frontiers: statement.frontiers.map(([author, admittedThrough]) => [author, admittedThrough]),
		},
		FRAME_LIMITS
	);
}

function decodeCurrency(record: Record<string, unknown>): Frame | undefined {
	const { objectId, epoch, anchorDigest, frontiers } = record;
	if (
		typeof objectId !== "string" ||
		!Number.isSafeInteger(epoch) ||
		Number(epoch) < 0 ||
		typeof anchorDigest !== "string" ||
		!Array.isArray(frontiers)
	)
		return undefined;
	const pairs: (readonly [string, number])[] = [];
	for (const entry of frontiers) {
		if (!Array.isArray(entry) || entry.length !== 2) return undefined;
		const [author, admittedThrough] = entry as unknown[];
		if (typeof author !== "string" || !Number.isSafeInteger(admittedThrough) || Number(admittedThrough) < 0)
			return undefined;
		pairs.push(Object.freeze([author, Number(admittedThrough)] as const));
	}
	return {
		kind: "currency",
		statement: Object.freeze({ objectId, epoch: Number(epoch), anchorDigest, frontiers: Object.freeze(pairs) }),
	};
}

function decodeFrame(bytes: Uint8Array): Frame | undefined {
	let value: unknown;
	try {
		value = decodeCanonical(bytes, FRAME_LIMITS);
	} catch {
		return undefined;
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record).sort().join(",");
	if (record.version !== 1) return undefined;
	if (record.kind === CURRENCY_KIND && keys === CURRENCY_KEYS.join(",")) return decodeCurrency(record);
	if (record.kind === VIEW_REQUEST_KIND && keys === VIEW_REQUEST_KEYS.join(",")) return { kind: "view-request" };
	if (record.kind === VIEW_KIND && keys === VIEW_KEYS.join(",")) return decodeView(record);
	if (record.kind === REQUEST_KIND && keys === REQUEST_KEYS.join(",")) {
		return Number.isSafeInteger(record.epoch) && Number(record.epoch) >= 0 && STORAGE_NOTICES.includes(record.full)
			? { kind: "request", epoch: Number(record.epoch), full: record.full as StorageNotice }
			: undefined;
	}
	if (record.kind === STORAGE_KIND && keys === STORAGE_KEYS.join(","))
		return STORAGE_NOTICES.includes(record.full) ? { kind: "storage", full: record.full as StorageNotice } : undefined;
	if (record.kind !== OFFER_KIND || keys !== OFFER_KEYS.join(",")) return undefined;
	const { cut, qc, trust, manifest, successorEpoch } = record;
	if (
		!(cut instanceof Uint8Array) ||
		!(qc instanceof Uint8Array) ||
		!(trust instanceof Uint8Array) ||
		!(manifest instanceof Uint8Array) ||
		!Number.isSafeInteger(successorEpoch) ||
		Number(successorEpoch) < 1
	)
		return undefined;
	return {
		kind: "offer",
		successorEpoch: Number(successorEpoch),
		bytes,
		offer: Object.freeze({
			exactCanonicalCutValueBytes: cut,
			exactCanonicalCommitQcBytes: qc,
			exactCanonicalTrustStateRecordBytes: trust,
			exactCanonicalSnapshotManifestBytes: manifest,
		}),
	};
}

/** The room's typed install expiry (V3RoomSuccessorInstallExpired, row 72), by name: no runtime import. */
function installExpired(error: unknown): boolean {
	for (let value: unknown = error, depth = 0; value instanceof Error && depth < 8; value = value.cause, depth++)
		if (value.name === "V3RoomSuccessorInstallExpired") return true;
	return false;
}

function message(error: unknown): string {
	if (error instanceof AggregateError)
		return `${error.message} ${error.errors.map(message).join(" ")} ${message(error.cause)}`.trim();
	if (error instanceof Error) return `${error.message} ${message(error.cause)}`.trim();
	return error === undefined ? "" : String(error);
}

/**
 * The room's successor-offer delivery (see the module comment).
 * @param input - Role, room, channel, and optional poll interval and hooks.
 * @returns The delivery; bind it once the room is open, close it with the room.
 */
export function createV3RoomSuccessorDelivery(
	input: Readonly<{
		role: "creator" | "member";
		objectId: string;
		channel: V3RoomSuccessorChannel;
		/**
		 * The creator's peer when the room's object id carries no routing hint for it (a scripted
		 * transport whose peer names are not the object's creator hint). Defaults to the hint.
		 */
		creatorPeer?: string;
		pollMs?: number;
		hooks?: V3RoomSuccessorDeliveryHooks;
	}>
): V3RoomSuccessorDelivery {
	const { role, channel } = input;
	const hooks = input.hooks ?? {};
	const creatorPeer = input.creatorPeer ?? v3RoomCreatorPeer(input.objectId);
	if (role === "member" && creatorPeer === undefined) throw new TypeError("v3 room creator peer is unknown");
	const pollMs = input.pollMs ?? V3_ROOM_SUCCESSOR_POLL_MS;
	let room: DeliveryRoom | undefined;
	let closed = false;
	const lifetime = new AbortController();
	const stats = {
		announced: 0,
		answered: 0,
		requested: 0,
		received: 0,
		ignored: 0,
		installed: 0,
		refused: 0,
		oversize: 0,
		malformed: 0,
		largestOfferBytes: 0,
		currencyAnswered: 0,
		currencyConfirmed: 0,
		behind: 0,
		storageNotices: 0,
		lastError: undefined as string | undefined,
	};
	// Creator.
	let latest: Readonly<{ successorEpoch: number; bytes: Uint8Array }> | undefined;
	const known = new Set<string>();
	const answeredAt = new Map<string, number>();
	// Creator: the requests that arrived while this page was still opening its room. A member asks as soon as
	// a reloaded creator connects, which is before the room is open, and asks again only after a poll.
	const early = new Map<string, Uint8Array>();
	// Member: when it last answered each peer's member-view request (creator restore currency).
	const viewAnsweredAt = new Map<string, number>();
	// Member: a request inside the rate limit is answered when the limit passes, never dropped.
	const viewDeferred = new Map<string, ReturnType<typeof setTimeout>>();
	// Member.
	let candidate: Extract<Frame, { kind: "offer" }> | undefined;
	// Sync before sending (live install rule): the creator's statement for an epoch ahead of the
	// room, kept for the install of that epoch; and an offer refused only for want of it.
	let aheadStatement: V3RoomCurrencyStatement | undefined;
	let awaitingStatement: Extract<Frame, { kind: "offer" }> | undefined;
	let installing: Promise<void> | undefined;
	let requestedAt = 0;
	let pollTimer: ReturnType<typeof setTimeout> | undefined;
	let pullRetryTimer: ReturnType<typeof setTimeout> | undefined;
	let pullFailures = 0;
	let creatorFull: StorageNotice = "";
	const failed: { bytes: Uint8Array; retryAt: number; failures: number }[] = [];
	const unsubscribe: (() => void)[] = [];

	const epoch = (): number => room?.authority()?.epoch ?? 0;
	const report = (error: unknown): void => {
		stats.lastError = message(error).slice(0, 400);
		hooks.onError?.(error);
	};
	const send = (peerId: string, bytes: Uint8Array): Promise<boolean> => {
		if (closed) return Promise.resolve(false);
		const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(SEND_DEADLINE_MS)]);
		return channel.send(peerId, bytes, signal).then(
			() => true,
			(error: unknown) => {
				if (!closed) report(error);
				return false;
			}
		);
	};
	const remember = (peerId: string): void => {
		if (peerId === channel.localPeerId || known.has(peerId)) return;
		if (known.size >= KNOWN_PEERS_MAX) {
			const oldest = known.values().next().value;
			if (oldest !== undefined) known.delete(oldest);
		}
		known.add(peerId);
	};

	// A pull the transport could not deliver (a typed dial or stream error) is retried on its own
	// backoff, capped at the slow poll: the member is the party that knows it is behind, and the
	// creator may stay idle (no later announcement) for good. A creator missing from the channel's
	// peer list is pulled all the same: the send dials it.
	const pullRetry = (): void => {
		if (closed || pullRetryTimer !== undefined) return;
		const wait = Math.min(pollMs, PULL_RETRY_MS[Math.min(pullFailures, PULL_RETRY_MS.length) - 1] ?? pollMs);
		pullRetryTimer = setTimeout(() => {
			pullRetryTimer = undefined;
			// The backoff is this retry's rate limit.
			requestedAt = 0;
			request();
		}, wait);
	};
	const request = (): void => {
		if (closed || role !== "member" || room === undefined || creatorPeer === undefined) return;
		const now = Date.now();
		if (now - requestedAt < REQUEST_MIN_INTERVAL_MS) return;
		requestedAt = now;
		stats.requested++;
		void send(
			creatorPeer,
			encodeCanonical({ kind: REQUEST_KIND, version: 1, epoch: epoch(), full: creatorFull }, FRAME_LIMITS)
		).then((sent) => {
			if (closed) return;
			if (sent) {
				pullFailures = 0;
				return;
			}
			pullFailures++;
			pullRetry();
		});
	};
	const poll = (): void => {
		if (closed) return;
		pollTimer = setTimeout(
			() => {
				pollTimer = undefined;
				request();
				poll();
			},
			creatorFull === "" ? pollMs : Math.min(pollMs, V3_ROOM_STORAGE_POLL_MS)
		);
	};
	// Creator: what its own room says now.
	const ownStorage = (): StorageNotice => {
		const status = room?.historyStorage?.();
		return status?.state === "full" ? status.reason : "";
	};
	const tellStorage = (peerId: string): void => {
		stats.storageNotices++;
		void send(peerId, encodeCanonical({ kind: STORAGE_KIND, version: 1, full: ownStorage() }, FRAME_LIMITS));
	};
	const storageStatus = (full: StorageNotice): V3RoomHistoryStorageStatus =>
		Object.freeze(full === "" ? { state: "ready" as const } : { state: "full" as const, reason: full });

	const backoffOf = (bytes: Uint8Array): (typeof failed)[number] | undefined =>
		failed.find((entry) => compareBytes(entry.bytes, bytes) === 0);
	const inBackoff = (offer: Extract<Frame, { kind: "offer" }>): boolean => {
		const previous = backoffOf(offer.bytes);
		return previous !== undefined && Date.now() < previous.retryAt;
	};
	const install = (): void => {
		if (installing !== undefined || closed) return;
		installing = (async (): Promise<void> => {
			while (!closed && candidate !== undefined) {
				let selected = candidate;
				candidate = undefined;
				const selectedRoom = room;
				if (selectedRoom === undefined || creatorPeer === undefined) return;
				if (selected.successorEpoch <= epoch()) {
					stats.ignored++;
					continue;
				}
				if (inBackoff(selected)) {
					stats.ignored++;
					continue;
				}
				const peers = [creatorPeer];
				const currencyFor = (successorEpoch: number): V3RoomCurrencyStatement | undefined =>
					aheadStatement?.epoch === successorEpoch ? aheadStatement : undefined;
				const currency = currencyFor(selected.successorEpoch);
				try {
					await observeV3RolloverStage("member-install", () =>
						selectedRoom.installCreatorSuccessor({
							offer: selected.offer,
							peers,
							...(currency === undefined ? {} : { currency }),
							// The creator serves only its latest successor: the room asks, right before it fetches
							// the material, for an offer that arrived while the install waited, and installs that.
							// A room that is not yet current installs a later epoch only with the creator's
							// statement for it (live install rule), so without one it keeps the checked offer.
							newest: () => {
								const later = candidate;
								if (later === undefined || later.successorEpoch <= selected.successorEpoch || inBackoff(later))
									return undefined;
								const laterCurrency = currencyFor(later.successorEpoch);
								if (laterCurrency === undefined && selectedRoom.localIssueCurrency?.() === "not-yet-current")
									return undefined;
								candidate = undefined;
								stats.ignored++;
								selected = later;
								return {
									offer: later.offer,
									peers,
									...(laterCurrency === undefined ? {} : { currency: laterCurrency }),
								};
							},
							// Asked without consuming the offer: this loop installs a newer offer next, so the creator has sealed
							// the epoch being installed. The install's settlement drain then defers its replacements to that next
							// install (rule R), and once the install has succeeded its held moves wait for it (once) instead of being
							// displaced (carry).
							queued: () => {
								const later = candidate;
								return later !== undefined && later.successorEpoch > epoch() && !inBackoff(later);
							},
						})
					);
					stats.installed++;
					const previous = backoffOf(selected.bytes);
					if (previous !== undefined) failed.splice(failed.indexOf(previous), 1);
					hooks.onInstalled?.(epoch());
				} catch (error) {
					if (closed) return;
					// Only the creator's statement is missing: it travels with the offer and installs on arrival.
					if (Reflect.get(error as object, "reason") === "statement-required") awaitingStatement = selected;
					stats.refused++;
					stats.lastError = message(error).slice(0, 400);
					hooks.onRefused?.(error);
					// Row 72: an install whose material did not arrive within its deadline already waited its
					// whole bound. Never back that offer off: ask for the creator's latest now and install it,
					// the same offer again included, so the member never stops following.
					if (installExpired(error)) {
						const previous = backoffOf(selected.bytes);
						if (previous !== undefined) failed.splice(failed.indexOf(previous), 1);
						setTimeout(() => request(), REQUEST_MIN_INTERVAL_MS);
						continue;
					}
					const previous = backoffOf(selected.bytes);
					const entry = previous ?? { bytes: selected.bytes, retryAt: 0, failures: 0 };
					entry.failures++;
					entry.retryAt =
						Date.now() + (RETRY_BACKOFF_MS[Math.min(entry.failures, RETRY_BACKOFF_MS.length) - 1] ?? 30_000);
					if (previous === undefined) {
						failed.push(entry);
						if (failed.length > FAILED_OFFERS_MAX) failed.shift();
					}
					// A successor the creator no longer serves: ask for its latest now. Otherwise the creator
					// may have rolled over meanwhile; ask for its latest after the backoff.
					const stale = message(error).includes("refused: stale");
					if (!closed)
						setTimeout(
							() => request(),
							stale ? REQUEST_MIN_INTERVAL_MS : Math.max(REQUEST_MIN_INTERVAL_MS, entry.retryAt - Date.now())
						);
				}
			}
		})().finally(() => {
			installing = undefined;
			if (candidate !== undefined && !closed) install();
		});
	};

	const answerView = (sender: string): void => {
		const selected = room;
		const evidence = selected?.creatorCurrencyEvidence;
		if (closed || role !== "member" || selected === undefined || evidence === undefined || viewDeferred.has(sender))
			return;
		const wait = (viewAnsweredAt.get(sender) ?? -Infinity) + ANSWER_MIN_INTERVAL_MS - Date.now();
		if (wait > 0) {
			if (viewDeferred.size >= KNOWN_PEERS_MAX) return;
			viewDeferred.set(
				sender,
				setTimeout(() => {
					viewDeferred.delete(sender);
					answerView(sender);
				}, wait)
			);
			return;
		}
		viewAnsweredAt.set(sender, Date.now());
		if (viewAnsweredAt.size > KNOWN_PEERS_MAX) viewAnsweredAt.delete(viewAnsweredAt.keys().next().value as string);
		void Promise.resolve()
			.then(() => evidence.call(selected))
			.then((value) => send(sender, encodeView(value)))
			.catch((error: unknown) => report(error));
	};

	const receive = (sender: string, bytes: Uint8Array): void => {
		if (closed) return;
		if (bytes.byteLength > V3_ROOM_SUCCESSOR_OFFER_MAX_BYTES) {
			stats.oversize++;
			return;
		}
		const frame = decodeFrame(bytes);
		if (frame === undefined) {
			stats.malformed++;
			return;
		}
		// Creator restore currency: a member answers its creator's request with its room's
		// creator-signed material. A creator's own ask (creatorMemberView) listens for answers.
		if (frame.kind === "view") return;
		if (frame.kind === "view-request") {
			// Any requester is answered (a restored creator device may come back under a new peer id):
			// the material is creator-signed and public, and the creator verifies it. Rate limited: a
			// request inside the limit is answered once it passes (a lost first answer would cost the
			// creator a whole resend interval), and a new connection starts the limit afresh.
			if (role !== "member" || room?.creatorCurrencyEvidence === undefined) return;
			answerView(sender);
			return;
		}
		if (frame.kind === "request") {
			if (role !== "creator") return;
			if (room === undefined) {
				if (early.size < KNOWN_PEERS_MAX || early.has(sender)) early.set(sender, bytes);
				return;
			}
			remember(sender);
			if (frame.full !== ownStorage()) tellStorage(sender);
			if (frame.epoch < epoch() && (latest?.successorEpoch ?? 0) < epoch()) {
				stats.behind++;
				try {
					hooks.onMemberBehind?.();
				} catch (error) {
					report(error);
				}
			}
			const now = Date.now();
			const offer = latest;
			const newer = offer !== undefined && offer.successorEpoch > frame.epoch;
			// Sync before sending: a member at this creator's epoch learns that it is current.
			let currency: Uint8Array | undefined;
			if (!newer && frame.epoch === epoch() && room?.currencyStatement !== undefined) {
				try {
					currency = encodeCurrency(room.currencyStatement());
				} catch (error) {
					report(error);
				}
			}
			if (!newer && currency === undefined) return;
			if (now - (answeredAt.get(sender) ?? 0) < ANSWER_MIN_INTERVAL_MS) return;
			answeredAt.set(sender, now);
			if (answeredAt.size > KNOWN_PEERS_MAX) answeredAt.delete(answeredAt.keys().next().value as string);
			if (newer) {
				stats.answered++;
				// A member behind this creator may have reopened its lineage from storage: it installs only
				// with this creator's statement for the offered epoch, so the statement goes first, in the
				// same answer (no extra round trip).
				let statement: Uint8Array | undefined;
				if (room?.currencyStatement !== undefined && epoch() === offer.successorEpoch) {
					try {
						statement = encodeCurrency(room.currencyStatement());
					} catch (error) {
						report(error);
					}
				}
				const offerBytes = offer.bytes;
				void (async (): Promise<void> => {
					if (statement !== undefined && (await send(sender, statement))) stats.currencyAnswered++;
					await send(sender, offerBytes);
				})();
			} else if (currency !== undefined) {
				stats.currencyAnswered++;
				void send(sender, currency);
			}
			return;
		}
		if (frame.kind === "storage") {
			if (role !== "member" || sender !== creatorPeer || frame.full === creatorFull) return;
			creatorFull = frame.full;
			if (pollTimer !== undefined) {
				clearTimeout(pollTimer);
				poll();
			}
			try {
				hooks.onCreatorStorage?.(storageStatus(creatorFull));
			} catch (error) {
				report(error);
			}
			return;
		}
		if (frame.kind === "currency") {
			const selected = room;
			if (role !== "member" || sender !== creatorPeer || selected?.confirmCurrent === undefined) return;
			if (selected.localIssueCurrency?.() === "current") return;
			if (frame.statement.epoch > epoch()) {
				// For the install of that epoch; an offer that waited only for it installs now.
				if (aheadStatement === undefined || frame.statement.epoch >= aheadStatement.epoch)
					aheadStatement = frame.statement;
				const waiting = awaitingStatement;
				if (waiting !== undefined && waiting.successorEpoch === frame.statement.epoch) {
					awaitingStatement = undefined;
					const entry = backoffOf(waiting.bytes);
					if (entry !== undefined) entry.retryAt = 0;
					if (candidate === undefined || waiting.successorEpoch >= candidate.successorEpoch) candidate = waiting;
					install();
				}
				return;
			}
			if (frame.statement.epoch !== epoch()) return;
			void selected.confirmCurrent(frame.statement).then(
				(result) => {
					if (result === "current") stats.currencyConfirmed++;
				},
				(error: unknown) => report(error)
			);
			return;
		}
		if (role !== "member") return;
		stats.received++;
		stats.largestOfferBytes = Math.max(stats.largestOfferBytes, bytes.byteLength);
		// Untrusted hint: keep the newest; anything not newer than the room's epoch is skipped.
		if (frame.successorEpoch <= epoch()) {
			stats.ignored++;
			return;
		}
		if (candidate === undefined || frame.successorEpoch >= candidate.successorEpoch) candidate = frame;
		install();
	};

	const creatorMemberView: V3RoomCreatorMemberView = Object.freeze({
		ask: (request: Parameters<V3RoomCreatorMemberView["ask"]>[0]): Promise<void> =>
			new Promise<void>((resolve) => {
				const asks = new Map<string, number>();
				const answered = new Set<string>();
				const cleanup: (() => void)[] = [];
				let stopped = false;
				const stop = (): void => {
					if (stopped) return;
					stopped = true;
					for (const end of cleanup.splice(0)) end();
					resolve();
				};
				if (role !== "creator" || closed || request.signal.aborted) return stop();
				const requestBytes = encodeCanonical({ kind: VIEW_REQUEST_KIND, version: 1 }, FRAME_LIMITS);
				const member = (peerId: string): boolean =>
					peerId !== channel.localPeerId && channel.infrastructure?.(peerId) !== true;
				const ask = (peerId: string, connected = false): void => {
					if (stopped || !member(peerId) || answered.has(peerId)) return;
					const count = connected ? 0 : (asks.get(peerId) ?? 0);
					if (count >= VIEW_ASKS_PER_PEER) return;
					asks.set(peerId, count + 1);
					// The room's answer window for this peer starts at its first ask on this connection.
					if (count === 0) request.asked?.(peerId);
					void send(peerId, requestBytes).then((sent) => {
						if (sent || stopped) return;
						const retry = setTimeout(() => ask(peerId), VIEW_RETRY_MS);
						cleanup.push(() => clearTimeout(retry));
					});
				};
				cleanup.push(
					channel.listen((sender, bytes) => {
						if (
							stopped ||
							bytes.byteLength > V3_ROOM_SUCCESSOR_OFFER_MAX_BYTES ||
							!asks.has(sender) ||
							answered.has(sender)
						)
							return;
						const frame = decodeFrame(bytes);
						if (frame?.kind !== "view" || frame.evidence.objectId !== request.objectId) return;
						answered.add(sender);
						request.answer(frame.evidence);
						request.answered?.(sender);
					})
				);
				cleanup.push(channel.onPeerConnected((peerId) => ask(peerId, true)));
				// A request lost on a fresh connection, or a peer that connected without a connection event, is asked again.
				const resend = setInterval(() => {
					for (const peerId of channel.peers()) ask(peerId);
				}, VIEW_RESEND_MS);
				cleanup.push(() => clearInterval(resend));
				request.signal.addEventListener("abort", stop, { once: true });
				cleanup.push(() => request.signal.removeEventListener("abort", stop));
				lifetime.signal.addEventListener("abort", stop, { once: true });
				cleanup.push(() => lifetime.signal.removeEventListener("abort", stop));
				for (const peerId of channel.peers()) ask(peerId);
				void channel.initialReach?.().then(
					(reach) => {
						if (!stopped && reach === "unreachable" && !channel.peers().some(member)) request.unreachable?.();
					},
					() => undefined
				);
			}),
	});

	if (role === "creator") unsubscribe.push(channel.listen(receive));

	return Object.freeze({
		role,
		creatorMemberView,
		bind(selected: DeliveryRoom): void {
			if (room !== undefined) throw new TypeError("v3 room successor delivery is already bound");
			if (closed) return;
			room = selected;
			observeV3DeliveryBind(role, selected, () => ({ ...stats }));
			if (role === "creator") {
				for (const [peerId, bytes] of early) receive(peerId, bytes);
				early.clear();
				const stop = selected.onHistoryStorage?.(() => {
					for (const peerId of selected.connectedPeers()) remember(peerId);
					const connected = new Set(channel.peers());
					for (const peerId of known) if (connected.has(peerId)) tellStorage(peerId);
				});
				if (stop !== undefined) unsubscribe.push(stop);
			} else {
				unsubscribe.push(channel.listen(receive));
				unsubscribe.push(
					channel.onPeerConnected((peerId) => {
						// A new connection (a reopened creator) is answered at once.
						viewAnsweredAt.delete(peerId);
						if (peerId === creatorPeer) {
							requestedAt = 0;
							pullFailures = 0;
							request();
						}
					})
				);
				request();
				poll();
			}
		},
		async publish(offer: V3RoomSuccessorOffer, successorEpoch: number): Promise<void> {
			if (closed || role !== "creator") return;
			const bytes = encodeOffer(offer, successorEpoch);
			if (bytes.byteLength > V3_ROOM_SUCCESSOR_OFFER_MAX_BYTES) {
				stats.oversize++;
				throw new RangeError(
					`v3 room successor offer is ${bytes.byteLength} bytes, above ${V3_ROOM_SUCCESSOR_OFFER_MAX_BYTES}`
				);
			}
			stats.largestOfferBytes = Math.max(stats.largestOfferBytes, bytes.byteLength);
			latest = Object.freeze({ successorEpoch, bytes });
			for (const peerId of room?.connectedPeers() ?? []) remember(peerId);
			const connected = new Set(channel.peers());
			const targets = [...known].filter((peerId) => connected.has(peerId));
			stats.announced += targets.length;
			await Promise.all(targets.map((peerId) => send(peerId, bytes)));
		},
		request,
		creatorReachable: (): boolean =>
			role === "creator" || (!closed && creatorPeer !== undefined && channel.peers().includes(creatorPeer)),
		creatorStorage: (): V3RoomHistoryStorageStatus => storageStatus(creatorFull),
		idle: async (): Promise<void> => {
			while (installing !== undefined) await installing;
		},
		stats: (): V3RoomSuccessorDeliveryStats => Object.freeze({ ...stats }),
		close(): void {
			if (closed) return;
			closed = true;
			lifetime.abort(new TypeError("v3 room successor delivery is closed"));
			if (pollTimer !== undefined) clearTimeout(pollTimer);
			if (pullRetryTimer !== undefined) clearTimeout(pullRetryTimer);
			for (const timer of viewDeferred.values()) clearTimeout(timer);
			viewDeferred.clear();
			for (const stop of unsubscribe.splice(0)) stop();
			channel.close();
		},
	});
}

/**
 * The page's delivery on its own node: `createV3RoomSuccessorDelivery` over
 * `createV3RoomSuccessorChannel(node, objectId)`.
 * @param node - The page's started node.
 * @param objectId - The room.
 * @param role - "creator" when this page seals the room, "member" otherwise (observers included).
 * @param hooks - Status and error reporting.
 * @returns The delivery; bind it once the room is open, close it with the room.
 */
export function openV3RoomSuccessorDelivery(
	node: V3RoomSuccessorNode,
	objectId: string,
	role: "creator" | "member",
	hooks?: V3RoomSuccessorDeliveryHooks
): V3RoomSuccessorDelivery {
	return createV3RoomSuccessorDelivery({
		role,
		objectId,
		channel: createV3RoomSuccessorChannel(node, objectId),
		...(hooks === undefined ? {} : { hooks }),
	});
}

/**
 * The creator's delivery of a room it moved to a new one: the last epoch the room closed before the
 * move. The move is a row of that epoch, so a member that is still behind (it was busy or away while
 * the room rolled over) finds its way to the new room only after this successor.
 * @param node - The page's started node.
 * @param source - The moved room (its session's `onMigrationTarget`).
 * @param onError - Error reporting; a member's next pull tries again.
 * @returns The delivery, or undefined when the room moved in its first epoch, where nobody is behind.
 */
export function openV3RoomMigrationSourceDelivery(
	node: V3RoomSuccessorNode,
	source: V3RoomMigrationSource,
	onError: (error: unknown) => void
): V3RoomSuccessorDelivery | undefined {
	const epoch = source.authority()?.epoch ?? 0;
	if (epoch < 1) return undefined;
	let publishing = false;
	const publish = (): void => {
		if (publishing) return;
		publishing = true;
		void source
			.exportCreatorSuccessor()
			.then((offer) => delivery.publish(offer, epoch))
			.catch(onError)
			.finally(() => {
				publishing = false;
			});
	};
	const delivery = openV3RoomSuccessorDelivery(node, source.objectId, "creator", { onError, onMemberBehind: publish });
	delivery.bind({
		authority: () => source.authority(),
		connectedPeers: () => source.connectedPeers(),
		currencyStatement: () => source.currencyStatement(),
		installCreatorSuccessor: () => Promise.reject(new TypeError("a moved room installs no successor")),
	});
	publish();
	return delivery;
}
