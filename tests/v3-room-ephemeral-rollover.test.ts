import {
	createEphemeralChannel,
	decodeEntityDeltaBatch,
	type DeliveredEphemeralFrame,
	encodeEntityDeltaBatch,
	type EphemeralChannel,
	type EphemeralChannelOptions,
	type EphemeralIngress,
	type EphemeralTransportPort,
	type EphemeralTransportSendInput,
} from "@ts-drp/ephemeral";
import {
	bindV3RoomWorkerEphemeral,
	createV3RoomEphemeralManager,
	openEphemeralChannel,
	publishEphemeral,
	subscribeEphemeral,
	type V3RoomEphemeralRoom,
} from "@ts-drp/example-v3-room";
import { describe, expect, it } from "vitest";

import { NodeEphemeralAdapter } from "../packages/node/src/ephemeral.js";
import {
	call,
	defineRoomWorkerContract,
	latest,
	RoomWorkerClosed,
	RoomWorkerCrashed,
	type RoomWorkerPort,
} from "../packages/room-worker/src/index.js";
import { createRoomWorkerClient } from "../packages/room-worker/src/page.js";
import { createRoomWorkerServer, defineRoomWorkerApp } from "../packages/room-worker/src/worker.js";

interface Authority {
	readonly aclDigest: string;
	readonly anchorDigest: string;
	readonly epoch: number;
	readonly objectId: string;
}

