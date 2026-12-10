/**
 * Deterministic Seeded WAN Chaos Transport Fault Injector (Track 14d, Wave 4 Item #5).
 *
 * Strictly opt-in testing utility for exercising ts-drp V3 subsystems under realistic
 * adversarial internet conditions:
 * - Configurable RTT `[minRttMs, maxRttMs]` (e.g. 50–200 ms) + jitter
 * - Deterministic packet loss (`1–5%`)
 * - Genuine packet reordering (tracked by per-link `sendSeq < maxDeliveredSeq`)
 * - Packet duplication
 * - Asymmetric & bidirectional burst network partitions with clean heal
 *
 * Provides zero-overhead adapters for:
 * 1. `NodeRoomNetworkAdapter` / SV v2 sync frames (`createWanChaosMessageRouter`)
 * 2. `@ts-drp/ephemeral` v4 channels (`createWanChaosEphemeralTransport`)
 * 3. `MultiSignerCloseCoordinator` BFT mesh (`createWanChaosMultiSignerMesh`)
 */
import type { MultiSignerRoomTransport, MultiSignerWireMessage } from "./multisigner-room-close.js";

export interface WanChaosConfig {
	/** Deterministic PRNG seed (32-bit unsigned integer). */
	readonly seed: number;
	/** Minimum round-trip time in milliseconds (one-way base = minRttMs / 2). */
	readonly minRttMs: number;
	/** Maximum round-trip time in milliseconds (one-way base = maxRttMs / 2). */
	readonly maxRttMs: number;
	/** Random one-way jitter amplitude in milliseconds (default: `(maxRttMs - minRttMs) / 4`). */
	readonly jitterMs?: number;
	/** Probability `[0, 1]` of dropping a non-partitioned packet (e.g. `0.01`–`0.05`). */
	readonly packetLossRate: number;
	/** Probability `[0, 1]` of injecting reorder delay skew so later packets overtake earlier ones. */
	readonly reorderRate: number;
	/** Probability `[0, 1]` of delivering a duplicate copy of a non-dropped packet. */
	readonly duplicateRate: number;
	/** Extra delay (ms) added to held packets when triggering reordering (default: `Math.max(15, (maxRttMs - minRttMs) / 2)`). */
	readonly reorderSkewMs?: number;
	/** Optional scale multiplier for real-clock timers (default: `1.0`). Must be `> 0` and `<= 1.0`. */
	readonly timeScale?: number;
}

export interface WanDeliveryMeta {
	readonly from: string;
	readonly to: string;
	readonly sendSeq: number;
	readonly delayMs: number;
	readonly duplicate: boolean;
	readonly reordered: boolean;
}

export interface WanTransmitInput<T> {
	readonly from: string;
	readonly to: string;
	readonly byteLength: number;
	readonly payload: T;
	readonly clonePayload?: (payload: T) => T;
	readonly deliver: (payload: T, meta: WanDeliveryMeta) => void;
	readonly bypassLoss?: boolean;
	readonly bypassReorder?: boolean;
}

export type WanTransmitOutcome = "scheduled" | "dropped-loss" | "dropped-partition" | "closed";

export interface WanTransmitResult {
	readonly outcome: WanTransmitOutcome;
	readonly delayMs: number;
	readonly duplicated: boolean;
}

export interface WanChaosTelemetry {
	readonly seed: number;
	readonly totalSent: number;
	readonly delivered: number;
	readonly droppedLoss: number;
	readonly droppedPartition: number;
	readonly reordered: number;
	readonly duplicated: number;
	readonly inFlight: number;
	readonly bytesSent: number;
	readonly bytesDelivered: number;
	readonly oneWayP50Ms: number;
	readonly oneWayP95Ms: number;
	readonly oneWayMaxMs: number;
	readonly estimatedRttP50Ms: number;
	readonly estimatedRttP95Ms: number;
	readonly effectiveLossRate: number;
}

