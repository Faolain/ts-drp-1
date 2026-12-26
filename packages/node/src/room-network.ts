import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, concatBytes } from "@noble/hashes/utils";
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { canonicalWidth } from "@ts-drp/canonical/exact";
import type { ArchivePageReadMode } from "@ts-drp/compaction";
import type { EphemeralChannel, EphemeralChannelOptions } from "@ts-drp/ephemeral";
import { SETTLEMENT_REPLACEMENT_DIGEST_LIMITS } from "@ts-drp/issuance-store";
import { DRP_ROOM_HISTORY_SUMMARY_PROTOCOL, isDirectMessageProtocol, receiptLimit } from "@ts-drp/network";
import { type DRPNetworkNode, Message, MessageType } from "@ts-drp/types";

import type { EphemeralAuthorizationProvider, NodeEphemeralAdapter } from "./ephemeral.js";
import {
	ARCHIVE_WIRE_REQUEST_PREFIX,
	ARCHIVE_WIRE_RESPONSE_PREFIX,
	type ArchiveManifest,
	type ArchiveSegmentFetchResult,
	type ArchiveSegmentWireHandler,
	type ArchiveWireResponse,
	decodeArchiveWireRequest,
	decodeArchiveWireResponse,
	encodeArchiveWireRequest,
	encodeArchiveWireResponse,
	MAX_ARCHIVE_WIRE_REQUEST_BYTES,
	MAX_ARCHIVE_WIRE_RESPONSE_BYTES,
} from "./internal/archive-live-bridge.js";
import {
	AUTHOR_SV_V2_CAPABILITY_PREFIX,
	AUTHOR_SV_V2_DELTA_PREFIX,
	AUTHOR_SV_V2_MAX_BATCH_BYTES,
	AUTHOR_SV_V2_MAX_FRAME_BYTES,
	AUTHOR_SV_V2_PREFIX,
	AUTHOR_SV_V2_VERSION,
	type AuthorSequenceVector,
	type AuthorSequenceVectorKind,
	type AuthorSvDiffResult,
	decodeAuthorSequenceVector,
	decodeAuthorSvDeltaBatch,
	DRP_ROOM_HISTORY_SV_V2_PROTOCOL,
	encodeAuthorSequenceVector,
	encodeAuthorSvDeltaBatch,
} from "./internal/author-sequence-vector.js";
import {
	allowPeerDurableVertexMessage,
	bindPeerDurableIngressGuard,
	createNetworkPeerDurableIngressGuard,
	type PeerDurableIngressGuard,
	type PeerDurableIngressGuardDiagnostics,
	type PeerDurableIngressGuardOptions,
} from "./internal/peer-ingress-guard.js";

export type { PeerDurableIngressGuardDiagnostics, PeerDurableIngressGuardOptions };

const HISTORY_CONTROL_PREFIX = "/ts-drp/room-history/1/";
const HISTORY_TOPIC_DOMAIN = new TextEncoder().encode("ts-drp-room-history-request-v1\u0000");
const HISTORY_REQUEST = new TextEncoder().encode("ts-drp-room-history-request-v1");
// SB9 (Owner #35, row 144): advisory room-level capability advertisement on controlId.
// Ignored by older transports; only enables epoch-boundary sequence-block rollout when ALL current members advertise it.
const CAPABILITY_ADVERT_PREFIX = new TextEncoder().encode("ts-drp-room-capabilities-v1\u0000");
const CAPABILITY_ADVERT_LIMITS = Object.freeze({ maxBytes: 256, maxDepth: 2 });
const MAX_ADVERTISED_CAPABILITY_AUTHORS = 256;
// Track 51 (f): a summarized request is HISTORY_REQUEST, one NUL byte, then the canonical body
// { anchor, heads, kind } of the requester's live plane (anchor digest and frontier, v3-live
// `V3RetainedSummary`). The answer re-offers only rows the requester can still admit. kind "ask" also
// asks the answering peer to ask back, with its own summary, when the requester holds rows it lacks
// (this replaces the requester's blind push of its whole journal); kind "reply" is that ask-back and
// is answered only. A request without a summary (or with one that does not parse) is the full request.
const HISTORY_SUMMARY_MAX_HEADS = 64;
const HISTORY_SUMMARY_LIMITS = Object.freeze({ maxBytes: HISTORY_SUMMARY_MAX_HEADS * 72 + 256, maxDepth: 2 });
const HISTORY_SUMMARY_DIGEST = /^[0-9a-f]{64}$/u;
// Retained transport schedules outlive the room's read-control call. Their own
// admission must remain finite until timers and entered retry work have joined.
const MAX_RETAINED_REQUEST_SCHEDULES = 32;
const RETAINED_REQUEST_DELAYS = [0, 500, 1_500, 3_000, 6_000, 10_000, 15_000] as const;
// A recipient that is missing a dependency (or has just installed a successor) asks the
// creator at once. Further asks within this interval collapse into one trailing ask, so a
// room has at most one such timer and one request in flight (`#request` coalesces).
const MISSING_HISTORY_REQUEST_INTERVAL_MS = 1_000;
// One request attempt runs at a time and every later request joins it (`#request`). Its
// direct send carries this deadline, so a send that never completes cannot leave the
// recipient unable to ask again.
const HISTORY_REQUEST_SEND_DEADLINE_MS = 10_000;
// Decision row 264 (formal/retained-summary-settled.qnt): the retained exchange waits for the room's ingress to settle
// (every received row saved by its durable admission) before it reads the room's summary, at most this long: a busy
// room still repairs (unsettled, the exchange is at worst redundant, never wrong).
const RETAINED_SETTLED_WAIT_BOUND_MS = 2_000;
const RETAINED_SETTLED_RETRY_MS = 5;
// Track AA (decision row 73): the creator's delivery repair. When the creator's live plane
// refuses a first copy at one of its capacity bounds, or holds an authenticated row for a
// missing dependency, it names the peer that sent the copy. Once the plane has room again
// the creator asks that peer, with the existing HISTORY_REQUEST sent to it directly, to
// republish its retained history. The peer id is a routing hint only: the request grants
// nothing, and every row that comes back re-enters the plane's ordinary authenticated
// admission and pays its own charges there. Silent first/final losses also require a
// periodic request: recipients ask the creator, which rotates connected routing peers.
// The same bounded send owner services both periodic and observed-gap work:
// - at most MAX_DELIVERY_REPAIR_PEERS remembered peers per room. A peer id is at most
//   MAX_DELIVERY_REPAIR_PEER_ID_BYTES UTF-8 bytes, belongs to a connected peer, and is
//   charged DELIVERY_REPAIR_ENTRY_BYTES plus its id bytes. A full set refuses a new peer;
//   a peer named by an authenticated row may replace one named only by a refused copy;
// - at most MAX_DELIVERY_REPAIR_SENDS requests in flight per room, one per peer, each
//   charged DELIVERY_REPAIR_SEND_BYTES, with its own HISTORY_REQUEST_SEND_DEADLINE_MS timer;
//   one scheduling timer per room;
// - requests at least DELIVERY_REPAIR_SPACING_MS apart per room, and at least
//   DELIVERY_REPAIR_PEER_INTERVAL_MS apart per peer, doubling after each failed send up to
//   DELIVERY_REPAIR_MAX_BACKOFF_MS. Authenticated-priority turns alternate with
//   ordinary round robin so untrusted held-row traffic cannot starve refusal hints;
// - a request goes out only while the plane reports room for a republication burst; while
//   it is busy the room re-probes at most once per DELIVERY_REPAIR_PEER_INTERVAL_MS.
const MAX_DELIVERY_REPAIR_PEERS = 64;
const MAX_DELIVERY_REPAIR_PEER_ID_BYTES = 128;
const DELIVERY_REPAIR_ENTRY_BYTES = 64;
const MAX_DELIVERY_REPAIR_SENDS = 4;
const DELIVERY_REPAIR_SEND_BYTES = 256;
const DELIVERY_REPAIR_SPACING_MS = 250;
const DELIVERY_REPAIR_PEER_INTERVAL_MS = 1_000;
const DELIVERY_REPAIR_MAX_BACKOFF_MS = 32_000;
// A silent lost first/final copy produces no gap. Every active plane therefore
// rotates one connected routing peer per interval, using the same send owner.
const DELIVERY_REPAIR_SWEEP_INTERVAL_MS = 5_000;
// Digests are routing work, never accepted bytes. Their independent owner uses the
// plane's signed pending-entry/byte limits and charges a fixed record plus the hex id.
const DELIVERY_REPAIR_TARGET_BYTES = 192;
const TEXT_ENCODER = new TextEncoder();

/**
 * Read a creator routing hint without granting room or genesis authority.
 * @param objectId Opaque room identity supplied to transport routing.
 * @returns The prefix before the last separator, when present.
 */
export function creatorRoutingHint(objectId: string): string | undefined {
	const separatorIndex = objectId.lastIndexOf(":");
	return separatorIndex <= 0 ? undefined : objectId.slice(0, separatorIndex);
}
const SELECTION_REQUEST_PREFIX = new TextEncoder().encode("ts-drp-room-settlement-selection-request-v1\u0000");
const SELECTION_RESPONSE_PREFIX = new TextEncoder().encode("ts-drp-room-settlement-selection-response-v1\u0000");
const ARCHIVE_REQUEST_DEADLINE_MS = 10_000;
const MAX_ARCHIVE_CONTROL_TASKS = 16;
/** What a room member that keeps no archive answers: silence would cost the asking peer its whole deadline. */
const NO_ARCHIVE: ArchiveSegmentWireHandler = Object.freeze({
	getManifest: () => Promise.resolve(null),
	getSegment: () => Promise.resolve(Object.freeze({ status: "unavailable" as const })),
});
const MAX_SV_V2_INFLIGHT_JOBS = 16;
const MAX_SV_DELTA_UNPACK_INFLIGHT = 8;
const MAX_SV_DELTA_QUEUED_ENVELOPES = 256;
const MAX_SV_DELTA_QUEUED_BYTES = 512 * 1024;
const SELECTION_DOMAIN = "ts-drp/settlement-source-selection/v1";
const MAX_SELECTION_CONTROL_TASKS = 32;
const MAX_SELECTION_CONTROL_BYTES = 16 * 1024 * 1024;
const SELECTION_REQUEST_DEADLINE_MS = 10_000;
const SELECTION_BODY_LIMITS = Object.freeze({
	maxBytes: SETTLEMENT_REPLACEMENT_DIGEST_LIMITS.maxBytes + 512,
	maxDepth: 2,
	maxItems: 16,
});
const SELECTION_REQUEST_FIXED_BYTES =
	SELECTION_REQUEST_PREFIX.byteLength +
	canonicalWidth({
		requestId: "0".repeat(32),
		digest: new Uint8Array(32),
		exactCanonicalSelectionBytes: new Uint8Array(),
	}) +
	8;
const MAX_SELECTION_RESPONSE_BYTES =
	SELECTION_RESPONSE_PREFIX.byteLength +
	canonicalWidth({
		requestId: "0".repeat(32),
		digest: new Uint8Array(32),
		signature: new Uint8Array(64),
	});

/** Exact proposal bytes; neither this DTO nor authenticated transport grants approval. */
export interface NodeRoomSettlementSourceRequest {
	readonly exactCanonicalSelectionBytes: Uint8Array;
	readonly digest: Uint8Array;
}

/** Trusted policy delegates to the genuine current-target shared authorization owner. */
export type NodeRoomSettlementSourceAuthorizer = (
	request: NodeRoomSettlementSourceRequest & Readonly<{ authenticatedRequesterPeerId: string; signal: AbortSignal }>
) => Promise<Uint8Array>;

/** Current room-owned authorization and local installation, never remote convergence. */
export interface NodeRoomControlPlaneObservation {
	readonly objectId: string;
	readonly epoch: number;
	readonly anchorDigest: string;
	readonly aclDigest: string;
	readonly authenticatedPeerIds: readonly string[];
	readonly localState: "installed" | "transitioning";
}

/** Trusted local room composition supplies this observation from its verified current owners. */
export type NodeRoomControlPlaneObservationProvider = () => NodeRoomControlPlaneObservation | undefined;

/** Track AA: whether the reporting live plane has room for a republication burst. */
export type NodeRoomDeliveryRepairCapacity = "ready" | "busy" | "retired";

/** Weak, current-plane lookup; successful transport sends never establish admission. */
export interface NodeRoomDeliveryRepairTracking {
	readonly maxEntries: number;
	readonly maxBytes: number;
	isAdmitted(digest: string): boolean;
}

/**
 * Track AA: a delivery gap the room's live plane reports (v3-live `V3DeliveryGap`). `peerId`
 * is the authenticated transport identity of the copy concerned: a routing hint, never
 * authority. `capacity` belongs to the reporting plane; another function is another plane.
 */
/** Track 51 (f): a peer's retained summary: its live plane's anchor digest and frontier. */
export interface NodeRoomRetainedSummary {
	readonly anchor: string;
	readonly heads: readonly string[];
}

/** Track 51 (f): the room's own summary for its requests, and whether it holds what a requester holds. */
export interface NodeRoomRetainedSummaryProvider {
	read(): NodeRoomRetainedSummary | undefined;
	held(summary: NodeRoomRetainedSummary): boolean;
	/**
	 * Decision row 264: whether no received row still waits in the room's ingress (queued, running, or in its
	 * durable admission). The summary leaves such a row out, so the transport reads it, answers a summarized request
	 * and decides an ask-back only once this holds (or after RETAINED_SETTLED_WAIT_BOUND_MS).
	 */
	settled?(): boolean;
}

/**
 * Wave 2 Rank 8 (rows 493-498): purely advisory binary AuthorSequenceVector v2 sync provider.
 * Every received delta vertex still re-enters normal authenticated v3 ingress and admission.
 */
export interface NodeRoomAuthorSequenceVectorProvider {
	read(kind: AuthorSequenceVectorKind): AuthorSequenceVector | undefined;
	diff(remoteSv: AuthorSequenceVector): AuthorSvDiffResult | Promise<AuthorSvDiffResult>;
	/**
	 * Optional paced ingress admission callback for unpacked SV v2 delta envelopes.
	 * Resolves once the live plane's ingress job settles so multi-batch catch-up never
	 * saturates the live plane's bounded 32-job input pool.
	 */
	admitEnvelope?(message: Message): Promise<void>;
}

export interface NodeRoomDeliveryGap {
	readonly kind: "missing" | "refused" | "capacity" | "retired";
	readonly peerId?: string;
	readonly vertexDigest?: string;
	readonly tracking?: NodeRoomDeliveryRepairTracking;
	capacity(): NodeRoomDeliveryRepairCapacity;
}

/** Track AA: detached scalars of one room's delivery repair (tests and diagnostics only). */
export interface NodeRoomDeliveryRepairCensus {
	/** Remembered peers, due or cooling down, and their charged bytes. */
	readonly peers: number;
	readonly peerBytes: number;
	readonly duePeers: number;
	readonly targets: number;
	readonly targetBytes: number;
	readonly targetLimit: number;
	readonly refusedTargets: number;
	readonly unconfirmedPeers: number;
	readonly sweepActive: number;
	readonly sweepCursorBytes: number;
	/** Requests in flight and their charged bytes. */
	readonly sends: number;
	readonly sendBytes: number;
	/** Scheduling timer (0 or 1) and send deadline timers. */
	readonly timers: number;
	readonly waitingForCapacity: number;
	readonly planeBound: number;
	/** Monotonic counters since the room opened. */
	readonly signals: number;
	readonly requestsSent: number;
	readonly sendFailures: number;
	readonly busyProbes: number;
	readonly refusedPeers: number;
	readonly evictedPeers: number;
	readonly unreachablePeers: number;
	readonly clears: number;
}

interface DeliveryRepairPeer {
	due: boolean;
	authenticated: boolean;
	sending: boolean;
	askedAt: number | undefined;
	failures: number;
	unanswered: number;
	unconfirmed: boolean;
	readonly targets: Set<string>;
	readonly bytes: number;
}

interface DeliveryRepairSend {
	readonly peerId: string;
	readonly controller: AbortController;
	deadline: ReturnType<typeof setTimeout> | undefined;
	cancelled: boolean;
}

