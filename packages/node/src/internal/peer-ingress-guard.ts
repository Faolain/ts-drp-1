import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import type { DRPNetworkNode } from "@ts-drp/types";

/**
 * Classified malicious or broken-peer violation that accumulates strikes toward peer disconnect.
 * Benign network races (stale/future epoch, missing causal dependency, duplicate vertex)
 * are never represented as strike reasons.
 */
export type PeerIngressStrikeReason =
	| "malformed-envelope"
	| "malformed-preimage"
	| "forged-signature"
	| "wrong-scope-binding"
	| "unauthorized-author"
	| "schema-violation"
	| "equivocation-proof"
	| "rate-limit-abuse";

const ALL_STRIKE_REASONS: readonly PeerIngressStrikeReason[] = Object.freeze([
	"malformed-envelope",
	"malformed-preimage",
	"forged-signature",
	"wrong-scope-binding",
	"unauthorized-author",
	"schema-violation",
	"equivocation-proof",
	"rate-limit-abuse",
]);

/** Safe, generous defaults calibrated so 64w/128w/256w catch-up bursts and 300-epoch endurance runs never throttle. */
export const DEFAULT_PEER_INGRESS_GUARD_OPTIONS = Object.freeze({
	maxTrackedPeers: 2048,
	refillPerSecond: 1000,
	burstCapacity: 2048,
	strikeThreshold: 5,
	strikeDecayWindowMs: 60_000,
});

/** Configuration options for {@link PeerDurableIngressGuard}. */
export interface PeerDurableIngressGuardOptions {
	/** Maximum distinct remote peer IDs retained in the bounded LRU map (default: 2048). */
	readonly maxTrackedPeers?: number;
	/** Sustained durable vertex tokens refilled per second per peer (default: 1000). */
	readonly refillPerSecond?: number;
	/** Maximum burst durable vertices allowed per peer before shedding (default: 2048). */
	readonly burstCapacity?: number;
	/** Strikes within strikeDecayWindowMs that trigger peer disconnect (default: 5). */
	readonly strikeThreshold?: number;
	/** Sliding window in milliseconds after which older strikes expire (default: 60_000). */
	readonly strikeDecayWindowMs?: number;
	/**
	 * Optional sustained rate-limit drop threshold within strikeDecayWindowMs that
	 * also triggers peer disconnect (default: undefined = shed excess without disconnecting).
	 */
	readonly disconnectAfterRateLimitDrops?: number;
	/** Optional callback invoked to disconnect a peer that crosses the strike threshold. */
	disconnectPeer?(peerId: string, reason: PeerIngressStrikeReason): void | Promise<void>;
	/** Optional local peer ID, which is never rate-limited or disconnected. */
	readonly localPeerId?: string;
	/** Optional monotonic or wall clock in milliseconds (default: Date.now). */
	now?(): number;
}

/** Detached diagnostic snapshot of one {@link PeerDurableIngressGuard}. */
export interface PeerDurableIngressGuardDiagnostics {
	readonly trackedPeers: number;
	readonly maxTrackedPeers: number;
	readonly evictedPeers: number;
	readonly allowedVertices: number;
	readonly rateLimitedVertices: number;
	readonly totalStrikes: number;
	readonly disconnectsTriggered: number;
	readonly strikesByReason: Readonly<Record<PeerIngressStrikeReason, number>>;
	readonly disconnectsByReason: Readonly<Record<PeerIngressStrikeReason, number>>;
}

/** Decision returned by per-peer durable vertex token-bucket admission. */
export type PeerDurableIngressCheckResult =
	| Readonly<{ readonly allowed: true; readonly remainingTokens: number }>
	| Readonly<{ readonly allowed: false; readonly reason: "rate-limited"; readonly disconnected: boolean }>;

/** Result of recording one strike against a remote peer. */
export interface PeerStrikeOutcome {
	readonly peerId: string;
	readonly reason: PeerIngressStrikeReason;
	readonly strikes: number;
	readonly strikeThreshold: number;
	readonly disconnected: boolean;
}

