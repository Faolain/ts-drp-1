import { compareBytes, decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { canonicalWidth } from "@ts-drp/canonical/exact";
import { type SnapshotChunkProtocolPort, type SnapshotChunkProtocolStream } from "@ts-drp/network/snapshot-transfer";
import type { SignRegisteredVertexDigest } from "@ts-drp/protocol-v3";
import type {
	OwnedIdentityChallengeAdmission,
	OwnedSigningRequest,
} from "@ts-drp/protocol-v3/internal/owned-signing-request";
import { CREATOR_SUCCESSOR_TRANSPORT_LIMITS } from "@ts-drp/protocol-v3/internal/owned-signing-request";
import { decodeCreatorReattachmentCheckpoint } from "@ts-drp/protocol-v3/creator-checkpoint";
import {
	CREATOR_AUTHOR_ISSUANCE_FRONTIERS_MAX_RECORD_BYTES,
	CREATOR_AUTHOR_SETTLEMENT_MAX_RECORD_BYTES,
} from "@ts-drp/protocol-v3/creator-author-issuance-frontiers";
import { CREATOR_ISSUANCE_RETIREMENT_MAX_RECORD_BYTES } from "@ts-drp/protocol-v3/creator-issuance-retirement";
import { capturePromotionArray } from "@ts-drp/protocol-v3/internal/creator-forward-promotion";

import {
	SNAPSHOT_PULL_MAX_ATTEMPTS,
	SNAPSHOT_PULL_MAX_GLOBAL_SESSIONS,
	SNAPSHOT_PULL_TOTAL_MS,
	type SnapshotPeerAuthorization,
} from "../snapshot-transfer.js";
import { CREATOR_CLOSE_HISTORY_MAX_BYTES } from "./creator-close-history.js";
import { CREATOR_CLOSE_MEMBERSHIP_MAX_BYTES } from "./creator-close-membership.js";
// Imported from its import-free module, not through snapshot-transfer: this module is inside the import
// cycle snapshot-transfer -> v3-live -> creator-adoption -> creator-successor-transport and reads the bound
// at module top (CREATOR_MATERIAL_SESSION_IDLE_MS).
import { SNAPSHOT_PULL_INACTIVITY_MS } from "./snapshot-pull-inactivity.js";

// One bounded checkpoint plus its compact close membership. Requests keep their
// original manifest-frame ceiling; a response additionally carries at most one
// journal image's worth of immutable membership data, never vertex bodies.
const MAX_BYTES = CREATOR_SUCCESSOR_TRANSPORT_LIMITS.maxResponseBytes;
const FRAME_LIMITS = { maxBytes: MAX_BYTES, maxDepth: 2, maxItems: 64 };
const REQUEST_LIMITS = { ...FRAME_LIMITS, maxBytes: CREATOR_SUCCESSOR_TRANSPORT_LIMITS.maxRequestBytes };

/**
 * Captures only the bounded attempt roster, without invoking caller array accessors or iterators.
 * @param value The untrusted recipient peer roster.
 * @returns Detached peer identities bounded by the existing attempt and frame ceilings.
 */
export function captureCreatorSuccessorPeers(value: unknown): readonly string[] {
	const captured = capturePromotionArray(value, SNAPSHOT_PULL_MAX_ATTEMPTS);
	if (captured === undefined || captured.length === 0)
		throw new TypeError("creator recipient peer attempts are unbounded");
	const peers: string[] = [];
	for (const peer of captured) {
		if (typeof peer !== "string" || peer.length === 0)
			throw new TypeError("creator recipient peer identity is invalid");
		peers.push(peer);
	}
	canonicalWidth(peers, REQUEST_LIMITS);
	return Object.freeze([...new Set(peers)]);
}

export interface CreatorSuccessorAuxiliaryMaterial {
	readonly exactCanonicalSettlementBytes: Uint8Array | null;
	readonly exactCanonicalHistoryBytes: Uint8Array;
	/** Digest membership authenticated by the offered Cut; contains no local witnesses. */
	readonly exactCanonicalCloseMembershipBytes?: Uint8Array;
	/** Current-point proof, requested separately from adjacent source membership. */
	readonly exactCanonicalReattachmentCheckpointBytes?: Uint8Array;
	readonly exactCanonicalRetirementBytes?: Uint8Array;
	readonly exactCanonicalAggregateBytes?: Uint8Array;
}
interface SigningIdentity {
	readonly author: string;
	readonly sign: SignRegisteredVertexDigest;
	isAuthorizedAuthor(author: string): boolean;
}
/** Authenticated current-point unavailability; the admitted fetch may retry until adoption. */
export class CreatorCheckpointMaterialUnavailable extends Error {
	readonly code = "creator-checkpoint-not-adopted";
	readonly retryClass = "transient";
	constructor() {
		super("creator checkpoint material is not yet adopted");
		this.name = "CreatorCheckpointMaterialUnavailable";
	}
}
function decode(bytes: Uint8Array, keys: readonly string[]): Record<string, unknown> {
	const limits = keys.includes("exactCanonicalSettlementBytes") ? FRAME_LIMITS : REQUEST_LIMITS;
	const value = decodeCanonical(bytes, limits);
	let expectedKeys =
		value !== null &&
		typeof value === "object" &&
		keys.includes("exactCanonicalSettlementBytes") &&
		Object.hasOwn(value, "exactCanonicalRetirementBytes")
			? [...keys, "exactCanonicalRetirementBytes", "exactCanonicalAggregateBytes"]
			: keys;
	if (
		value !== null &&
		typeof value === "object" &&
		keys.includes("exactCanonicalSettlementBytes") &&
		Object.hasOwn(value, "exactCanonicalCloseMembershipBytes")
	)
		expectedKeys = [...expectedKeys, "exactCanonicalCloseMembershipBytes"];
	if (
		value !== null &&
		typeof value === "object" &&
		keys.includes("exactCanonicalSettlementBytes") &&
		Object.hasOwn(value, "exactCanonicalReattachmentCheckpointBytes")
	)
		expectedKeys = [...expectedKeys, "exactCanonicalReattachmentCheckpointBytes"];
	if (
		value !== null &&
		typeof value === "object" &&
		!keys.includes("exactCanonicalSettlementBytes") &&
		Object.hasOwn(value, "materialKind")
	)
		expectedKeys = [...expectedKeys, "materialKind"];
	if (
		value !== null &&
		typeof value === "object" &&
		keys.includes("exactCanonicalSettlementBytes") &&
		Reflect.get(value, "kind") === "creator-successor-material-unavailable"
	)
		expectedKeys = [
			"kind",
			"version",
			"nonce",
			"manifestDigest",
			"requesterPeer",
			"sourcePeer",
			"author",
			"signature",
			"reason",
		];
	if (
		value === null ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		compareBytes(bytes, encodeCanonical(value, limits)) !== 0 ||
		Object.keys(value).sort().join(",") !== [...expectedKeys].sort().join(",")
	)
		throw new TypeError("creator material frame is invalid");
	return value as Record<string, unknown>;
}
function digest(value: unknown): Uint8Array {
	return hashDomain("ts-drp/creator-successor-transport/v1", encodeCanonical(value, FRAME_LIMITS));
}
const ownedTransportRequests = new WeakMap<OwnedSigningRequest, OwnedIdentityChallengeAdmission>();
/** Consumer only of this original transport owner's private request registry. */
export function consumeOwnedCreatorTransportSigningRequest(
	request: unknown
): OwnedIdentityChallengeAdmission | undefined {
	if (request === null || typeof request !== "object") return undefined;
	const captured = ownedTransportRequests.get(request as OwnedSigningRequest);
	ownedTransportRequests.delete(request as OwnedSigningRequest);
	return captured;
}
/** Original bounded transfer turn: routing possession never grants operation,
 * source membership, finality or successor validity. No caller mint is exported. */
async function signTransportFrame(
	identity: SigningIdentity,
	frame: Record<string, unknown>,
	signal: AbortSignal
): Promise<Uint8Array> {
	const bytes = encodeCanonical(frame, FRAME_LIMITS),
		request = Object.freeze({}) as OwnedSigningRequest;
	if (frame.author !== identity.author || !/^[0-9a-f]{64}$/u.test(identity.author))
		throw new TypeError("creator transport signing author is invalid");
	let active = true;
	const check = (): void => {
		if (!active) throw new TypeError("creator transport original signing turn is released");
		signal.throwIfAborted();
		if (compareBytes(bytes, encodeCanonical(frame, FRAME_LIMITS)) !== 0)
			throw new TypeError("creator transport exact frame changed");
	};
	ownedTransportRequests.set(
		request,
		Object.freeze({
			kind: "transport",
			bytes,
			publicKey: Uint8Array.from(identity.author.match(/../gu) ?? [], (byte) => Number.parseInt(byte, 16)),
			checkWhile: async <T>(action: () => Promise<T>): Promise<T> => {
				check();
				const value = await action();
				check();
				return value;
			},
		})
	);
	try {
		check();
		const signature = await identity.sign(hashDomain("ts-drp/creator-successor-transport/v1", bytes), request);
		check();
		return signature;
	} finally {
		active = false;
		ownedTransportRequests.delete(request);
	}
}
async function verify(author: unknown, signature: unknown, value: unknown): Promise<boolean> {
	if (
		typeof author !== "string" ||
		!/^[0-9a-f]{64}$/u.test(author) ||
		!(signature instanceof Uint8Array) ||
		signature.byteLength !== 64
	)
		return false;
	const key = Uint8Array.from(author.match(/../gu) ?? [], (byte) => Number.parseInt(byte, 16));
	const imported = await crypto.subtle.importKey("raw", key, "Ed25519", false, ["verify"]);
	return crypto.subtle.verify("Ed25519", imported, Uint8Array.from(signature), Uint8Array.from(digest(value)));
}
function auxiliary(record: Record<string, unknown>): CreatorSuccessorAuxiliaryMaterial {
	const settlement = record.exactCanonicalSettlementBytes,
		history = record.exactCanonicalHistoryBytes;
	if (
		(settlement !== null &&
			(!(settlement instanceof Uint8Array) ||
				settlement.byteLength === 0 ||
				settlement.byteLength > CREATOR_AUTHOR_SETTLEMENT_MAX_RECORD_BYTES)) ||
		!(history instanceof Uint8Array) ||
		history.byteLength === 0 ||
		history.byteLength > CREATOR_CLOSE_HISTORY_MAX_BYTES
	)
		throw new TypeError("creator material bounds are invalid");
	const retirement = record.exactCanonicalRetirementBytes,
		aggregate = record.exactCanonicalAggregateBytes;
	if (
		settlement === null
			? !(retirement instanceof Uint8Array) ||
				retirement.byteLength === 0 ||
				retirement.byteLength > CREATOR_ISSUANCE_RETIREMENT_MAX_RECORD_BYTES ||
				!(aggregate instanceof Uint8Array) ||
				aggregate.byteLength === 0 ||
				aggregate.byteLength > CREATOR_AUTHOR_ISSUANCE_FRONTIERS_MAX_RECORD_BYTES
			: retirement !== undefined || aggregate !== undefined
	)
		throw new TypeError("creator material none companions are invalid");
	const membership = record.exactCanonicalCloseMembershipBytes;
	if (
		membership !== undefined &&
		(!(membership instanceof Uint8Array) ||
			membership.byteLength === 0 ||
			membership.byteLength > CREATOR_CLOSE_MEMBERSHIP_MAX_BYTES)
	)
		throw new TypeError("creator material membership bounds are invalid");
	const checkpoint = record.exactCanonicalReattachmentCheckpointBytes;
	if (checkpoint !== undefined && decodeCreatorReattachmentCheckpoint(checkpoint) === undefined)
		throw new TypeError("creator material checkpoint bounds are invalid");
	return Object.freeze({
		exactCanonicalSettlementBytes: settlement === null ? null : Uint8Array.from(settlement as Uint8Array),
		exactCanonicalHistoryBytes: Uint8Array.from(history),
		...(membership === undefined
			? {}
			: { exactCanonicalCloseMembershipBytes: Uint8Array.from(membership as Uint8Array) }),
		...(checkpoint === undefined
			? {}
			: { exactCanonicalReattachmentCheckpointBytes: Uint8Array.from(checkpoint as Uint8Array) }),
		...(settlement === null
			? {
					exactCanonicalRetirementBytes: Uint8Array.from(retirement as Uint8Array),
					exactCanonicalAggregateBytes: Uint8Array.from(aggregate as Uint8Array),
				}
			: {}),
	});
}

/** Why a creator's material server refused a request outright (it will never answer it). */
export type CreatorSuccessorMaterialRefusalReason = "unauthorized" | "stale";
const REFUSAL_REASONS: readonly string[] = ["unauthorized", "stale"];
const REFUSAL_KEYS = ["kind", "nonce", "reason", "requesterPeer", "sourcePeer", "version"] as const;
const REFUSAL_MAX_BYTES = 512;
const REFUSAL_LIMITS = { maxBytes: REFUSAL_MAX_BYTES, maxDepth: 2, maxItems: 64 };

/** The source refused this request explicitly: terminal for that source, never retried. */
export class CreatorSuccessorMaterialRefused extends Error {
	readonly code = "creator-successor-material-refused";
	readonly retryClass = "terminal";
	/**
	 * @param reason - Why the creator refused.
	 */
	constructor(readonly reason: CreatorSuccessorMaterialRefusalReason) {
		super(`creator material request was refused: ${reason}`);
		this.name = "CreatorSuccessorMaterialRefused";
	}
}

async function refuse(
	stream: SnapshotChunkProtocolStream,
	nonce: unknown,
	reason: CreatorSuccessorMaterialRefusalReason,
	sourcePeer: string
): Promise<void> {
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(new Error("creator material refusal timed out")),
		SNAPSHOT_PULL_INACTIVITY_MS
	);
	try {
		await stream.write(
			encodeCanonical(
				{
					kind: "creator-successor-material-refused",
					version: 1,
					reason,
					nonce: nonce instanceof Uint8Array && nonce.byteLength === 32 ? Uint8Array.from(nonce) : new Uint8Array(0),
					requesterPeer: stream.peerId,
					sourcePeer,
				},
				REFUSAL_LIMITS
			),
			{ signal: controller.signal }
		);
		await stream.close();
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The source's explicit refusal of this exact request, or undefined when the frame is not one.
 * @param bytes - The response frame.
 * @param nonce - This request's nonce.
 * @param requesterPeer - This requester.
 * @param sourcePeer - The source asked.
 * @returns The refusal reason.
 */
function refusalOf(
	bytes: Uint8Array,
	nonce: Uint8Array,
	requesterPeer: string,
	sourcePeer: string
): CreatorSuccessorMaterialRefusalReason | undefined {
	if (bytes.byteLength > REFUSAL_MAX_BYTES) return undefined;
	let value: unknown;
	try {
		value = decodeCanonical(bytes, REFUSAL_LIMITS);
	} catch {
		return undefined;
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (
		record.kind !== "creator-successor-material-refused" ||
		Object.keys(record).sort().join(",") !== REFUSAL_KEYS.join(",") ||
		record.version !== 1 ||
		typeof record.reason !== "string" ||
		!REFUSAL_REASONS.includes(record.reason) ||
		record.requesterPeer !== requesterPeer ||
		record.sourcePeer !== sourcePeer ||
		!(record.nonce instanceof Uint8Array) ||
		compareBytes(record.nonce, nonce) !== 0
	)
		return undefined;
	return record.reason as CreatorSuccessorMaterialRefusalReason;
}

/**
 * How long a member's serving session may sit idle (no request from it, nothing served to it) before a
 * new requester meeting a full session table may take its place. A member pulls its chunks back to
 * back right after its material, and its own reads time out after SNAPSHOT_PULL_INACTIVITY_MS, so a
 * session idle this long has ended or failed on the member's side. An active session is never evicted
 * unless every chunk has already been served to it (decision row 150).
 */
export const CREATOR_MATERIAL_SESSION_IDLE_MS = SNAPSHOT_PULL_INACTIVITY_MS;

/**
 * Peer possession binds routing, while signed protocol carriers remain the only successor authority.
 * @param input Native source material, its current application identity and authenticated transport peers.
 * @returns A bounded transient peer binding and native control-frame handler.
 */
export function createCreatorSuccessorMaterialServer(
	input: Readonly<{
		identity: SigningIdentity;
		localPeerId: string;
		/** Explicit app reader policy, distinct from trusted source author admission. */
		isAuthorizedReader?(author: string): boolean;
		manifestDigest: string;
		material: CreatorSuccessorAuxiliaryMaterial;
		connectedPeers(): readonly string[];
		/**
		 * Optional gate before an authorized request's signed response (decision row 61: the room
		 * holds it until the creator has adopted the successor it serves). A refusal never waits.
		 */
		admitResponse?(peerId: string, signal: AbortSignal): Promise<void>;
		/**
		 * The carrier of a closed epoch this creator still holds (in memory, or rebuilt from its
		 * retained durable state), for a member's skip install from that epoch; undefined when it
		 * holds none. A rejection is answered as unavailable.
		 */
		departed?(
			scope: CreatorSuccessorDepartedScope
		): CreatorSuccessorDepartedCarrier | undefined | Promise<CreatorSuccessorDepartedCarrier | undefined>;
		/**
		 * The served snapshot's chunk count: once every chunk has been served to a member its session is
		 * complete (see served) and a new requester may take its place at once. Without it a session
		 * gives way only by its deadline, idleness or a disconnect.
		 */
		chunkCount?: number;
		/** Milliseconds clock for session deadlines and idleness (tests); default performance.now. */
		clock?(): number;
	}>
): Readonly<{
	authorization: SnapshotPeerAuthorization;
	control(stream: SnapshotChunkProtocolStream, bytes: Uint8Array): Promise<boolean>;
	/** The snapshot owner served these chunk indices of the manifest to this peer (its session's progress). */
	served(peerId: string, indices: readonly number[]): void;
}> {
	// One serving session per member: opened by its material response, it authorizes that member's
	// manifest and chunk pulls. SNAPSHOT_PULL_MAX_GLOBAL_SESSIONS bounds the CONCURRENT sessions, not
	// the members served in an epoch: a session ends when its pull deadline (SNAPSHOT_PULL_TOTAL_MS
	// from the material response) passes or the member disconnects, and a new requester meeting a full
	// table may take the place of a complete session (every chunk served to it) at once, else of one
	// idle (no request, nothing served) for CREATOR_MATERIAL_SESSION_IDLE_MS. Decision row 150: a
	// complete session keeps authorizing its member until then. Served is this owner's write and
	// close, not the member's receipt: a member whose last chunk read failed asks for it again within
	// the same pull, and a member may ask for the manifest again; ending the session at completion
	// refused both although nothing needed its place.
	const clock = input.clock ?? ((): number => performance.now());
	const chunkCount =
		input.chunkCount !== undefined && Number.isSafeInteger(input.chunkCount) && input.chunkCount > 0
			? input.chunkCount
			: undefined;
	const sessions = new Map<string, { author: string; openedAt: number; activeAt: number; served: Set<number> }>();
	const prune = (now: number, connected: ReadonlySet<string>): void => {
		for (const [peer, session] of sessions)
			if (!connected.has(peer) || now - session.openedAt >= SNAPSHOT_PULL_TOTAL_MS) sessions.delete(peer);
	};
	return Object.freeze({
		authorization: Object.freeze({
			authorForPeer: (peer: string) => {
				const now = clock();
				prune(now, new Set(input.connectedPeers()));
				const session = sessions.get(peer);
				if (session === undefined) return undefined;
				// A request from the member: its session is active.
				session.activeAt = now;
				return session.author;
			},
			isAuthorizedAuthor: input.isAuthorizedReader ?? input.identity.isAuthorizedAuthor,
		}),
		control: async (stream: SnapshotChunkProtocolStream, bytes: Uint8Array): Promise<boolean> => {
			const first = decodeCanonical(bytes, FRAME_LIMITS) as Record<string, unknown>;
			if (first?.kind === DEPARTED_REQUEST_KIND) {
				await serveDeparted(input, stream, bytes);
				return true;
			}
			if (first?.kind !== "creator-successor-material-request") return false;
			const request = decode(bytes, [
				"kind",
				"version",
				"nonce",
				"manifestDigest",
				"requesterPeer",
				"sourcePeer",
				"author",
				"signature",
			]);
			const { signature, ...proof } = request;
			const checkpointRequested = request.version === 2 && request.materialKind === "checkpoint";
			// A request this server will never answer gets an explicit refusal, so the requester stops
			// instead of retrying an abort it must treat as transient. The refusal is unsigned: it is
			// bound to the authenticated stream's peers and the request's nonce, grants nothing, and
			// only ends the requester's attempts at this one peer.
			const refusal: CreatorSuccessorMaterialRefusalReason | undefined =
				!(checkpointRequested || (request.version === 1 && !Object.hasOwn(request, "materialKind"))) ||
				request.requesterPeer !== stream.peerId ||
				request.sourcePeer !== input.localPeerId ||
				!(request.nonce instanceof Uint8Array) ||
				request.nonce.byteLength !== 32 ||
				typeof request.author !== "string" ||
				!(input.isAuthorizedReader ?? input.identity.isAuthorizedAuthor)(request.author) ||
				!(await verify(request.author, signature, proof))
					? "unauthorized"
					: request.manifestDigest !== input.manifestDigest
						? "stale"
						: undefined;
			if (refusal !== undefined) {
				await refuse(stream, request.nonce, refusal, input.localPeerId);
				return true;
			}
			// Routing possession is transient and bounded by the existing transfer session ceiling, counted
			// in concurrent sessions. A full table admits a new requester only in place of a complete
			// session, else an idle one (the least recently active of either); otherwise it is refused and
			// retries by itself (row 61 pacing).
			const now = clock();
			const connected = new Set(input.connectedPeers());
			prune(now, connected);
			if (!connected.has(stream.peerId)) throw new TypeError("creator material requester disconnected");
			if (!sessions.has(stream.peerId) && sessions.size >= SNAPSHOT_PULL_MAX_GLOBAL_SESSIONS) {
				let victim: string | undefined;
				let victimRank = 0;
				let victimAt = Infinity;
				for (const [peer, session] of sessions) {
					// 2: complete (every chunk served); 1: idle; 0: active and incomplete, never evicted.
					const rank =
						chunkCount !== undefined && session.served.size >= chunkCount
							? 2
							: now - session.activeAt >= CREATOR_MATERIAL_SESSION_IDLE_MS
								? 1
								: 0;
					if (rank > victimRank || (rank > 0 && rank === victimRank && session.activeAt < victimAt)) {
						victim = peer;
						victimRank = rank;
						victimAt = session.activeAt;
					}
				}
				if (victim === undefined) throw new TypeError("creator material requester session limit reached");
				sessions.delete(victim);
			}
			// A string: any other author was refused above. A repeated request opens a fresh session.
			sessions.set(stream.peerId, {
				author: request.author as string,
				openedAt: now,
				activeAt: now,
				served: new Set(),
			});
			const {
				exactCanonicalCloseMembershipBytes: membership,
				exactCanonicalReattachmentCheckpointBytes: checkpoint,
				...common
			} = auxiliary(input.material as unknown as Record<string, unknown>);
			const unavailable = checkpointRequested && checkpoint === undefined;
			const response = {
				...(unavailable
					? { kind: "creator-successor-material-unavailable", version: 1, reason: "checkpoint-not-adopted" }
					: {
							...common,
							...(checkpointRequested
								? { exactCanonicalReattachmentCheckpointBytes: checkpoint }
								: membership === undefined
									? {}
									: { exactCanonicalCloseMembershipBytes: membership }),
							kind: "creator-successor-material-response",
							version: checkpointRequested ? 3 : membership === undefined ? 1 : 2,
						}),
				nonce: request.nonce,
				manifestDigest: input.manifestDigest,
				requesterPeer: stream.peerId,
				sourcePeer: input.localPeerId,
				author: input.identity.author,
			};
			// Reserve the whole signed response before entering its signing turn.
			// The separately requested checkpoint never consumes membership space.
			const responseLimits = checkpointRequested ? REQUEST_LIMITS : FRAME_LIMITS;
			canonicalWidth({ ...response, signature: new Uint8Array(64) }, responseLimits);
			const controller = new AbortController();
			const timer = setTimeout(
				() => controller.abort(new Error("creator material response timed out")),
				SNAPSHOT_PULL_INACTIVITY_MS
			);
			try {
				await input.admitResponse?.(stream.peerId, controller.signal);
				await stream.write(
					encodeCanonical(
						{ ...response, signature: await signTransportFrame(input.identity, response, controller.signal) },
						responseLimits
					),
					{ signal: controller.signal }
				);
				await stream.close();
			} finally {
				clearTimeout(timer);
			}
			return true;
		},
		served: (peerId: string, indices: readonly number[]): void => {
			const session = sessions.get(peerId);
			if (session === undefined) return;
			session.activeAt = clock();
			for (const index of indices)
				if (Number.isSafeInteger(index) && index >= 0 && (chunkCount === undefined || index < chunkCount))
					session.served.add(index);
			// Every chunk served, the session is complete: it still authorizes this member (served is not
			// received) but a new requester may take its place at once (decision row 150).
		},
	});
}

/**
 * Reviewed pacing of a Writer's retries of transient creator-successor material unavailability
 * (decision row 61, option E). After a round in which every connected candidate failed
 * transiently, or none was connected, the next round waits this long, doubling per round up to
 * the maximum. One attempt is in flight at a time and each keeps its own
 * SNAPSHOT_PULL_INACTIVITY_MS deadline, so a fetch makes at most one attempt per listed peer
 * (at most SNAPSHOT_PULL_MAX_ATTEMPTS) per round. There is no total deadline: a creator holds an
 * early request until it has adopted the successor it serves, and any finite total would only move
 * that cliff. The fetch ends when the material arrives, when every listed peer has failed
 * terminally, or when its caller's lifetime (`retryUntil`) ends.
 */
export const CREATOR_SUCCESSOR_MATERIAL_RETRY_INITIAL_MS = 250 as const;
/** The longest pause between two rounds of material attempts (see CREATOR_SUCCESSOR_MATERIAL_RETRY_INITIAL_MS). */
export const CREATOR_SUCCESSOR_MATERIAL_RETRY_MAX_MS = 5_000 as const;

type ReceivedCreatorSuccessorMaterial = CreatorSuccessorAuxiliaryMaterial &
	Readonly<{ authorization: SnapshotPeerAuthorization; peers: readonly string[] }>;

/**
 * One material attempt's outcome. Transient: the attempt's own deadline or the caller's lifetime
 * ended it, or opening, writing or reading the stream failed (a reset, an ended stream, no
 * connection). Terminal: signing failed, the source refused the request explicitly (an
 * unauthorized reader, or a successor it no longer serves), or the response itself is unacceptable (malformed frame,
 * wrong kind, version, manifest, peers or nonce, unauthorized author, bad signature, invalid
 * bounds). Uncertain cleanup: the stream's release could not be confirmed.
 */
type MaterialAttempt =
	| Readonly<{ kind: "received"; value: ReceivedCreatorSuccessorMaterial }>
	| Readonly<{ kind: "transient" | "terminal" | "uncertain-cleanup"; failure: unknown }>;

async function attemptCreatorSuccessorMaterial(
	input: Readonly<{
		transport: SnapshotChunkProtocolPort;
		identity: SigningIdentity;
		manifestDigest: string;
		materialKind?: "checkpoint";
	}>,
	peer: string,
	lifetime: AbortSignal | undefined
): Promise<MaterialAttempt> {
	const nonce = crypto.getRandomValues(new Uint8Array(32));
	const request = {
		kind: "creator-successor-material-request",
		version: input.materialKind === "checkpoint" ? 2 : 1,
		...(input.materialKind === "checkpoint" ? { materialKind: "checkpoint" } : {}),
		nonce,
		manifestDigest: input.manifestDigest,
		requesterPeer: input.transport.localPeerId,
		sourcePeer: peer,
		author: input.identity.author,
	};
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(new Error("creator material request timed out")),
		SNAPSHOT_PULL_INACTIVITY_MS
	);
	const lifetimeEnded = (): void => controller.abort(lifetime?.reason);
	lifetime?.addEventListener("abort", lifetimeEnded, { once: true });
	if (lifetime?.aborted === true) lifetimeEnded();
	let stream: SnapshotChunkProtocolStream | undefined;
	let received: ReceivedCreatorSuccessorMaterial | undefined;
	let retryableUnavailable = false;
	let phase: "stream" | "signing" | "response" = "stream";
	let failed = false;
	let cleanupFailed = false;
	let primary: unknown;
	const cleanupFailure = (error: unknown): void => {
		cleanupFailed = true;
		primary = failed
			? new AggregateError([primary, error], "creator material attempt and cleanup failed", { cause: primary })
			: error;
		failed = true;
	};
	try {
		stream = await input.transport.open(peer, { signal: controller.signal });
		phase = "signing";
		const signature = await signTransportFrame(input.identity, request, controller.signal);
		phase = "stream";
		await stream.write(encodeCanonical({ ...request, signature }, FRAME_LIMITS), { signal: controller.signal });
		const bytes = await stream.read(MAX_BYTES, { signal: controller.signal });
		phase = "response";
		const refused = refusalOf(bytes, nonce, input.transport.localPeerId, peer);
		if (refused !== undefined) throw new CreatorSuccessorMaterialRefused(refused);
		const response = decode(bytes, [
			"kind",
			"version",
			"nonce",
			"manifestDigest",
			"requesterPeer",
			"sourcePeer",
			"author",
			"signature",
			"exactCanonicalSettlementBytes",
			"exactCanonicalHistoryBytes",
		]);
		const { signature: responseSignature, ...proof } = response;
		const unavailable = response.kind === "creator-successor-material-unavailable";
		if (
			(unavailable
				? input.materialKind !== "checkpoint" ||
					response.version !== 1 ||
					response.reason !== "checkpoint-not-adopted" ||
					bytes.byteLength > REQUEST_LIMITS.maxBytes
				: response.kind !== "creator-successor-material-response" ||
					(input.materialKind === "checkpoint"
						? response.version !== 3 ||
							!Object.hasOwn(response, "exactCanonicalReattachmentCheckpointBytes") ||
							Object.hasOwn(response, "exactCanonicalCloseMembershipBytes") ||
							bytes.byteLength > REQUEST_LIMITS.maxBytes
						: (response.version !== 1 && response.version !== 2) ||
							(response.version === 2) !== Object.hasOwn(response, "exactCanonicalCloseMembershipBytes") ||
							Object.hasOwn(response, "exactCanonicalReattachmentCheckpointBytes"))) ||
			response.manifestDigest !== input.manifestDigest ||
			response.requesterPeer !== input.transport.localPeerId ||
			response.sourcePeer !== peer ||
			!(response.nonce instanceof Uint8Array) ||
			compareBytes(response.nonce, nonce) !== 0 ||
			typeof response.author !== "string" ||
			!input.identity.isAuthorizedAuthor(response.author) ||
			!(await verify(response.author, responseSignature, proof))
		)
			throw new TypeError("creator material source is unauthorized");
		if (unavailable) {
			retryableUnavailable = true;
			throw new CreatorCheckpointMaterialUnavailable();
		}
		const author = response.author;
		received = Object.freeze({
			...auxiliary(response),
			peers: Object.freeze([peer]),
			authorization: Object.freeze({
				authorForPeer: (candidate: string) => (candidate === peer ? author : undefined),
				isAuthorizedAuthor: input.identity.isAuthorizedAuthor,
			}),
		});
	} catch (error) {
		failed = true;
		primary = error;
	}
	clearTimeout(timer);
	lifetime?.removeEventListener("abort", lifetimeEnded);
	if (failed) {
		try {
			stream?.abort(primary instanceof Error ? primary : undefined);
		} catch (error) {
			cleanupFailure(error);
		}
	}
	try {
		await stream?.close();
	} catch (error) {
		cleanupFailure(error);
		try {
			stream?.abort(error instanceof Error ? error : undefined);
		} catch (abortError) {
			cleanupFailure(abortError);
		}
	}
	if (cleanupFailed) return { kind: "uncertain-cleanup", failure: primary };
	if (!failed && received !== undefined) return { kind: "received", value: received };
	// The network port wraps both framing violations and ordinary resets in protocol-violation.
	// Only the length decoder's definite violations are terminal before a response is available.
	let framingViolation = false;
	let cause = primary;
	for (let depth = 0; depth < 8 && cause instanceof Error; depth++) {
		if (cause.name === "InvalidDataLengthError" || cause.name === "InvalidDataLengthLengthError") {
			framingViolation = true;
			break;
		}
		cause = cause.cause;
	}
	const terminal =
		framingViolation ||
		(phase === "response" && !retryableUnavailable) ||
		(phase === "signing" && !controller.signal.aborted);
	return { kind: terminal ? "terminal" : "transient", failure: primary };
}

/**
 * Waits between two rounds of material attempts.
 * @param ms The pause.
 * @param lifetime The caller's lifetime.
 * @returns Whether the pause completed (false when the lifetime ended first).
 */
function pauseMaterialRetry(ms: number, lifetime: AbortSignal): Promise<boolean> {
	return new Promise((resolve) => {
		if (lifetime.aborted) {
			resolve(false);
			return;
		}
		const done = (completed: boolean): void => {
			clearTimeout(timer);
			lifetime.removeEventListener("abort", ended);
			resolve(completed);
		};
		const ended = (): void => done(false);
		const timer = setTimeout(() => done(true), ms);
		lifetime.addEventListener("abort", ended, { once: true });
	});
}

/**
 * Fetches bounded operation-private native materials over existing unlimited authenticated streams.
 * Without `retryUntil`, one pass over the connected listed peers. With it (decision row 61, option
 * E), transient unavailability is retried with a fresh nonce, rotating over the listed peers that
 * are connected at each round, one attempt in flight, paced by CREATOR_SUCCESSOR_MATERIAL_RETRY_*,
 * until the material arrives, every listed peer has failed terminally, or `retryUntil` aborts.
 * Uncertain stream cleanup ends the fetch at once in both modes. The failure kept for the
 * diagnostic is one per listed peer, in first-failure order.
 * @param input The actual recipient transport, application identity and expected native manifest.
 * @returns Detached verified material and its operation-private source authorization.
 */
export async function receiveCreatorSuccessorMaterial(
	input: Readonly<{
		transport: SnapshotChunkProtocolPort;
		identity: SigningIdentity;
		peers: readonly string[];
		manifestDigest: string;
		/** A gap requests current-point proof instead of the unrelated final-close membership. */
		materialKind?: "checkpoint";
		/** The caller's lifetime; when present, transient unavailability is retried until it aborts. */
		retryUntil?: AbortSignal;
	}>
): Promise<ReceivedCreatorSuccessorMaterial> {
	const peers = captureCreatorSuccessorPeers(input.peers);
	const lifetime = input.retryUntil;
	const failures = new Map<string, unknown>();
	const terminal = new Set<string>();
	let pause: number = CREATOR_SUCCESSOR_MATERIAL_RETRY_INITIAL_MS;
	const failure = (): AggregateError => {
		const errors = [...failures.values()];
		const cause = errors[0] ?? lifetime?.reason;
		return new AggregateError(errors, "creator successor material transport failed", {
			cause: cause instanceof AggregateError ? (cause.cause ?? cause) : cause,
		});
	};
	for (;;) {
		const connected = new Set(input.transport.connectedPeers());
		for (const peer of peers) {
			if (lifetime?.aborted === true) throw failure();
			if (terminal.has(peer) || !connected.has(peer)) continue;
			const attempt = await attemptCreatorSuccessorMaterial(input, peer, lifetime);
			if (attempt.kind === "received") return attempt.value;
			failures.set(peer, attempt.failure);
			// A later peer must not hide uncertain native stream cleanup.
			if (attempt.kind === "uncertain-cleanup") throw failure();
			if (attempt.kind === "terminal") terminal.add(peer);
		}
		if (lifetime === undefined || peers.every((peer) => terminal.has(peer))) throw failure();
		if (!(await pauseMaterialRetry(pause, lifetime))) throw failure();
		pause = Math.min(pause * 2, CREATOR_SUCCESSOR_MATERIAL_RETRY_MAX_MS);
	}
}

// ---------------------------------------------------------------------------------------------
// The departed scope's carrier (fix/skip-scope-carrier).
//
// A skip install's material (a reattachment checkpoint) authenticates the target from the Cut before
// it; the epoch the member departed from closes on a Cut the member never received, so its journal
// scope (holding the creator's received rows) had no closed-membership carrier and was never
// collectible. A member making a skip install asks for that epoch's carrier separately: the Cut
// that closed it, the Cut's commit QC, the successor trust record it produced, and its closed
// membership, exactly what an adjacent install's offer and material supply. The member
// authenticates Cut/QC/trust against its own current trust (as an adjacent offer) and the membership
// against the Cut, and records it through the adjacent path; the retirement re-verifies it on every
// classification. The response frame is signed for its request (nonce, requester, manifest,
// departed scope) under the transport's domain, as the material response.
//
// Versioning: a separate request kind, never a field of the material request. An older creator does
// not know the kind and aborts the stream (the snapshot owner's protocol violation); an older member
// never asks. Either way the member keeps today's behaviour (that scope keeps its retention).
// Bounds: Cut, QC and trust record at most SEAL record size each (65,536 B), membership at most
// CREATOR_CLOSE_MEMBERSHIP_MAX_BYTES, in one frame under CREATOR_SUCCESSOR_TRANSPORT_LIMITS.maxResponseBytes;
// not part of the offer, so the offer cap (V3_ROOM_SUCCESSOR_OFFER_MAX_BYTES) is unchanged.
// ---------------------------------------------------------------------------------------------

const DEPARTED_REQUEST_KIND = "creator-successor-departed-request" as const;
const DEPARTED_RESPONSE_KIND = "creator-successor-departed-response" as const;
const DEPARTED_UNAVAILABLE_KIND = "creator-successor-departed-unavailable" as const;
const DEPARTED_RECORD_MAX_BYTES = 65_536;
const DEPARTED_REQUEST_KEYS = [
	"author",
	"departedAnchor",
	"departedEpoch",
	"kind",
	"manifestDigest",
	"nonce",
	"requesterPeer",
	"signature",
	"sourcePeer",
	"version",
] as const;
const DEPARTED_CARRIER_KEYS = [
	"exactCanonicalCloseMembershipBytes",
	"exactCanonicalCommitQcBytes",
	"exactCanonicalCutValueBytes",
	"exactCanonicalTrustStateRecordBytes",
] as const;

/** A closed epoch a member departs from by a skip install: its scope's epoch and anchor. */
export interface CreatorSuccessorDepartedScope {
	readonly epoch: number;
	readonly anchorDigest: string;
}
/** The departed epoch's closing Cut, its authority and its closed membership. */
export interface CreatorSuccessorDepartedCarrier {
	readonly exactCanonicalCutValueBytes: Uint8Array;
	readonly exactCanonicalCommitQcBytes: Uint8Array;
	readonly exactCanonicalTrustStateRecordBytes: Uint8Array;
	readonly exactCanonicalCloseMembershipBytes: Uint8Array;
}

function exactFrame(bytes: Uint8Array, limits: typeof FRAME_LIMITS, keys: readonly string[]): Record<string, unknown> {
	const value = decodeCanonical(bytes, limits);
	if (
		value === null ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		compareBytes(bytes, encodeCanonical(value, limits)) !== 0 ||
		Object.keys(value).sort().join(",") !== [...keys].sort().join(",")
	)
		throw new TypeError("creator departed frame is invalid");
	return value as Record<string, unknown>;
}
function departedScopeOf(record: Record<string, unknown>): CreatorSuccessorDepartedScope | undefined {
	const epoch = record.departedEpoch,
		anchor = record.departedAnchor;
	return typeof epoch === "number" &&
		Number.isSafeInteger(epoch) &&
		epoch >= 0 &&
		typeof anchor === "string" &&
		/^[0-9a-f]{64}$/u.test(anchor)
		? Object.freeze({ epoch, anchorDigest: anchor })
		: undefined;
}
/**
 * Captures a departed carrier within its bounds (copies; no caller accessors).
 * @param value - The untrusted carrier record.
 * @returns The detached carrier, or undefined when any part is missing or out of bounds.
 */
export function captureCreatorSuccessorDepartedCarrier(value: unknown): CreatorSuccessorDepartedCarrier | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const output: Record<string, Uint8Array> = {};
	for (const key of DEPARTED_CARRIER_KEYS) {
		const field: unknown = Reflect.get(value, key);
		const bound =
			key === "exactCanonicalCloseMembershipBytes" ? CREATOR_CLOSE_MEMBERSHIP_MAX_BYTES : DEPARTED_RECORD_MAX_BYTES;
		if (!(field instanceof Uint8Array) || field.byteLength === 0 || field.byteLength > bound) return undefined;
		output[key] = Uint8Array.from(field);
	}
	return Object.freeze(output) as unknown as CreatorSuccessorDepartedCarrier;
}

async function serveDeparted(
	input: Parameters<typeof createCreatorSuccessorMaterialServer>[0],
	stream: SnapshotChunkProtocolStream,
	bytes: Uint8Array
): Promise<void> {
	const request = exactFrame(bytes, REQUEST_LIMITS, DEPARTED_REQUEST_KEYS);
	const { signature, ...proof } = request;
	const scope = departedScopeOf(request);
	const refusal: CreatorSuccessorMaterialRefusalReason | undefined =
		request.version !== 1 ||
		scope === undefined ||
		request.requesterPeer !== stream.peerId ||
		request.sourcePeer !== input.localPeerId ||
		!(request.nonce instanceof Uint8Array) ||
		request.nonce.byteLength !== 32 ||
		typeof request.author !== "string" ||
		!(input.isAuthorizedReader ?? input.identity.isAuthorizedAuthor)(request.author) ||
		!(await verify(request.author, signature, proof))
			? "unauthorized"
			: request.manifestDigest !== input.manifestDigest
				? "stale"
				: undefined;
	if (refusal !== undefined || scope === undefined) {
		await refuse(stream, request.nonce, refusal ?? "unauthorized", input.localPeerId);
		return;
	}
	const carrier = captureCreatorSuccessorDepartedCarrier(
		await Promise.resolve()
			.then(() => input.departed?.(scope))
			.catch(() => undefined)
	);
	const response = {
		...(carrier === undefined ? { kind: DEPARTED_UNAVAILABLE_KIND } : { kind: DEPARTED_RESPONSE_KIND, ...carrier }),
		version: 1,
		nonce: request.nonce,
		manifestDigest: input.manifestDigest,
		requesterPeer: stream.peerId,
		sourcePeer: input.localPeerId,
		author: input.identity.author,
		departedEpoch: scope.epoch,
		departedAnchor: scope.anchorDigest,
	};
	canonicalWidth({ ...response, signature: new Uint8Array(64) }, FRAME_LIMITS);
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(new Error("creator departed response timed out")),
		SNAPSHOT_PULL_INACTIVITY_MS
	);
	try {
		await input.admitResponse?.(stream.peerId, controller.signal);
		await stream.write(
			encodeCanonical(
				{ ...response, signature: await signTransportFrame(input.identity, response, controller.signal) },
				FRAME_LIMITS
			),
			{ signal: controller.signal }
		);
		await stream.close();
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Asks the listed peers, once each and one at a time, for the departed scope's carrier. Every
 * failure (an older creator that aborts the unknown request kind, a refusal, an unavailable
 * carrier, a timeout, an invalid or unsigned frame) returns undefined: the caller keeps today's
 * behaviour. The returned carrier is only transport-authenticated; the caller authenticates its
 * Cut/QC/trust against its own current trust and its membership against the Cut.
 * @param input - The transport, signing identity, peers, served manifest and departed scope.
 * @returns The carrier, or undefined.
 */
export async function receiveCreatorSuccessorDepartedCarrier(
	input: Readonly<{
		transport: SnapshotChunkProtocolPort;
		identity: SigningIdentity;
		peers: readonly string[];
		manifestDigest: string;
		departed: CreatorSuccessorDepartedScope;
	}>
): Promise<CreatorSuccessorDepartedCarrier | undefined> {
	let peers: readonly string[];
	try {
		peers = captureCreatorSuccessorPeers(input.peers);
	} catch {
		return undefined;
	}
	const connected = new Set(input.transport.connectedPeers());
	for (const peer of peers) {
		if (!connected.has(peer)) continue;
		const carrier = await attemptDeparted(input, peer).catch(() => undefined);
		if (carrier !== undefined) return carrier;
	}
	return undefined;
}

async function attemptDeparted(
	input: Parameters<typeof receiveCreatorSuccessorDepartedCarrier>[0],
	peer: string
): Promise<CreatorSuccessorDepartedCarrier | undefined> {
	const nonce = crypto.getRandomValues(new Uint8Array(32));
	const request = {
		kind: DEPARTED_REQUEST_KIND,
		version: 1,
		nonce,
		manifestDigest: input.manifestDigest,
		requesterPeer: input.transport.localPeerId,
		sourcePeer: peer,
		author: input.identity.author,
		departedEpoch: input.departed.epoch,
		departedAnchor: input.departed.anchorDigest,
	};
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(new Error("creator departed request timed out")),
		SNAPSHOT_PULL_INACTIVITY_MS
	);
	let stream: SnapshotChunkProtocolStream | undefined;
	let ok = false;
	try {
		stream = await input.transport.open(peer, { signal: controller.signal });
		const signature = await signTransportFrame(input.identity, request, controller.signal);
		await stream.write(encodeCanonical({ ...request, signature }, REQUEST_LIMITS), { signal: controller.signal });
		const bytes = await stream.read(MAX_BYTES, { signal: controller.signal });
		if (refusalOf(bytes, nonce, input.transport.localPeerId, peer) !== undefined) return undefined;
		const kind = (decodeCanonical(bytes, FRAME_LIMITS) as Record<string, unknown> | null)?.kind;
		const common = [
			"author",
			"departedAnchor",
			"departedEpoch",
			"kind",
			"manifestDigest",
			"nonce",
			"requesterPeer",
			"signature",
			"sourcePeer",
			"version",
		];
		const response = exactFrame(
			bytes,
			FRAME_LIMITS,
			kind === DEPARTED_RESPONSE_KIND ? [...common, ...DEPARTED_CARRIER_KEYS] : common
		);
		const { signature: responseSignature, ...proof } = response;
		if (
			(response.kind !== DEPARTED_RESPONSE_KIND && response.kind !== DEPARTED_UNAVAILABLE_KIND) ||
			response.version !== 1 ||
			response.manifestDigest !== input.manifestDigest ||
			response.requesterPeer !== input.transport.localPeerId ||
			response.sourcePeer !== peer ||
			response.departedEpoch !== input.departed.epoch ||
			response.departedAnchor !== input.departed.anchorDigest ||
			!(response.nonce instanceof Uint8Array) ||
			compareBytes(response.nonce, nonce) !== 0 ||
			typeof response.author !== "string" ||
			!input.identity.isAuthorizedAuthor(response.author) ||
			!(await verify(response.author, responseSignature, proof))
		)
			return undefined;
		ok = true;
		return response.kind === DEPARTED_RESPONSE_KIND ? captureCreatorSuccessorDepartedCarrier(response) : undefined;
	} finally {
		clearTimeout(timer);
		try {
			if (!ok) stream?.abort();
			await stream?.close();
		} catch {
			// The carrier is optional; a stream that cannot be closed cleanly yields none.
		}
	}
}
