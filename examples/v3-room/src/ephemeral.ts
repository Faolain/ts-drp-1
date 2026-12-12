import type {
	DeliveredEphemeralFrame,
	EphemeralChannel,
	EphemeralChannelOptions,
	EphemeralDeliveryClass,
	EphemeralPublishInput,
	EphemeralStats,
} from "@ts-drp/ephemeral";
import type { V3RoomSession } from "@ts-drp/node/v3-room";

import type { V3RoomRolloverEvent, V3RoomRolloverHooks } from "./rollover.js";
import type { V3RoomSuccessorDeliveryHooks } from "./successor-delivery.js";

/** The narrow room surface needed to bind and reconcile an ephemeral channel across rollovers and redirects. */
export type V3RoomEphemeralRoom = Pick<V3RoomSession, "openEphemeral"> &
	Partial<Pick<V3RoomSession, "authority" | "onAdopted" | "objectId">>;

export interface V3RoomEphemeralRebindEvent {
	readonly epoch: number | undefined;
	readonly generation: number;
	readonly reason: "open" | "redirect" | "rollover";
}

type ChannelReboundHandler = (event: V3RoomEphemeralRebindEvent) => void;
type ChannelErrorHandler = (error: unknown) => void;

export interface V3RoomEphemeralManagerOptions {
	readonly options: EphemeralChannelOptions;
	readonly onChannelRebound?: ChannelReboundHandler;
	readonly onError?: ChannelErrorHandler;
}

export interface V3RoomEphemeralManager {
	/** Open or reconcile the ephemeral channel on `room` (or the currently bound room). Refuses after close (G4). */
	openEphemeralChannel(room?: V3RoomEphemeralRoom): EphemeralChannel;
	/** Rebind seamlessly to a migration/successor room session, retiring the prior channel immediately. */
	redirect(target: V3RoomEphemeralRoom): EphemeralChannel;
	/** Reconcile ephemeral binding after an epoch rollover or successor install without duplicating listeners. */
	onRollover(epoch?: number): void;
	/** Publish an ephemeral frame on the active channel; returns false when closed, unbound, or unavailable. */
	publishEphemeral(input: EphemeralPublishInput): Promise<boolean>;
	/** Publish an ephemeral frame to explicit peer recipients on the active channel. */
	publishEphemeralTo(recipients: readonly string[], input: EphemeralPublishInput): Promise<boolean>;
	/** Subscribe to delivered ephemeral frames across epoch rollovers and successor redirects. */
	subscribeEphemeral(listener: (frame: DeliveredEphemeralFrame) => void): () => void;
	/** Current active channel, or undefined when unbound or closed. */
	channel(): EphemeralChannel | undefined;
	/** Binding generation counter (increments whenever a distinct underlying channel is bound). */
	generation(): number;
	/** Whether the manager is terminally closed (G4). */
	closed(): boolean;
	/** Aggregated statistics across retired channels and the active channel. */
	stats(): EphemeralStats;
	/** Authorized peers on the active channel, or empty when unbound/closed. */
	authorizedPeers(): readonly string[];
	/** Authority generation reported by the active channel, if any. */
	authorityGeneration(): number | undefined;
	/** Maximum envelope bytes for `deliveryClass` on the active channel, if any. */
	maxEnvelopeBytes(deliveryClass: EphemeralDeliveryClass): number | undefined;
	/** Wrap `V3RoomRolloverHooks` so `onRollover` automatically reconciles this ephemeral manager. */
	wrapRolloverHooks(hooks?: V3RoomRolloverHooks): V3RoomRolloverHooks;
	/** Wrap `V3RoomSuccessorDeliveryHooks` so `onInstalled` automatically reconciles this ephemeral manager. */
	wrapSuccessorDeliveryHooks(hooks?: V3RoomSuccessorDeliveryHooks): V3RoomSuccessorDeliveryHooks;
	/** Terminal close (G4): detaches all listeners, closes active channel, and permanently refuses resurrection. */
	close(): void;
}