export interface WanChaosEngine {
	readonly config: Readonly<Required<WanChaosConfig>>;
	nextRandom(): number;
	transmit<T>(input: WanTransmitInput<T>): WanTransmitResult;
	/** Blocks all packets between `isolatedPeers` and all other peers (bidirectional partition). */
	partitionPeers(isolatedPeers: readonly string[]): void;
	/** Blocks directed packets from `fromPeers` to `toPeers` (asymmetric partition). */
	blockDirection(fromPeers: readonly string[], toPeers: readonly string[]): void;
	/** Unblocks a previously partitioned peer or clears all partitions when omitted. */
	healPeers(peers?: readonly string[]): void;
	/** Clears all directional and bidirectional partitions. */
	healAll(): void;
	isBlocked(from: string, to: string): boolean;
	/** Waits until all currently scheduled in-flight deliveries complete (or timeout expires). */
	drain(timeoutMs?: number): Promise<boolean>;
	telemetry(): WanChaosTelemetry;
	close(): void;
}

function validateFiniteNonNegative(value: number, name: string): void {
	if (!Number.isFinite(value) || value < 0) {
		throw new RangeError(`WAN_CHAOS_INVALID_${name}:${String(value)}`);
	}
}

function validateRate(value: number, name: string): void {
	if (!Number.isFinite(value) || value < 0 || value > 1) {
		throw new RangeError(`WAN_CHAOS_INVALID_${name}:${String(value)}`);
	}
}

/** Deterministic mulberry32 PRNG producing floats in `[0, 1)`. */
export function createSeededRng(seed: number): () => number {
	if (!Number.isFinite(seed)) {
		throw new RangeError(`WAN_CHAOS_INVALID_SEED:${String(seed)}`);
	}
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
	};
}

function percentile(values: readonly number[], p: number): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const index = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
	return sorted[index] ?? 0;
}