interface DeliveryRepair {
	probe: (() => NodeRoomDeliveryRepairCapacity) | undefined;
	tracking: NodeRoomDeliveryRepairTracking | undefined;
	targetLimit: number;
	targets: number;
	refusedTargets: number;
	preferAuthenticated: boolean;
	sweepEnabled: boolean;
	sweepCursor: string | undefined;
	sweepAt: number;
	readonly peers: Map<string, DeliveryRepairPeer>;
	peerBytes: number;
	waiting: boolean;
	timer: ReturnType<typeof setTimeout> | undefined;
	nextAt: number;
	readonly sends: Set<DeliveryRepairSend>;
	readonly jobs: Set<Promise<void>>;
	signals: number;
	requestsSent: number;
	sendFailures: number;
	busyProbes: number;
	refusedPeers: number;
	evictedPeers: number;
	unreachablePeers: number;
	clears: number;
}

interface PendingSelectionRequest {
	readonly registration: RoomRegistration;
	readonly digest: Uint8Array;
	readonly controller: AbortController;
	resolve(signature: Uint8Array): void;
	reject(error: Error): void;
}

interface PendingArchiveRequest {
	readonly registration: RoomRegistration;
	readonly peerId: string;
	readonly kind: "manifest" | "segment";
	readonly controller: AbortController;
	resolve(response: ArchiveWireResponse): void;
	reject(error: Error): void;
}

interface RoomRegistration {
	readonly objectId: string;
	controlPlaneObservationProvider: NodeRoomControlPlaneObservationProvider | undefined;
	closed: boolean;
	closePromise: Promise<void> | undefined;
	closeLifecycle(): void;
	connect(): Promise<void>;
	readonly controlId: string;
	readonly creatorPeerId: string | undefined;
	ingress(message: Message): void;
	ingressId: string | undefined;
	missingRequestDue: boolean;
	missingRequestTimer: ReturnType<typeof setTimeout> | undefined;
	publisher(targetPeerId?: string, summary?: NodeRoomRetainedSummary): Promise<void>;
	/** Track 51 (f): the room's summary provider, once bound. */
	summary: NodeRoomRetainedSummaryProvider | undefined;
	/** Wave 2 Rank 8: optional binary AuthorSequenceVector v2 provider, per-room SV v2 peer capabilities, and send jobs. */
	svSync: NodeRoomAuthorSequenceVectorProvider | undefined;
	readonly svV2Peers: Set<string>;
	readonly svLastProgressKey: Map<string, string>;
	readonly svControllers: Map<AbortController, string>;
	readonly svJobs: Set<Promise<void>>;
	readonly svInflightPeers: Set<string>;
	readonly svPendingRequests: Map<string, Readonly<{ sv: AuthorSequenceVector; rawData: Uint8Array }>>;
	svSettledWait: Promise<void> | undefined;
	readonly svDeltaJobs: Set<Promise<void>>;
	readonly svDeltaQueue: Array<Readonly<{ message: Message; bytes: number }>>;
	readonly svDeltaOverflowPeers: Map<string, AuthorSequenceVectorKind>;
	readonly svDeltaOverflowRetries: Map<string, number>;
	svDeltaOverflowSweep: boolean;
	svDeltaOverflowSweepPending: boolean;
	svDeltaOverflowSweepCursor: string | undefined;
	svDeltaQueuedBytes: number;
	svDeltaInflight: number;
	/** Track 51 (f): peers asked back, one request in flight per peer. */
	readonly askBacks: Set<string>;
	readonly repair: DeliveryRepair;
	requestAttempt: Promise<void> | undefined;
	requestPending: boolean;
	retainedRequestSchedules: number;
	readonly timers: Set<ReturnType<typeof setTimeout>>;
	selectionAuthorizer: NodeRoomSettlementSourceAuthorizer | undefined;
	readonly selectionControllers: Set<AbortController>;
	readonly selectionJobs: Set<Promise<void>>;
	selectionReceiveTail: Promise<void>;
	selectionSendTail: Promise<void>;
	/** SB9: local author identity advertised for authorSequenceBlocks support, and peer-advertised authors. */
	advertisedAuthor: string | undefined;
	readonly sequenceBlocksSupportedAuthors: Set<string>;
	readonly capabilityAdvertisedPeers: Set<string>;
	readonly capabilityAdvertInflightPeers: Map<string, symbol>;
	readonly svV2AdvertisedPeers: Set<string>;
	readonly svV2AdvertInflightPeers: Map<string, symbol>;
	/** Phase 7a: optional bounded archive manifest/segment responder backed by local archive custody. */
	archiveHandler: ArchiveSegmentWireHandler | undefined;
	readonly archiveControllers: Set<AbortController>;
	readonly archiveJobs: Set<Promise<void>>;
	peerIngressGuardOptions: PeerDurableIngressGuardOptions | undefined;
	peerIngressGuard: PeerDurableIngressGuard | undefined;
	unbindPeerIngressGuard: (() => void) | undefined;
	unsubscribePeerConnections(): void;
}

/** Protocol-neutral network port used by one durable room composition. */
export interface NodeRoomNetworkPort {
	readonly networkNode: DRPNetworkNode;
	/** SB9: advertise authorSequenceBlocks: 1 support for `author` to connected peers on this room. */
	advertiseAuthorSequenceBlocks?(author: string): void;
	/** SB9: authors that have advertised authorSequenceBlocks: 1 support on this room's live connections. */
	peerSequenceBlocksSupport?(): ReadonlySet<string>;
	/** Phase 7a: register local handler serving bounded archive manifest and segment fetches to peers. */
	setArchiveSegmentHandler?(handler: ArchiveSegmentWireHandler | undefined): void;
	/** Phase 7a: request a bounded archive manifest from a connected peer (0 segment bytes). */
	requestArchiveManifest?(
		peerId: string,
		options?: Readonly<{ signal?: AbortSignal }>
	): Promise<ArchiveManifest | null>;
	/** Phase 7a: request one root-pinned archive segment leaf and Merkle inclusion proof from a peer. */
	requestArchiveSegment?(
		peerId: string,
		request: Readonly<{
			archiveRootDigest: string;
			archiveIndexSize: number;
			leafIndex: number;
			expectedSegmentDigest?: string;
			readMode?: ArchivePageReadMode;
		}>,
		options?: Readonly<{ signal?: AbortSignal }>
	): Promise<ArchiveSegmentFetchResult>;
	close(): Promise<void>;
	openEphemeral(provider: EphemeralAuthorizationProvider, options: EphemeralChannelOptions): EphemeralChannel;
	requestRetainedHistory(): void;
	/**
	 * Ask the creator for its retained history now, rate limited; a no-op on the creator and
	 * after close. For a dependency that is missing, never on a schedule that can run out.
	 */
	requestMissingRetainedHistory(): void;
	/**
	 * Track AA: report a delivery gap of the room's live plane. On the creator, a refused or
	 * missing copy marks its sender for a bounded, capacity-gated HISTORY_REQUEST. A no-op on
	 * every other peer and after close; it never throws.
	 */
	requestDeliveryRepair(gap: NodeRoomDeliveryGap): void;
	setIngressHandler(
		ingressId: string,
		liveHandler: (message: Message) => void,
		retainedHandler: (message: Message) => void
	): void;
	setRetainedPublisher(publisher: (targetPeerId?: string, summary?: NodeRoomRetainedSummary) => Promise<void>): void;
	/** Track 51 (f): the room's retained summary, sent with each retained-history request. */
	setRetainedSummary?(provider: NodeRoomRetainedSummaryProvider): void;
	/** Wave 2 Rank 8: opt-in negotiated binary AuthorSequenceVector v2 sync with windowed delta batches. */
	setAuthorSequenceVectorSync?(provider: NodeRoomAuthorSequenceVectorProvider | undefined): void;
	requestSettlementSourceAuthorization(
		request: NodeRoomSettlementSourceRequest,
		options?: Readonly<{ signal?: AbortSignal }>
	): Promise<Uint8Array>;
	setSettlementSourceAuthorizer(authorizer: NodeRoomSettlementSourceAuthorizer): void;
	setControlPlaneObservationProvider(provider: NodeRoomControlPlaneObservationProvider): void;
	/** Configure per-peer durable vertex DoS guard options for this room. */
	configurePeerIngressGuard?(options: PeerDurableIngressGuardOptions): void;
	/** Read detached per-peer durable ingress DoS guard diagnostics for this room. */
	readPeerIngressGuardDiagnostics?(): PeerDurableIngressGuardDiagnostics | undefined;
}

/** Owns retained-history request routing without owning durable room semantics. */
export class NodeRoomNetworkAdapter {
	readonly #byControlId = new Map<string, RoomRegistration>();
	readonly #byIngressId = new Map<string, RoomRegistration>();
	readonly #byObjectId = new Map<string, RoomRegistration>();
	readonly #ephemeral: NodeEphemeralAdapter;
	readonly #maxInFlight: number;
	readonly #networkNode: DRPNetworkNode;
	readonly #pendingSelections = new Map<string, PendingSelectionRequest>();
	readonly #pendingArchiveRequests = new Map<string, PendingArchiveRequest>();
	#archiveTasks = 0;
	#selectionTasks = 0;
	#selectionBytes = 0;
	/**
	 * Track 51 (h): peers that sent this node a summarized history request on the live connection (only
	 * a build that understands one sends one). Cleared on disconnect; kept only when the network reports
	 * disconnects.
	 */
	readonly #summaryPeers = new Set<string>();
	readonly #summaryPeersScoped: boolean;
	readonly #peerIngressGuardOptions: PeerDurableIngressGuardOptions | undefined;

	/**
	 * Create one room-network owner for one node.
	 * @param networkNode Authenticated network boundary.
	 * @param ephemeral Shared ephemeral-channel adapter.
	 * @param options Optional per-peer durable ingress DoS guard defaults for rooms opened on this adapter.
	 */
	constructor(
		networkNode: DRPNetworkNode,
		ephemeral: NodeEphemeralAdapter,
		options?: Readonly<{ peerIngressGuard?: PeerDurableIngressGuardOptions; maxInFlight?: number }>
	) {
		this.#maxInFlight = receiptLimit(options?.maxInFlight);
		this.#networkNode = networkNode;
		this.#ephemeral = ephemeral;
		this.#peerIngressGuardOptions = options?.peerIngressGuard;
		let scoped = false;
		try {
			scoped =
				typeof networkNode.subscribeToPeerDisconnects?.((peerId) => {
					this.#summaryPeers.delete(peerId);
					for (const registration of this.#byObjectId.values()) {
						for (const [controller, target] of registration.svControllers) if (target === peerId) controller.abort();
						registration.svV2Peers.delete(peerId);
						registration.capabilityAdvertisedPeers.delete(peerId);
						registration.capabilityAdvertInflightPeers.delete(peerId);
						registration.svV2AdvertisedPeers.delete(peerId);
						registration.svV2AdvertInflightPeers.delete(peerId);
						registration.svLastProgressKey.delete(peerId);
						registration.svPendingRequests.delete(peerId);
						registration.svDeltaOverflowRetries.delete(peerId);
					}
				}) === "function";
		} catch {
			scoped = false;
		}
		this.#summaryPeersScoped = scoped;
	}

	#svV2Capable(registration: RoomRegistration, peerId: string): boolean {
		try {
			if (this.#networkNode.peerAdvertisesProtocol?.(peerId, DRP_ROOM_HISTORY_SV_V2_PROTOCOL) === true) return true;
		} catch {
			// Unknown: not capable.
		}
		return registration.svV2Peers.has(peerId);
	}

	/**
	 * Track 51 (h): whether a peer is known, on the live connection, to understand a summarized history
	 * request. A build before track 51 (f) drops one (its route matches the plain request bytes only), so
	 * every other peer gets today's plain request and blind push. Known from the peer's identify
	 * (DRP_ROOM_HISTORY_SUMMARY_PROTOCOL), or from a summarized request it sent on this connection.
	 * @param peerId - The peer.
	 * @returns Whether a summary may be sent to it.
	 */
	#summaryCapable(peerId: string): boolean {
		try {
			if (this.#networkNode.peerAdvertisesProtocol?.(peerId, DRP_ROOM_HISTORY_SUMMARY_PROTOCOL) === true) return true;
		} catch {
			// Unknown: not capable.
		}
		return this.#summaryPeers.has(peerId);
	}