/** Input for classifying why a durable vertex failed extraction or authentication. */
export interface InvalidDurableVertexClassificationInput {
	readonly preimageBytes: Uint8Array;
	readonly signature: Uint8Array;
	readonly expectedObjectId: string;
	readonly expectedEpoch: number;
	readonly expectedAnchorDigest: string;
	readonly extractReason: "malformed-input" | "not-authenticated" | "admission-rejected";
	isAuthorizedAuthor(author: string): boolean;
}

interface TimestampedCount {
	atMs: number;
	count: number;
}

interface PeerIngressState {
	tokens: number;
	lastRefillAtMs: number;
	readonly strikeEvents: TimestampedCount[];
	readonly rateLimitDropEvents: TimestampedCount[];
}

const MAX_EVENT_BUCKETS_PER_PEER = 64;
const LOWER_HEX_DIGEST = /^[0-9a-f]{64}$/u;
const REGISTERED_VERTEX_KEYS = new Set<string>([
	"anchor",
	"author",
	"authorSequence",
	"dependencies",
	"epoch",
	"kind",
	"logicalTime",
	"objectId",
	"operation",
	"protocolMajor",
	"settlementSource",
]);

function createReasonCounterMap(): Record<PeerIngressStrikeReason, number> {
	const counts = {} as Record<PeerIngressStrikeReason, number>;
	for (const reason of ALL_STRIKE_REASONS) counts[reason] = 0;
	return counts;
}

function pruneEvents(events: TimestampedCount[], cutoffMs: number): number {
	let removeCount = 0;
	while (removeCount < events.length && (events[removeCount]?.atMs ?? 0) <= cutoffMs) {
		removeCount += 1;
	}
	if (removeCount > 0) events.splice(0, removeCount);
	let total = 0;
	for (const event of events) total += event.count;
	return total;
}

function appendEvent(events: TimestampedCount[], atMs: number, count: number): void {
	const last = events[events.length - 1];
	if (last !== undefined && last.atMs === atMs) {
		last.count += count;
		return;
	}
	events.push({ atMs, count });
	if (events.length > MAX_EVENT_BUCKETS_PER_PEER) {
		const oldest = events.shift();
		const next = events[0];
		if (oldest !== undefined && next !== undefined) {
			next.count += oldest.count;
		}
	}
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
	if (left.byteLength !== right.byteLength) return false;
	for (let index = 0; index < left.byteLength; index += 1) {
		if (left[index] !== right[index]) return false;
	}
	return true;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value) as object | null;
	return proto === Object.prototype || proto === null;
}

/**
 * Per-peer durable vertex DoS guard combining:
 * 1. Bounded LRU per-peer state tracking (`maxTrackedPeers`), preventing PeerId-rotation OOM.
 * 2. Per-peer token-bucket durable vertex ingress rate limiting (`refillPerSecond`, `burstCapacity`).
 * 3. Sliding-window invalid/malicious vertex strike accumulation with automatic peer disconnect.
 */
export class PeerDurableIngressGuard {
	readonly #maxTrackedPeers: number;
	readonly #refillPerSecond: number;
	readonly #burstCapacity: number;
	readonly #strikeThreshold: number;
	readonly #strikeDecayWindowMs: number;
	readonly #disconnectAfterRateLimitDrops: number | undefined;
	readonly #disconnectPeer: ((peerId: string, reason: PeerIngressStrikeReason) => void | Promise<void>) | undefined;
	readonly #localPeerId: string | undefined;
	readonly #now: () => number;
	readonly #peers = new Map<string, PeerIngressState>();
	readonly #strikesByReason = createReasonCounterMap();
	readonly #disconnectsByReason = createReasonCounterMap();
	#evictedPeers = 0;
	#allowedVertices = 0;
	#rateLimitedVertices = 0;
	#totalStrikes = 0;
	#disconnectsTriggered = 0;