interface CumulativeCounters {
	authorityMismatch: number;
	delivered: number;
	dropped: number;
	malformed: number;
	overLimit: number;
	published: number;
	rateLimited: number;
	received: number;
	stale: number;
	subscriberFailures: number;
	unauthorized: number;
}

function zeroCumulative(): CumulativeCounters {
	return {
		authorityMismatch: 0,
		delivered: 0,
		dropped: 0,
		malformed: 0,
		overLimit: 0,
		published: 0,
		rateLimited: 0,
		received: 0,
		stale: 0,
		subscriberFailures: 0,
		unauthorized: 0,
	};
}

function addCumulative(target: CumulativeCounters, stats: EphemeralStats): void {
	target.authorityMismatch += stats.authorityMismatch;
	target.delivered += stats.delivered;
	target.dropped += stats.dropped;
	target.malformed += stats.malformed;
	target.overLimit += stats.overLimit;
	target.published += stats.published;
	target.rateLimited += stats.rateLimited;
	target.received += stats.received;
	target.stale += stats.stale;
	target.subscriberFailures += stats.subscriberFailures;
	target.unauthorized += stats.unauthorized;
}

function cloneChannelOptions(options: EphemeralChannelOptions): EphemeralChannelOptions {
	return Object.freeze({
		maxMessageBytes: options.maxMessageBytes,
		maxSequencedKeys: options.maxSequencedKeys,
		maxSequencedSenders: options.maxSequencedSenders,
		...(options.receiveRateLimit === undefined
			? {}
			: { receiveRateLimit: Object.freeze({ ...options.receiveRateLimit }) }),
		...(options.wireVersion === undefined ? {} : { wireVersion: options.wireVersion }),
	});
}

/**
 * Reusable ephemeral channel manager for v3 rooms.
 * Keeps a single forwarding subscription across epoch rollovers and successor redirects,
 * retires replaced channels synchronously (no stale sends or duplicate callbacks),
 * never downgrades unreliable frames to reliable transport, and enforces G4 terminal close.
 * @param config - Ephemeral channel options and optional lifecycle hooks.
 * @returns The ephemeral manager.
 */