	/**
	 * Close every active room transport owned by this node.
	 * @returns Joined shutdown of all admitted control work.
	 */
	closeAll(): Promise<void> {
		// Each close revokes synchronously before this method yields to any join.
		const joins = [...this.#byObjectId.keys()].map((objectId) => this.close(objectId));
		return Promise.allSettled(joins).then((results) => {
			const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
			if (failures.length > 0) throw new AggregateError(failures, "room network shutdown failed");
		});
	}

	/**
	 * @param objectId Candidate durable identity.
	 * @returns Whether this node already has an active v3 room lifecycle for the identity.
	 */
	has(objectId: string): boolean {
		return this.#byObjectId.has(objectId);
	}

	/**
	 * Read detached active identities for lifecycle bookkeeping, not authorization.
	 * @returns The currently registered durable identities in registration order.
	 */
	activeObjectIds(): readonly string[] {
		return Object.freeze([...this.#byObjectId.keys()]);
	}

	/**
	 * Read one room's delivery repair census (Track AA) without retaining any owner.
	 * @param objectId Room identity.
	 * @returns Detached scalars, or undefined when the room is not registered.
	 */
	readDeliveryRepairCensus(objectId: string): NodeRoomDeliveryRepairCensus | undefined {
		const registration = this.#byObjectId.get(objectId);
		if (registration === undefined) return undefined;
		const repair = registration.repair;
		let duePeers = 0;
		let unconfirmedPeers = 0;
		for (const entry of repair.peers.values()) if (entry.due) duePeers++;
		for (const entry of repair.peers.values()) if (entry.unconfirmed) unconfirmedPeers++;
		let deadlineTimers = 0;
		for (const send of repair.sends) if (send.deadline !== undefined) deadlineTimers++;
		return Object.freeze({
			peers: repair.peers.size,
			peerBytes: repair.peerBytes,
			duePeers,
			targets: repair.targets,
			targetBytes: repair.targets * DELIVERY_REPAIR_TARGET_BYTES,
			targetLimit: repair.targetLimit,
			refusedTargets: repair.refusedTargets,
			unconfirmedPeers,
			sweepActive: Number(repair.sweepEnabled),
			sweepCursorBytes: repair.sweepCursor === undefined ? 0 : TEXT_ENCODER.encode(repair.sweepCursor).byteLength,
			sends: repair.sends.size,
			sendBytes: repair.sends.size * DELIVERY_REPAIR_SEND_BYTES,
			timers: Number(repair.timer !== undefined) + deadlineTimers,
			waitingForCapacity: Number(repair.waiting),
			planeBound: Number(repair.probe !== undefined),
			signals: repair.signals,
			requestsSent: repair.requestsSent,
			sendFailures: repair.sendFailures,
			busyProbes: repair.busyProbes,
			refusedPeers: repair.refusedPeers,
			evictedPeers: repair.evictedPeers,
			unreachablePeers: repair.unreachablePeers,
			clears: repair.clears,
		});
	}

	/**
	 * Read detached per-peer durable ingress DoS guard diagnostics for one active room.
	 * @param objectId Room identity.
	 * @returns Frozen diagnostics snapshot, or undefined when the room has no active guard.
	 */
	readPeerIngressGuardDiagnostics(objectId: string): PeerDurableIngressGuardDiagnostics | undefined {
		return this.#byObjectId.get(objectId)?.peerIngressGuard?.diagnostics();
	}

	/**
	 * Read detached current room observations; transport presence is not authority.
	 * @returns Valid observations from live registered room owners only.
	 */
	readControlPlaneObservations(): readonly NodeRoomControlPlaneObservation[] {
		const observations: NodeRoomControlPlaneObservation[] = [];
		for (const registration of this.#byObjectId.values()) {
			if (registration.closed || registration.controlPlaneObservationProvider === undefined) continue;
			try {
				const value = registration.controlPlaneObservationProvider();
				if (
					registration.closed ||
					this.#byObjectId.get(registration.objectId) !== registration ||
					value === undefined ||
					value.objectId !== registration.objectId ||
					!Number.isSafeInteger(value.epoch) ||
					value.epoch < 0 ||
					!/^[0-9a-f]{64}$/u.test(value.anchorDigest) ||
					!/^[0-9a-f]{64}$/u.test(value.aclDigest) ||
					(value.localState !== "installed" && value.localState !== "transitioning") ||
					!Array.isArray(value.authenticatedPeerIds) ||
					value.authenticatedPeerIds.some((peerId) => typeof peerId !== "string" || peerId.length === 0) ||
					new Set(value.authenticatedPeerIds).size !== value.authenticatedPeerIds.length
				)
					continue;
				observations.push(
					Object.freeze({
						objectId: value.objectId,
						epoch: value.epoch,
						anchorDigest: value.anchorDigest,
						aclDigest: value.aclDigest,
						localState: value.localState,
						authenticatedPeerIds: Object.freeze([...value.authenticatedPeerIds].sort()),
					})
				);
			} catch {
				// A failed current owner supplies neither authorization nor readiness.
			}
		}
		return Object.freeze(observations);
	}

	/**
	 * Close one room transport.
	 * @param objectId Creator-bound room identity.
	 * @returns Joined shutdown of this exact room registration.
	 */
	close(objectId: string): Promise<void> {
		const registration = this.#byObjectId.get(objectId);
		if (registration === undefined) return Promise.resolve();
		if (registration.closePromise !== undefined) return registration.closePromise;
		let resolveClose!: () => void;
		let rejectClose!: (error: unknown) => void;
		registration.closePromise = new Promise<void>((resolve, reject) => {
			resolveClose = resolve;
			rejectClose = reject;
		});
		registration.closed = true;
		registration.controlPlaneObservationProvider = undefined;
		registration.archiveHandler = undefined;
		registration.svSync = undefined;
		registration.svV2Peers.clear();
		registration.capabilityAdvertisedPeers.clear();
		registration.capabilityAdvertInflightPeers.clear();
		registration.svV2AdvertisedPeers.clear();
		registration.svV2AdvertInflightPeers.clear();
		registration.svLastProgressKey.clear();
		registration.svInflightPeers.clear();
		registration.svPendingRequests.clear();
		registration.svSettledWait = undefined;
		registration.svDeltaQueue.length = 0;
		registration.svDeltaOverflowPeers.clear();
		registration.svDeltaOverflowRetries.clear();
		registration.svDeltaOverflowSweep = false;
		registration.svDeltaOverflowSweepPending = false;
		registration.svDeltaOverflowSweepCursor = undefined;
		registration.svDeltaQueuedBytes = 0;
		for (const controller of registration.svControllers.keys()) controller.abort(new Error("room network is closed"));
		for (const controller of registration.selectionControllers) controller.abort(new Error("room network is closed"));
		for (const controller of registration.archiveControllers) controller.abort(new Error("room network is closed"));
		registration.unsubscribePeerConnections();
		registration.unbindPeerIngressGuard?.();
		registration.unbindPeerIngressGuard = undefined;
		registration.peerIngressGuard = undefined;
		this.#clearRepair(registration);
		for (const timer of registration.timers) clearTimeout(timer);
		registration.timers.clear();
		registration.retainedRequestSchedules = 0;
		registration.missingRequestTimer = undefined;
		registration.missingRequestDue = false;
		this.#byControlId.delete(registration.controlId);
		if (registration.ingressId !== undefined) this.#byIngressId.delete(registration.ingressId);
		let failure: unknown;
		try {
			this.#networkNode.unsubscribe(registration.controlId);
		} catch (error) {
			failure = error;
		}
		try {
			this.#ephemeral.close(objectId);
		} catch (error) {
			failure ??= error;
		}
		try {
			registration.closeLifecycle();
		} catch (error) {
			failure ??= error;
		}
		void Promise.allSettled([
			...registration.selectionJobs,
			...registration.archiveJobs,
			...registration.svJobs,
			...registration.svDeltaJobs,
			...registration.repair.jobs,
		]).then(() => {
			if (this.#byObjectId.get(objectId) === registration) this.#byObjectId.delete(objectId);
			if (failure !== undefined) rejectClose(failure);
			else resolveClose();
		});
		return registration.closePromise;
	}

	/**
	 * Open one protocol-neutral room transport.
	 * @param objectId Creator-bound room identity.
	 * @param creatorPeerId Creator transport identity when known.
	 * @param connect Bounded creator connection action.
	 * @param closeLifecycle Room rendezvous cleanup action.
	 * @returns The retained-history, v3 ingress, and E1 transport port.
	 */
	open(
		objectId: string,
		creatorPeerId: string | undefined,
		connect: () => Promise<void>,
		closeLifecycle: () => void
	): NodeRoomNetworkPort {
		if (objectId.length === 0) throw new TypeError("room network object id is invalid");
		if (this.#byObjectId.has(objectId)) throw new Error("room network is already active");
		const registration: RoomRegistration = {
			objectId,
			controlPlaneObservationProvider: undefined,
			closed: false,
			closePromise: undefined,
			closeLifecycle,
			connect,
			controlId: historyControlId(objectId),
			creatorPeerId,
			ingress: () => undefined,
			ingressId: undefined,
			missingRequestDue: false,
			missingRequestTimer: undefined,
			publisher: () => Promise.resolve(),
			summary: undefined,
			svSync: undefined,
			svV2Peers: new Set(),
			svLastProgressKey: new Map(),
			svControllers: new Map(),
			svJobs: new Set(),
			svInflightPeers: new Set(),
			svPendingRequests: new Map(),
			svSettledWait: undefined,
			svDeltaJobs: new Set(),
			svDeltaQueue: [],
			svDeltaOverflowPeers: new Map(),
			svDeltaOverflowRetries: new Map(),
			svDeltaOverflowSweep: false,
			svDeltaOverflowSweepPending: false,
			svDeltaOverflowSweepCursor: undefined,
			svDeltaQueuedBytes: 0,
			svDeltaInflight: 0,
			askBacks: new Set(),
			repair: {
				probe: undefined,
				tracking: undefined,
				targetLimit: 0,
				targets: 0,
				refusedTargets: 0,
				preferAuthenticated: true,
				sweepEnabled: false,
				sweepCursor: undefined,
				sweepAt: 0,
				peers: new Map(),
				peerBytes: 0,
				waiting: false,
				timer: undefined,
				nextAt: 0,
				sends: new Set(),
				jobs: new Set(),
				signals: 0,
				requestsSent: 0,
				sendFailures: 0,
				busyProbes: 0,
				refusedPeers: 0,
				evictedPeers: 0,
				unreachablePeers: 0,
				clears: 0,
			},
			requestAttempt: undefined,
			requestPending: false,
			retainedRequestSchedules: 0,
			timers: new Set(),
			selectionAuthorizer: undefined,
			selectionControllers: new Set(),
			selectionJobs: new Set(),
			selectionReceiveTail: Promise.resolve(),
			selectionSendTail: Promise.resolve(),
			advertisedAuthor: undefined,
			sequenceBlocksSupportedAuthors: new Set(),
			capabilityAdvertisedPeers: new Set(),
			capabilityAdvertInflightPeers: new Map(),
			svV2AdvertisedPeers: new Set(),
			svV2AdvertInflightPeers: new Map(),
			archiveHandler: undefined,
			archiveControllers: new Set(),
			archiveJobs: new Set(),
			peerIngressGuardOptions: this.#peerIngressGuardOptions,
			peerIngressGuard: undefined,
			unbindPeerIngressGuard: undefined,
			unsubscribePeerConnections: () => undefined,
		};
		this.#byObjectId.set(objectId, registration);
		this.#byControlId.set(registration.controlId, registration);
		try {
			this.#networkNode.subscribe(registration.controlId);
			const subscribePeerConnections = this.#networkNode.subscribeToPeerConnections;
			if (typeof subscribePeerConnections === "function") {
				registration.unsubscribePeerConnections = subscribePeerConnections.call(this.#networkNode, (peerId) => {
					const target = typeof peerId === "string" && peerId.length > 0 ? peerId : undefined;
					void this.#request(registration);
					this.#sendCapabilityAdvertisement(registration, target, false, true);
					this.#sendSvV2CapabilityAdvertisement(registration, target, false, true);
				});
			}
		} catch (error) {
			registration.unsubscribePeerConnections();
			this.#byObjectId.delete(objectId);
			this.#byControlId.delete(registration.controlId);
			throw error;
		}
		return Object.freeze({
			networkNode: this.#networkNode,
			advertiseAuthorSequenceBlocks: (author: string): void => {
				if (registration.closed || !HISTORY_SUMMARY_DIGEST.test(author)) return;
				registration.advertisedAuthor = author;
				registration.sequenceBlocksSupportedAuthors.add(author);
				this.#sendCapabilityAdvertisement(registration);
			},
			peerSequenceBlocksSupport: (): ReadonlySet<string> => new Set(registration.sequenceBlocksSupportedAuthors),
			setArchiveSegmentHandler: (handler: ArchiveSegmentWireHandler | undefined): void => {
				if (registration.closed) return;
				registration.archiveHandler = handler;
			},
			requestArchiveManifest: (
				peerId: string,
				options: Readonly<{ signal?: AbortSignal }> = {}
			): Promise<ArchiveManifest | null> => this.#requestArchiveManifest(registration, peerId, options.signal),
			requestArchiveSegment: (
				peerId: string,
				request: Readonly<{
					archiveRootDigest: string;
					archiveIndexSize: number;
					leafIndex: number;
					expectedSegmentDigest?: string;
					readMode?: ArchivePageReadMode;
				}>,
				options: Readonly<{ signal?: AbortSignal }> = {}
			): Promise<ArchiveSegmentFetchResult> =>
				this.#requestArchiveSegment(registration, peerId, request, options.signal),
			close: (): Promise<void> => registration.closePromise ?? this.close(objectId),
			openEphemeral: (provider: EphemeralAuthorizationProvider, options: EphemeralChannelOptions): EphemeralChannel => {
				if (registration.closed) throw new Error("room network is closed");
				return this.#ephemeral.openAuthorized(objectId, provider, options);
			},
			requestRetainedHistory: (): void => this.#scheduleRequests(registration),
			requestMissingRetainedHistory: (): void => this.#requestMissing(registration),
			requestDeliveryRepair: (gap: NodeRoomDeliveryGap): void => this.#requestDeliveryRepair(registration, gap),
			setIngressHandler: (
				ingressId: string,
				_liveHandler: (message: Message) => void,
				retainedHandler: (message: Message) => void
			): void => {
				if (registration.closed) throw new Error("room network is closed");
				if (ingressId.length === 0 || this.#byIngressId.has(ingressId)) {
					throw new Error("room network ingress identity is unavailable");
				}
				registration.ingress = retainedHandler;
				registration.ingressId = ingressId;
				this.#byIngressId.set(ingressId, registration);
				registration.unbindPeerIngressGuard?.();
				const guard = createNetworkPeerDurableIngressGuard(this.#networkNode, registration.peerIngressGuardOptions);
				registration.peerIngressGuard = guard;
				registration.unbindPeerIngressGuard = bindPeerDurableIngressGuard(this.#networkNode, ingressId, guard);
			},
			setRetainedPublisher: (
				publisher: (targetPeerId?: string, summary?: NodeRoomRetainedSummary) => Promise<void>
			): void => {
				if (registration.closed) throw new Error("room network is closed");
				registration.publisher = publisher;
			},
			setRetainedSummary: (provider: NodeRoomRetainedSummaryProvider): void => {
				if (registration.closed) throw new Error("room network is closed");
				registration.summary = provider;
			},
			setAuthorSequenceVectorSync: (provider: NodeRoomAuthorSequenceVectorProvider | undefined): void => {
				if (registration.closed) throw new Error("room network is closed");
				registration.svSync = provider;
				if (provider !== undefined) {
					this.#sendSvV2CapabilityAdvertisement(registration);
				}
			},
			requestSettlementSourceAuthorization: (
				request: NodeRoomSettlementSourceRequest,
				options: Readonly<{ signal?: AbortSignal }> = {}
			): Promise<Uint8Array> => this.#requestSelection(registration, request, options.signal),
			setSettlementSourceAuthorizer: (authorizer: NodeRoomSettlementSourceAuthorizer): void => {
				if (registration.closed) throw new Error("room network is closed");
				if (typeof authorizer !== "function") throw new TypeError("room selection authorizer is invalid");
				if (registration.selectionAuthorizer !== undefined && registration.selectionAuthorizer !== authorizer)
					throw new TypeError("room selection authorizer already has a different owner");
				registration.selectionAuthorizer = authorizer;
			},
			setControlPlaneObservationProvider: (provider: NodeRoomControlPlaneObservationProvider): void => {
				if (registration.closed) throw new Error("room network is closed");
				if (typeof provider !== "function") throw new TypeError("room control-plane provider is invalid");
				if (
					registration.controlPlaneObservationProvider !== undefined &&
					registration.controlPlaneObservationProvider !== provider
				)
					throw new TypeError("room control-plane provider already has a different owner");
				registration.controlPlaneObservationProvider = provider;
			},
			configurePeerIngressGuard: (options: PeerDurableIngressGuardOptions): void => {
				if (registration.closed) return;
				registration.peerIngressGuardOptions = options;
				if (registration.ingressId !== undefined) {
					registration.unbindPeerIngressGuard?.();
					const guard = createNetworkPeerDurableIngressGuard(this.#networkNode, options);
					registration.peerIngressGuard = guard;
					registration.unbindPeerIngressGuard = bindPeerDurableIngressGuard(
						this.#networkNode,
						registration.ingressId,
						guard
					);
				}
			},
			readPeerIngressGuardDiagnostics: (): PeerDurableIngressGuardDiagnostics | undefined =>
				registration.peerIngressGuard?.diagnostics(),
		});
	}

	/**
	 * Route one authenticated network message to its room owner.
	 * @param message Network message received by the node.
	 * @returns Whether a room transport consumed the message.
	 */
	route(message: Message): boolean {
		if (message.type === MessageType.MESSAGE_TYPE_V3_ENVELOPE) {
			const registration = this.#byIngressId.get(message.objectId);
			if (registration === undefined || registration.closed) return false;
			if (this.#networkNode.gossipTopicFor(message) !== undefined) return false;
			const evidence = this.#networkNode.claimIngressEvidence?.(message);
			if (
				evidence === undefined ||
				evidence.transport.kind !== "authenticated-stream" ||
				!isDirectMessageProtocol(evidence.transport.protocol) ||
				evidence.transport.sender !== evidence.message.sender ||
				evidence.message.type !== MessageType.MESSAGE_TYPE_V3_ENVELOPE ||
				evidence.message.objectId !== registration.ingressId
			) {
				return true;
			}
			const forwarded = Message.create({
				data: evidence.message.data.slice(),
				objectId: evidence.message.objectId,
				sender: evidence.message.sender,
				type: evidence.message.type,
			});
			if (
				registration.peerIngressGuard !== undefined &&
				!allowPeerDurableVertexMessage(registration.peerIngressGuard, evidence.message.sender, forwarded).allowed
			) {
				return true;
			}
			registration.ingress(forwarded);
			return true;
		}
		if (message.type !== MessageType.MESSAGE_TYPE_CUSTOM) return false;
		const registration = this.#byControlId.get(message.objectId);
		if (registration === undefined || registration.closed) {
			// `/ts-drp/room-history/1/<digest>` is exclusively owned by NodeRoomNetworkAdapter.
			// No MessageQueueManager queue ever exists for room control topics, so consume late,
			// pre-join, or relay-directed control frames instead of throwing `Queue ... not found`.
			return message.objectId.startsWith(HISTORY_CONTROL_PREFIX);
		}
		if (startsWithBytes(message.data, CAPABILITY_ADVERT_PREFIX)) {
			this.#handleCapabilityAdvertisement(registration, message);
			return true;
		}
		if (startsWithBytes(message.data, AUTHOR_SV_V2_CAPABILITY_PREFIX)) {
			this.#handleSvV2CapabilityAdvertisement(registration, message);
			return true;
		}
		if (startsWithBytes(message.data, AUTHOR_SV_V2_DELTA_PREFIX)) {
			this.#handleSvV2DeltaBatch(registration, message);
			return true;
		}
		if (startsWithBytes(message.data, AUTHOR_SV_V2_PREFIX)) {
			this.#handleSvV2Request(registration, message);
			return true;
		}
		if (
			startsWithBytes(message.data, ARCHIVE_WIRE_REQUEST_PREFIX) ||
			startsWithBytes(message.data, ARCHIVE_WIRE_RESPONSE_PREFIX)
		) {
			return this.#routeArchive(registration, message);
		}
		const request = historyRequestOf(message.data);
		if (request === undefined) return this.#routeSelection(registration, message);
		const gossipTopic = this.#networkNode.gossipTopicFor(message);
		if (gossipTopic === registration.controlId) {
			// A broadcast answer serves every peer: no single requester's summary narrows it.
			void registration.publisher().catch(() => undefined);
			return true;
		}
		if (gossipTopic !== undefined || !this.#networkNode.getAllPeers().includes(message.sender)) return true;
		if (request.summary !== undefined && this.#summaryPeersScoped) this.#summaryPeers.add(message.sender);
		const sender = message.sender;
		const summary = request.summary;
		const answer = (): void => {
			void registration.publisher(sender, summary).catch(() => undefined);
			if (summary !== undefined && request.kind === "ask") this.#askBack(registration, sender, summary);
		};
		// Row 264: answered (and asked back) from this room's settled holdings: at once when settled, as before.
		if (retainedSettled(registration)) answer();
		else
			void settledRetained(registration).then(() => {
				if (!registration.closed) answer();
			});
		return true;
	}

	#sendCapabilityAdvertisement(
		registration: RoomRegistration,
		targetPeerId?: string,
		force = false,
		includeConnectedOutstanding = false
	): void {
		if (registration.closed || registration.advertisedAuthor === undefined) return;
		const payload = concatBytes(
			CAPABILITY_ADVERT_PREFIX,
			encodeCanonical({ author: registration.advertisedAuthor, authorSequenceBlocks: 1 }, CAPABILITY_ADVERT_LIMITS)
		);
		const message = Message.create({
			data: payload,
			objectId: registration.controlId,
			sender: this.#networkNode.peerId,
			type: MessageType.MESSAGE_TYPE_CUSTOM,
		});
		const peerSet = new Set<string>();
		if (targetPeerId !== undefined) peerSet.add(targetPeerId);
		if (targetPeerId === undefined || includeConnectedOutstanding) {
			for (const peer of this.#networkNode.getAllPeers()) {
				if (peer !== this.#networkNode.peerId) peerSet.add(peer);
			}
		}
		for (const peer of peerSet) {
			if (peer === this.#networkNode.peerId) continue;
			if (
				this.#summaryPeersScoped &&
				!force &&
				(registration.capabilityAdvertisedPeers.has(peer) || registration.capabilityAdvertInflightPeers.has(peer))
			) {
				continue;
			}
			const attemptToken = Symbol("capability-advert-attempt");
			if (this.#summaryPeersScoped) {
				registration.capabilityAdvertInflightPeers.set(peer, attemptToken);
			}
			void this.#networkNode
				.sendMessage(peer, message)
				.then(() => {
					if (
						this.#summaryPeersScoped &&
						!registration.closed &&
						registration.capabilityAdvertInflightPeers.get(peer) === attemptToken &&
						registration.capabilityAdvertisedPeers.size < MAX_ADVERTISED_CAPABILITY_AUTHORS
					) {
						registration.capabilityAdvertisedPeers.add(peer);
					}
				})
				.catch(() => undefined)
				.finally(() => {
					if (registration.capabilityAdvertInflightPeers.get(peer) === attemptToken) {
						registration.capabilityAdvertInflightPeers.delete(peer);
					}
				});
		}
	}

	#handleCapabilityAdvertisement(registration: RoomRegistration, message: Message): void {
		if (registration.closed) return;
		const body = message.data.subarray(CAPABILITY_ADVERT_PREFIX.byteLength);
		if (body.byteLength === 0 || body.byteLength > CAPABILITY_ADVERT_LIMITS.maxBytes) return;
		try {
			const decoded = decodeCanonical(body, CAPABILITY_ADVERT_LIMITS);
			if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) return;
			const author = Reflect.get(decoded, "author");
			const version = Reflect.get(decoded, "authorSequenceBlocks");
			if (typeof author !== "string" || !HISTORY_SUMMARY_DIGEST.test(author) || version !== 1) return;
			if (
				!registration.sequenceBlocksSupportedAuthors.has(author) &&
				registration.sequenceBlocksSupportedAuthors.size < MAX_ADVERTISED_CAPABILITY_AUTHORS
			) {
				registration.sequenceBlocksSupportedAuthors.add(author);
				// Reply with our own capability advertisement if we haven't already exchanged with this peer.
				if (registration.advertisedAuthor !== undefined && message.sender !== this.#networkNode.peerId) {
					const reply = Message.create({
						data: concatBytes(
							CAPABILITY_ADVERT_PREFIX,
							encodeCanonical(
								{ author: registration.advertisedAuthor, authorSequenceBlocks: 1 },
								CAPABILITY_ADVERT_LIMITS
							)
						),
						objectId: registration.controlId,
						sender: this.#networkNode.peerId,
						type: MessageType.MESSAGE_TYPE_CUSTOM,
					});
					void this.#networkNode.sendMessage(message.sender, reply).catch(() => undefined);
				}
			}
		} catch {
			// Ignore malformed advisory capability frames.
		}
	}

	#reserveSelection(registration: RoomRegistration, dataBytes: number, peerId: string): () => void {
		if (registration.closed || this.#byObjectId.get(registration.objectId) !== registration)
			throw new TypeError("room network is closed");
		const bytes =
			2 * (dataBytes + MAX_SELECTION_RESPONSE_BYTES) +
			new TextEncoder().encode(registration.controlId + peerId + (registration.creatorPeerId ?? "")).byteLength;
		if (
			this.#selectionTasks >= MAX_SELECTION_CONTROL_TASKS ||
			bytes > MAX_SELECTION_CONTROL_BYTES - this.#selectionBytes
		)
			throw new TypeError("room selection admission capacity exhausted; retry after admitted work joins");
		this.#selectionTasks++;
		this.#selectionBytes += bytes;
		let held = true;
		return (): void => {
			if (!held) return;
			held = false;
			this.#selectionTasks--;
			this.#selectionBytes -= bytes;
		};
	}

	#trackSelection(registration: RoomRegistration, work: Promise<unknown>, release: () => void): void {
		const joined = work
			.then(
				() => undefined,
				() => undefined
			)
			.finally(() => {
				release();
				registration.selectionJobs.delete(joined);
			});
		registration.selectionJobs.add(joined);
	}

	#requestSelection(
		registration: RoomRegistration,
		request: NodeRoomSettlementSourceRequest,
		signal?: AbortSignal
	): Promise<Uint8Array> {
		try {
			signal?.throwIfAborted();
			const selection = request.exactCanonicalSelectionBytes,
				digest = request.digest;
			if (
				!(selection instanceof Uint8Array) ||
				selection.byteLength === 0 ||
				selection.byteLength > SETTLEMENT_REPLACEMENT_DIGEST_LIMITS.maxBytes ||
				!(digest instanceof Uint8Array) ||
				digest.byteLength !== 32
			)
				throw new TypeError("room creator selection request is malformed");
			const creatorPeerId = registration.creatorPeerId;
			if (creatorPeerId === undefined || creatorPeerId === this.#networkNode.peerId)
				throw new TypeError("room remote creator approval is unavailable");
			// Reserve the complete detached proposal/response custody before copying,
			// hashing, timers, payload factories, dialing or admitted async work.
			const release = this.#reserveSelection(
				registration,
				selection.byteLength + SELECTION_REQUEST_FIXED_BYTES,
				creatorPeerId
			);
			let owned = false;
			try {
				const exactCanonicalSelectionBytes = selection.slice(),
					expectedDigest = digest.slice();
				if (!sameBytes(hashDomain(SELECTION_DOMAIN, exactCanonicalSelectionBytes), expectedDigest))
					throw new TypeError("room creator selection digest differs from exact bytes");
				const requestId = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
				if (this.#pendingSelections.has(requestId))
					throw new TypeError("room creator selection request identity conflicts");
				const data = concatBytes(
					SELECTION_REQUEST_PREFIX,
					encodeCanonical({ requestId, digest: expectedDigest, exactCanonicalSelectionBytes }, SELECTION_BODY_LIMITS)
				);
				if (data.byteLength > selection.byteLength + SELECTION_REQUEST_FIXED_BYTES)
					throw new TypeError("room creator selection frame accounting differs");
				const controller = new AbortController();
				registration.selectionControllers.add(controller);
				const cancel = (): void => controller.abort(signal?.reason ?? new Error("room creator approval was cancelled"));
				const deadline = setTimeout(
					() => controller.abort(new Error("room creator approval deadline elapsed")),
					SELECTION_REQUEST_DEADLINE_MS
				);
				registration.timers.add(deadline);
				let resolveResponse!: (signature: Uint8Array) => void, rejectResponse!: (error: Error) => void;
				const response = new Promise<Uint8Array>((resolve, reject) => {
					resolveResponse = resolve;
					rejectResponse = reject;
				});
				// Cancellation can precede completion of its admitted native send.
				void response.catch(() => undefined);
				const pending: PendingSelectionRequest = {
					registration,
					digest: expectedDigest,
					controller,
					resolve: (signature): void => {
						this.#pendingSelections.delete(requestId);
						resolveResponse(signature);
					},
					reject: (error): void => {
						this.#pendingSelections.delete(requestId);
						rejectResponse(error);
					},
				};
				this.#pendingSelections.set(requestId, pending);
				const unavailable = (): void =>
					pending.reject(
						new TypeError("room creator approval unavailable; protected work remains recoverable", {
							cause: controller.signal.reason,
						})
					);
				controller.signal.addEventListener("abort", unavailable, { once: true });
				signal?.addEventListener("abort", cancel, { once: true });
				if (signal?.aborted) cancel();
				const message = Message.create({
					data,
					objectId: registration.controlId,
					sender: this.#networkNode.peerId,
					type: MessageType.MESSAGE_TYPE_CUSTOM,
				});
				const send = registration.selectionSendTail.then(async () => {
					if (registration.closed) throw new TypeError("room network is closed");
					controller.signal.throwIfAborted();
					await this.#networkNode.sendMessage(creatorPeerId, message, { signal: controller.signal });
				});
				registration.selectionSendTail = send.then(
					() => undefined,
					() => undefined
				);
				void send.catch((cause: unknown) =>
					pending.reject(
						new TypeError("room creator approval unavailable; protected work remains recoverable", { cause })
					)
				);
				const result = response.then((signature) => {
					if (registration.closed || this.#byObjectId.get(registration.objectId) !== registration)
						throw new TypeError("room network closed before creator approval delivery");
					controller.signal.throwIfAborted();
					return signature;
				});
				// Delivery can fail its deadline before entered native dial/write work
				// ends. Keep its charge and close join until both lifetimes settle.
				const lifetime = Promise.allSettled([send, result]).then(() => {
					clearTimeout(deadline);
					registration.timers.delete(deadline);
					signal?.removeEventListener("abort", cancel);
					controller.signal.removeEventListener("abort", unavailable);
					registration.selectionControllers.delete(controller);
					if (this.#pendingSelections.get(requestId) === pending) this.#pendingSelections.delete(requestId);
				});
				this.#trackSelection(registration, lifetime, release);
				owned = true;
				return result;
			} finally {
				if (!owned) release();
			}
		} catch (error) {
			return Promise.reject(error);
		}
	}

	#routeSelection(registration: RoomRegistration, message: Message): boolean {
		const request = startsWithBytes(message.data, SELECTION_REQUEST_PREFIX),
			response = startsWithBytes(message.data, SELECTION_RESPONSE_PREFIX);
		if (!request && !response) return true;
		const evidence = this.#networkNode.claimIngressEvidence?.(message);
		if (
			evidence === undefined ||
			evidence.transport.kind !== "authenticated-stream" ||
			!isDirectMessageProtocol(evidence.transport.protocol) ||
			evidence.transport.sender !== evidence.message.sender ||
			evidence.message.type !== MessageType.MESSAGE_TYPE_CUSTOM ||
			evidence.message.objectId !== registration.controlId
		)
			return true;
		if (response) {
			if (
				evidence.message.sender !== registration.creatorPeerId ||
				evidence.message.data.byteLength > MAX_SELECTION_RESPONSE_BYTES
			)
				return true;
			let value: Record<string, unknown>;
			try {
				value = selectionBody(evidence.message.data.subarray(SELECTION_RESPONSE_PREFIX.byteLength), [
					"requestId",
					"digest",
					"signature",
				]);
			} catch {
				return true;
			}
			const pending = this.#pendingSelections.get(value.requestId as string);
			if (
				pending?.registration !== registration ||
				pending.controller.signal.aborted ||
				!sameBytes(pending.digest, value.digest as Uint8Array)
			)
				return true;
			if (!(value.signature instanceof Uint8Array) || value.signature.byteLength !== 64) {
				pending.reject(new TypeError("room creator approval was refused or malformed"));
				return true;
			}
			pending.resolve(value.signature);
			return true;
		}
		if (
			registration.creatorPeerId !== this.#networkNode.peerId ||
			evidence.message.data.byteLength > SELECTION_BODY_LIMITS.maxBytes + SELECTION_REQUEST_PREFIX.byteLength
		)
			return true;
		// There is no unbounded out-of-admission refusal queue. A full receiver
		// invokes no policy and retains no work; requester fails its finite deadline.
		const release = this.#reserveSelection(registration, evidence.message.data.byteLength, evidence.message.sender);
		let owned = false;
		try {
			const value = selectionBody(evidence.message.data.subarray(SELECTION_REQUEST_PREFIX.byteLength), [
				"requestId",
				"digest",
				"exactCanonicalSelectionBytes",
			]);
			if (
				!(value.exactCanonicalSelectionBytes instanceof Uint8Array) ||
				value.exactCanonicalSelectionBytes.byteLength === 0 ||
				value.exactCanonicalSelectionBytes.byteLength > SETTLEMENT_REPLACEMENT_DIGEST_LIMITS.maxBytes ||
				!sameBytes(hashDomain(SELECTION_DOMAIN, value.exactCanonicalSelectionBytes), value.digest as Uint8Array)
			)
				throw new TypeError("room creator selection request differs from exact bytes");
			const controller = new AbortController();
			registration.selectionControllers.add(controller);
			const authorizer = registration.selectionAuthorizer,
				requestId = value.requestId as string,
				digest = value.digest as Uint8Array;
			const callbackRequest = Object.freeze({
				exactCanonicalSelectionBytes: value.exactCanonicalSelectionBytes,
				digest: digest.slice(),
				authenticatedRequesterPeerId: evidence.message.sender,
				signal: controller.signal,
			});
			const work = registration.selectionReceiveTail
				.then(async () => {
					if (registration.closed || controller.signal.aborted) return;
					let signature: Uint8Array | null = null;
					try {
						if (authorizer !== undefined) {
							const selected = await authorizer(callbackRequest);
							if (selected instanceof Uint8Array && selected.byteLength === 64) signature = selected.slice();
						}
					} catch {
						/* Refusal is not a transport or application acceptance. */
					}
					if (registration.closed || controller.signal.aborted) return;
					const data = concatBytes(
						SELECTION_RESPONSE_PREFIX,
						encodeCanonical({ requestId, digest, signature }, SELECTION_BODY_LIMITS)
					);
					await this.#networkNode.sendMessage(
						evidence.message.sender,
						Message.create({
							data,
							objectId: registration.controlId,
							sender: this.#networkNode.peerId,
							type: MessageType.MESSAGE_TYPE_CUSTOM,
						}),
						{ signal: controller.signal }
					);
				})
				.finally(() => {
					registration.selectionControllers.delete(controller);
				});
			registration.selectionReceiveTail = work.then(
				() => undefined,
				() => undefined
			);
			this.#trackSelection(registration, work, release);
			owned = true;
			return true;
		} finally {
			if (!owned) release();
		}
	}

	#reserveArchiveTask(registration: RoomRegistration): () => void {
		if (registration.closed || this.#byObjectId.get(registration.objectId) !== registration)
			throw new TypeError("room network is closed");
		if (this.#archiveTasks >= MAX_ARCHIVE_CONTROL_TASKS)
			throw new TypeError("room archive fetch capacity exhausted; retry after in-flight requests settle");
		this.#archiveTasks++;
		let held = true;
		return (): void => {
			if (!held) return;
			held = false;
			this.#archiveTasks--;
		};
	}

	#trackArchiveJob(registration: RoomRegistration, work: Promise<unknown>, release: () => void): void {
		const joined = work
			.then(
				() => undefined,
				() => undefined
			)
			.finally(() => {
				release();
				registration.archiveJobs.delete(joined);
			});
		registration.archiveJobs.add(joined);
	}

	#sendArchiveWireRequest(
		registration: RoomRegistration,
		peerId: string,
		kind: "manifest" | "segment",
		buildPayload: (requestId: string) => Uint8Array,
		signal?: AbortSignal
	): Promise<ArchiveWireResponse> {
		if (peerId.length === 0 || peerId === this.#networkNode.peerId) {
			return Promise.reject(new TypeError("archive peer fetch target is invalid"));
		}
		const release = this.#reserveArchiveTask(registration);
		let owned = false;
		try {
			signal?.throwIfAborted();
			const requestId = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
			if (this.#pendingArchiveRequests.has(requestId)) {
				throw new TypeError("archive wire requestId collision");
			}
			const data = buildPayload(requestId);
			const controller = new AbortController();
			registration.archiveControllers.add(controller);
			const cancel = (): void => controller.abort(signal?.reason ?? new Error("archive peer fetch cancelled"));
			const deadline = setTimeout(
				() => controller.abort(new Error("archive peer fetch deadline elapsed")),
				ARCHIVE_REQUEST_DEADLINE_MS
			);
			registration.timers.add(deadline);
			let resolveResponse!: (response: ArchiveWireResponse) => void;
			let rejectResponse!: (error: Error) => void;
			const response = new Promise<ArchiveWireResponse>((resolve, reject) => {
				resolveResponse = resolve;
				rejectResponse = reject;
			});
			void response.catch(() => undefined);
			const pending: PendingArchiveRequest = {
				registration,
				peerId,
				kind,
				controller,
				resolve: (value): void => {
					this.#pendingArchiveRequests.delete(requestId);
					resolveResponse(value);
				},
				reject: (error): void => {
					this.#pendingArchiveRequests.delete(requestId);
					rejectResponse(error);
				},
			};
			this.#pendingArchiveRequests.set(requestId, pending);
			const onAbort = (): void =>
				pending.reject(
					new TypeError("archive peer fetch unavailable", {
						cause: controller.signal.reason,
					})
				);
			controller.signal.addEventListener("abort", onAbort, { once: true });
			signal?.addEventListener("abort", cancel, { once: true });
			if (signal?.aborted) cancel();
			const wireMessage = Message.create({
				data,
				objectId: registration.controlId,
				sender: this.#networkNode.peerId,
				type: MessageType.MESSAGE_TYPE_CUSTOM,
			});
			const send = Promise.resolve().then(async () => {
				if (registration.closed) throw new TypeError("room network is closed");
				controller.signal.throwIfAborted();
				await this.#networkNode.sendMessage(peerId, wireMessage, { signal: controller.signal });
			});
			void send.catch((cause: unknown) => pending.reject(new TypeError("archive peer fetch send failed", { cause })));
			const result = response.then((value) => {
				if (registration.closed || this.#byObjectId.get(registration.objectId) !== registration)
					throw new TypeError("room network closed before archive response arrived");
				controller.signal.throwIfAborted();
				return value;
			});
			const lifetime = Promise.allSettled([send, result]).then(() => {
				clearTimeout(deadline);
				registration.timers.delete(deadline);
				signal?.removeEventListener("abort", cancel);
				controller.signal.removeEventListener("abort", onAbort);
				registration.archiveControllers.delete(controller);
				if (this.#pendingArchiveRequests.get(requestId) === pending) this.#pendingArchiveRequests.delete(requestId);
			});
			this.#trackArchiveJob(registration, lifetime, release);
			owned = true;
			return result;
		} catch (error) {
			return Promise.reject(error);
		} finally {
			if (!owned) release();
		}
	}

	async #requestArchiveManifest(
		registration: RoomRegistration,
		peerId: string,
		signal?: AbortSignal
	): Promise<ArchiveManifest | null> {
		try {
			const reply = await this.#sendArchiveWireRequest(
				registration,
				peerId,
				"manifest",
				(requestId) =>
					encodeArchiveWireRequest({
						kind: "manifest",
						requestId,
						objectId: registration.objectId,
					}),
				signal
			);
			if (reply.kind !== "manifest") return null;
			if (reply.manifest !== null && reply.manifest.objectId !== registration.objectId) return null;
			return reply.manifest;
		} catch {
			return null;
		}
	}

	async #requestArchiveSegment(
		registration: RoomRegistration,
		peerId: string,
		request: Readonly<{
			archiveRootDigest: string;
			archiveIndexSize: number;
			leafIndex: number;
			expectedSegmentDigest?: string;
			readMode?: ArchivePageReadMode;
		}>,
		signal?: AbortSignal
	): Promise<ArchiveSegmentFetchResult> {
		if (request.leafIndex >= request.archiveIndexSize) {
			return Object.freeze({ status: "uncommitted" as const, reason: "leaf beyond certified archiveIndexSize" });
		}
		try {
			const reply = await this.#sendArchiveWireRequest(
				registration,
				peerId,
				"segment",
				(requestId) =>
					encodeArchiveWireRequest({
						kind: "segment",
						requestId,
						objectId: registration.objectId,
						archiveRootDigest: request.archiveRootDigest,
						archiveIndexSize: request.archiveIndexSize,
						leafIndex: request.leafIndex,
						...(request.expectedSegmentDigest === undefined
							? {}
							: { expectedSegmentDigest: request.expectedSegmentDigest }),
						...(request.readMode === undefined ? {} : { readMode: request.readMode }),
					}),
				signal
			);
			if (reply.kind !== "segment") {
				return Object.freeze({ status: "unavailable" as const, reason: "unexpected archive reply kind" });
			}
			return reply.result;
		} catch (cause) {
			return Object.freeze({
				status: "unavailable" as const,
				reason: cause instanceof Error ? cause.message : "archive peer segment fetch failed",
			});
		}
	}

	#routeArchive(registration: RoomRegistration, message: Message): boolean {
		const isRequest = startsWithBytes(message.data, ARCHIVE_WIRE_REQUEST_PREFIX);
		const isResponse = startsWithBytes(message.data, ARCHIVE_WIRE_RESPONSE_PREFIX);
		if (!isRequest && !isResponse) return true;
		// Direct authenticated peer messages only; never accept broadcast gossip archive replies.
		if (this.#networkNode.gossipTopicFor(message) !== undefined) return true;
		const evidence = this.#networkNode.claimIngressEvidence?.(message);
		const sender =
			evidence !== undefined &&
			evidence.transport.kind === "authenticated-stream" &&
			isDirectMessageProtocol(evidence.transport.protocol) &&
			evidence.transport.sender === evidence.message.sender &&
			evidence.message.type === MessageType.MESSAGE_TYPE_CUSTOM &&
			evidence.message.objectId === registration.controlId
				? evidence.message.sender
				: evidence === undefined && this.#networkNode.claimIngressEvidence === undefined
					? message.sender
					: undefined;
		if (sender === undefined) return true;
		const payloadBytes = evidence === undefined ? message.data : evidence.message.data;
		if (isResponse) {
			if (payloadBytes.byteLength > MAX_ARCHIVE_WIRE_RESPONSE_BYTES + ARCHIVE_WIRE_RESPONSE_PREFIX.byteLength) {
				return true;
			}
			const decoded = decodeArchiveWireResponse(payloadBytes.subarray(ARCHIVE_WIRE_RESPONSE_PREFIX.byteLength));
			if (decoded === null) return true;
			const pending = this.#pendingArchiveRequests.get(decoded.requestId);
			if (
				pending === undefined ||
				pending.registration !== registration ||
				pending.peerId !== sender ||
				pending.kind !== decoded.kind ||
				pending.controller.signal.aborted
			) {
				return true;
			}
			pending.resolve(decoded);
			return true;
		}
		if (payloadBytes.byteLength > MAX_ARCHIVE_WIRE_REQUEST_BYTES + ARCHIVE_WIRE_REQUEST_PREFIX.byteLength) {
			return true;
		}
		const decoded = decodeArchiveWireRequest(payloadBytes.subarray(ARCHIVE_WIRE_REQUEST_PREFIX.byteLength));
		if (decoded === null || decoded.objectId !== registration.objectId) return true;
		const handler = registration.archiveHandler ?? NO_ARCHIVE;
		let release: (() => void) | undefined;
		try {
			release = this.#reserveArchiveTask(registration);
		} catch {
			return true;
		}
		const controller = new AbortController();
		registration.archiveControllers.add(controller);
		const work = Promise.resolve()
			.then(async () => {
				if (registration.closed || controller.signal.aborted) return;
				let wireBytes: Uint8Array;
				if (decoded.kind === "manifest") {
					const manifest = await handler.getManifest({
						objectId: decoded.objectId,
						signal: controller.signal,
					});
					wireBytes = encodeArchiveWireResponse({
						kind: "manifest",
						requestId: decoded.requestId,
						manifest,
					});
				} else {
					const result = await handler.getSegment({
						objectId: decoded.objectId,
						archiveRootDigest: decoded.archiveRootDigest,
						archiveIndexSize: decoded.archiveIndexSize,
						leafIndex: decoded.leafIndex,
						...(decoded.expectedSegmentDigest === undefined
							? {}
							: { expectedSegmentDigest: decoded.expectedSegmentDigest }),
						...(decoded.readMode === undefined ? {} : { readMode: decoded.readMode }),
						signal: controller.signal,
					});
					wireBytes = encodeArchiveWireResponse({
						kind: "segment",
						requestId: decoded.requestId,
						result,
					});
				}
				if (registration.closed || controller.signal.aborted) return;
				await this.#networkNode.sendMessage(
					sender,
					Message.create({
						data: wireBytes,
						objectId: registration.controlId,
						sender: this.#networkNode.peerId,
						type: MessageType.MESSAGE_TYPE_CUSTOM,
					}),
					{ signal: controller.signal }
				);
			})
			.finally(() => {
				registration.archiveControllers.delete(controller);
			});
		this.#trackArchiveJob(registration, work, release);
		return true;
	}

	#requestDeliveryRepair(registration: RoomRegistration, gap: NodeRoomDeliveryGap): void {
		try {
			if (registration.closed) return;
			const creatorPeerId = registration.creatorPeerId;
			// Recipients periodically ask their creator; creators rotate connected peers.
			if (creatorPeerId === undefined) return;
			const localCreator = creatorPeerId === this.#networkNode.peerId;
			if (!localCreator && gap?.tracking === undefined && registration.repair.tracking === undefined) return;
			if (gap === null || typeof gap !== "object") return;
			const kind: unknown = gap.kind;
			const capacity: unknown = gap.capacity;
			const peerId: unknown = gap.peerId;
			if (
				typeof capacity !== "function" ||
				(kind !== "missing" && kind !== "refused" && kind !== "capacity" && kind !== "retired")
			)
				return;
			const repair = registration.repair;
			if (capacity !== repair.probe) {
				// A plane this room no longer tracks, or a successor plane. Hints named for the
				// replaced plane concern rows of its epoch, so they end with it.
				if (kind === "retired") return;
				this.#clearRepair(registration);
				repair.probe = capacity as () => NodeRoomDeliveryRepairCapacity;
			}
			if (repair.tracking === undefined && gap.tracking !== undefined) {
				const tracking = gap.tracking;
				if (
					typeof tracking.isAdmitted === "function" &&
					Number.isSafeInteger(tracking.maxEntries) &&
					tracking.maxEntries > 0 &&
					Number.isSafeInteger(tracking.maxBytes) &&
					tracking.maxBytes > 0
				) {
					repair.tracking = tracking;
					repair.sweepEnabled = true;
					repair.sweepAt = Date.now() + DELIVERY_REPAIR_SWEEP_INTERVAL_MS;
					repair.targetLimit = Math.min(
						tracking.maxEntries,
						Math.floor(tracking.maxBytes / DELIVERY_REPAIR_TARGET_BYTES)
					);
				}
			}
			repair.signals++;
			if (kind === "retired") {
				this.#clearRepair(registration);
				return;
			}
			if (kind === "capacity") repair.waiting = false;
			else
				this.#markRepairPeer(registration, localCreator ? peerId : creatorPeerId, kind === "missing", gap.vertexDigest);
			this.#pumpRepair(registration);
		} catch {
			// Repair is advisory: a failure here changes no admission and no plane state.
		}
	}

	#markRepairPeer(registration: RoomRegistration, peerId: unknown, authenticated: boolean, digest?: string): void {
		const repair = registration.repair;
		if (
			typeof peerId !== "string" ||
			peerId.length === 0 ||
			peerId.length > MAX_DELIVERY_REPAIR_PEER_ID_BYTES ||
			peerId === this.#networkNode.peerId
		) {
			repair.refusedPeers++;
			return;
		}
		const existing = repair.peers.get(peerId);
		if (existing !== undefined) {
			existing.due = true;
			existing.unanswered = 0;
			if (authenticated) existing.authenticated = true;
			else if (repair.tracking !== undefined) existing.unconfirmed = true;
			this.#markRepairTarget(repair, existing, digest, authenticated);
			return;
		}
		const idBytes = TEXT_ENCODER.encode(peerId).byteLength;
		if (idBytes > MAX_DELIVERY_REPAIR_PEER_ID_BYTES) {
			repair.refusedPeers++;
			return;
		}
		if (repair.peers.size >= MAX_DELIVERY_REPAIR_PEERS) {
			const now = Date.now();
			for (const [id, entry] of repair.peers)
				if (!entry.due && !entry.sending && repairReadyAt(entry, now) <= now) this.#dropRepairPeer(repair, id, entry);
		}
		// A full set refuses a peer named only by a refused copy before any connection lookup.
		if (repair.peers.size >= MAX_DELIVERY_REPAIR_PEERS && !authenticated) {
			repair.refusedPeers++;
			return;
		}
		if (!this.#connected(peerId)) {
			repair.unreachablePeers++;
			return;
		}
		if (repair.peers.size >= MAX_DELIVERY_REPAIR_PEERS) {
			// A peer named by an authenticated row replaces the oldest peer named only by a
			// refused copy (and not being asked right now).
			for (const [id, entry] of repair.peers) {
				if (entry.authenticated || entry.sending) continue;
				this.#dropRepairPeer(repair, id, entry);
				repair.evictedPeers++;
				break;
			}
			if (repair.peers.size >= MAX_DELIVERY_REPAIR_PEERS) {
				repair.refusedPeers++;
				return;
			}
		}
		const bytes = DELIVERY_REPAIR_ENTRY_BYTES + idBytes;
		const entry: DeliveryRepairPeer = {
			due: true,
			authenticated,
			sending: false,
			// A sweep keeps only its latest cursor/time. It is the only sweep that
			// can still be inside the peer interval, so no second peer map is needed.
			askedAt: repair.sweepCursor === peerId ? repair.sweepAt - DELIVERY_REPAIR_SWEEP_INTERVAL_MS : undefined,
			failures: 0,
			unanswered: 0,
			unconfirmed: !authenticated && repair.tracking !== undefined,
			targets: new Set(),
			bytes,
		};
		repair.peers.set(peerId, entry);
		repair.peerBytes += bytes;
		this.#markRepairTarget(repair, entry, digest, authenticated);
	}

	#markRepairTarget(
		repair: DeliveryRepair,
		entry: DeliveryRepairPeer,
		digest: string | undefined,
		authenticated: boolean
	): void {
		if (
			!authenticated ||
			repair.tracking === undefined ||
			typeof digest !== "string" ||
			!/^[0-9a-f]{64}$/u.test(digest)
		)
			return;
		if (entry.targets.has(digest)) return;
		if (repair.tracking.isAdmitted(digest)) return;
		if (repair.targets >= repair.targetLimit) {
			for (const peer of repair.peers.values()) this.#pruneRepairTargets(repair, peer);
		}
		if (repair.targets >= repair.targetLimit) {
			repair.refusedTargets++;
			entry.unconfirmed = true;
			return;
		}
		entry.targets.add(digest);
		repair.targets++;
	}

	#pruneRepairTargets(repair: DeliveryRepair, entry: DeliveryRepairPeer): void {
		for (const digest of entry.targets) {
			if (repair.tracking?.isAdmitted(digest) !== true) continue;
			entry.targets.delete(digest);
			repair.targets--;
		}
	}