	/**
	 * Create a bounded per-peer durable ingress DoS guard.
	 * @param options Optional rate-limit, strike-threshold, memory-cap, and disconnect hooks.
	 */
	constructor(options: PeerDurableIngressGuardOptions = {}) {
		const maxTrackedPeers = options.maxTrackedPeers ?? DEFAULT_PEER_INGRESS_GUARD_OPTIONS.maxTrackedPeers;
		const refillPerSecond = options.refillPerSecond ?? DEFAULT_PEER_INGRESS_GUARD_OPTIONS.refillPerSecond;
		const burstCapacity = options.burstCapacity ?? DEFAULT_PEER_INGRESS_GUARD_OPTIONS.burstCapacity;
		const strikeThreshold = options.strikeThreshold ?? DEFAULT_PEER_INGRESS_GUARD_OPTIONS.strikeThreshold;
		const strikeDecayWindowMs = options.strikeDecayWindowMs ?? DEFAULT_PEER_INGRESS_GUARD_OPTIONS.strikeDecayWindowMs;
		const disconnectAfterRateLimitDrops = options.disconnectAfterRateLimitDrops;

		if (!Number.isSafeInteger(maxTrackedPeers) || maxTrackedPeers < 1) {
			throw new RangeError("maxTrackedPeers must be a positive safe integer");
		}
		if (typeof refillPerSecond !== "number" || !Number.isFinite(refillPerSecond) || refillPerSecond < 0) {
			throw new RangeError("refillPerSecond must be a finite nonnegative number");
		}
		if (typeof burstCapacity !== "number" || !Number.isFinite(burstCapacity) || burstCapacity < 1) {
			throw new RangeError("burstCapacity must be a finite number >= 1");
		}
		if (!Number.isSafeInteger(strikeThreshold) || strikeThreshold < 1) {
			throw new RangeError("strikeThreshold must be a positive safe integer");
		}
		if (typeof strikeDecayWindowMs !== "number" || !Number.isFinite(strikeDecayWindowMs) || strikeDecayWindowMs <= 0) {
			throw new RangeError("strikeDecayWindowMs must be a positive finite number");
		}
		if (
			disconnectAfterRateLimitDrops !== undefined &&
			(!Number.isSafeInteger(disconnectAfterRateLimitDrops) || disconnectAfterRateLimitDrops < 1)
		) {
			throw new RangeError("disconnectAfterRateLimitDrops must be a positive safe integer");
		}
		if (options.disconnectPeer !== undefined && typeof options.disconnectPeer !== "function") {
			throw new TypeError("disconnectPeer must be a function");
		}
		if (options.now !== undefined && typeof options.now !== "function") {
			throw new TypeError("now must be a function");
		}

		this.#maxTrackedPeers = maxTrackedPeers;
		this.#refillPerSecond = refillPerSecond;
		this.#burstCapacity = burstCapacity;
		this.#strikeThreshold = strikeThreshold;
		this.#strikeDecayWindowMs = strikeDecayWindowMs;
		this.#disconnectAfterRateLimitDrops = disconnectAfterRateLimitDrops;
		this.#disconnectPeer = options.disconnectPeer;
		this.#localPeerId =
			typeof options.localPeerId === "string" && options.localPeerId.length > 0 ? options.localPeerId : undefined;
		this.#now = options.now ?? ((): number => Date.now());
	}

	/**
	 * Configured burst capacity per remote peer.
	 * @returns Maximum burst tokens per peer.
	 */
	get burstCapacity(): number {
		return this.#burstCapacity;
	}

	/**
	 * Configured maximum tracked remote peers before LRU eviction.
	 * @returns Bounded LRU peer table capacity.
	 */
	get maxTrackedPeers(): number {
		return this.#maxTrackedPeers;
	}

	/**
	 * Configured strike threshold that triggers peer disconnect.
	 * @returns Strikes required within the decay window to disconnect a peer.
	 */
	get strikeThreshold(): number {
		return this.#strikeThreshold;
	}