export function createV3RoomEphemeralManager(config: V3RoomEphemeralManagerOptions): V3RoomEphemeralManager {
	const options = cloneChannelOptions(config.options);
	const onChannelRebound = config.onChannelRebound;
	const onError = config.onError;
	const subscribers = new Set<(frame: DeliveredEphemeralFrame) => void>();
	const retiredCounters = zeroCumulative();

	let activeRoom: V3RoomEphemeralRoom | undefined;
	let activeChannel: EphemeralChannel | undefined;
	let activeUnsubscribe: (() => void) | undefined;
	let stopAdoptions: (() => void) | undefined;
	let bindingGeneration = 0;
	let isClosed = false;

	const reportError = (error: unknown): void => {
		try {
			onError?.(error);
		} catch {
			// Reporting errors must never break channel lifecycle.
		}
	};

	const retireActiveChannel = (): void => {
		const previous = activeChannel;
		const previousUnsub = activeUnsubscribe;
		activeChannel = undefined;
		activeUnsubscribe = undefined;
		if (previousUnsub !== undefined) {
			try {
				previousUnsub();
			} catch (error) {
				reportError(error);
			}
		}
		if (previous !== undefined) {
			try {
				addCumulative(retiredCounters, previous.stats());
			} catch (error) {
				reportError(error);
			}
			try {
				previous.close();
			} catch (error) {
				reportError(error);
			}
		}
	};

	const attachRoomAdoptions = (room: V3RoomEphemeralRoom): void => {
		if (activeRoom === room) return;
		const previousStop = stopAdoptions;
		stopAdoptions = undefined;
		activeRoom = room;
		if (previousStop !== undefined) {
			try {
				previousStop();
			} catch (error) {
				reportError(error);
			}
		}
		if (typeof room.onAdopted === "function") {
			stopAdoptions = room.onAdopted((adopted) => {
				if (isClosed || activeRoom !== room) return;
				onRollover(adopted.epoch);
			});
		}
	};

	const bindChannel = (
		room: V3RoomEphemeralRoom,
		reason: V3RoomEphemeralRebindEvent["reason"],
		explicitEpoch?: number
	): EphemeralChannel => {
		if (isClosed) throw new TypeError("v3 room ephemeral manager is closed");
		const switchingRoom = activeRoom !== undefined && activeRoom !== room;
		if (switchingRoom) {
			// Synchronously retire the previous room's channel before opening the successor's so no
			// queued or new publish can ever emit on the retired session.
			retireActiveChannel();
		}
		attachRoomAdoptions(room);
		const candidate = room.openEphemeral(options);
		if (candidate === activeChannel) {
			return candidate;
		}
		if (activeChannel !== undefined) {
			retireActiveChannel();
		}
		bindingGeneration += 1;
		const currentGeneration = bindingGeneration;
		activeChannel = candidate;
		activeUnsubscribe = candidate.subscribe((frame) => {
			if (isClosed || activeChannel !== candidate || bindingGeneration !== currentGeneration) return;
			for (const listener of [...subscribers]) {
				try {
					listener(frame);
				} catch (error) {
					reportError(error);
				}
			}
		});
		const epoch = explicitEpoch ?? room.authority?.()?.epoch;
		try {
			onChannelRebound?.(Object.freeze({ epoch, generation: currentGeneration, reason }));
		} catch (error) {
			reportError(error);
		}
		return candidate;
	};

	const onRollover = (epoch?: number): void => {
		if (isClosed || activeRoom === undefined) return;
		try {
			bindChannel(activeRoom, "rollover", epoch);
		} catch (error) {
			reportError(error);
		}
	};

	const manager: V3RoomEphemeralManager = Object.freeze({
		openEphemeralChannel(room?: V3RoomEphemeralRoom): EphemeralChannel {
			if (isClosed) throw new TypeError("v3 room ephemeral manager is closed");
			const target = room ?? activeRoom;
			if (target === undefined) throw new TypeError("v3 room ephemeral manager has no bound room");
			return bindChannel(target, activeChannel === undefined ? "open" : "rollover");
		},
		redirect(target: V3RoomEphemeralRoom): EphemeralChannel {
			if (isClosed) throw new TypeError("v3 room ephemeral manager is closed");
			return bindChannel(target, "redirect");
		},
		onRollover,
		publishEphemeral(input: EphemeralPublishInput): Promise<boolean> {
			if (isClosed || activeChannel === undefined) return Promise.resolve(false);
			const targetChannel = activeChannel;
			const targetGeneration = bindingGeneration;
			if (isClosed || activeChannel !== targetChannel || bindingGeneration !== targetGeneration) {
				return Promise.resolve(false);
			}
			return targetChannel.publish(input);
		},
		publishEphemeralTo(recipients: readonly string[], input: EphemeralPublishInput): Promise<boolean> {
			if (isClosed || activeChannel === undefined) return Promise.resolve(false);
			const targetChannel = activeChannel;
			const targetGeneration = bindingGeneration;
			if (isClosed || activeChannel !== targetChannel || bindingGeneration !== targetGeneration) {
				return Promise.resolve(false);
			}
			return targetChannel.publishTo(recipients, input);
		},
		subscribeEphemeral(listener: (frame: DeliveredEphemeralFrame) => void): () => void {
			if (isClosed) throw new TypeError("v3 room ephemeral manager is closed");
			if (typeof listener !== "function") throw new TypeError("ephemeral subscriber must be a function");
			subscribers.add(listener);
			return () => {
				subscribers.delete(listener);
			};
		},
		channel: () => (isClosed ? undefined : activeChannel),
		generation: () => bindingGeneration,
		closed: () => isClosed,
		stats(): EphemeralStats {
			const live = isClosed ? undefined : activeChannel?.stats();
			return Object.freeze({
				authorityMismatch: retiredCounters.authorityMismatch + (live?.authorityMismatch ?? 0),
				delivered: retiredCounters.delivered + (live?.delivered ?? 0),
				dropped: retiredCounters.dropped + (live?.dropped ?? 0),
				localSequencedKeys: live?.localSequencedKeys ?? 0,
				malformed: retiredCounters.malformed + (live?.malformed ?? 0),
				overLimit: retiredCounters.overLimit + (live?.overLimit ?? 0),
				published: retiredCounters.published + (live?.published ?? 0),
				rateLimited: retiredCounters.rateLimited + (live?.rateLimited ?? 0),
				received: retiredCounters.received + (live?.received ?? 0),
				remoteSequencedKeys: live?.remoteSequencedKeys ?? 0,
				sequencedKeys: live?.sequencedKeys ?? 0,
				sequencedSenders: live?.sequencedSenders ?? 0,
				stale: retiredCounters.stale + (live?.stale ?? 0),
				subscriberFailures: retiredCounters.subscriberFailures + (live?.subscriberFailures ?? 0),
				unauthorized: retiredCounters.unauthorized + (live?.unauthorized ?? 0),
				writerBuckets: live?.writerBuckets ?? 0,
			});
		},
		authorizedPeers: () => (isClosed || activeChannel === undefined ? [] : activeChannel.authorizedPeers()),
		authorityGeneration: () => (isClosed ? undefined : activeChannel?.authorityGeneration?.()),
		maxEnvelopeBytes: (deliveryClass: EphemeralDeliveryClass) =>
			isClosed ? undefined : activeChannel?.maxEnvelopeBytes?.(deliveryClass),
		wrapRolloverHooks(hooks: V3RoomRolloverHooks = {}): V3RoomRolloverHooks {
			return Object.freeze({
				...hooks,
				onRollover: (event: V3RoomRolloverEvent): void => {
					onRollover(event.successorEpoch);
					hooks.onRollover?.(event);
				},
			});
		},
		wrapSuccessorDeliveryHooks(hooks: V3RoomSuccessorDeliveryHooks = {}): V3RoomSuccessorDeliveryHooks {
			return Object.freeze({
				...hooks,
				onInstalled: (installedEpoch: number): void => {
					onRollover(installedEpoch);
					hooks.onInstalled?.(installedEpoch);
				},
			});
		},
		close(): void {
			if (isClosed) return;
			isClosed = true;
			const previousStop = stopAdoptions;
			stopAdoptions = undefined;
			activeRoom = undefined;
			subscribers.clear();
			if (previousStop !== undefined) {
				try {
					previousStop();
				} catch (error) {
					reportError(error);
				}
			}
			retireActiveChannel();
		},
	});
	return manager;
}