export function createWanChaosEngine(rawConfig: WanChaosConfig): WanChaosEngine {
	validateFiniteNonNegative(rawConfig.minRttMs, "MIN_RTT_MS");
	validateFiniteNonNegative(rawConfig.maxRttMs, "MAX_RTT_MS");
	if (rawConfig.minRttMs > rawConfig.maxRttMs) {
		throw new RangeError(`WAN_CHAOS_RTT_RANGE_INVALID:${rawConfig.minRttMs}>${rawConfig.maxRttMs}`);
	}
	const jitterMs = rawConfig.jitterMs ?? (rawConfig.maxRttMs - rawConfig.minRttMs) / 4;
	validateFiniteNonNegative(jitterMs, "JITTER_MS");
	validateRate(rawConfig.packetLossRate, "PACKET_LOSS_RATE");
	validateRate(rawConfig.reorderRate, "REORDER_RATE");
	validateRate(rawConfig.duplicateRate, "DUPLICATE_RATE");
	const reorderSkewMs = rawConfig.reorderSkewMs ?? Math.max(15, (rawConfig.maxRttMs - rawConfig.minRttMs) / 2);
	validateFiniteNonNegative(reorderSkewMs, "REORDER_SKEW_MS");
	const timeScale = rawConfig.timeScale ?? 1.0;
	if (!Number.isFinite(timeScale) || timeScale <= 0 || timeScale > 1.0) {
		throw new RangeError(`WAN_CHAOS_INVALID_TIME_SCALE:${String(timeScale)}`);
	}
	if (!Number.isInteger(rawConfig.seed) || rawConfig.seed < 0 || rawConfig.seed > 0xffff_ffff) {
		throw new RangeError(`WAN_CHAOS_INVALID_SEED:${String(rawConfig.seed)}`);
	}

	const config: Readonly<Required<WanChaosConfig>> = Object.freeze({
		duplicateRate: rawConfig.duplicateRate,
		jitterMs,
		maxRttMs: rawConfig.maxRttMs,
		minRttMs: rawConfig.minRttMs,
		packetLossRate: rawConfig.packetLossRate,
		reorderRate: rawConfig.reorderRate,
		reorderSkewMs,
		seed: rawConfig.seed,
		timeScale,
	});

	const rng = createSeededRng(config.seed);
	const isolatedPeers = new Set<string>();
	const blockedLinks = new Set<string>();
	const linkSendSeq = new Map<string, number>();
	const linkMaxDeliveredSeq = new Map<string, number>();
	const pendingDeliveries = new Set<{
		readonly from: string;
		readonly to: string;
		readonly timer: ReturnType<typeof setTimeout>;
	}>();
	const drainWaiters = new Set<() => void>();
	const observedOneWayMs: number[] = [];

	let closed = false;
	let totalSent = 0;
	let lossEvaluatedAttempts = 0;
	let delivered = 0;
	let droppedLoss = 0;
	let droppedPartition = 0;
	let reordered = 0;
	let duplicated = 0;
	let bytesSent = 0;
	let bytesDelivered = 0;
	let observedOneWayMaxMs = 0;

	const linkKeyOf = (from: string, to: string): string => `${from}\u0000${to}`;

	const isBlocked = (from: string, to: string): boolean => {
		if (from === to) return false;
		if (isolatedPeers.has(from) !== isolatedPeers.has(to)) return true;
		return blockedLinks.has(linkKeyOf(from, to));
	};

	const notifyDrainIfIdle = (): void => {
		if (pendingDeliveries.size === 0 && drainWaiters.size > 0) {
			for (const waiter of [...drainWaiters]) {
				drainWaiters.delete(waiter);
				waiter();
			}
		}
	};

	const dropBlockedInFlight = (): void => {
		for (const entry of [...pendingDeliveries]) {
			if (isBlocked(entry.from, entry.to)) {
				clearTimeout(entry.timer);
				pendingDeliveries.delete(entry);
				droppedPartition += 1;
			}
		}
		notifyDrainIfIdle();
	};

	const sampleOneWayDelayMs = (addReorderSkew: boolean): number => {
		const minOneWay = config.minRttMs / 2;
		const maxOneWay = config.maxRttMs / 2;
		const base = minOneWay + rng() * (maxOneWay - minOneWay);
		const jitter = (rng() * 2 - 1) * config.jitterMs;
		const skew = addReorderSkew ? config.reorderSkewMs * (0.6 + rng() * 0.8) : 0;
		return Math.max(1, base + jitter + skew);
	};

	const scheduleDelivery = <T>(
		from: string,
		to: string,
		sendSeq: number,
		byteLength: number,
		payload: T,
		delayMs: number,
		isDup: boolean,
		deliver: (payload: T, meta: WanDeliveryMeta) => void
	): void => {
		const timerMs = Math.max(0, Math.round(delayMs * config.timeScale));
		const entry: { readonly from: string; readonly to: string; timer: ReturnType<typeof setTimeout> } = {
			from,
			timer: undefined as unknown as ReturnType<typeof setTimeout>,
			to,
		};
		entry.timer = setTimeout(() => {
			if (!pendingDeliveries.delete(entry)) {
				return;
			}
			if (closed) {
				notifyDrainIfIdle();
				return;
			}
			// Re-check partition at delivery time as a defense-in-depth guard alongside immediate
			// in-flight blackholing in `dropBlockedInFlight()`.
			if (isBlocked(from, to)) {
				droppedPartition += 1;
				notifyDrainIfIdle();
				return;
			}
			const key = linkKeyOf(from, to);
			const prevMax = linkMaxDeliveredSeq.get(key) ?? 0;
			const wasReordered = !isDup && sendSeq < prevMax;
			if (sendSeq > prevMax) {
				linkMaxDeliveredSeq.set(key, sendSeq);
			}
			delivered += 1;
			bytesDelivered += byteLength;
			observedOneWayMs.push(delayMs);
			if (delayMs > observedOneWayMaxMs) observedOneWayMaxMs = delayMs;
			if (wasReordered) reordered += 1;
			if (isDup) duplicated += 1;
			try {
				deliver(payload, Object.freeze({ delayMs, duplicate: isDup, from, reordered: wasReordered, sendSeq, to }));
			} finally {
				notifyDrainIfIdle();
			}
		}, timerMs);
		pendingDeliveries.add(entry);
	};

	const transmit = <T>(input: WanTransmitInput<T>): WanTransmitResult => {
		if (closed) {
			return Object.freeze({ delayMs: 0, duplicated: false, outcome: "closed" as const });
		}
		totalSent += 1;
		bytesSent += input.byteLength;

		if (isBlocked(input.from, input.to)) {
			droppedPartition += 1;
			return Object.freeze({ delayMs: 0, duplicated: false, outcome: "dropped-partition" as const });
		}

		if (input.bypassLoss !== true) {
			lossEvaluatedAttempts += 1;
			if (config.packetLossRate > 0 && rng() < config.packetLossRate) {
				droppedLoss += 1;
				return Object.freeze({ delayMs: 0, duplicated: false, outcome: "dropped-loss" as const });
			}
		}

		const key = linkKeyOf(input.from, input.to);
		const sendSeq = (linkSendSeq.get(key) ?? 0) + 1;
		linkSendSeq.set(key, sendSeq);

		const applyReorderSkew = input.bypassReorder !== true && config.reorderRate > 0 && rng() < config.reorderRate;
		const delayMs = sampleOneWayDelayMs(applyReorderSkew);
		scheduleDelivery(input.from, input.to, sendSeq, input.byteLength, input.payload, delayMs, false, input.deliver);

		let willDuplicate = false;
		if (config.duplicateRate > 0 && rng() < config.duplicateRate) {
			willDuplicate = true;
			const dupPayload = input.clonePayload === undefined ? input.payload : input.clonePayload(input.payload);
			const dupDelayMs = delayMs + Math.max(5, config.reorderSkewMs * (0.3 + rng() * 0.7));
			scheduleDelivery(input.from, input.to, sendSeq, input.byteLength, dupPayload, dupDelayMs, true, input.deliver);
		}

		return Object.freeze({ delayMs, duplicated: willDuplicate, outcome: "scheduled" as const });
	};

	const partitionPeers = (peers: readonly string[]): void => {
		for (const peer of peers) isolatedPeers.add(peer);
		dropBlockedInFlight();
	};

	const blockDirection = (fromPeers: readonly string[], toPeers: readonly string[]): void => {
		for (const from of fromPeers) {
			for (const to of toPeers) {
				if (from !== to) blockedLinks.add(linkKeyOf(from, to));
			}
		}
		dropBlockedInFlight();
	};

	const healPeers = (peers?: readonly string[]): void => {
		if (peers === undefined) {
			isolatedPeers.clear();
			blockedLinks.clear();
			return;
		}
		const targetSet = new Set(peers);
		for (const peer of peers) isolatedPeers.delete(peer);
		for (const link of [...blockedLinks]) {
			const [from, to] = link.split("\u0000");
			if ((from !== undefined && targetSet.has(from)) || (to !== undefined && targetSet.has(to))) {
				blockedLinks.delete(link);
			}
		}
		// Partial healing of one peer out of a multi-peer isolated group newly partitions it from
		// peers that remain isolated; drop any in-flight packets on those newly blocked links.
		dropBlockedInFlight();
	};

	const healAll = (): void => {
		isolatedPeers.clear();
		blockedLinks.clear();
	};

	const drain = (timeoutMs = 15_000): Promise<boolean> => {
		if (pendingDeliveries.size === 0) return Promise.resolve(true);
		return new Promise((resolve) => {
			let settled = false;
			const onIdle = (): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(true);
			};
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				drainWaiters.delete(onIdle);
				resolve(false);
			}, timeoutMs);
			drainWaiters.add(onIdle);
		});
	};

	const telemetry = (): WanChaosTelemetry => {
		const oneWayP50Ms = percentile(observedOneWayMs, 0.5);
		const oneWayP95Ms = percentile(observedOneWayMs, 0.95);
		const oneWayMaxMs = observedOneWayMaxMs;
		return Object.freeze({
			bytesDelivered,
			bytesSent,
			delivered,
			droppedLoss,
			droppedPartition,
			duplicated,
			effectiveLossRate: lossEvaluatedAttempts === 0 ? 0 : droppedLoss / lossEvaluatedAttempts,
			estimatedRttP50Ms: oneWayP50Ms * 2,
			estimatedRttP95Ms: oneWayP95Ms * 2,
			inFlight: pendingDeliveries.size,
			oneWayMaxMs,
			oneWayP50Ms,
			oneWayP95Ms,
			reordered,
			seed: config.seed,
			totalSent,
		});
	};

	const close = (): void => {
		if (closed) return;
		closed = true;
		for (const entry of pendingDeliveries) {
			clearTimeout(entry.timer);
		}
		pendingDeliveries.clear();
		notifyDrainIfIdle();
	};

	return Object.freeze({
		blockDirection,
		close,
		config,
		drain,
		healAll,
		healPeers,
		isBlocked,
		nextRandom: rng,
		partitionPeers,
		telemetry,
		transmit,
	});
}

