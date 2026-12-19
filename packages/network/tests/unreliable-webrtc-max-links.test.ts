import { createConnectionAdmissionController } from "../src/connection-budget.js";
import type { DRPNetworkNodeConfig } from "@ts-drp/types";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DRPNetworkNode } from "../src/node.js";
import {
	type AuthenticatedWebRtcConnection,
	type AuthenticatedWebRtcSignalingPort,
	createDRPUnreliableWebRtcOwner,
	DRP_UNRELIABLE_WEBRTC_DEFAULT_MAX_LINKS,
	DRP_UNRELIABLE_WEBRTC_MAX_LINKS_CEILING,
	resolveUnreliableWebRtcMaxLinks,
} from "../src/unreliable-webrtc.js";
import { resolveWebRtcConfiguration } from "../src/webrtc-configuration.js";

const RAW_LABEL = "ts-drp-ephemeral/1";
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

class FakeDataChannel extends EventTarget {
	binaryType: BinaryType = "arraybuffer";
	bufferedAmount = 0;
	readonly label: string;
	readonly maxRetransmits: number | null;
	readonly ordered: boolean;
	peer?: FakeDataChannel;
	readyState: RTCDataChannelState = "connecting";

	constructor(label: string, init: RTCDataChannelInit = {}) {
		super();
		this.label = label;
		this.ordered = init.ordered ?? true;
		this.maxRetransmits = init.maxRetransmits ?? null;
	}

	open(): void {
		if (this.readyState !== "connecting") return;
		this.readyState = "open";
		this.dispatchEvent(new Event("open"));
	}

	send(data: ArrayBuffer | ArrayBufferView): void {
		if (this.readyState !== "open") throw new Error("channel not open");
		const copy =
			data instanceof ArrayBuffer
				? data.slice(0)
				: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
		const target = this.peer;
		if (target === undefined || target.readyState !== "open") return;
		queueMicrotask(() => {
			if (target.readyState === "open") target.dispatchEvent(new MessageEvent("message", { data: copy }));
		});
	}

	close(): void {
		if (this.readyState === "closed") return;
		this.readyState = "closed";
		this.dispatchEvent(new Event("close"));
		const target = this.peer;
		if (target !== undefined && target.readyState !== "closed") {
			target.readyState = "closed";
			target.dispatchEvent(new Event("close"));
		}
	}
}

class FakePeerConnection extends EventTarget {
	static nextId = 1;
	static readonly registry = new Map<string, FakePeerConnection>();

	readonly #id = `pc-${String(FakePeerConnection.nextId++)}`;
	readonly channels: FakeDataChannel[] = [];
	connectionState: RTCPeerConnectionState = "new";
	iceGatheringState: RTCIceGatheringState = "new";
	localDescription: RTCSessionDescriptionInit | null = null;
	remoteDescription: RTCSessionDescriptionInit | null = null;
	sctp: { readonly maxMessageSize: number } | null = { maxMessageSize: 65_536 };
	#peer?: FakePeerConnection;

	constructor() {
		super();
		FakePeerConnection.registry.set(this.#id, this);
	}

	createDataChannel(label: string, init: RTCDataChannelInit = {}): FakeDataChannel {
		const channel = new FakeDataChannel(label, init);
		this.channels.push(channel);
		return channel;
	}

	createOffer(): Promise<RTCSessionDescriptionInit> {
		return Promise.resolve({ sdp: `v=0\r\na=pc:${this.#id}\r\n`, type: "offer" });
	}

	createAnswer(): Promise<RTCSessionDescriptionInit> {
		return Promise.resolve({ sdp: `v=0\r\na=pc:${this.#id}\r\n`, type: "answer" });
	}

	setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
		this.localDescription = description;
		this.iceGatheringState = "complete";
		queueMicrotask(() => {
			this.dispatchEvent(Object.assign(new Event("icecandidate"), { candidate: null }));
		});
		return Promise.resolve();
	}

	setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
		this.remoteDescription = description;
		const match = /a=pc:(pc-\d+)/u.exec(description.sdp ?? "");
		if (match !== null) {
			const remote = FakePeerConnection.registry.get(match[1]);
			if (remote !== undefined) {
				this.#peer = remote;
				remote.#peer = this;
				this.connectionState = "connected";
				remote.connectionState = "connected";
				this.#linkChannels();
			}
		}
		return Promise.resolve();
	}

	addIceCandidate(_candidate: RTCIceCandidateInit): Promise<void> {
		return Promise.resolve();
	}

	close(): void {
		if (this.connectionState === "closed") return;
		this.connectionState = "closed";
		for (const channel of this.channels) channel.close();
		this.dispatchEvent(new Event("connectionstatechange"));
	}

	#linkChannels(): void {
		const remote = this.#peer;
		if (remote === undefined) return;
		const initiator = this.channels.length > 0 ? this : remote;
		const acceptor = initiator === this ? remote : this;
		for (const outbound of initiator.channels) {
			if (outbound.peer !== undefined) continue;
			const inbound = new FakeDataChannel(outbound.label, {
				maxRetransmits: outbound.maxRetransmits ?? undefined,
				ordered: outbound.ordered,
			});
			outbound.peer = inbound;
			inbound.peer = outbound;
			acceptor.channels.push(inbound);
			queueMicrotask(() => {
				if (this.connectionState === "closed" || remote.connectionState === "closed") return;
				acceptor.dispatchEvent(Object.assign(new Event("datachannel"), { channel: inbound }));
				outbound.open();
				inbound.open();
			});
		}
	}
}

class FakeSignalingBus {
	readonly #endpoints = new Map<
		string,
		{
			readonly connections: AuthenticatedWebRtcConnection[];
			handler?(connection: AuthenticatedWebRtcConnection, request: Uint8Array): Promise<Uint8Array>;
		}
	>();
	#nextConnectionId = 1;

	createPort(peerId: string): AuthenticatedWebRtcSignalingPort {
		const endpoint: {
			readonly connections: AuthenticatedWebRtcConnection[];
			handler?: ((connection: AuthenticatedWebRtcConnection, request: Uint8Array) => Promise<Uint8Array>) | undefined;
		} = { connections: [] };
		this.#endpoints.set(peerId, endpoint);
		return Object.freeze({
			connections: (): readonly AuthenticatedWebRtcConnection[] => [...endpoint.connections],
			localPeerId: peerId,
			onRequest: (
				listener: (connection: AuthenticatedWebRtcConnection, request: Uint8Array) => Promise<Uint8Array>
			): (() => void) => {
				endpoint.handler = listener;
				return (): void => {
					if (endpoint.handler === listener) endpoint.handler = undefined;
				};
			},
		});
	}

	connect(leftPeerId: string, rightPeerId: string): void {
		const left = this.#endpoints.get(leftPeerId);
		const right = this.#endpoints.get(rightPeerId);
		if (left === undefined || right === undefined) throw new Error("missing endpoint");
		const id = `conn-${String(this.#nextConnectionId++).padStart(4, "0")}`;
		const leftClose = new Set<() => void>();
		const rightClose = new Set<() => void>();
		const leftConn: AuthenticatedWebRtcConnection = Object.freeze({
			exchange: async (request: Uint8Array): Promise<Uint8Array> => {
				if (right.handler === undefined) throw new Error("no remote handler");
				return right.handler(rightConn, request.slice());
			},
			generation: 1,
			id,
			onClose: (listener: () => void): (() => void) => {
				leftClose.add(listener);
				return (): void => {
					leftClose.delete(listener);
				};
			},
			remoteAddr: `/ip4/127.0.0.1/udp/40000/webrtc/p2p/${rightPeerId}`,
			remotePeerId: rightPeerId,
			transport: "webrtc",
		});
		const rightConn: AuthenticatedWebRtcConnection = Object.freeze({
			exchange: async (request: Uint8Array): Promise<Uint8Array> => {
				if (left.handler === undefined) throw new Error("no remote handler");
				return left.handler(leftConn, request.slice());
			},
			generation: 1,
			id,
			onClose: (listener: () => void): (() => void) => {
				rightClose.add(listener);
				return (): void => {
					rightClose.delete(listener);
				};
			},
			remoteAddr: `/ip4/127.0.0.1/udp/40000/webrtc/p2p/${leftPeerId}`,
			remotePeerId: leftPeerId,
			transport: "webrtc",
		});
		left.connections.push(leftConn);
		right.connections.push(rightConn);
	}
}