	#pumpRepair(registration: RoomRegistration): void {
		const repair = registration.repair;
		if (registration.closed || repair.probe === undefined || repair.waiting) return;
		this.#clearRepairTimer(repair);
		const now = Date.now();
		for (let guard = 0; guard <= MAX_DELIVERY_REPAIR_PEERS; guard++) {
			// A settling send pumps again.
			if (repair.sends.size >= MAX_DELIVERY_REPAIR_SENDS) return;
			let chosen: [string, DeliveryRepairPeer] | undefined;
			let priority: [string, DeliveryRepairPeer] | undefined;
			let swept = false;
			let wakeAt = Number.POSITIVE_INFINITY;
			for (const [peerId, entry] of repair.peers) {
				const tracked = entry.targets.size > 0;
				this.#pruneRepairTargets(repair, entry);
				if (tracked && entry.targets.size === 0 && !entry.unconfirmed) entry.due = false;
				const readyAt = repairReadyAt(entry, now);
				if (!entry.due) {
					// Asked and cooled down: nothing left to remember.
					if (!entry.sending && readyAt <= now) this.#dropRepairPeer(repair, peerId, entry);
					continue;
				}
				if (entry.sending || [...repair.sends].some((send) => send.peerId === peerId)) continue;
				if (readyAt > now) {
					wakeAt = Math.min(wakeAt, readyAt);
					continue;
				}
				chosen ??= [peerId, entry];
				if (entry.authenticated) priority ??= [peerId, entry];
			}
			// A priority turn alternates with ordinary round robin, so repeated held
			// rows cannot starve a first copy that only reached the capacity boundary.
			if (repair.preferAuthenticated && priority !== undefined) chosen = priority;
			if (repair.sweepEnabled) {
				if (now < repair.sweepAt) wakeAt = Math.min(wakeAt, repair.sweepAt);
				else {
					const peerId = this.#nextRepairSweepPeer(registration, now);
					if (peerId === undefined) wakeAt = Math.min(wakeAt, now + DELIVERY_REPAIR_SWEEP_INTERVAL_MS);
					else {
						chosen = [
							peerId,
							repair.peers.get(peerId) ?? {
								due: true,
								authenticated: false,
								sending: false,
								askedAt: undefined,
								failures: 0,
								unanswered: 0,
								unconfirmed: false,
								targets: new Set(),
								bytes: 0,
							},
						];
						swept = true;
					}
				}
			}
			if (chosen === undefined) {
				if (wakeAt !== Number.POSITIVE_INFINITY) this.#armRepair(registration, wakeAt - now);
				return;
			}
			if (now < repair.nextAt) {
				this.#armRepair(registration, repair.nextAt - now);
				return;
			}
			let capacity: NodeRoomDeliveryRepairCapacity;
			try {
				capacity = repair.probe();
			} catch {
				capacity = "retired";
			}
			if (capacity === "retired") {
				this.#clearRepair(registration);
				return;
			}
			if (capacity !== "ready") {
				// The plane signals capacity once it drains to low water. Until then the room
				// re-probes at most once per interval, in case that signal never comes.
				repair.busyProbes++;
				repair.waiting = true;
				this.#armRepair(registration, DELIVERY_REPAIR_PEER_INTERVAL_MS);
				return;
			}
			const [peerId, entry] = chosen;
			if (!this.#connected(peerId)) {
				this.#dropRepairPeer(repair, peerId, entry);
				repair.unreachablePeers++;
				continue;
			}
			repair.preferAuthenticated = !repair.preferAuthenticated;
			if (swept) {
				repair.sweepCursor = peerId;
				repair.sweepAt = now + DELIVERY_REPAIR_SWEEP_INTERVAL_MS;
			}
			this.#sendRepair(registration, peerId, entry, now, repair.peers.get(peerId) === entry);
		}
	}

	#nextRepairSweepPeer(registration: RoomRegistration, now: number): string | undefined {
		const repair = registration.repair;
		let first: string | undefined;
		let next: string | undefined;
		// The connection owner already bounds this roster. Keep one cursor, not a
		// second peer list: even a 65th refused sender gets recurring repair turns.
		for (const peerId of this.#networkNode.getAllPeers()) {
			if (
				peerId === this.#networkNode.peerId ||
				(registration.creatorPeerId !== this.#networkNode.peerId && peerId !== registration.creatorPeerId) ||
				peerId.length === 0 ||
				peerId.length > MAX_DELIVERY_REPAIR_PEER_ID_BYTES ||
				TEXT_ENCODER.encode(peerId).byteLength > MAX_DELIVERY_REPAIR_PEER_ID_BYTES ||
				[...repair.sends].some((send) => send.peerId === peerId)
			)
				continue;
			const entry = repair.peers.get(peerId);
			if (entry !== undefined && repairReadyAt(entry, now) > now) continue;
			if (first === undefined || peerId < first) first = peerId;
			if ((repair.sweepCursor === undefined || peerId > repair.sweepCursor) && (next === undefined || peerId < next))
				next = peerId;
		}
		return next ?? first;
	}

	#sendRepair(
		registration: RoomRegistration,
		peerId: string,
		entry: DeliveryRepairPeer,
		now: number,
		remembered: boolean
	): void {
		const repair = registration.repair;
		// Round robin: the peer just asked goes to the back.
		if (remembered) {
			repair.peers.delete(peerId);
			repair.peers.set(peerId, entry);
		}
		entry.due = false;
		entry.sending = true;
		entry.askedAt = now;
		repair.nextAt = now + DELIVERY_REPAIR_SPACING_MS;
		repair.requestsSent++;
		const controller = new AbortController();
		const deadline = setTimeout(() => {
			send.deadline = undefined;
			controller.abort(new Error("room delivery repair send deadline elapsed"));
		}, HISTORY_REQUEST_SEND_DEADLINE_MS);
		const send: DeliveryRepairSend = { peerId, controller, deadline, cancelled: false };
		repair.sends.add(send);
		let attempt: Promise<boolean>;
		try {
			attempt = this.#networkNode
				.sendMessage(peerId, this.#historyRequest(registration, "ask", peerId), { signal: controller.signal })
				.then(
					() => true,
					() => false
				);
		} catch {
			attempt = Promise.resolve(false);
		}
		// Cancellation asks the native operation to stop; it does not release its
		// slot or its close join until the native promise has actually settled.
		const job: Promise<void> = attempt
			.then((delivered) => {
				clearTimeout(deadline);
				send.deadline = undefined;
				repair.sends.delete(send);
				entry.sending = false;
				if (!send.cancelled && delivered) {
					entry.failures = 0;
					this.#pruneRepairTargets(repair, entry);
					if ((entry.targets.size > 0 || entry.unconfirmed) && !entry.due) {
						entry.due = true;
						entry.unanswered = Math.min(entry.unanswered + 1, 6);
					}
				} else if (!send.cancelled) {
					// The gap is not repaired: the peer stays due, asked again after a longer pause.
					repair.sendFailures++;
					entry.failures = Math.min(entry.failures + 1, 16);
					if (repair.peers.get(peerId) === entry) entry.due = true;
				}
				this.#pumpRepair(registration);
			})
			.finally(() => {
				repair.jobs.delete(job);
			});
		repair.jobs.add(job);
	}

	#armRepair(registration: RoomRegistration, delayMs: number): void {
		const repair = registration.repair;
		this.#clearRepairTimer(repair);
		const timer = setTimeout(
			() => {
				if (repair.timer !== timer) return;
				repair.timer = undefined;
				repair.waiting = false;
				this.#pumpRepair(registration);
			},
			Math.max(0, delayMs)
		);
		repair.timer = timer;
	}

	#clearRepairTimer(repair: DeliveryRepair): void {
		if (repair.timer === undefined) return;
		clearTimeout(repair.timer);
		repair.timer = undefined;
	}

	#dropRepairPeer(repair: DeliveryRepair, peerId: string, entry: DeliveryRepairPeer): void {
		if (repair.peers.get(peerId) !== entry) return;
		repair.peers.delete(peerId);
		repair.peerBytes -= entry.bytes;
		repair.targets -= entry.targets.size;
		entry.targets.clear();
	}

	#clearRepair(registration: RoomRegistration): void {
		const repair = registration.repair;
		if (repair.probe !== undefined || repair.peers.size > 0 || repair.sends.size > 0) repair.clears++;
		repair.probe = undefined;
		repair.tracking = undefined;
		repair.targetLimit = 0;
		repair.targets = 0;
		repair.preferAuthenticated = true;
		repair.sweepEnabled = false;
		repair.sweepCursor = undefined;
		repair.sweepAt = 0;
		for (const entry of repair.peers.values()) entry.targets.clear();
		repair.peers.clear();
		repair.peerBytes = 0;
		repair.waiting = false;
		repair.nextAt = 0;
		this.#clearRepairTimer(repair);
		for (const send of repair.sends) {
			send.cancelled = true;
			clearTimeout(send.deadline);
			send.deadline = undefined;
			send.controller.abort(new Error("room delivery repair was cancelled"));
		}
	}

	/**
	 * Track 51 (f): ask a summarizing requester for the rows it holds that this room lacks, with this
	 * room's own summary (kind "reply": answered, never asked back). One request in flight per peer.
	 * @param registration - The room.
	 * @param peerId - The requester (a connected peer, authenticated by its direct stream).
	 * @param summary - The requester's summary.
	 */
	#askBack(registration: RoomRegistration, peerId: string, summary: NodeRoomRetainedSummary): void {
		try {
			const provider = registration.summary;
			if (provider === undefined || registration.closed || registration.askBacks.has(peerId)) return;
			if (provider.held(summary)) return;
			registration.askBacks.add(peerId);
			void this.#networkNode
				.sendMessage(peerId, this.#historyRequest(registration, "reply", peerId), {
					signal: AbortSignal.timeout(HISTORY_REQUEST_SEND_DEADLINE_MS),
				})
				.catch(() => undefined)
				.finally(() => {
					registration.askBacks.delete(peerId);
					this.#drainSvDeltaOverflowPeers(registration);
				});
		} catch {
			// Advisory: the requester's next request asks again.
		}
	}

	/**
	 * The room's retained-history request to one peer: summarized when the room's plane has a summary and
	 * the peer understands one (#summaryCapable; a "reply" answers a summarized request, so its peer does).
	 * Otherwise the plain request, which every build answers in full.
	 * @param registration - The room.
	 * @param kind - "ask" (answer, and ask back for rows the answering peer lacks) or "reply".
	 * @param peerId - The peer it goes to.
	 * @returns The request message.
	 */
	#sendSvV2CapabilityAdvertisement(
		registration: RoomRegistration,
		targetPeerId?: string,
		force = false,
		includeConnectedOutstanding = false
	): void {
		if (registration.closed || registration.svSync === undefined || !this.#summaryPeersScoped) return;
		const payload = concatBytes(AUTHOR_SV_V2_CAPABILITY_PREFIX, Uint8Array.of(AUTHOR_SV_V2_VERSION));
		const message = Message.create({
			data: payload,
			objectId: registration.controlId,
			sender: this.#networkNode.peerId,
			type: MessageType.MESSAGE_TYPE_CUSTOM,
		});
		const peerSet = new Set<string>();
		if (targetPeerId !== undefined) peerSet.add(targetPeerId);
		if (targetPeerId === undefined || includeConnectedOutstanding) {
			for (const peer of this.#networkNode.getAllPeers()) {
				if (peer !== this.#networkNode.peerId) peerSet.add(peer);
			}
		}
		for (const peer of peerSet) {
			if (peer === this.#networkNode.peerId) continue;
			if (!force && (registration.svV2AdvertisedPeers.has(peer) || registration.svV2AdvertInflightPeers.has(peer))) {
				continue;
			}
			const attemptToken = Symbol("sv-v2-advert-attempt");
			registration.svV2AdvertInflightPeers.set(peer, attemptToken);
			void this.#networkNode
				.sendMessage(peer, message)
				.then(() => {
					if (
						!registration.closed &&
						registration.svV2AdvertInflightPeers.get(peer) === attemptToken &&
						registration.svV2AdvertisedPeers.size < MAX_ADVERTISED_CAPABILITY_AUTHORS
					) {
						registration.svV2AdvertisedPeers.add(peer);
					}
				})
				.catch(() => undefined)
				.finally(() => {
					if (registration.svV2AdvertInflightPeers.get(peer) === attemptToken) {
						registration.svV2AdvertInflightPeers.delete(peer);
					}
				});
		}
	}

	#authenticatedControlSender(
		registration: RoomRegistration,
		message: Message
	): Readonly<{ sender: string; data: Uint8Array }> | undefined {
		if (this.#networkNode.gossipTopicFor(message) !== undefined) return undefined;
		const evidence = this.#networkNode.claimIngressEvidence?.(message);
		if (evidence !== undefined) {
			if (
				evidence.transport.kind !== "authenticated-stream" ||
				!isDirectMessageProtocol(evidence.transport.protocol) ||
				evidence.transport.sender !== evidence.message.sender ||
				evidence.message.type !== MessageType.MESSAGE_TYPE_CUSTOM ||
				evidence.message.objectId !== registration.controlId
			) {
				return undefined;
			}
			return { sender: evidence.message.sender, data: evidence.message.data };
		}
		if (this.#networkNode.claimIngressEvidence !== undefined) return undefined;
		if (!this.#connected(message.sender)) return undefined;
		return { sender: message.sender, data: message.data };
	}

	#handleSvV2CapabilityAdvertisement(registration: RoomRegistration, message: Message): void {
		if (registration.closed) return;
		const auth = this.#authenticatedControlSender(registration, message);
		if (auth === undefined) return;
		if (
			auth.data.byteLength !== AUTHOR_SV_V2_CAPABILITY_PREFIX.byteLength + 1 ||
			auth.data[AUTHOR_SV_V2_CAPABILITY_PREFIX.byteLength] !== AUTHOR_SV_V2_VERSION
		) {
			return;
		}
		const alreadyKnown = registration.svV2Peers.has(auth.sender);
		if (this.#summaryPeersScoped && !alreadyKnown && registration.svV2Peers.size < MAX_ADVERTISED_CAPABILITY_AUTHORS) {
			registration.svV2Peers.add(auth.sender);
			if (registration.svSync !== undefined && auth.sender !== this.#networkNode.peerId) {
				this.#sendSvV2CapabilityAdvertisement(registration, auth.sender, true);
			}
		}
	}

	#handleSvV2Request(registration: RoomRegistration, message: Message): void {
		if (registration.closed) return;
		const auth = this.#authenticatedControlSender(registration, message);
		if (auth === undefined || auth.data.byteLength > AUTHOR_SV_V2_MAX_FRAME_BYTES) return;
		const sv = decodeAuthorSequenceVector(auth.data);
		if (sv === null) return;
		if (this.#summaryPeersScoped && registration.svV2Peers.size < MAX_ADVERTISED_CAPABILITY_AUTHORS) {
			registration.svV2Peers.add(auth.sender);
		}
		const sender = auth.sender;
		const rawData = auth.data;
		if (retainedSettled(registration)) {
			this.#dispatchSvV2Request(registration, sender, sv, rawData);
			return;
		}
		// Bound & coalesce incoming SV requests BEFORE waiting for retained ingress to settle,
		// sharing at most one per-room settle waiter instead of spawning an unbounded polling task per frame.
		this.#enqueuePendingSvV2Request(registration, sender, sv, rawData);
		if (registration.svSettledWait === undefined) {
			const wait = settledRetained(registration)
				.catch(() => undefined)
				.finally(() => {
					if (registration.svSettledWait === wait) registration.svSettledWait = undefined;
					if (!registration.closed) this.#drainSvDeltaOverflowPeers(registration);
				});
			registration.svSettledWait = wait;
		}
	}

	#enqueuePendingSvV2Request(
		registration: RoomRegistration,
		sender: string,
		sv: AuthorSequenceVector,
		rawData: Uint8Array
	): void {
		if (registration.svPendingRequests.has(sender) || registration.svPendingRequests.size < MAX_SV_V2_INFLIGHT_JOBS) {
			const prior = registration.svPendingRequests.get(sender);
			const mergedSv = prior?.sv.kind === "ask" && sv.kind === "reply" ? { ...sv, kind: "ask" as const } : sv;
			registration.svPendingRequests.set(sender, { sv: mergedSv, rawData: new Uint8Array(rawData) });
		} else {
			// Both in-flight and per-peer pending queues are full: record a bounded sweep
			// obligation so the missed peer is reconciled once job capacity opens.
			this.#markSvOverflowSweep(registration);
		}
	}

	#dispatchSvV2Request(
		registration: RoomRegistration,
		sender: string,
		sv: AuthorSequenceVector,
		rawData: Uint8Array
	): void {
		if (registration.closed) return;
		const provider = registration.svSync;
		const sendExactAskBackInJob = async (): Promise<void> => {
			if (registration.closed || registration.askBacks.has(sender)) return;
			registration.askBacks.add(sender);
			try {
				if (registration.closed) return;
				const wireMessage = Message.create({
					data: historyRequestData(undefined, "reply"),
					objectId: registration.controlId,
					sender: this.#networkNode.peerId,
					type: MessageType.MESSAGE_TYPE_CUSTOM,
				});
				await this.#networkNode.sendMessage(sender, wireMessage, {
					signal: AbortSignal.timeout(HISTORY_REQUEST_SEND_DEADLINE_MS),
				});
			} catch {
				// Advisory: next sync cycle retries cleanly.
			} finally {
				registration.askBacks.delete(sender);
			}
		};
		const triggerExactFallback = (alwaysAskBack = false): void => {
			void registration.publisher(sender, undefined).catch(() => undefined);
			if (sv.kind === "ask" || alwaysAskBack) {
				this.#askBackExactFallback(registration, sender);
			}
		};
		if (provider === undefined) {
			// Responder does not have SV v2 bound: fall back bidirectionally to v1 exact sync.
			triggerExactFallback();
			return;
		}
		if (registration.svJobs.size >= MAX_SV_V2_INFLIGHT_JOBS || registration.svInflightPeers.has(sender)) {
			// Coalesce overlapping requests from the same peer (preventing false zero-progress
			// escalation while an earlier delta response is still in flight, and preserving any
			// queued reciprocal "ask" obligation) and retain excess requests at capacity until
			// an in-flight job slot opens.
			this.#enqueuePendingSvV2Request(registration, sender, sv, rawData);
			return;
		}
		const dispatchDiff = async (diff: AuthorSvDiffResult): Promise<void> => {
			let diffReleased = false;
			const releaseDiff = (): void => {
				if (diffReleased) return;
				diffReleased = true;
				if (diff.mode === "delta") diff.release?.();
			};
			try {
				if (registration.closed || (diff.mode === "delta" && diff.signal?.aborted)) return;
				if (diff.mode === "fallback-exact") {
					// Anchor mismatch, unknown author index, or equivocation detected: bidirectional exact fallback.
					// On equivocation-detected, request plain v1 exact history even for a "reply" SV (plain v1
					// HISTORY_REQUEST never triggers an ask-back loop) so both peers receive conflicting vertices.
					registration.svLastProgressKey.delete(sender);
					void registration.publisher(sender, undefined).catch(() => undefined);
					if (sv.kind === "ask" || diff.reason === "equivocation-detected") {
						await sendExactAskBackInJob();
					}
					return;
				}
				// Zero-progress escalation for incomparable/divergent shared slots: if the exact same
				// `(incomingSv, localSv)` pair repeats while `diff.remoteAhead` or `diff.batches.length > 0`
				// (e.g. incomparable histories with conflicting shared-slot digests whose dependents stay pending),
				// escalate automatically to bidirectional exact reconciliation.
				if (diff.remoteAhead || diff.batches.length > 0) {
					const localSv = readRoomAuthorSv(registration, "reply");
					let localKey = "";
					if (localSv !== undefined) {
						try {
							localKey = bytesToHex(sha256(encodeAuthorSequenceVector(localSv)));
						} catch {
							localKey = "";
						}
					}
					const progressKey = `${bytesToHex(sha256(rawData))}:${localKey}`;
					if (registration.svLastProgressKey.get(sender) === progressKey) {
						registration.svLastProgressKey.delete(sender);
						releaseDiff();
						void registration.publisher(sender, undefined).catch(() => undefined);
						await sendExactAskBackInJob();
						return;
					}
					if (
						registration.svLastProgressKey.size >= MAX_ADVERTISED_CAPABILITY_AUTHORS &&
						!registration.svLastProgressKey.has(sender)
					) {
						const oldest = registration.svLastProgressKey.keys().next().value;
						if (oldest !== undefined) registration.svLastProgressKey.delete(oldest);
					}
					registration.svLastProgressKey.set(sender, progressKey);
				} else {
					registration.svLastProgressKey.delete(sender);
				}
				const needsAskBack = sv.kind === "ask" && diff.remoteAhead;
				if (diff.batches.length > 0) {
					// Combine delta sends and any required reverse ask-back into ONE tracked job slot so
					// sending deltas near MAX_SV_V2_INFLIGHT_JOBS can never starve the reverse ask-back.
					const shouldReserveAskBack = needsAskBack && !registration.askBacks.has(sender);
					if (shouldReserveAskBack) registration.askBacks.add(sender);
					let deltaSendFailed = false;
					try {
						const controller = new AbortController();
						registration.svControllers.set(controller, sender);
						try {
							const signal = diff.signal ? AbortSignal.any([controller.signal, diff.signal]) : controller.signal;
							const network = this.#networkNode;
							const batches = diff.batches;
							function* messages(): Generator<{ message: Message; vertices: number }> {
								for (const batch of batches) {
									signal.throwIfAborted();
									yield {
										vertices: batch.envelopes.length,
										message: Message.create({
											data: encodeAuthorSvDeltaBatch(batch),
											objectId: registration.controlId,
											sender: network.peerId,
											type: MessageType.MESSAGE_TYPE_CUSTOM,
										}),
									};
								}
							}
							if (network.sendSyncBatches) {
								await network.sendSyncBatches(sender, messages(), {
									signal,
									timeoutMs: HISTORY_REQUEST_SEND_DEADLINE_MS,
									maxInFlight: this.#maxInFlight,
								});
							} else {
								for (const { message } of messages())
									await network.sendMessage(sender, message, {
										signal: AbortSignal.any([signal, AbortSignal.timeout(HISTORY_REQUEST_SEND_DEADLINE_MS)]),
										acknowledged: true,
									});
							}
						} catch {
							deltaSendFailed = true;
						} finally {
							registration.svControllers.delete(controller);
						}
						// Capture epoch-retirement cancellation before `releaseDiff()` unregisters `diff.signal`.
						const epochRetired = diff.signal?.aborted === true;
						releaseDiff();
						if (registration.closed || epochRetired) return;
						if (deltaSendFailed) {
							registration.svLastProgressKey.delete(sender);
							// Preserve reverse/bidirectional reconciliation on transient delta send failure:
							// - If we also owe a reverse ask-back, still send our SV with `kind = "ask"` so
							//   the peer both pushes its missing vertices and sees our undelivered deltas;
							//   if that send also fails transiently, fall back to bounded overflow retry.
							// - Otherwise schedule a bounded `"ask"` overflow retry so undelivered deltas
							//   reconcile once transport recovers.
							if (shouldReserveAskBack) {
								try {
									await this.#sendAskBackSvNow(registration, sender, "ask", diff.signal);
								} catch {
									if (!registration.closed && !diff.signal?.aborted) {
										this.#scheduleSvOverflowRetry(registration, sender, "ask");
									}
								}
							} else {
								this.#scheduleSvOverflowRetry(registration, sender, "ask");
							}
						} else if (shouldReserveAskBack) {
							try {
								await this.#sendAskBackSvNow(registration, sender, "reply", diff.signal);
							} catch {
								if (!registration.closed && !diff.signal?.aborted) {
									this.#scheduleSvOverflowRetry(registration, sender, "reply");
								}
							}
						}
					} finally {
						if (shouldReserveAskBack) registration.askBacks.delete(sender);
					}
				} else if (needsAskBack && !registration.askBacks.has(sender)) {
					const epochRetired = diff.signal?.aborted === true;
					releaseDiff();
					if (registration.closed || epochRetired) return;
					registration.askBacks.add(sender);
					try {
						await this.#sendAskBackSvNow(registration, sender, "reply", diff.signal);
					} catch {
						if (!registration.closed && !diff.signal?.aborted) {
							this.#scheduleSvOverflowRetry(registration, sender, "reply");
						}
					} finally {
						registration.askBacks.delete(sender);
					}
				}
			} finally {
				releaseDiff();
			}
		};
		let diffOrPromise: AuthorSvDiffResult | Promise<AuthorSvDiffResult>;
		try {
			diffOrPromise = provider.diff(sv);
		} catch {
			triggerExactFallback();
			return;
		}
		registration.svInflightPeers.add(sender);
		const job = Promise.resolve(diffOrPromise)
			.then(
				(diff) => dispatchDiff(diff),
				async () => {
					if (registration.closed) return;
					void registration.publisher(sender, undefined).catch(() => undefined);
					if (sv.kind === "ask") await sendExactAskBackInJob();
				}
			)
			.catch(() => undefined)
			.finally(() => {
				registration.svInflightPeers.delete(sender);
				registration.svJobs.delete(job);
				this.#drainSvDeltaOverflowPeers(registration);
			});
		registration.svJobs.add(job);
	}

	async #sendAskBackSvNow(
		registration: RoomRegistration,
		peerId: string,
		kind: AuthorSequenceVectorKind = "reply",
		signal?: AbortSignal
	): Promise<void> {
		if (registration.closed || signal?.aborted) return;
		const vectorSv = readRoomAuthorSv(registration, kind);
		let data: Uint8Array;
		if (vectorSv === undefined) {
			data = historyRequestData(undefined, kind);
		} else {
			try {
				data = encodeAuthorSequenceVector(vectorSv);
			} catch {
				data = historyRequestData(undefined, kind);
			}
		}
		const wireMessage = Message.create({
			data,
			objectId: registration.controlId,
			sender: this.#networkNode.peerId,
			type: MessageType.MESSAGE_TYPE_CUSTOM,
		});
		const sendController = new AbortController();
		registration.svControllers.set(sendController, peerId);
		try {
			const signals: AbortSignal[] = [sendController.signal, AbortSignal.timeout(HISTORY_REQUEST_SEND_DEADLINE_MS)];
			if (signal !== undefined) signals.push(signal);
			await this.#networkNode.sendMessage(peerId, wireMessage, {
				signal: AbortSignal.any(signals),
			});
		} finally {
			registration.svControllers.delete(sendController);
		}
	}

	#askBackExactFallback(
		registration: RoomRegistration,
		peerId: string,
		onSendResult?: (ok: boolean) => void,
		kind: AuthorSequenceVectorKind = "reply"
	): boolean {
		try {
			if (
				registration.closed ||
				registration.askBacks.has(peerId) ||
				registration.svJobs.size >= MAX_SV_V2_INFLIGHT_JOBS
			)
				return false;
			if (kind === "ask") {
				// Bidirectional exact fallback for overflowed "ask" sweeps: also push our retained
				// history so a joining peer lacking our history reconciles immediately.
				void registration.publisher(peerId, undefined).catch(() => undefined);
			}
			// Send a plain v1 exact HISTORY_REQUEST so the peer publishes all peer-only
			// operations back without triggering an ask-back loop.
			const wireMessage = Message.create({
				data: historyRequestData(undefined, kind),
				objectId: registration.controlId,
				sender: this.#networkNode.peerId,
				type: MessageType.MESSAGE_TYPE_CUSTOM,
			});
			registration.askBacks.add(peerId);
			let succeeded = false;
			const job = Promise.resolve()
				.then(async () => {
					if (registration.closed) return;
					await this.#networkNode.sendMessage(peerId, wireMessage, {
						signal: AbortSignal.timeout(HISTORY_REQUEST_SEND_DEADLINE_MS),
					});
					succeeded = true;
				})
				.catch(() => undefined)
				.finally(() => {
					registration.askBacks.delete(peerId);
					registration.svJobs.delete(job);
					if (!registration.closed) onSendResult?.(succeeded);
					this.#drainSvDeltaOverflowPeers(registration);
				});
			registration.svJobs.add(job);
			return true;
		} catch {
			// Advisory: next sync cycle retries cleanly.
			return false;
		}
	}

	#askBackSv(
		registration: RoomRegistration,
		peerId: string,
		onSendResult?: (ok: boolean) => void,
		kind: AuthorSequenceVectorKind = "reply"
	): boolean {
		if (
			registration.closed ||
			registration.svSync === undefined ||
			registration.askBacks.has(peerId) ||
			registration.svJobs.size >= MAX_SV_V2_INFLIGHT_JOBS
		)
			return false;
		if (!this.#svV2Capable(registration, peerId)) {
			// Mixed-version room compatibility: v1-only peers cannot process SV v2 requests,
			// so overflow sweeps and retries fall back to plain exact history requests.
			return this.#askBackExactFallback(registration, peerId, onSendResult, kind);
		}
		const vectorSv = readRoomAuthorSv(registration, kind);
		if (vectorSv === undefined) {
			// Fall back to exact reconciliation when local SV is unavailable.
			return this.#askBackExactFallback(registration, peerId, onSendResult, kind);
		}
		let encoded: Uint8Array;
		try {
			encoded = encodeAuthorSequenceVector(vectorSv);
		} catch {
			return this.#askBackExactFallback(registration, peerId, onSendResult, kind);
		}
		const wireMessage = Message.create({
			data: encoded,
			objectId: registration.controlId,
			sender: this.#networkNode.peerId,
			type: MessageType.MESSAGE_TYPE_CUSTOM,
		});
		registration.askBacks.add(peerId);
		let succeeded = false;
		const job = Promise.resolve()
			.then(async () => {
				if (registration.closed) return;
				await this.#networkNode.sendMessage(peerId, wireMessage, {
					signal: AbortSignal.timeout(HISTORY_REQUEST_SEND_DEADLINE_MS),
				});
				succeeded = true;
			})
			.catch(() => undefined)
			.finally(() => {
				registration.askBacks.delete(peerId);
				registration.svJobs.delete(job);
				if (!registration.closed) onSendResult?.(succeeded);
				this.#drainSvDeltaOverflowPeers(registration);
			});
		registration.svJobs.add(job);
		return true;
	}

	#queueSvOverflowPeer(registration: RoomRegistration, peerId: string, kind: AuthorSequenceVectorKind): void {
		const existing = registration.svDeltaOverflowPeers.get(peerId);
		if (existing !== undefined) {
			if (existing !== "ask" && kind === "ask") {
				registration.svDeltaOverflowPeers.set(peerId, "ask");
			}
			return;
		}
		if (registration.svDeltaOverflowPeers.size < MAX_SV_V2_INFLIGHT_JOBS) {
			registration.svDeltaOverflowPeers.set(peerId, kind);
		} else {
			this.#markSvOverflowSweep(registration);
		}
	}

	#markSvOverflowSweep(registration: RoomRegistration): void {
		if (registration.svDeltaOverflowSweepCursor !== undefined) {
			registration.svDeltaOverflowSweepPending = true;
		}
		registration.svDeltaOverflowSweep = true;
	}

	#scheduleSvOverflowRetry(
		registration: RoomRegistration,
		peerId: string,
		kind: AuthorSequenceVectorKind = "reply"
	): void {
		if (registration.closed) return;
		this.#requestMissing(registration);
		const attempt = registration.svDeltaOverflowRetries.get(peerId) ?? 0;
		if (
			attempt >= 3 ||
			!this.#connected(peerId) ||
			(!registration.svDeltaOverflowRetries.has(peerId) &&
				registration.svDeltaOverflowRetries.size >= MAX_SV_V2_INFLIGHT_JOBS)
		) {
			registration.svDeltaOverflowRetries.delete(peerId);
			return;
		}
		registration.svDeltaOverflowRetries.set(peerId, attempt + 1);
		const delayMs = MISSING_HISTORY_REQUEST_INTERVAL_MS * (1 << attempt);
		const timer = setTimeout(() => {
			registration.timers.delete(timer);
			if (registration.closed) return;
			this.#queueSvOverflowPeer(registration, peerId, kind);
			this.#drainSvDeltaOverflowPeers(registration);
		}, delayMs);
		registration.timers.add(timer);
	}

	#drainSvDeltaOverflowPeers(registration: RoomRegistration): void {
		if (registration.closed) return;
		// First resume any queued incoming SV sync/overflow-repair requests once retained ingress
		// is settled (or no waiter is active) and MAX_SV_V2_INFLIGHT_JOBS slots are available.
		if (registration.svSettledWait === undefined) {
			for (const [peerId, pending] of [...registration.svPendingRequests.entries()]) {
				if (registration.closed || registration.svJobs.size >= MAX_SV_V2_INFLIGHT_JOBS) break;
				if (registration.svInflightPeers.has(peerId)) continue;
				registration.svPendingRequests.delete(peerId);
				if (!this.#connected(peerId)) continue;
				this.#dispatchSvV2Request(registration, peerId, pending.sv, pending.rawData);
			}
		}
		if (
			registration.closed ||
			registration.svDeltaQueue.length > 0 ||
			registration.svDeltaInflight > 0 ||
			(registration.svDeltaOverflowPeers.size === 0 && !registration.svDeltaOverflowSweep)
		) {
			return;
		}
		// Retain any peer whose repair ask-back could not be scheduled yet (due to an active
		// ask-back or MAX_SV_V2_INFLIGHT_JOBS), and requeue with bounded backoff on transient
		// send failure so overflow repair obligations are never silently dropped.
		for (const [peerId, kind] of [...registration.svDeltaOverflowPeers.entries()]) {
			if (registration.closed) break;
			if (!this.#connected(peerId) || registration.svSync === undefined) {
				registration.svDeltaOverflowPeers.delete(peerId);
				registration.svDeltaOverflowRetries.delete(peerId);
				this.#requestMissing(registration);
			} else if (
				this.#askBackSv(
					registration,
					peerId,
					(ok) => {
						if (ok) {
							registration.svDeltaOverflowRetries.delete(peerId);
						} else {
							this.#scheduleSvOverflowRetry(registration, peerId, kind);
						}
					},
					kind
				)
			) {
				registration.svDeltaOverflowPeers.delete(peerId);
			}
		}
		for (let pass = 0; pass < 2 && registration.svDeltaOverflowSweep && !registration.closed; pass++) {
			registration.svDeltaOverflowSweep = false;
			this.#requestMissing(registration);
			if (registration.creatorPeerId === this.#networkNode.peerId && registration.svSync !== undefined) {
				const cursor = registration.svDeltaOverflowSweepCursor;
				const peers = this.#networkNode
					.getAllPeers()
					.filter((peerId) => peerId !== this.#networkNode.peerId && (cursor === undefined || peerId > cursor))
					.sort();
				let paused = false;
				for (const peerId of peers) {
					if (registration.closed) {
						paused = true;
						break;
					}
					// Use kind="ask" on overflow sweeps so joining peers that lacked Creator history
					// respond with their "reply" vector and achieve full bidirectional reconciliation.
					if (
						this.#askBackSv(
							registration,
							peerId,
							(ok) => {
								if (ok) {
									registration.svDeltaOverflowRetries.delete(peerId);
								} else {
									this.#scheduleSvOverflowRetry(registration, peerId, "ask");
								}
							},
							"ask"
						)
					) {
						registration.svDeltaOverflowSweepCursor = peerId;
					} else {
						// Stop at the first unscheduled peer so subsequent turns resume from here
						// without re-serving earlier peers in the same sweep.
						registration.svDeltaOverflowSweep = true;
						paused = true;
						break;
					}
				}
				if (!paused) {
					registration.svDeltaOverflowSweepCursor = undefined;
					if (registration.svDeltaOverflowSweepPending) {
						registration.svDeltaOverflowSweepPending = false;
						registration.svDeltaOverflowSweep = true;
					}
				}
			} else {
				registration.svDeltaOverflowSweepCursor = undefined;
				registration.svDeltaOverflowSweepPending = false;
			}
		}
	}

	#handleSvV2DeltaBatch(registration: RoomRegistration, message: Message): void {
		if (registration.closed || registration.ingressId === undefined) return;
		const auth = this.#authenticatedControlSender(registration, message);
		if (auth === undefined || auth.data.byteLength > AUTHOR_SV_V2_MAX_BATCH_BYTES) return;
		const batch = decodeAuthorSvDeltaBatch(auth.data);
		if (batch === null) return;
		if (this.#summaryPeersScoped && registration.svV2Peers.size < MAX_ADVERTISED_CAPABILITY_AUTHORS) {
			registration.svV2Peers.add(auth.sender);
		}
		// Purely advisory transport framing: every unpacked vertex runs full authenticated v3 ingress.
		if (registration.svSync?.admitEnvelope === undefined) {
			for (const envelope of batch.envelopes) {
				if (registration.closed) return;
				const forwarded = Message.create({
					data: envelope.slice(),
					objectId: registration.ingressId,
					sender: auth.sender,
					type: MessageType.MESSAGE_TYPE_V3_ENVELOPE,
				});
				if (
					registration.peerIngressGuard !== undefined &&
					!allowPeerDurableVertexMessage(registration.peerIngressGuard, auth.sender, forwarded).allowed
				) {
					continue;
				}
				registration.ingress(forwarded);
			}
			return;
		}
		let overflowed = false;
		for (const envelope of batch.envelopes) {
			if (registration.closed) return;
			const bytes = envelope.byteLength;
			const forwarded = Message.create({
				data: envelope.slice(),
				objectId: registration.ingressId,
				sender: auth.sender,
				type: MessageType.MESSAGE_TYPE_V3_ENVELOPE,
			});
			if (
				registration.peerIngressGuard !== undefined &&
				!allowPeerDurableVertexMessage(registration.peerIngressGuard, auth.sender, forwarded).allowed
			) {
				continue;
			}
			if (
				registration.svDeltaQueue.length >= MAX_SV_DELTA_QUEUED_ENVELOPES ||
				registration.svDeltaQueuedBytes + bytes > MAX_SV_DELTA_QUEUED_BYTES
			) {
				overflowed = true;
				break;
			}
			registration.svDeltaQueuedBytes += bytes;
			registration.svDeltaQueue.push({
				bytes,
				message: forwarded,
			});
		}
		if (overflowed) {
			this.#queueSvOverflowPeer(registration, auth.sender, "reply");
		}
		this.#pumpSvDeltaQueue(registration);
	}

	#pumpSvDeltaQueue(registration: RoomRegistration): void {
		while (
			!registration.closed &&
			registration.svDeltaInflight < MAX_SV_DELTA_UNPACK_INFLIGHT &&
			registration.svDeltaQueue.length > 0
		) {
			const admit = registration.svSync?.admitEnvelope;
			if (admit === undefined) {
				const remaining = registration.svDeltaQueue.splice(0);
				registration.svDeltaQueuedBytes = 0;
				for (const item of remaining) {
					if (registration.closed) return;
					registration.ingress(item.message);
				}
				return;
			}
			const item = registration.svDeltaQueue.shift();
			if (item === undefined) break;
			registration.svDeltaQueuedBytes = Math.max(0, registration.svDeltaQueuedBytes - item.bytes);
			registration.svDeltaInflight++;
			let settled: Promise<void>;
			try {
				settled = Promise.resolve(admit(item.message));
			} catch {
				settled = Promise.resolve();
			}
			const job = settled
				.catch(() => undefined)
				.finally(() => {
					registration.svDeltaJobs.delete(job);
					registration.svDeltaInflight--;
					if (!registration.closed) this.#pumpSvDeltaQueue(registration);
				});
			registration.svDeltaJobs.add(job);
		}
		// When overflowed envelopes were deferred under queue pressure, immediately request the
		// remaining suffix via SV v2 reply (or missing-history repair) once the queue drains,
		// retaining unscheduled peers until ask-back/job capacity opens.
		this.#drainSvDeltaOverflowPeers(registration);
	}

	#historyRequest(registration: RoomRegistration, kind: "ask" | "reply", peerId: string): Message {
		if (registration.svSync !== undefined && this.#svV2Capable(registration, peerId)) {
			const sv = readRoomAuthorSv(registration, kind);
			if (sv !== undefined) {
				try {
					return Message.create({
						data: encodeAuthorSequenceVector(sv),
						objectId: registration.controlId,
						sender: this.#networkNode.peerId,
						type: MessageType.MESSAGE_TYPE_CUSTOM,
					});
				} catch {
					// Fall back to v1 summary/full request on any encoding error.
				}
			}
		}
		const summarized = kind === "reply" || this.#summaryCapable(peerId);
		return Message.create({
			data: historyRequestData(summarized ? roomSummary(registration) : undefined, kind),
			objectId: registration.controlId,
			sender: this.#networkNode.peerId,
			type: MessageType.MESSAGE_TYPE_CUSTOM,
		});
	}

	#connected(peerId: string): boolean {
		try {
			return this.#networkNode.getAllPeers().includes(peerId);
		} catch {
			return false;
		}
	}

	#scheduleRequests(registration: RoomRegistration): void {
		if (registration.closed) throw new Error("room network is closed");
		if (registration.retainedRequestSchedules >= MAX_RETAINED_REQUEST_SCHEDULES)
			throw new Error("room retained request schedule capacity exhausted; retry after admitted work joins");
		registration.retainedRequestSchedules++;
		let remaining = RETAINED_REQUEST_DELAYS.length;
		// A joining browser may have a direct connection before gossipsub has installed
		// the remote topic subscription. Retrying the same idempotent retained request
		// spans that bounded propagation window and also repairs cold reconnects.
		for (const delay of RETAINED_REQUEST_DELAYS) {
			const timer = setTimeout(() => {
				registration.timers.delete(timer);
				void this.#request(registration)
					.finally(() => {
						remaining--;
						if (remaining === 0 && !registration.closed) registration.retainedRequestSchedules--;
					})
					.catch(() => undefined);
			}, delay);
			registration.timers.add(timer);
		}
	}

	#requestMissing(registration: RoomRegistration): void {
		if (registration.closed) return;
		const creatorPeerId = registration.creatorPeerId;
		// The creator's journal is the retained authority for its epoch; it has no one to ask.
		if (creatorPeerId === undefined || creatorPeerId === this.#networkNode.peerId) return;
		if (registration.missingRequestTimer !== undefined) {
			registration.missingRequestDue = true;
			return;
		}
		void this.#request(registration).catch(() => undefined);
		const timer = setTimeout(() => {
			registration.timers.delete(timer);
			registration.missingRequestTimer = undefined;
			if (!registration.missingRequestDue || registration.closed) return;
			registration.missingRequestDue = false;
			this.#requestMissing(registration);
		}, MISSING_HISTORY_REQUEST_INTERVAL_MS);
		registration.timers.add(timer);
		registration.missingRequestTimer = timer;
	}

	#request(registration: RoomRegistration): Promise<void> {
		if (registration.closed) return Promise.resolve();
		if (registration.requestAttempt !== undefined) {
			registration.requestPending = true;
			return registration.requestAttempt;
		}
		const attempt = this.#performRequest(registration).finally(() => {
			if (registration.requestAttempt !== attempt) return;
			registration.requestAttempt = undefined;
			if (registration.requestPending && !registration.closed) {
				registration.requestPending = false;
				void this.#request(registration);
			}
		});
		registration.requestAttempt = attempt;
		return attempt;
	}

	async #performRequest(registration: RoomRegistration): Promise<void> {
		if (registration.closed) return;
		await registration.connect().catch(() => undefined);
		if (registration.closed) return;
		const creatorPeerId = registration.creatorPeerId;
		if (creatorPeerId === undefined || creatorPeerId === this.#networkNode.peerId) {
			await registration.publisher().catch(() => undefined);
			return;
		}
		// Row 264: the summary this request carries is read once the room's received rows are saved.
		if (!retainedSettled(registration)) {
			await settledRetained(registration);
			if (registration.closed) return;
		}
		const message = this.#historyRequest(registration, "ask", creatorPeerId);
		// A summarized request pushes nothing blind: the creator asks back for exactly the rows this
		// room holds that it lacks (track 51 f). Without a summary (a creator not known to understand one,
		// track 51 h) the full push stays.
		const summarized = message.data.byteLength > HISTORY_REQUEST.byteLength;
		await Promise.allSettled([
			...(summarized ? [] : [registration.publisher(creatorPeerId)]),
			this.#networkNode.sendMessage(creatorPeerId, message, {
				signal: AbortSignal.timeout(HISTORY_REQUEST_SEND_DEADLINE_MS),
			}),
		]);
	}
}