/**
 * Multi-Signer BFT Transport Mesh backed by `WanChaosEngine`.
 * Drop-in replacement for `createInMemoryMultiSignerMesh()` that injects deterministic
 * WAN RTT, jitter, packet loss, reordering, duplication, and asymmetric partitions into
 * real Ed25519 BFT proposals, votes, QCs, round-changes, and catch-up messages!
 */
export interface WanChaosMultiSignerMesh {
	readonly engine: WanChaosEngine;
	connect(peerId: string): MultiSignerRoomTransport;
	disconnect(peerId: string): void;
	reconnect(peerId: string): void;
	connectedPeers(): readonly string[];
	close(): void;
}

export function createWanChaosMultiSignerMesh(
	engine: WanChaosEngine,
	options?: Readonly<{
		/** Optional reliability retransmit window (ms) for dropped control messages when peer is unpartitioned (default: undefined = pure lossy WAN). */
		readonly reliableRetransmitMs?: number;
		/** Maximum retransmit attempts per dropped message if `reliableRetransmitMs` is configured (default: 3). */
		readonly maxRetransmits?: number;
	}>
): WanChaosMultiSignerMesh {
	const handlers = new Map<string, Set<(message: MultiSignerWireMessage, fromPeerId: string) => void>>();
	const disconnected = new Set<string>();
	const peerGeneration = new Map<string, number>();
	const retransmitTimers = new Set<ReturnType<typeof setTimeout>>();
	let meshClosed = false;

	const estimateWireBytes = (message: MultiSignerWireMessage): number => {
		switch (message.kind) {
			case "ms-vertex":
				return message.vertex.preimageBytes.byteLength + message.vertex.signature.byteLength + 64;
			case "ms-proposal":
				return message.snapshotBytes.byteLength + 512;
			case "ms-qc":
				return message.exactCanonicalQcBytes.byteLength + 64;
			case "ms-epoch-commit":
				return (
					message.transition.exactCanonicalCommitQcBytes.byteLength +
					message.transition.exactCanonicalCutValueBytes.byteLength +
					message.transition.snapshotBytes.byteLength +
					96
				);
			case "ms-sync-response":
				return (
					message.transitions.reduce(
						(acc, t) =>
							acc +
							t.exactCanonicalCommitQcBytes.byteLength +
							t.exactCanonicalCutValueBytes.byteLength +
							t.snapshotBytes.byteLength,
						0
					) +
					message.epochVertices.reduce((acc, v) => acc + v.preimageBytes.byteLength + v.signature.byteLength, 0) +
					128
				);
			default:
				return 256;
		}
	};

	const sendToPeer = (fromPeerId: string, toPeerId: string, message: MultiSignerWireMessage, attempt: number): void => {
		if (meshClosed || disconnected.has(fromPeerId) || disconnected.has(toPeerId)) return;
		const fromGen = peerGeneration.get(fromPeerId) ?? 0;
		const toGen = peerGeneration.get(toPeerId) ?? 0;
		const byteLength = estimateWireBytes(message);
		const result = engine.transmit({
			byteLength,
			from: fromPeerId,
			payload: message,
			to: toPeerId,
			deliver: (deliveredMsg) => {
				if (
					meshClosed ||
					disconnected.has(toPeerId) ||
					(peerGeneration.get(fromPeerId) ?? 0) !== fromGen ||
					(peerGeneration.get(toPeerId) ?? 0) !== toGen
				) {
					return;
				}
				const peerHandlers = handlers.get(toPeerId);
				if (peerHandlers === undefined) return;
				for (const handler of [...peerHandlers]) {
					handler(deliveredMsg, fromPeerId);
				}
			},
		});
		const maxRetries = options?.maxRetransmits ?? 3;
		if (
			result.outcome === "dropped-loss" &&
			options?.reliableRetransmitMs !== undefined &&
			attempt < maxRetries &&
			!meshClosed
		) {
			const timer = setTimeout(
				() => {
					retransmitTimers.delete(timer);
					if (
						!meshClosed &&
						(peerGeneration.get(fromPeerId) ?? 0) === fromGen &&
						(peerGeneration.get(toPeerId) ?? 0) === toGen
					) {
						sendToPeer(fromPeerId, toPeerId, message, attempt + 1);
					}
				},
				Math.max(1, Math.round(options.reliableRetransmitMs * engine.config.timeScale))
			);
			retransmitTimers.add(timer);
		}
	};

	return Object.freeze({
		engine,
		close: () => {
			if (meshClosed) return;
			meshClosed = true;
			for (const timer of retransmitTimers) {
				clearTimeout(timer);
			}
			retransmitTimers.clear();
			handlers.clear();
		},
		connectedPeers: () => [...handlers.keys()].filter((peerId) => !disconnected.has(peerId)),
		disconnect: (peerId: string) => {
			disconnected.add(peerId);
			peerGeneration.set(peerId, (peerGeneration.get(peerId) ?? 0) + 1);
		},
		reconnect: (peerId: string) => {
			disconnected.delete(peerId);
		},
		connect: (peerId: string): MultiSignerRoomTransport => {
			if (!handlers.has(peerId)) {
				handlers.set(peerId, new Set());
			}
			return Object.freeze({
				peerId,
				broadcast: (message: MultiSignerWireMessage) => {
					if (meshClosed || disconnected.has(peerId)) return;
					for (const targetPeerId of handlers.keys()) {
						if (targetPeerId === peerId || disconnected.has(targetPeerId)) continue;
						sendToPeer(peerId, targetPeerId, message, 0);
					}
				},
				subscribe: (handler: (message: MultiSignerWireMessage, fromPeerId: string) => void) => {
					let set = handlers.get(peerId);
					if (set === undefined) {
						set = new Set();
						handlers.set(peerId, set);
					}
					set.add(handler);
					return () => {
						set?.delete(handler);
					};
				},
			});
		},
	});
}

