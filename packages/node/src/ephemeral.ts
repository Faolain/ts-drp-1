import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, concatBytes } from "@noble/hashes/utils";
import {
	createEphemeralChannel,
	type EphemeralChannel,
	type EphemeralChannelOptions,
	type EphemeralIngress,
	type EphemeralReceiveRateLimit,
	type EphemeralTransportPort,
	inspectEphemeralDeliveryClass,
} from "@ts-drp/ephemeral";
import {
	type DRPUnreliableWebRtcOwner,
	type DRPUnreliableWebRtcRoute,
	type DRPUnreliableWebRtcSnapshot,
	isDirectMessageProtocol,
} from "@ts-drp/network";
import { type DRPNetworkNode, Message, MessageType } from "@ts-drp/types";

const EPHEMERAL_TOPIC_DOMAIN = new TextEncoder().encode("ts-drp-ephemeral-topic-v1\u0000");
const EPHEMERAL_TRANSPORT_MAX_BYTES = 65_536;
const RECONCILE_REFRESH_INTERVAL_MS = 1_000;

interface ObjectRegistration {
	readonly channel: EphemeralChannel;
	readonly options: EphemeralChannelOptions;
	readonly rawRoute: DRPUnreliableWebRtcRoute | undefined;
	reconcileRaw(): void;
}

interface TopicRegistration {
	listener: ((ingress: EphemeralIngress) => void) | undefined;
}

/** Live v3 authorization projected from accepted durable room history. */
export interface EphemeralAuthorizationProvider {
	authorForPeer(peerId: string): string | undefined;
	currentAuthority():
		| Readonly<{
				readonly aclDigest: string;
				readonly anchorDigest: string;
				readonly epoch: number;
				readonly objectId: string;
		  }>
		| undefined;
	isCurrentWriter(author: string): boolean;
}

/** Owns the private network boundary behind DRPNode.openEphemeral. */
export class NodeEphemeralAdapter {
	readonly #byObject = new Map<string, ObjectRegistration>();
	readonly #byTopic = new Map<string, TopicRegistration>();
	readonly #networkNode: DRPNetworkNode;
	readonly #unreliableWebRtcOwner: DRPUnreliableWebRtcOwner | null;

	/**
	 * Create one adapter for one node instance.
	 * @param networkNode Exact signed network boundary.
	 * @param unreliableWebRtcOwner Narrow raw owner available only on the default network implementation.
	 */
	constructor(networkNode: DRPNetworkNode, unreliableWebRtcOwner: DRPUnreliableWebRtcOwner | null) {
		this.#networkNode = networkNode;
		this.#unreliableWebRtcOwner = unreliableWebRtcOwner;
	}