function makeOwner(
	bus: FakeSignalingBus,
	peerId: string,
	maxLinks?: number,
	reserveRawLink?: () => (() => void) | undefined
): { owner: ReturnType<typeof createDRPUnreliableWebRtcOwner>; peerConnections: FakePeerConnection[] } {
	const peerConnections: FakePeerConnection[] = [];
	const signaling = bus.createPort(peerId);
	const owner = createDRPUnreliableWebRtcOwner({
		createPeerConnection: (): RTCPeerConnection => {
			const pc = new FakePeerConnection();
			peerConnections.push(pc);
			return pc as unknown as RTCPeerConnection;
		},
		...(reserveRawLink && { reserveRawLink }),
		...(maxLinks === undefined ? {} : { maxLinks }),
		signaling,
	});
	return { owner, peerConnections };
}

afterEach(() => {
	FakePeerConnection.registry.clear();
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

describe("configurable unreliable WebRTC maxLinks (Track 7b)", () => {
	it("charges both ends once per physical link, reserves the priority tail and releases on close", async () => {
		const bus = new FakeSignalingBus();
		const budget = createConnectionAdmissionController(
			{ role: "browser", maxConnections: 3, maxParallelDials: 1 },
			{ prioritySlots: 1 }
		);
		const remoteBudget = createConnectionAdmissionController({
			role: "browser",
			maxConnections: 3,
			maxParallelDials: 1,
		});
		const ticket = budget.createExplicitTicket("other");
		const a = makeOwner(bus, "a", 64, budget.reserveRawLink);
		const b = makeOwner(bus, "b", 64, remoteBudget.reserveRawLink);
		const c = makeOwner(bus, "c");
		bus.connect("a", "b");
		bus.connect("a", "c");
		b.owner.openUnreliableWebRtcRoute("arena");
		c.owner.openUnreliableWebRtcRoute("arena");
		const route = a.owner.openUnreliableWebRtcRoute("arena");
		await route.reconcile(["b", "c"]);
		await tick();
		expect(a.peerConnections).toHaveLength(1);
		expect(route.snapshot().activeLinks).toBe(1);
		expect(budget.getPhysicalSnapshot()).toEqual({ libp2p: 0, rawWebRtc: 1, occupancy: 2 });
		expect(remoteBudget.getSnapshot(0, undefined, false).live).toBe(1);
		expect(budget.createExplicitTicket("overflow")).toBeUndefined();
		ticket?.release();
		await route.reconcile(["b", "c"]);
		await tick();
		expect(budget.getSnapshot(0, undefined, false).live).toBe(2);
		a.owner.close();
		b.owner.close();
		c.owner.close();
		expect(budget.getPhysicalSnapshot().occupancy).toBe(0);
		expect(remoteBudget.getPhysicalSnapshot().occupancy).toBe(0);
	});

	it("defaults to 8 links for backwards compatibility and strictly caps admissions at 8", async () => {
		expect(DRP_UNRELIABLE_WEBRTC_DEFAULT_MAX_LINKS).toBe(8);
		expect(DRP_UNRELIABLE_WEBRTC_MAX_LINKS_CEILING).toBe(64);
		expect(resolveUnreliableWebRtcMaxLinks()).toBe(8);
		expect(resolveUnreliableWebRtcMaxLinks(undefined)).toBe(8);

		const bus = new FakeSignalingBus();
		const center = makeOwner(bus, "peer-00");
		const remotes = Array.from({ length: 10 }, (_, index) => {
			const peerId = `peer-${String(index + 1).padStart(2, "0")}`;
			const remote = makeOwner(bus, peerId);
			bus.connect("peer-00", peerId);
			const route = remote.owner.openUnreliableWebRtcRoute("arena:default");
			const received: Uint8Array[] = [];
			route.onMessage(({ bytes }) => received.push(bytes.slice()));
			return { peerId, remote, route, received };
		});

		const centerRoute = center.owner.openUnreliableWebRtcRoute("arena:default");
		const allPeerIds = remotes.map((r) => r.peerId);
		await centerRoute.reconcile(allPeerIds);
		await tick();

		expect(centerRoute.snapshot().activeLinks).toBe(8);
		expect(center.peerConnections.filter((pc) => pc.connectionState !== "closed")).toHaveLength(8);
		// Sending to 9 peers at once is refused fail-closed when maxLinks=8.
		expect(await centerRoute.send(allPeerIds.slice(0, 9), Uint8Array.of(99))).toBe(false);
		// Sending to the 8 admitted peers succeeds.
		expect(await centerRoute.send(allPeerIds.slice(0, 8), Uint8Array.of(7, 8))).toBe(true);
		await tick();
		for (let i = 0; i < 8; i++) {
			expect(remotes[i].received).toEqual([Uint8Array.of(7, 8)]);
		}
		expect(remotes[8].received).toEqual([]);
		expect(remotes[9].received).toEqual([]);

		center.owner.close();
		for (const { remote } of remotes) remote.owner.close();
	});

	it("admits and delivers ephemeral frames across 16 simultaneous peers with maxLinks: 16 without link starvation", async () => {
		const bus = new FakeSignalingBus();
		const center = makeOwner(bus, "peer-00", 16);
		const remotes = Array.from({ length: 18 }, (_, index) => {
			const peerId = `peer-${String(index + 1).padStart(2, "0")}`;
			const remote = makeOwner(bus, peerId, 16);
			bus.connect("peer-00", peerId);
			const route = remote.owner.openUnreliableWebRtcRoute("arena:large-fps");
			const received: Array<{ bytes: Uint8Array; sender: string }> = [];
			route.onMessage((ingress) => received.push({ bytes: ingress.bytes.slice(), sender: ingress.sender }));
			return { peerId, remote, route, received };
		});

		const centerRoute = center.owner.openUnreliableWebRtcRoute("arena:large-fps");
		const centerReceived: Array<{ bytes: Uint8Array; sender: string }> = [];
		centerRoute.onMessage((ingress) => centerReceived.push({ bytes: ingress.bytes.slice(), sender: ingress.sender }));

		const sixteenPeers = remotes.slice(0, 16).map((r) => r.peerId);
		await centerRoute.reconcile(sixteenPeers);
		await tick();

		const snap = centerRoute.snapshot();
		expect(snap.activeLinks).toBe(16);
		expect(snap.links).toHaveLength(16);
		expect(snap.links.every((link) => link.label === RAW_LABEL && !link.ordered && link.maxRetransmits === 0)).toBe(
			true
		);
		expect(center.peerConnections.filter((pc) => pc.connectionState !== "closed")).toHaveLength(16);

		// Fan-out frame from center to all 16 peers simultaneously.
		const broadcastPayload = Uint8Array.of(16, 42, 99);
		expect(await centerRoute.send(sixteenPeers, broadcastPayload)).toBe(true);
		await tick();
		for (let i = 0; i < 16; i++) {
			expect(remotes[i].received).toEqual([{ bytes: broadcastPayload, sender: "peer-00" }]);
		}

		// Every one of the 16 remote peers delivers a unique frame back to center without starvation.
		const replies = await Promise.all(
			remotes.slice(0, 16).map((r, idx) => r.route.send(["peer-00"], Uint8Array.of(idx + 1)))
		);
		expect(replies).toEqual(Array(16).fill(true));
		await tick();
		expect(centerReceived).toHaveLength(16);
		const senders = new Set(centerReceived.map((entry) => entry.sender));
		expect(senders.size).toBe(16);

		// 17th peer exceeds maxLinks=16 and is refused fail-closed (no 17th RTCPeerConnection).
		expect(
			await centerRoute.send(
				remotes.slice(0, 17).map((r) => r.peerId),
				Uint8Array.of(1)
			)
		).toBe(false);
		expect(await centerRoute.send([remotes[16].peerId], Uint8Array.of(1))).toBe(false);
		expect(center.peerConnections.filter((pc) => pc.connectionState !== "closed")).toHaveLength(16);

		// Inbound signaling from a 17th peer (lower peerId attempting to initiate) is also refused at maxLinks=16.
		const lowerIntruder = makeOwner(bus, "peer-00-intruder", 16);
		bus.connect("peer-00-intruder", "peer-00");
		const intruderRoute = lowerIntruder.owner.openUnreliableWebRtcRoute("arena:large-fps");
		// Since "peer-00-intruder" > "peer-00", use "aa-intruder" < "peer-00" to initiate toward center.
		const initiatorIntruder = makeOwner(bus, "aa-intruder", 16);
		bus.connect("aa-intruder", "peer-00");
		const initiatorRoute = initiatorIntruder.owner.openUnreliableWebRtcRoute("arena:large-fps");
		expect(await initiatorRoute.send(["peer-00"], Uint8Array.of(7))).toBe(false);
		expect(centerRoute.snapshot().activeLinks).toBe(16);
		expect(center.peerConnections.filter((pc) => pc.connectionState !== "closed")).toHaveLength(16);

		intruderRoute.close();
		lowerIntruder.owner.close();
		initiatorIntruder.owner.close();
		center.owner.close();
		for (const { remote } of remotes) remote.owner.close();
	});

	it("accepts the ceiling value 64 and refuses out-of-range or non-integer maxLinks fail-closed", async () => {
		expect(resolveUnreliableWebRtcMaxLinks(1)).toBe(1);
		expect(resolveUnreliableWebRtcMaxLinks(64)).toBe(64);

		const bus = new FakeSignalingBus();
		const validCeiling = makeOwner(bus, "peer-ceiling", 64);
		validCeiling.owner.close();

		const invalidValues: unknown[] = [0, -1, -16, 65, 128, 1.5, Number.NaN, Number.POSITIVE_INFINITY, null, "16", {}];
		for (const bad of invalidValues) {
			expect(() => resolveUnreliableWebRtcMaxLinks(bad as number)).toThrow(RangeError);
			expect(() =>
				createDRPUnreliableWebRtcOwner({
					createPeerConnection: () => new FakePeerConnection() as unknown as RTCPeerConnection,
					maxLinks: bad as number,
					signaling: bus.createPort(`peer-bad-${String(bad)}`),
				})
			).toThrow(RangeError);
			expect(() => resolveWebRtcConfiguration({ max_links: bad as number } as DRPNetworkNodeConfig["webrtc"])).toThrow(
				TypeError
			);
		}

		// Public DRPNetworkNode config rejects max_links > 64 or < 1 fail-closed before host startup.
		const hostFactory = vi.fn();
		const badNode = new DRPNetworkNode(
			{
				bootstrap_peers: [],
				listen_addresses: [],
				log_config: { level: "silent" },
				webrtc: { max_links: 65 },
			},
			{ hostFactory }
		);
		await expect(badNode.start()).rejects.toThrow("Invalid local WebRTC ICE configuration");
		expect(hostFactory).not.toHaveBeenCalled();

		// Valid max_links preserves libp2p's installed default ICE config when ice_servers is omitted.
		const cfg = resolveWebRtcConfiguration({ max_links: 24 });
		expect(cfg.maxLinks()).toBe(24);
		expect(cfg.forLibp2pTransport()).toBeUndefined();
		expect(cfg.forRawConnection()).toEqual({
			iceServers: [{ urls: ["stun:stun.l.google.com:19302"] }],
			iceTransportPolicy: "all",
		});
	});
});