/**
 * Generic byte-frame WAN chaos bus for `NodeRoomNetworkAdapter` (SV v2 sync) and
 * `@ts-drp/ephemeral` v4 channels. Clones `Uint8Array` payloads defensively on every
 * scheduled or duplicated delivery so receivers cannot alias sender buffers.
 */
export interface WanChaosByteBus {
	readonly engine: WanChaosEngine;
	register(peerId: string, onDeliver: (from: string, bytes: Uint8Array, meta: WanDeliveryMeta) => void): () => void;
	send(
		from: string,
		to: string,
		bytes: Uint8Array,
		options?: Readonly<{ readonly bypassLoss?: boolean }>
	): WanTransmitResult;
	broadcast(from: string, bytes: Uint8Array, recipients?: readonly string[]): readonly WanTransmitResult[];
	peers(): readonly string[];
}

export function createWanChaosByteBus(engine: WanChaosEngine): WanChaosByteBus {
	const receivers = new Map<string, (from: string, bytes: Uint8Array, meta: WanDeliveryMeta) => void>();

	const send = (
		from: string,
		to: string,
		bytes: Uint8Array,
		options?: Readonly<{ readonly bypassLoss?: boolean }>
	): WanTransmitResult => {
		// Use Uint8Array.from rather than .slice() so Node Buffer inputs cannot share backing memory.
		const copy = Uint8Array.from(bytes);
		return engine.transmit({
			byteLength: copy.byteLength,
			bypassLoss: options?.bypassLoss,
			clonePayload: (buf) => Uint8Array.from(buf),
			from,
			payload: copy,
			to,
			deliver: (deliveredBytes, meta) => {
				receivers.get(to)?.(from, deliveredBytes, meta);
			},
		});
	};

	return Object.freeze({
		engine,
		peers: (): readonly string[] => [...receivers.keys()],
		register: (
			peerId: string,
			onDeliver: (from: string, bytes: Uint8Array, meta: WanDeliveryMeta) => void
		): (() => void) => {
			receivers.set(peerId, onDeliver);
			return () => {
				if (receivers.get(peerId) === onDeliver) receivers.delete(peerId);
			};
		},
		send,
		broadcast: (from: string, bytes: Uint8Array, recipients?: readonly string[]): readonly WanTransmitResult[] => {
			const targets = recipients ?? [...receivers.keys()].filter((peerId) => peerId !== from);
			return targets.map((to: string) => send(from, to, bytes));
		},
	});
}