function repairReadyAt(entry: DeliveryRepairPeer, now: number): number {
	if (entry.askedAt === undefined) return now;
	return (
		entry.askedAt +
		Math.min(
			DELIVERY_REPAIR_PEER_INTERVAL_MS * 2 ** Math.max(entry.failures, entry.unanswered - 1),
			DELIVERY_REPAIR_MAX_BACKOFF_MS
		)
	);
}

/**
 * Decision row 264 (formal/retained-summary-settled.qnt): resolves once the room's ingress is settled (no received
 * row queued, running or in its durable admission), the room closed, or RETAINED_SETTLED_WAIT_BOUND_MS passed.
 * @param registration - The room.
 */
async function settledRetained(registration: RoomRegistration): Promise<void> {
	const deadline = performance.now() + RETAINED_SETTLED_WAIT_BOUND_MS;
	while (!retainedSettled(registration) && !registration.closed && performance.now() < deadline)
		await new Promise<void>((resolve) => setTimeout(resolve, RETAINED_SETTLED_RETRY_MS));
}

/**
 * Decision row 264: whether the room's ingress is settled (a provider without the signal, or one that throws, is).
 * @param registration - The room.
 * @returns Whether the room's summary includes every row it received.
 */
function retainedSettled(registration: RoomRegistration): boolean {
	if (registration.svDeltaQueue.length > 0 || registration.svDeltaInflight > 0) return false;
	try {
		return registration.summary?.settled?.() !== false;
	} catch {
		return true;
	}
}