/**
 * Convenience helper: creates a `V3RoomEphemeralManager` and immediately binds it to `room`.
 * @param room - Active v3 room session.
 * @param options - Ephemeral channel options (including optional `receiveRateLimit`).
 * @param hooks - Optional rebind / error hooks.
 * @returns The opened ephemeral manager.
 */
export function openEphemeralChannel(
	room: V3RoomEphemeralRoom,
	options: EphemeralChannelOptions,
	hooks: Omit<V3RoomEphemeralManagerOptions, "options"> = {}
): V3RoomEphemeralManager {
	const manager = createV3RoomEphemeralManager({ options, ...hooks });
	manager.openEphemeralChannel(room);
	return manager;
}

/**
 * Publishes an ephemeral frame through `manager`.
 * @param manager - Active v3 room ephemeral manager.
 * @param input - Delivery class, key, and payload.
 * @returns Whether the frame was accepted for transmission.
 */
export function publishEphemeral(manager: V3RoomEphemeralManager, input: EphemeralPublishInput): Promise<boolean> {
	return manager.publishEphemeral(input);
}

/**
 * Subscribes to delivered ephemeral frames through `manager`.
 * @param manager - Active v3 room ephemeral manager.
 * @param listener - Callback receiving delivered frames across rollovers and redirects.
 * @returns Idempotent unsubscribe function.
 */
export function subscribeEphemeral(
	manager: V3RoomEphemeralManager,
	listener: (frame: DeliveredEphemeralFrame) => void
): () => void {
	return manager.subscribeEphemeral(listener);
}