	/** Close every active channel before node shutdown. */
	closeAll(): void {
		let failure: unknown;
		for (const { channel } of [...this.#byObject.values()]) {
			try {
				channel.close();
			} catch (error) {
				failure ??= error;
			}
		}
		try {
			this.#unreliableWebRtcOwner?.close();
		} catch (error) {
			failure ??= error;
		}
		if (failure !== undefined) throw failure;
	}

	/**
	 * Close the channel whose durable object is leaving this node.
	 * @param objectId Durable object identity.
	 */
	close(objectId: string): void {
		this.#byObject.get(objectId)?.channel.close();
	}

	/**
	 * Read detached raw WebRTC evidence for one active authorized object.
	 * @param objectId Durable v3 room identity.
	 * @returns Current raw owner snapshot, or undefined outside an active v3 route.
	 */
	unreliableWebRtcSnapshot(objectId: string): DRPUnreliableWebRtcSnapshot | undefined {
		return this.#byObject.get(objectId)?.rawRoute?.snapshot();
	}

	/**
	 * Open one channel from an authenticated peer-to-author roster and current writer projection.
	 * @param objectId Durable v3 room identity.
	 * @param provider Live authorization projected from accepted durable vertices.
	 * @param options Closed channel limits.
	 * @returns The existing identically-configured channel or a newly activated one.
	 */
	openAuthorized(
		objectId: string,
		provider: EphemeralAuthorizationProvider,
		options: EphemeralChannelOptions
	): EphemeralChannel {
		const optionKeys = Object.keys(options);
		if (
			!Object.hasOwn(options, "maxMessageBytes") ||
			!Object.hasOwn(options, "maxSequencedKeys") ||
			!Object.hasOwn(options, "maxSequencedSenders") ||
			!optionKeys.every(
				(key) =>
					key === "maxMessageBytes" ||
					key === "maxSequencedKeys" ||
					key === "maxSequencedSenders" ||
					key === "receiveRateLimit" ||
					key === "wireVersion"
			)
		) {
			throw new TypeError("ephemeral channel options differ");
		}
		if (options.wireVersion !== undefined && options.wireVersion !== 3 && options.wireVersion !== 4) {
			throw new TypeError("ephemeral channel options differ");
		}
		const existing = this.#byObject.get(objectId);
		if (existing !== undefined) {
			if (
				existing.options.maxMessageBytes !== options.maxMessageBytes ||
				existing.options.maxSequencedKeys !== options.maxSequencedKeys ||
				existing.options.maxSequencedSenders !== options.maxSequencedSenders ||
				!sameReceiveRateLimit(existing.options.receiveRateLimit, options.receiveRateLimit) ||
				(existing.options.wireVersion ?? 3) !== (options.wireVersion ?? 3)
			) {
				throw new Error("ephemeral channel options differ from the active object channel");
			}
			existing.reconcileRaw();
			return existing.channel;
		}
		const topic = ephemeralTopicFor(objectId);
		const registration: TopicRegistration = { listener: undefined };
		const rawRoute = this.#unreliableWebRtcOwner?.openUnreliableWebRtcRoute(topic);
		let unsubscribeRaw = (): void => undefined;
		let unsubscribeGroupPeers = (): void => undefined;
		let unsubscribePeerConnections = (): void => undefined;
		let unsubscribePeerDisconnects = (): void => undefined;
		let reconciledPeers = new Set<string>();
		let reconciledEpoch = -1;
		let reconciledAnchorDigest = "";
		let reconciledAclDigest = "";
		let lastReconcileAt = Number.NEGATIVE_INFINITY;
		const currentAuthority = (): ReturnType<EphemeralAuthorizationProvider["currentAuthority"]> => {
			const authority = provider.currentAuthority();
			return authority?.objectId === objectId ? authority : undefined;
		};
		const transportPeers = (): readonly string[] => {
			return [
				...new Set([
					...this.#networkNode.getAllPeers(),
					...this.#networkNode.getGroupPeers(topic),
					...(rawRoute?.linkPeerIds?.() ?? rawRoute?.snapshot().links.map(({ peerId }) => peerId) ?? []),
				]),
			];
		};
		const authorizedPeers = (): readonly string[] => {
			if (currentAuthority() === undefined) return [];
			return transportPeers()
				.filter((peerId) => {
					const author = provider.authorForPeer(peerId);
					return author !== undefined && provider.isCurrentWriter(author);
				})
				.sort();
		};
		const reconcileRaw = (): void => {
			if (rawRoute === undefined) return;
			lastReconcileAt = globalThis.performance.now();
			const authority = currentAuthority();
			if (authority === undefined) {
				reconciledPeers.clear();
				reconciledEpoch = -1;
				reconciledAnchorDigest = "";
				reconciledAclDigest = "";
				return;
			}
			const peers = authorizedPeers();
			reconciledEpoch = authority.epoch;
			reconciledAnchorDigest = authority.anchorDigest;
			reconciledAclDigest = authority.aclDigest;
			if (peers.length === 0) {
				reconciledPeers.clear();
				return;
			}
			reconciledPeers = new Set(peers);
			void rawRoute.reconcile(peers).catch(() => undefined);
		};
		const nativeTransport: EphemeralTransportPort &
			EphemeralAuthorizationProvider & {
				onPeerDisconnect(listener: (peerId: string) => void): () => void;
			} = {
			authorizedPeers,
			authorForPeer: (peerId: string): string | undefined => provider.authorForPeer(peerId),
			currentAuthority,
			isCurrentWriter: (author: string): boolean => provider.isCurrentWriter(author),
			onPeerDisconnect: (listener: (peerId: string) => void): (() => void) => {
				const subscribe = this.#networkNode.subscribeToPeerDisconnects;
				return subscribe === undefined ? (): void => undefined : subscribe.call(this.#networkNode, listener);
			},
			localPeerId: this.#networkNode.peerId,
			maxEnvelopeBytes: (deliveryClass): number =>
				deliveryClass === "reliable-unordered" ? EPHEMERAL_TRANSPORT_MAX_BYTES : (rawRoute?.maxPayloadBytes ?? 0),
			isAuthorized: (sender): boolean => {
				if (currentAuthority() === undefined) return false;
				const author = provider.authorForPeer(sender);
				return author !== undefined && transportPeers().includes(sender) && provider.isCurrentWriter(author);
			},
			onMessage: (listener): (() => void) => {
				registration.listener = (ingress): void => {
					const deliveryClass = inspectEphemeralDeliveryClass(ingress.bytes);
					if (deliveryClass !== undefined && deliveryClass !== "reliable-unordered") {
						return;
					}
					listener(ingress);
				};
				unsubscribeRaw =
					rawRoute?.onMessage((ingress): void => {
						const deliveryClass = inspectEphemeralDeliveryClass(ingress.bytes);
						if (deliveryClass === "reliable-unordered") return;
						listener(ingress);
						const authority = currentAuthority();
						const authorityChanged =
							authority === undefined
								? reconciledEpoch !== -1
								: authority.epoch !== reconciledEpoch ||
									authority.anchorDigest !== reconciledAnchorDigest ||
									authority.aclDigest !== reconciledAclDigest;
						if (authorityChanged) {
							reconcileRaw();
						} else if (!reconciledPeers.has(ingress.sender)) {
							const author = provider.authorForPeer(ingress.sender);
							if (author !== undefined && provider.isCurrentWriter(author)) {
								reconcileRaw();
							}
						} else if (globalThis.performance.now() - lastReconcileAt >= RECONCILE_REFRESH_INTERVAL_MS) {
							reconcileRaw();
						}
					}) ?? ((): void => undefined);
				return (): void => {
					registration.listener = undefined;
					unsubscribeRaw();
					unsubscribeRaw = (): void => undefined;
				};
			},
			restartUnreliable: (): Promise<void> => rawRoute?.restart() ?? Promise.resolve(),
			send: async (input): Promise<boolean> => {
				const authorized = authorizedPeers();
				const recipients = input.recipients === "all" ? authorized : input.recipients;
				if (input.recipients !== "all" && !recipients.every((peerId) => authorized.includes(peerId))) return false;
				if (input.class === "reliable-unordered") {
					return this.#sendDirect(topic, input.bytes, recipients, input.signal);
				}
				if (recipients.length === 0) return false;
				if (rawRoute === undefined) return false;
				if (authorized.some((peerId) => !reconciledPeers.has(peerId))) {
					reconcileRaw();
				}
				if (input.recipients === "all" && recipients.length > 1) {
					const results = await Promise.all(recipients.map((peerId) => rawRoute.send([peerId], input.bytes)));
					return results.some(Boolean);
				}
				return rawRoute.send(recipients, input.bytes);
			},
			close: (): void => {
				try {
					unsubscribeRaw();
					unsubscribeGroupPeers();
					unsubscribePeerConnections();
					unsubscribePeerDisconnects();
					reconciledPeers.clear();
					rawRoute?.close();
					this.#networkNode.unsubscribe(topic);
				} finally {
					this.#byObject.delete(objectId);
					this.#byTopic.delete(topic);
				}
			},
		};
		const channel = createEphemeralChannel(nativeTransport, options);
		this.#byObject.set(objectId, {
			channel,
			options: {
				maxMessageBytes: options.maxMessageBytes,
				maxSequencedKeys: options.maxSequencedKeys,
				maxSequencedSenders: options.maxSequencedSenders,
				...(options.receiveRateLimit === undefined ? {} : { receiveRateLimit: { ...options.receiveRateLimit } }),
				...(options.wireVersion === undefined ? {} : { wireVersion: options.wireVersion }),
			},
			rawRoute,
			reconcileRaw,
		});
		this.#byTopic.set(topic, registration);
		try {
			this.#networkNode.subscribe(topic);
			if (rawRoute !== undefined) {
				const subscribeGroupPeers = this.#networkNode.subscribeToGroupPeerChanges;
				if (typeof subscribeGroupPeers === "function") {
					unsubscribeGroupPeers = subscribeGroupPeers.call(this.#networkNode, (change): void => {
						if (change.topic === topic) reconcileRaw();
					});
				}
				const subscribePeerConnections = this.#networkNode.subscribeToPeerConnections;
				if (typeof subscribePeerConnections === "function") {
					unsubscribePeerConnections = subscribePeerConnections.call(this.#networkNode, reconcileRaw);
				}
				const subscribePeerDisconnects = this.#networkNode.subscribeToPeerDisconnects;
				if (typeof subscribePeerDisconnects === "function") {
					unsubscribePeerDisconnects = subscribePeerDisconnects.call(this.#networkNode, (peerId): void => {
						reconciledPeers.delete(peerId);
					});
				}
				reconcileRaw();
			}
		} catch (error) {
			channel.close();
			throw error;
		}
		return channel;
	}

	/**
	 * Claim exact signed custom ingress owned by an active channel.
	 * @param message Attributed network message.
	 * @returns Whether this adapter owns the message.
	 */
	route(message: Message): boolean {
		if (message.type !== MessageType.MESSAGE_TYPE_CUSTOM) return false;
		const gossipTopic = this.#networkNode.gossipTopicFor(message);
		const selectedTopic = message.objectId;
		const registration = this.#byTopic.get(selectedTopic);
		if (registration === undefined) return false;
		const evidence = this.#networkNode.claimIngressEvidence?.(message);
		if (evidence === undefined || evidence.message.data.byteLength > EPHEMERAL_TRANSPORT_MAX_BYTES) {
			return true;
		}
		const transport = evidence.transport;
		if (gossipTopic !== undefined) {
			if (
				transport.kind !== "signed-gossip" ||
				transport.topic !== selectedTopic ||
				transport.sender !== evidence.message.sender
			) {
				return true;
			}
		} else if (
			transport.kind !== "authenticated-stream" ||
			!isDirectMessageProtocol(transport.protocol) ||
			transport.sender !== evidence.message.sender
		) {
			return true;
		}
		registration.listener?.({ bytes: evidence.message.data.slice(), sender: evidence.message.sender });
		return true;
	}

	async #sendDirect(
		topic: string,
		bytes: Uint8Array,
		peers: readonly string[],
		signal?: AbortSignal
	): Promise<boolean> {
		if (bytes.byteLength > EPHEMERAL_TRANSPORT_MAX_BYTES || peers.length === 0) return false;
		const message = Message.create({
			data: bytes.slice(),
			objectId: topic,
			sender: this.#networkNode.peerId,
			type: MessageType.MESSAGE_TYPE_CUSTOM,
		});
		const results = await Promise.allSettled(
			peers.map(async (peerId) => this.#networkNode.sendMessage(peerId, message, { signal }))
		);
		return results.every(({ status }) => status === "fulfilled");
	}
}

function sameReceiveRateLimit(
	left: EphemeralReceiveRateLimit | undefined,
	right: EphemeralReceiveRateLimit | undefined
): boolean {
	if (left === right) return true;
	if (left === undefined || right === undefined) return false;
	return (
		left.messagesPerSecond === right.messagesPerSecond &&
		left.burstMessages === right.burstMessages &&
		left.bytesPerSecond === right.bytesPerSecond &&
		left.burstBytes === right.burstBytes
	);
}

function ephemeralTopicFor(objectId: string): string {
	return `/ts-drp/ephemeral/1/${bytesToHex(sha256(concatBytes(EPHEMERAL_TOPIC_DOMAIN, new TextEncoder().encode(objectId))))}`;
}