function roomSummary(registration: RoomRegistration): NodeRoomRetainedSummary | undefined {
	try {
		return registration.summary?.read();
	} catch {
		return undefined;
	}
}

function readRoomAuthorSv(
	registration: RoomRegistration,
	kind: AuthorSequenceVectorKind
): AuthorSequenceVector | undefined {
	try {
		return registration.svSync?.read(kind);
	} catch {
		return undefined;
	}
}

/**
 * Track 51 (f): the bytes of a retained-history request, summarized when a valid summary is given.
 * @param summary - The requester's live plane summary.
 * @param kind - "ask" or "reply".
 * @returns HISTORY_REQUEST alone, or HISTORY_REQUEST, NUL and the canonical summary body.
 */
function historyRequestData(summary: NodeRoomRetainedSummary | undefined, kind: "ask" | "reply"): Uint8Array {
	const valid =
		summary !== undefined &&
		typeof summary.anchor === "string" &&
		HISTORY_SUMMARY_DIGEST.test(summary.anchor) &&
		Array.isArray(summary.heads) &&
		summary.heads.length > 0 &&
		summary.heads.length <= HISTORY_SUMMARY_MAX_HEADS &&
		summary.heads.every((head) => typeof head === "string" && HISTORY_SUMMARY_DIGEST.test(head));
	if (!valid) return HISTORY_REQUEST.slice();
	return concatBytes(
		HISTORY_REQUEST,
		new Uint8Array([0]),
		encodeCanonical({ anchor: summary.anchor, heads: [...summary.heads], kind })
	);
}