function digestHex(seed: number): string {
	const bytes = new Uint8Array(32);
	for (let index = 0; index < 32; index += 1) {
		bytes[index] = (seed * 37 + index * 19 + 11) & 0xff;
	}
	return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

function authorityAt(objectId: string, epoch: number): Authority {
	return Object.freeze({
		aclDigest: digestHex(epoch * 13 + 1),
		anchorDigest: digestHex(epoch * 13 + 2),
		epoch,
		objectId,
	});
}

interface PairedPeerHarness {
	readonly peerId: string;
	readonly room: V3RoomEphemeralRoom;
	readonly unreliableSent: number;
	readonly reliableSent: number;
	setAuthority(next: Authority): void;
	setRawUnreliableAvailable(available: boolean): void;
	emitAdopted(epoch: number): void;
	createSuccessorRoom(nextObjectId: string, nextEpoch: number): PairedPeerHarness;
	holdUnreliable(): () => void;
	sentCounts(): Readonly<{ reliable: number; unreliable: number }>;
	deliveredCount(): number;
	activeChannel(): EphemeralChannel | undefined;
}

interface PairedNetwork {
	readonly creator: PairedPeerHarness;
	readonly writer: PairedPeerHarness;
	readonly transportSentLog: Array<{
		readonly from: string;
		readonly sessionId: string;
		readonly class: EphemeralTransportSendInput["class"];
		readonly bytes: Uint8Array;
	}>;
	closeAll(): void;
}

function createPairedAuthorityNetwork(initialObjectId = "fps-v3-room-1"): PairedNetwork {
	const roster = new Map<string, string>([
		["peer-creator", "author-creator"],
		["peer-writer", "author-writer"],
	]);
	const writers = new Set<string>(["author-creator", "author-writer"]);
	const transportSentLog: PairedNetwork["transportSentLog"] = [];
	const allChannels: EphemeralChannel[] = [];
	const ingressByPeer = new Map<string, Map<string, (ingress: EphemeralIngress) => void>>();

	const registerIngress = (
		objectId: string,
		peerId: string,
		listener: (ingress: EphemeralIngress) => void
	): (() => void) => {
		let byPeer = ingressByPeer.get(objectId);
		if (byPeer === undefined) {
			byPeer = new Map();
			ingressByPeer.set(objectId, byPeer);
		}
		byPeer.set(peerId, listener);
		return () => {
			if (byPeer.get(peerId) === listener) byPeer.delete(peerId);
		};
	};

	const makePeer = (peerId: string, objectId: string, initialEpoch: number): PairedPeerHarness => {
		let authority = authorityAt(objectId, initialEpoch);
		let rawAvailable = true;
		let currentChannel: EphemeralChannel | undefined;
		let reliableCount = 0;
		let unreliableCount = 0;
		let delivered = 0;
		let unreliableGate: Promise<void> | undefined;
		let releaseUnreliableGate: (() => void) | undefined;
		const adoptionListeners = new Set<(adopted: Readonly<{ epoch: number; source: "retry" }>) => void>();

		const openEphemeral = (options: EphemeralChannelOptions): EphemeralChannel => {
			if (currentChannel !== undefined) return currentChannel;
			const port = {
				authorForPeer: (peer: string): string | undefined => roster.get(peer),
				authorizedPeers: (): readonly string[] => [...roster.keys()].filter((peer) => peer !== peerId).sort(),
				currentAuthority: (): Authority => ({ ...authority }),
				isAuthorized: (sender: string): boolean => {
					const author = roster.get(sender);
					return author !== undefined && writers.has(author);
				},
				isCurrentWriter: (author: string): boolean => writers.has(author),
				localPeerId: peerId,
				maxEnvelopeBytes: (deliveryClass: EphemeralTransportSendInput["class"]): number =>
					deliveryClass === "reliable-unordered" ? 65_536 : rawAvailable ? 1_200 : 0,
				onMessage: (listener: (ingress: EphemeralIngress) => void): (() => void) =>
					registerIngress(objectId, peerId, (ingress) => {
						delivered += 1;
						listener(ingress);
					}),
				onPeerDisconnect: (): (() => void) => (): void => undefined,
				send: async (input: EphemeralTransportSendInput): Promise<boolean> => {
					if (input.class !== "reliable-unordered" && !rawAvailable) {
						return false;
					}
					if (input.class !== "reliable-unordered" && unreliableGate !== undefined) {
						await unreliableGate;
					}
					if (input.class === "reliable-unordered") reliableCount += 1;
					else unreliableCount += 1;
					transportSentLog.push({
						from: peerId,
						sessionId: objectId,
						class: input.class,
						bytes: input.bytes.slice(),
					});
					const recipients =
						input.recipients === "all" ? [...roster.keys()].filter((peer) => peer !== peerId) : [...input.recipients];
					const peersInRoom = ingressByPeer.get(objectId);
					for (const recipient of recipients) {
						peersInRoom?.get(recipient)?.({ bytes: input.bytes.slice(), sender: peerId });
					}
					return true;
				},
				close: (): void => {
					currentChannel = undefined;
				},
			} as unknown as EphemeralTransportPort;
			currentChannel = createEphemeralChannel(port, options);
			allChannels.push(currentChannel);
			return currentChannel;
		};

		const room: V3RoomEphemeralRoom = {
			objectId,
			authority: () => ({ epoch: authority.epoch, profileId: "settlement" }) as never,
			openEphemeral,
			onAdopted: (listener: (adopted: Readonly<{ epoch: number; source: "retry" }>) => void): (() => void) => {
				adoptionListeners.add(listener);
				return () => adoptionListeners.delete(listener);
			},
		};

		return {
			peerId,
			room,
			get unreliableSent(): number {
				return unreliableCount;
			},
			get reliableSent(): number {
				return reliableCount;
			},
			setAuthority: (next: Authority): void => {
				authority = next;
			},
			setRawUnreliableAvailable: (available: boolean): void => {
				rawAvailable = available;
			},
			emitAdopted: (epoch: number): void => {
				for (const listener of [...adoptionListeners]) listener(Object.freeze({ epoch, source: "retry" as const }));
			},
			createSuccessorRoom: (nextObjectId: string, nextEpoch: number): PairedPeerHarness =>
				makePeer(peerId, nextObjectId, nextEpoch),
			holdUnreliable: (): (() => void) => {
				unreliableGate = new Promise<void>((resolve) => {
					releaseUnreliableGate = resolve;
				});
				return () => {
					const release = releaseUnreliableGate;
					unreliableGate = undefined;
					releaseUnreliableGate = undefined;
					release?.();
				};
			},
			sentCounts: () => Object.freeze({ reliable: reliableCount, unreliable: unreliableCount }),
			deliveredCount: () => delivered,
			activeChannel: () => currentChannel,
		};
	};

	const creator = makePeer("peer-creator", initialObjectId, 0);
	const writer = makePeer("peer-writer", initialObjectId, 0);
	return {
		creator,
		writer,
		transportSentLog,
		closeAll: (): void => {
			for (const channel of allChannels.splice(0)) channel.close();
		},
	};
}

function asPort(port: MessagePort): RoomWorkerPort {
	port.start();
	return port as unknown as RoomWorkerPort;
}

function percentile(sorted: readonly number[], p: number): number {
	if (sorted.length === 0) return 0;
	const index = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
	return sorted[index] ?? 0;
}

describe("v3-room ephemeral manager: rollover continuity, successor redirect, worker proxy, and 128 Hz FPS benchmark", () => {
	it("maintains uninterrupted subscriptions across >=3 epoch rollovers, redirects cleanly, enforces no silent reliable fallback, and obeys G4 close", async () => {
		const net = createPairedAuthorityNetwork("room-rollover-1");
		const options: EphemeralChannelOptions = {
			maxMessageBytes: 1_024,
			maxSequencedKeys: 8,
			maxSequencedSenders: 4,
			receiveRateLimit: { messagesPerSecond: 256, burstMessages: 64 },
		};
		const creatorMgr = openEphemeralChannel(net.creator.room, options);
		const writerMgr = createV3RoomEphemeralManager({ options });
		writerMgr.openEphemeralChannel(net.writer.room);

		const creatorFrames: DeliveredEphemeralFrame[] = [];
		const writerFrames: DeliveredEphemeralFrame[] = [];
		const unsubCreator = subscribeEphemeral(creatorMgr, (frame) => creatorFrames.push(frame));
		const unsubWriter = writerMgr.subscribeEphemeral((frame) => writerFrames.push(frame));

		// Wire rollover + successor delivery hooks to ensure automatic reconciliation never duplicates listeners.
		let hookRolloverCount = 0;
		let hookInstalledCount = 0;
		const rolloverHooks = creatorMgr.wrapRolloverHooks({
			onRollover: () => {
				hookRolloverCount += 1;
			},
		});
		const deliveryHooks = writerMgr.wrapSuccessorDeliveryHooks({
			onInstalled: () => {
				hookInstalledCount += 1;
			},
		});

		try {
			let expectedOnCreator = 0;
			let expectedOnWriter = 0;
			const exchange = async (tag: number): Promise<void> => {
				const cOk = await publishEphemeral(creatorMgr, {
					class: "unreliable-sequenced",
					key: "move",
					payload: Uint8Array.of(tag, 1),
				});
				const wOk = await writerMgr.publishEphemeral({
					class: "unreliable-sequenced",
					key: "move",
					payload: Uint8Array.of(tag, 2),
				});
				expect(cOk).toBe(true);
				expect(wOk).toBe(true);
				expectedOnWriter += 1;
				expectedOnCreator += 1;
				expect(writerFrames).toHaveLength(expectedOnWriter);
				expect(creatorFrames).toHaveLength(expectedOnCreator);
			};

			await exchange(0);

			// 4 epoch rollovers (0 -> 1 -> 2 -> 3 -> 4), testing creator-ahead adjacent window + member install each time.
			for (let nextEpoch = 1; nextEpoch <= 4; nextEpoch += 1) {
				net.creator.setAuthority(authorityAt("room-rollover-1", nextEpoch));
				net.creator.emitAdopted(nextEpoch);
				rolloverHooks.onRollover?.({
					epoch: nextEpoch - 1,
					successorEpoch: nextEpoch,
					trigger: "budget",
					moves: 7,
					weight: 0,
					ms: 5,
				});
				// Creator is on nextEpoch, writer is still on nextEpoch - 1 (adjacent authority window).
				await exchange(nextEpoch * 10 + 1);

				net.writer.setAuthority(authorityAt("room-rollover-1", nextEpoch));
				deliveryHooks.onInstalled?.(nextEpoch);
				// Both on nextEpoch.
				await exchange(nextEpoch * 10 + 2);
			}

			expect(hookRolloverCount).toBe(4);
			expect(hookInstalledCount).toBe(4);
			expect(creatorMgr.stats().authorityMismatch).toBe(0);
			expect(writerMgr.stats().authorityMismatch).toBe(0);
			expect(creatorFrames).toHaveLength(9);
			expect(writerFrames).toHaveLength(9);

			// Successor redirect to a new room session: retired channel closes immediately, no stale sends or duplicate callbacks.
			const retiredCreatorChannel = creatorMgr.channel();
			const retiredWriterChannel = writerMgr.channel();
			const successorCreator = net.creator.createSuccessorRoom("room-rollover-2", 5);
			const successorWriter = net.writer.createSuccessorRoom("room-rollover-2", 5);
			const sendsBeforeRedirect = net.transportSentLog.filter((entry) => entry.sessionId === "room-rollover-1").length;

			creatorMgr.redirect(successorCreator.room);
			writerMgr.redirect(successorWriter.room);

			expect(creatorMgr.channel()).not.toBe(retiredCreatorChannel);
			expect(writerMgr.channel()).not.toBe(retiredWriterChannel);

			// Publishing on retired channels directly must return false (closed) and emit zero wire bytes.
			expect(
				await retiredCreatorChannel.publish({
					class: "unreliable-sequenced",
					key: "move",
					payload: Uint8Array.of(99),
				})
			).toBe(false);
			expect(net.transportSentLog.filter((entry) => entry.sessionId === "room-rollover-1")).toHaveLength(
				sendsBeforeRedirect
			);

			// Publishing through the manager routes exclusively to the successor session with zero duplicate callbacks.
			expect(
				await creatorMgr.publishEphemeral({
					class: "unreliable-sequenced",
					key: "move",
					payload: Uint8Array.of(55),
				})
			).toBe(true);
			expect(writerFrames).toHaveLength(10);
			expect(writerFrames.at(-1)?.payload).toEqual(Uint8Array.of(55));
			expect(net.transportSentLog.filter((entry) => entry.sessionId === "room-rollover-1")).toHaveLength(
				sendsBeforeRedirect
			);

			// No silent reliable fallback when unreliable WebRTC transport is unavailable.
			successorCreator.setRawUnreliableAvailable(false);
			const reliableBefore = successorCreator.sentCounts().reliable;
			expect(
				await creatorMgr.publishEphemeral({
					class: "unreliable-sequenced",
					key: "move",
					payload: Uint8Array.of(77),
				})
			).toBe(false);
			expect(successorCreator.sentCounts().reliable).toBe(reliableBefore);

			// G4 terminal close: closes active channel, refuses publishes, and permanently refuses resurrection.
			creatorMgr.close();
			expect(creatorMgr.closed()).toBe(true);
			expect(creatorMgr.channel()).toBeUndefined();
			expect(
				await creatorMgr.publishEphemeral({
					class: "reliable-unordered",
					key: null,
					payload: Uint8Array.of(88),
				})
			).toBe(false);
			expect(() => creatorMgr.openEphemeralChannel(successorCreator.room)).toThrow(TypeError);
			expect(() => creatorMgr.redirect(successorCreator.room)).toThrow(TypeError);
			expect(() => creatorMgr.subscribeEphemeral(() => undefined)).toThrow(TypeError);
		} finally {
			unsubCreator();
			unsubWriter();
			creatorMgr.close();
			writerMgr.close();
			net.closeAll();
		}
	});

	it("passes configurable receiveRateLimit cleanly through NodeEphemeralAdapter.openAuthorized", () => {
		const fakeNetwork = {
			peerId: "peer-local",
			getAllPeers: (): string[] => ["peer-remote"],
			getGroupPeers: (): string[] => ["peer-remote"],
			subscribe: (): undefined => undefined,
			unsubscribe: (): undefined => undefined,
			sendMessage: (): Promise<undefined> => Promise.resolve(undefined),
		};
		const adapter = new NodeEphemeralAdapter(fakeNetwork as never, null);
		const provider = {
			authorForPeer: (peerId: string): "author-remote" | "author-local" =>
				peerId === "peer-remote" ? "author-remote" : "author-local",
			currentAuthority: (): Authority => authorityAt("node-fps-room", 0),
			isCurrentWriter: (): boolean => true,
		};
		const fpsOptions: EphemeralChannelOptions = {
			maxMessageBytes: 1_024,
			maxSequencedKeys: 8,
			maxSequencedSenders: 4,
			receiveRateLimit: { messagesPerSecond: 256, burstMessages: 64 },
		};
		const channel = adapter.openAuthorized("node-fps-room", provider, fpsOptions);
		try {
			// Identical options reuse the existing channel.
			expect(
				adapter.openAuthorized("node-fps-room", provider, {
					...fpsOptions,
					receiveRateLimit: { messagesPerSecond: 256, burstMessages: 64 },
				})
			).toBe(channel);
			// Different receiveRateLimit refuses.
			expect(() =>
				adapter.openAuthorized("node-fps-room", provider, {
					...fpsOptions,
					receiveRateLimit: { messagesPerSecond: 128, burstMessages: 64 },
				})
			).toThrow();
			// Unknown key still refuses with TypeError.
			expect(() =>
				adapter.openAuthorized("node-fps-room", provider, {
					...fpsOptions,
					extra: true,
				} as unknown as EphemeralChannelOptions)
			).toThrow(TypeError);
		} finally {
			channel.close();
		}
	});

	it("sustains 128 Hz unreliable-sequenced FPS movement/aim updates across an epoch rollover with bounded coalescing, 0 mismatches, and tight delivery latency", async () => {
		const net = createPairedAuthorityNetwork("fps-128hz-bench");
		const options: EphemeralChannelOptions = {
			maxMessageBytes: 1_024,
			maxSequencedKeys: 4,
			maxSequencedSenders: 4,
			receiveRateLimit: {
				messagesPerSecond: 256,
				burstMessages: 64,
				bytesPerSecond: 2_097_152,
				burstBytes: 524_288,
			},
		};
		const shooterMgr = openEphemeralChannel(net.creator.room, options);
		const observerMgr = openEphemeralChannel(net.writer.room, options);

		const sentAtBySeq = new Map<number, number>();
		const deliveryLatenciesMs: number[] = [];
		const receivedSeqs: number[] = [];
		let lastReceivedSeq = 0;

		const unsub = observerMgr.subscribeEphemeral((frame) => {
			const now = performance.now();
			const deltas = decodeEntityDeltaBatch(frame.payload);
			const seq = deltas[0]?.sequence ?? 0;
			const sentAt = sentAtBySeq.get(seq);
			if (sentAt !== undefined) deliveryLatenciesMs.push(now - sentAt);
			expect(seq).toBeGreaterThan(lastReceivedSeq);
			lastReceivedSeq = seq;
			receivedSeqs.push(seq);
		});

		try {
			// Part 1: Sustained 128 Hz cadence (~1 second = 128 ticks @ 7.8125 ms) crossing an epoch rollover at tick 64 (adopt) and tick 80 (install).
			const totalTicks = 128;
			const tickIntervalMs = 1_000 / 128;
			const startMs = performance.now();
			for (let tick = 1; tick <= totalTicks; tick += 1) {
				if (tick === 64) {
					net.creator.setAuthority(authorityAt("fps-128hz-bench", 1));
					net.creator.emitAdopted(1);
				}
				if (tick === 80) {
					net.writer.setAuthority(authorityAt("fps-128hz-bench", 1));
					observerMgr.onRollover(1);
				}
				const payload = encodeEntityDeltaBatch([{ entityId: 1, sequence: tick, x: tick * 2, y: tick }]);
				sentAtBySeq.set(tick, performance.now());
				const accepted = await shooterMgr.publishEphemeral({
					class: "unreliable-sequenced",
					key: "aim",
					payload,
				});
				expect(accepted).toBe(true);

				// Pace smoothly to ~128 Hz without busy-spinning.
				const targetMs = startMs + tick * tickIntervalMs;
				const remainingMs = targetMs - performance.now();
				if (remainingMs >= 2) {
					await new Promise((resolve) => setTimeout(resolve, Math.floor(remainingMs)));
				}
			}

			expect(receivedSeqs).toHaveLength(totalTicks);
			expect(observerMgr.stats().authorityMismatch).toBe(0);
			expect(observerMgr.stats().rateLimited).toBe(0);
			expect(observerMgr.stats().stale).toBe(0);
			expect(observerMgr.stats().malformed).toBe(0);

			const sortedLatencies = [...deliveryLatenciesMs].sort((a, b) => a - b);
			const p50 = percentile(sortedLatencies, 50);
			const p95 = percentile(sortedLatencies, 95);
			const p99 = percentile(sortedLatencies, 99);
			const maxLatency = sortedLatencies.at(-1) ?? 0;

			// Part 2: Backpressure burst at 128 Hz — immediate latest-wins coalescing bounds queued depth to 1 per key!
			const releaseHold = net.creator.holdUnreliable();
			const burstPromises: Array<Promise<boolean>> = [];
			const burstStart = totalTicks + 1;
			const burstCount = 32;
			for (let offset = 0; offset < burstCount; offset += 1) {
				const seq = burstStart + offset;
				const payload = encodeEntityDeltaBatch([{ entityId: 1, sequence: seq, x: seq * 2, y: seq }]);
				burstPromises.push(
					shooterMgr.publishEphemeral({
						class: "unreliable-sequenced",
						key: "aim",
						payload,
					})
				);
			}
			releaseHold();
			const burstResults = await Promise.all(burstPromises);
			// First frame was in-flight, frames 2..31 coalesced (dropped = 30), frame 32 transmitted!
			expect(burstResults[0]).toBe(true);
			expect(burstResults.slice(1, burstCount - 1)).toEqual(Array(burstCount - 2).fill(false));
			expect(burstResults[burstCount - 1]).toBe(true);
			expect(shooterMgr.stats().dropped).toBe(burstCount - 2);
			expect(receivedSeqs.at(-1)).toBe(burstStart + burstCount - 1);
			expect(observerMgr.stats().authorityMismatch).toBe(0);

			// Tight delivery latency assertions (in-process transport + full v3 authority encoding/decoding).
			expect(p95).toBeLessThan(15);
			expect(maxLatency).toBeLessThan(50);

			// Log benchmark telemetry for decision row evidence.
			console.info(
				`[FPS-128Hz-Bench] ticks=${totalTicks} delivered=${receivedSeqs.length} coalesced=${shooterMgr.stats().dropped} mismatches=${observerMgr.stats().authorityMismatch} rateLimited=${observerMgr.stats().rateLimited} latency_ms(p50=${p50.toFixed(3)},p95=${p95.toFixed(3)},p99=${p99.toFixed(3)},max=${maxLatency.toFixed(3)})`
			);
		} finally {
			unsub();
			shooterMgr.close();
			observerMgr.close();
			net.closeAll();
		}
	});

	it("bridges V3RoomEphemeralManager across @ts-drp/room-worker with copy-safe payloads and G4 refusal on close/crash", async () => {
		const net = createPairedAuthorityNetwork("worker-ephemeral-room");
		const options: EphemeralChannelOptions = {
			maxMessageBytes: 1_024,
			maxSequencedKeys: 4,
			maxSequencedSenders: 4,
			receiveRateLimit: { messagesPerSecond: 256, burstMessages: 64 },
		};
		const remotePeerMgr = openEphemeralChannel(net.writer.room, options);
		const remoteReceived: DeliveredEphemeralFrame[] = [];
		remotePeerMgr.subscribeEphemeral((frame) => remoteReceived.push(frame));

		const contract = defineRoomWorkerContract({
			name: "v3-ephemeral-worker-test",
			version: 1,
			commands: { rollover: call() },
			streams: { state: latest() },
			hooks: [],
		});
		const channel = new MessageChannel();
		let workerMgr: ReturnType<typeof openEphemeralChannel> | undefined;
		const app = defineRoomWorkerApp({
			contract,
			open(context) {
				workerMgr = openEphemeralChannel(net.creator.room, options);
				return {
					info: { room: "worker-ephemeral-room" },
					commands: {
						rollover: (nextEpoch: number): number => {
							net.creator.setAuthority(authorityAt("worker-ephemeral-room", nextEpoch));
							net.creator.emitAdopted(nextEpoch);
							return nextEpoch;
						},
					},
					ephemeral: bindV3RoomWorkerEphemeral(context, workerMgr),
					close: (): void => {
						workerMgr?.close();
					},
				};
			},
		});
		createRoomWorkerServer({ port: asPort(channel.port2), app });
		const client = createRoomWorkerClient<{
			rollover(epoch: number): Promise<number>;
			[name: string]: (...args: never[]) => unknown;
		}>({
			contract,
			port: asPort(channel.port1),
			init: {},
		});

		const pageReceived: Array<{ sender: string; payload: Uint8Array; sequence: number }> = [];
		try {
			await client.ready;
			const unsubPage = client.subscribeEphemeral((frame) => {
				pageReceived.push({ sender: frame.sender, payload: frame.payload, sequence: frame.sequence });
			});

			// Copy-safe publish from page -> worker -> remote peer.
			const callerPayload = Uint8Array.of(10, 20, 30, 40);
			const pubOk = await client.publishEphemeral({
				class: "unreliable-sequenced",
				key: "aim",
				payload: callerPayload,
			});
			expect(pubOk).toBe(true);
			// Caller buffer remains intact (copy-safe default).
			expect(Array.from(callerPayload)).toEqual([10, 20, 30, 40]);
			expect(remoteReceived).toHaveLength(1);
			expect(Array.from(remoteReceived[0].payload)).toEqual([10, 20, 30, 40]);

			// Rollover inside worker, then remote peer publishes back -> page receives across worker boundary.
			await client.call("rollover", 1);
			await remotePeerMgr.publishEphemeral({
				class: "unreliable-sequenced",
				key: "aim",
				payload: Uint8Array.of(99, 88),
			});
			await new Promise((resolve) => setTimeout(resolve, 25));
			expect(pageReceived).toHaveLength(1);
			expect(pageReceived[0].sender).toBe("peer-writer");
			expect(Array.from(pageReceived[0].payload)).toEqual([99, 88]);

			// Close worker -> G4 refusal on subsequent publish/send/subscribe, and no more frames delivered.
			unsubPage();
			await client.close();
			expect(workerMgr?.closed()).toBe(true);
			await expect(
				client.publishEphemeral({
					class: "unreliable-sequenced",
					key: "aim",
					payload: Uint8Array.of(1),
				})
			).rejects.toBeInstanceOf(RoomWorkerClosed);
			expect(() =>
				client.sendEphemeral({
					class: "unreliable-sequenced",
					key: "aim",
					payload: Uint8Array.of(1),
				})
			).toThrow(RoomWorkerClosed);
			expect(() => client.subscribeEphemeral(() => undefined)).toThrow(RoomWorkerClosed);

			// Separate crash check (G4 refusal on worker disconnect/crash).
			const crashChannel = new MessageChannel();
			createRoomWorkerServer({ port: asPort(crashChannel.port2), app });
			const crashClient = createRoomWorkerClient({ contract, port: asPort(crashChannel.port1), init: {} });
			await crashClient.ready;
			crashClient.crash("worker disconnected");
			await expect(
				crashClient.publishEphemeral({
					class: "unreliable-unordered",
					key: null,
					payload: Uint8Array.of(2),
				})
			).rejects.toBeInstanceOf(RoomWorkerCrashed);
			crashChannel.port1.close();
			crashChannel.port2.close();
		} finally {
			channel.port1.close();
			channel.port2.close();
			remotePeerMgr.close();
			net.closeAll();
		}
	});
});