	#readNow(): number {
		try {
			const value = this.#now();
			return typeof value === "number" && Number.isFinite(value) ? value : Date.now();
		} catch {
			return Date.now();
		}
	}

	#touchPeer(peerId: string, nowMs: number): PeerIngressState {
		const existing = this.#peers.get(peerId);
		if (existing !== undefined) {
			this.#peers.delete(peerId);
			this.#peers.set(peerId, existing);
			return existing;
		}
		if (this.#peers.size >= this.#maxTrackedPeers) {
			const oldest = this.#peers.keys().next();
			if (oldest.done !== true) {
				this.#peers.delete(oldest.value);
				this.#evictedPeers += 1;
			}
		}
		const created: PeerIngressState = {
			tokens: this.#burstCapacity,
			lastRefillAtMs: nowMs,
			strikeEvents: [],
			rateLimitDropEvents: [],
		};
		this.#peers.set(peerId, created);
		return created;
	}

	#triggerDisconnect(peerId: string, reason: PeerIngressStrikeReason): void {
		this.#disconnectsTriggered += 1;
		this.#disconnectsByReason[reason] += 1;
		if (this.#disconnectPeer === undefined) return;
		try {
			void Promise.resolve(this.#disconnectPeer(peerId, reason)).catch(() => undefined);
		} catch {
			// Disconnecting a hostile peer must never throw into ingress.
		}
	}

	/**
	 * Check and consume token-bucket capacity for one incoming durable vertex from `peerId`.
	 * @param peerId Authenticated remote transport peer identity.
	 * @param cost Token cost for this vertex (default: 1).
	 * @returns Whether the vertex is admitted or shed for rate limiting.
	 */
	allowVertex(peerId: string, cost = 1): PeerDurableIngressCheckResult {
		if (typeof cost !== "number" || !Number.isFinite(cost) || cost <= 0) {
			throw new RangeError("cost must be a positive finite number");
		}
		if (typeof peerId !== "string" || peerId.length === 0 || peerId === this.#localPeerId) {
			return Object.freeze({ allowed: true as const, remainingTokens: this.#burstCapacity });
		}
		const nowMs = this.#readNow();
		const state = this.#touchPeer(peerId, nowMs);
		const elapsedMs = Math.max(0, nowMs - state.lastRefillAtMs);
		if (elapsedMs > 0) {
			state.tokens = Math.min(this.#burstCapacity, state.tokens + (elapsedMs / 1000) * this.#refillPerSecond);
			state.lastRefillAtMs = nowMs;
		}
		if (state.tokens >= cost) {
			state.tokens -= cost;
			this.#allowedVertices += 1;
			return Object.freeze({ allowed: true as const, remainingTokens: state.tokens });
		}
		this.#rateLimitedVertices += 1;
		if (this.#disconnectAfterRateLimitDrops !== undefined) {
			const cutoffMs = nowMs - this.#strikeDecayWindowMs;
			const current = pruneEvents(state.rateLimitDropEvents, cutoffMs);
			appendEvent(state.rateLimitDropEvents, nowMs, 1);
			if (current + 1 >= this.#disconnectAfterRateLimitDrops) {
				state.rateLimitDropEvents.length = 0;
				this.#triggerDisconnect(peerId, "rate-limit-abuse");
				return Object.freeze({ allowed: false as const, reason: "rate-limited" as const, disconnected: true });
			}
		}
		return Object.freeze({ allowed: false as const, reason: "rate-limited" as const, disconnected: false });
	}

	/**
	 * Record a malicious/invalid-vertex strike against an authenticated remote peer.
	 * Triggers `disconnectPeer(peerId, reason)` once strikes in the sliding window reach `strikeThreshold`.
	 * @param peerId Authenticated remote transport peer identity.
	 * @param reason Structured strike reason.
	 * @param weight Optional positive integer strike weight (defaults to strikeThreshold for equivocation-proof, else 1).
	 * @returns Updated strike count and whether disconnect was triggered.
	 */
	recordStrike(peerId: string, reason: PeerIngressStrikeReason, weight?: number): PeerStrikeOutcome {
		const resolvedWeight = weight ?? (reason === "equivocation-proof" ? this.#strikeThreshold : 1);
		if (!Number.isSafeInteger(resolvedWeight) || resolvedWeight < 1) {
			throw new RangeError("strike weight must be a positive safe integer");
		}
		if (typeof peerId !== "string" || peerId.length === 0 || peerId === this.#localPeerId) {
			return Object.freeze({
				peerId: typeof peerId === "string" ? peerId : "",
				reason,
				strikes: 0,
				strikeThreshold: this.#strikeThreshold,
				disconnected: false,
			});
		}
		const nowMs = this.#readNow();
		const state = this.#touchPeer(peerId, nowMs);
		const cutoffMs = nowMs - this.#strikeDecayWindowMs;
		const existingStrikes = pruneEvents(state.strikeEvents, cutoffMs);
		appendEvent(state.strikeEvents, nowMs, resolvedWeight);
		const activeStrikes = existingStrikes + resolvedWeight;
		this.#totalStrikes += resolvedWeight;
		this.#strikesByReason[reason] += resolvedWeight;
		if (activeStrikes >= this.#strikeThreshold) {
			state.strikeEvents.length = 0;
			this.#triggerDisconnect(peerId, reason);
			return Object.freeze({
				peerId,
				reason,
				strikes: activeStrikes,
				strikeThreshold: this.#strikeThreshold,
				disconnected: true,
			});
		}
		return Object.freeze({
			peerId,
			reason,
			strikes: activeStrikes,
			strikeThreshold: this.#strikeThreshold,
			disconnected: false,
		});
	}

	/**
	 * Read the current active (non-expired) strike count for one peer without modifying LRU order.
	 * @param peerId Remote peer identity.
	 * @returns Active strikes within the decay window.
	 */
	peerStrikes(peerId: string): number {
		const state = this.#peers.get(peerId);
		if (state === undefined) return 0;
		return pruneEvents(state.strikeEvents, this.#readNow() - this.#strikeDecayWindowMs);
	}

	/**
	 * Remove tracked state for one peer.
	 * @param peerId Remote peer identity.
	 */
	clearPeer(peerId: string): void {
		this.#peers.delete(peerId);
	}

	/** Clear all tracked per-peer state (preserving cumulative diagnostic counters). */
	clearTrackedPeers(): void {
		this.#peers.clear();
	}

	/**
	 * Read a detached, frozen snapshot of guard diagnostics.
	 * @returns Cumulative counts and current tracked peer count.
	 */
	diagnostics(): PeerDurableIngressGuardDiagnostics {
		return Object.freeze({
			trackedPeers: this.#peers.size,
			maxTrackedPeers: this.#maxTrackedPeers,
			evictedPeers: this.#evictedPeers,
			allowedVertices: this.#allowedVertices,
			rateLimitedVertices: this.#rateLimitedVertices,
			totalStrikes: this.#totalStrikes,
			disconnectsTriggered: this.#disconnectsTriggered,
			strikesByReason: Object.freeze({ ...this.#strikesByReason }),
			disconnectsByReason: Object.freeze({ ...this.#disconnectsByReason }),
		});
	}
}

/**
 * Classify a rejected durable vertex preimage/signature into either a strike-worthy
 * malicious/broken-peer reason or `undefined` for benign network races (stale/prior epoch
 * or future epoch not yet adopted).
 *
 * Only invoked on the authentication/extraction failure path; valid and duplicate vertices
 * never call this function.
 * @param input Exact failed preimage/signature bytes and current epoch provenance.
 * @returns A strike reason if the failure indicates a forged, malformed, or unauthorized vertex; otherwise `undefined`.
 */
export function classifyInvalidDurableVertex(
	input: InvalidDurableVertexClassificationInput
): PeerIngressStrikeReason | undefined {
	if (!(input.signature instanceof Uint8Array) || input.signature.byteLength !== 64) {
		return "forged-signature";
	}
	if (!(input.preimageBytes instanceof Uint8Array) || input.preimageBytes.byteLength === 0) {
		return "malformed-preimage";
	}
	let decoded: unknown;
	try {
		decoded = decodeCanonical(input.preimageBytes, {
			maxBytes: input.preimageBytes.byteLength,
			maxDepth: 16,
		});
	} catch {
		return "malformed-preimage";
	}
	if (!isPlainRecord(decoded)) {
		return "malformed-preimage";
	}
	const kind = decoded.kind;
	const protocolMajor = decoded.protocolMajor;
	const objectId = decoded.objectId;
	const epoch = decoded.epoch;
	const anchor = decoded.anchor;
	const author = decoded.author;
	const authorSequence = decoded.authorSequence;
	const logicalTime = decoded.logicalTime;
	const dependencies = decoded.dependencies;
	const operation = decoded.operation;
	if (
		kind !== "drp-vertex" ||
		typeof protocolMajor !== "number" ||
		!Number.isSafeInteger(protocolMajor) ||
		protocolMajor < 0 ||
		typeof objectId !== "string" ||
		objectId.length === 0 ||
		typeof epoch !== "number" ||
		!Number.isSafeInteger(epoch) ||
		epoch < 0 ||
		typeof anchor !== "string" ||
		!LOWER_HEX_DIGEST.test(anchor) ||
		typeof author !== "string" ||
		author.length === 0 ||
		typeof authorSequence !== "number" ||
		!Number.isSafeInteger(authorSequence) ||
		authorSequence < 0 ||
		typeof logicalTime !== "number" ||
		!Number.isSafeInteger(logicalTime) ||
		logicalTime < 0 ||
		!Array.isArray(dependencies) ||
		dependencies.length === 0 ||
		dependencies.some((dep) => typeof dep !== "string" || !LOWER_HEX_DIGEST.test(dep)) ||
		!isPlainRecord(operation)
	) {
		return "malformed-preimage";
	}
	if (objectId !== input.expectedObjectId || protocolMajor !== 3) {
		return "wrong-scope-binding";
	}
	// Stale/prior epoch or future epoch not yet adopted: benign network race, NEVER strike.
	if (epoch !== input.expectedEpoch) {
		return undefined;
	}
	if (anchor !== input.expectedAnchorDigest) {
		return "wrong-scope-binding";
	}
	if (!input.isAuthorizedAuthor(author)) {
		return "unauthorized-author";
	}
	if (input.extractReason === "admission-rejected") {
		return "schema-violation";
	}
	if (input.extractReason === "malformed-input") {
		return "malformed-preimage";
	}
	// Check whether every key is a registered vertex field and exact canonical encoding matches.
	for (const key of Object.keys(decoded)) {
		if (!REGISTERED_VERTEX_KEYS.has(key)) {
			return "malformed-preimage";
		}
	}
	try {
		const reencoded = encodeCanonical(decoded);
		if (!sameBytes(reencoded, input.preimageBytes)) {
			return "malformed-preimage";
		}
	} catch {
		return "malformed-preimage";
	}
	return "forged-signature";
}

const guardsByNetworkTopic = new WeakMap<DRPNetworkNode, Map<string, PeerDurableIngressGuard>>();
const rateLimitCheckedMessages = new WeakSet<object>();

/**
 * Create a {@link PeerDurableIngressGuard} wired to `networkNode.disconnect(peerId)` and `networkNode.peerId`.
 * @param networkNode Authenticated network boundary that owns peer connections.
 * @param options Optional overrides for thresholds, token bucket, or disconnect callback.
 * @returns A configured guard instance.
 */
export function createNetworkPeerDurableIngressGuard(
	networkNode: DRPNetworkNode,
	options: PeerDurableIngressGuardOptions = {}
): PeerDurableIngressGuard {
	let localPeerId = options.localPeerId;
	if (localPeerId === undefined) {
		try {
			if (typeof networkNode.peerId === "string" && networkNode.peerId.length > 0) {
				localPeerId = networkNode.peerId;
			}
		} catch {
			localPeerId = undefined;
		}
	}
	const disconnectPeer =
		options.disconnectPeer ??
		((peerId: string): void => {
			if (typeof networkNode.disconnect === "function") {
				try {
					void Promise.resolve(networkNode.disconnect(peerId)).catch(() => undefined);
				} catch {
					// Disconnect errors must never escape ingress.
				}
			}
		});
	return new PeerDurableIngressGuard({
		...options,
		...(localPeerId === undefined ? {} : { localPeerId }),
		disconnectPeer,
	});
}

/**
 * Bind one {@link PeerDurableIngressGuard} to `(networkNode, topic)` so gossip, direct-stream,
 * SV v2 delta, and live-plane authentication all enforce one shared per-peer budget and strike state.
 * @param networkNode Network boundary.
 * @param topic Stable v3 room ingress topic.
 * @param guard Guard instance to bind.
 * @returns Unbind function that removes `guard` if it is still the active binding.
 */
export function bindPeerDurableIngressGuard(
	networkNode: DRPNetworkNode,
	topic: string,
	guard: PeerDurableIngressGuard
): () => void {
	let byTopic = guardsByNetworkTopic.get(networkNode);
	if (byTopic === undefined) {
		byTopic = new Map<string, PeerDurableIngressGuard>();
		guardsByNetworkTopic.set(networkNode, byTopic);
	}
	byTopic.set(topic, guard);
	const bound = byTopic;
	return (): void => {
		if (bound.get(topic) === guard) {
			bound.delete(topic);
		}
	};
}

/**
 * Look up the active {@link PeerDurableIngressGuard} bound to `(networkNode, topic)`.
 * @param networkNode Network boundary.
 * @param topic Stable v3 room ingress topic.
 * @returns The bound guard, or `undefined`.
 */
export function getPeerDurableIngressGuard(
	networkNode: DRPNetworkNode,
	topic: string
): PeerDurableIngressGuard | undefined {
	return guardsByNetworkTopic.get(networkNode)?.get(topic);
}

/**
 * Return the bound {@link PeerDurableIngressGuard} for `(networkNode, topic)`, lazily installing
 * a default network-wired guard if none was explicitly configured by the room transport.
 * @param networkNode Network boundary.
 * @param topic Stable v3 room ingress topic.
 * @returns Active guard for this network node and topic.
 */
export function getOrCreatePeerDurableIngressGuard(
	networkNode: DRPNetworkNode,
	topic: string
): PeerDurableIngressGuard {
	let byTopic = guardsByNetworkTopic.get(networkNode);
	if (byTopic === undefined) {
		byTopic = new Map<string, PeerDurableIngressGuard>();
		guardsByNetworkTopic.set(networkNode, byTopic);
	}
	let guard = byTopic.get(topic);
	if (guard === undefined) {
		guard = createNetworkPeerDurableIngressGuard(networkNode);
		byTopic.set(topic, guard);
	}
	return guard;
}

/**
 * Check token-bucket admission for one incoming durable vertex message exactly once across
 * transport (`room-network.ts`) and live-plane (`v3-live.ts`) boundaries, avoiding double-charging.
 * @param guard Guard instance to charge.
 * @param peerId Authenticated remote transport peer identity.
 * @param message Exact message object traversing ingress.
 * @returns Whether the message is allowed through the token bucket.
 */
export function allowPeerDurableVertexMessage(
	guard: PeerDurableIngressGuard,
	peerId: string,
	message: object
): PeerDurableIngressCheckResult {
	if (rateLimitCheckedMessages.has(message)) {
		return Object.freeze({ allowed: true as const, remainingTokens: guard.burstCapacity });
	}
	rateLimitCheckedMessages.add(message);
	return guard.allowVertex(peerId);
}