/**
 * Track 51 (f): read a retained-history request.
 * @param data - The custom message's bytes.
 * @returns undefined when it is no history request; otherwise its summary (undefined: the full request).
 */
function historyRequestOf(
	data: Uint8Array
): Readonly<{ summary: NodeRoomRetainedSummary | undefined; kind: "ask" | "reply" }> | undefined {
	if (sameBytes(data, HISTORY_REQUEST)) return { summary: undefined, kind: "ask" };
	if (data.byteLength <= HISTORY_REQUEST.byteLength + 1 || !startsWithBytes(data, HISTORY_REQUEST)) return undefined;
	if (data[HISTORY_REQUEST.byteLength] !== 0) return undefined;
	try {
		const body = decodeCanonical(data.subarray(HISTORY_REQUEST.byteLength + 1), HISTORY_SUMMARY_LIMITS);
		if (body === null || typeof body !== "object" || Array.isArray(body) || body instanceof Uint8Array)
			return { summary: undefined, kind: "ask" };
		const record = body as Record<string, unknown>;
		const { anchor, heads, kind } = record;
		if (
			Object.keys(record).length !== 3 ||
			(kind !== "ask" && kind !== "reply") ||
			typeof anchor !== "string" ||
			!HISTORY_SUMMARY_DIGEST.test(anchor) ||
			!Array.isArray(heads) ||
			heads.length === 0 ||
			heads.length > HISTORY_SUMMARY_MAX_HEADS ||
			!heads.every((head) => typeof head === "string" && HISTORY_SUMMARY_DIGEST.test(head))
		)
			return { summary: undefined, kind: "ask" };
		return { summary: Object.freeze({ anchor, heads: Object.freeze([...(heads as string[])]) }), kind };
	} catch {
		return { summary: undefined, kind: "ask" };
	}
}

function historyControlId(objectId: string): string {
	return `${HISTORY_CONTROL_PREFIX}${bytesToHex(sha256(concatBytes(HISTORY_TOPIC_DOMAIN, new TextEncoder().encode(objectId))))}`;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
	return left.byteLength === right.byteLength && left.every((value, index) => value === right[index]);
}

function startsWithBytes(bytes: Uint8Array, prefix: Uint8Array): boolean {
	return bytes.byteLength >= prefix.byteLength && prefix.every((byte, index) => bytes[index] === byte);
}

function selectionBody(bytes: Uint8Array, keys: readonly string[]): Record<string, unknown> {
	const value = decodeCanonical(bytes, SELECTION_BODY_LIMITS);
	if (
		value === null ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		value instanceof Uint8Array ||
		Object.keys(value).length !== keys.length ||
		keys.some((key) => !Object.hasOwn(value, key))
	)
		throw new TypeError("room creator selection control shape is invalid");
	const result = value as Record<string, unknown>;
	if (
		typeof result.requestId !== "string" ||
		!/^[0-9a-f]{32}$/.test(result.requestId) ||
		!(result.digest instanceof Uint8Array) ||
		result.digest.byteLength !== 32
	)
		throw new TypeError("room creator selection control identity is invalid");
	return result;
}
