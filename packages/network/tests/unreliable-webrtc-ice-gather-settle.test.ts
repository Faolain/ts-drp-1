import { afterEach, describe, expect, it, vi } from "vitest";

import {
	type AuthenticatedWebRtcConnection,
	type AuthenticatedWebRtcSignalingPort,
	createDRPUnreliableWebRtcOwner,
} from "../src/unreliable-webrtc.js";

type Listener = (event: unknown) => void;

interface FakeIcePeerOptions {
	readonly emitCandidateDelayMs?: number;
	readonly emitCompleteStateWithoutNull?: boolean;
	readonly emitEmptyCandidateOnly?: boolean;
	readonly emitHostCandidates?: number;
	readonly emitNullCandidate?: boolean;
}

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

class FakeIcePeerConnection {
	static nextId = 1;
	static readonly registry = new Map<string, FakeIcePeerConnection>();

	readonly #id = `ice-pc-${String(FakeIcePeerConnection.nextId++)}`;
	readonly #listeners = new Map<string, Set<Listener>>();
	readonly #options: FakeIcePeerOptions;
	readonly #scheduledTimers = new Set<ReturnType<typeof setTimeout>>();
	readonly addedRemoteCandidates: RTCIceCandidateInit[] = [];
	readonly channels: FakeDataChannel[] = [];
	connectionState: RTCPeerConnectionState = "new";
	iceGatheringState: RTCIceGatheringState = "new";
	localDescription: RTCSessionDescriptionInit | null = null;
	remoteDescription: RTCSessionDescriptionInit | null = null;
	sctp: { readonly maxMessageSize: number } | null = { maxMessageSize: 65_536 };
	#peer?: FakeIcePeerConnection;

	constructor(options: FakeIcePeerOptions = {}) {
		this.#options = options;
		FakeIcePeerConnection.registry.set(this.#id, this);
	}

	addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
		const selected =
			typeof listener === "function" ? listener : (event: unknown): void => listener.handleEvent(event as Event);
		const listeners = this.#listeners.get(type) ?? new Set<Listener>();
		listeners.add(selected as Listener);
		this.#listeners.set(type, listeners);
	}

	removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
		if (typeof listener === "function") this.#listeners.get(type)?.delete(listener as Listener);
	}

	listenerCount(type: string): number {
		return this.#listeners.get(type)?.size ?? 0;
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
		this.iceGatheringState = "gathering";
		const emitCandidates = (): void => {
			if (this.connectionState === "closed") return;
			if (this.#options.emitEmptyCandidateOnly === true) {
				this.#emit(
					"icecandidate",
					Object.assign(new Event("icecandidate"), {
						candidate: { candidate: "", sdpMLineIndex: 0, sdpMid: "0" },
					})
				);
				return;
			}
			const count = this.#options.emitHostCandidates ?? 1;
			for (let index = 0; index < count; index += 1) {
				this.#emit(
					"icecandidate",
					Object.assign(new Event("icecandidate"), {
						candidate: {
							candidate: `candidate:${this.#id}:${String(index)} 1 udp 2122260223 127.0.0.1 ${String(40000 + index)} typ host`,
							sdpMLineIndex: 0,
							sdpMid: "0",
						},
					})
				);
			}
			if (this.#options.emitCompleteStateWithoutNull === true) {
				this.iceGatheringState = "complete";
				this.#emit("icegatheringstatechange", new Event("icegatheringstatechange"));
				return;
			}
			if (this.#options.emitNullCandidate !== false) {
				this.iceGatheringState = "complete";
				this.#emit("icecandidate", Object.assign(new Event("icecandidate"), { candidate: null }));
				this.#emit("icegatheringstatechange", new Event("icegatheringstatechange"));
			}
		};
		const delay = this.#options.emitCandidateDelayMs ?? 0;
		if (delay > 0) {
			const timer = setTimeout(() => {
				this.#scheduledTimers.delete(timer);
				emitCandidates();
			}, delay);
			this.#scheduledTimers.add(timer);
		} else {
			queueMicrotask(emitCandidates);
		}
		return Promise.resolve();
	}

	setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
		this.remoteDescription = description;
		const match = /a=pc:(ice-pc-\d+)/u.exec(description.sdp ?? "");
		if (match !== null) {
			const remote = FakeIcePeerConnection.registry.get(match[1]);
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

	addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
		this.addedRemoteCandidates.push(candidate);
		return Promise.resolve();
	}

	close(): void {
		for (const timer of this.#scheduledTimers) clearTimeout(timer);
		this.#scheduledTimers.clear();
		if (this.connectionState === "closed") return;
		this.connectionState = "closed";
		for (const channel of this.channels) channel.close();
		this.#emit("connectionstatechange", new Event("connectionstatechange"));
	}

	#emit(type: string, event: Event): void {
		for (const listener of [...(this.#listeners.get(type) ?? [])]) listener(event);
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
				acceptor.#emit("datachannel", Object.assign(new Event("datachannel"), { channel: inbound }));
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
	options: FakeIcePeerOptions = {}
): { owner: ReturnType<typeof createDRPUnreliableWebRtcOwner>; peerConnections: FakeIcePeerConnection[] } {
	const peerConnections: FakeIcePeerConnection[] = [];
	const owner = createDRPUnreliableWebRtcOwner({
		createPeerConnection: (): RTCPeerConnection => {
			const pc = new FakeIcePeerConnection(options);
			peerConnections.push(pc);
			return pc as unknown as RTCPeerConnection;
		},
		signaling: bus.createPort(peerId),
	});
	return { owner, peerConnections };
}

afterEach(() => {
	FakeIcePeerConnection.registry.clear();
	vi.useRealTimers();
});

describe("unreliable WebRTC ICE gather settle bound", () => {
	it("completes handshake inside SETUP_TIMEOUT_MS when host candidates arrive but STUN never completes gathering", async () => {
		vi.useFakeTimers();
		const bus = new FakeSignalingBus();
		const left = makeOwner(bus, "peer-a", {
			emitCandidateDelayMs: 20,
			emitHostCandidates: 2,
			emitNullCandidate: false,
		});
		const right = makeOwner(bus, "peer-b", {
			emitCandidateDelayMs: 20,
			emitHostCandidates: 2,
			emitNullCandidate: false,
		});
		bus.connect("peer-a", "peer-b");

		const leftRoute = left.owner.openUnreliableWebRtcRoute("zone:blocked-stun");
		const rightRoute = right.owner.openUnreliableWebRtcRoute("zone:blocked-stun");
		const rightReceived: Array<{ bytes: Uint8Array; sender: string }> = [];
		const leftReceived: Array<{ bytes: Uint8Array; sender: string }> = [];
		rightRoute.onMessage((ingress) => rightReceived.push({ bytes: ingress.bytes.slice(), sender: ingress.sender }));
		leftRoute.onMessage((ingress) => leftReceived.push({ bytes: ingress.bytes.slice(), sender: ingress.sender }));

		const sendPromise = leftRoute.send(["peer-b"], Uint8Array.of(10, 20, 30));

		// Offer gathers host candidates at t=20ms and settles at t=1520ms; answer gathers at t=1540ms and settles at t=3040ms.
		await vi.advanceTimersByTimeAsync(3_100);

		expect(await sendPromise).toBe(true);
		await vi.advanceTimersByTimeAsync(0);

		expect(leftRoute.snapshot().activeLinks).toBe(1);
		expect(leftRoute.snapshot().handshakeFailures).toBe(0);
		expect(rightRoute.snapshot().activeLinks).toBe(1);
		expect(rightRoute.snapshot().handshakeFailures).toBe(0);
		expect(left.peerConnections[0]?.addedRemoteCandidates).toHaveLength(2);
		expect(right.peerConnections[0]?.addedRemoteCandidates).toHaveLength(2);
		expect(rightReceived).toEqual([{ bytes: Uint8Array.of(10, 20, 30), sender: "peer-a" }]);

		expect(await rightRoute.send(["peer-a"], Uint8Array.of(40, 50))).toBe(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(leftReceived).toEqual([{ bytes: Uint8Array.of(40, 50), sender: "peer-b" }]);

		expect(left.peerConnections[0]?.listenerCount("icecandidate")).toBe(0);
		expect(left.peerConnections[0]?.listenerCount("icegatheringstatechange")).toBe(0);
		expect(right.peerConnections[0]?.listenerCount("icecandidate")).toBe(0);
		expect(right.peerConnections[0]?.listenerCount("icegatheringstatechange")).toBe(0);

		left.owner.close();
		right.owner.close();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("resolves immediately with zero settle delay when null candidate or complete gathering state fires", async () => {
		vi.useFakeTimers();
		for (const mode of ["null-candidate", "complete-state-only"] as const) {
			const bus = new FakeSignalingBus();
			const options: FakeIcePeerOptions =
				mode === "null-candidate"
					? { emitHostCandidates: 1, emitNullCandidate: true }
					: { emitCompleteStateWithoutNull: true, emitHostCandidates: 1, emitNullCandidate: false };
			const left = makeOwner(bus, "peer-a", options);
			const right = makeOwner(bus, "peer-b", options);
			bus.connect("peer-a", "peer-b");

			const leftRoute = left.owner.openUnreliableWebRtcRoute(`zone:${mode}`);
			const rightRoute = right.owner.openUnreliableWebRtcRoute(`zone:${mode}`);
			const received: Uint8Array[] = [];
			rightRoute.onMessage(({ bytes }) => received.push(bytes.slice()));

			const start = Date.now();
			const sent = await leftRoute.send(["peer-b"], Uint8Array.of(7, 8, 9));
			expect(sent, mode).toBe(true);
			expect(Date.now() - start, mode).toBe(0);
			await Promise.resolve();
			await Promise.resolve();

			expect(leftRoute.snapshot().activeLinks, mode).toBe(1);
			expect(leftRoute.snapshot().handshakeFailures, mode).toBe(0);
			expect(rightRoute.snapshot().activeLinks, mode).toBe(1);
			expect(received, mode).toEqual([Uint8Array.of(7, 8, 9)]);
			expect(left.peerConnections[0]?.listenerCount("icecandidate"), mode).toBe(0);
			expect(left.peerConnections[0]?.listenerCount("icegatheringstatechange"), mode).toBe(0);

			left.owner.close();
			right.owner.close();
			expect(vi.getTimerCount(), mode).toBe(0);
		}
	});

	it("preserves SETUP_TIMEOUT_MS and cleans up listeners/timers when zero valid candidates arrive", async () => {
		vi.useFakeTimers();
		for (const mode of ["zero-candidates", "empty-candidate-only"] as const) {
			const bus = new FakeSignalingBus();
			const options: FakeIcePeerOptions =
				mode === "zero-candidates"
					? { emitHostCandidates: 0, emitNullCandidate: false }
					: { emitEmptyCandidateOnly: true, emitNullCandidate: false };
			const left = makeOwner(bus, "peer-a", options);
			const right = makeOwner(bus, "peer-b", { emitHostCandidates: 1, emitNullCandidate: true });
			bus.connect("peer-a", "peer-b");

			const leftRoute = left.owner.openUnreliableWebRtcRoute(`zone:${mode}`);
			right.owner.openUnreliableWebRtcRoute(`zone:${mode}`);

			const pending = leftRoute.send(["peer-b"], Uint8Array.of(1));

			// Must NOT settle at 1,500ms when no valid candidate was gathered.
			await vi.advanceTimersByTimeAsync(9_999);
			expect(leftRoute.snapshot().handshakeFailures, mode).toBe(0);
			expect(leftRoute.snapshot().activeLinks, mode).toBe(0);

			await vi.advanceTimersByTimeAsync(1);
			expect(await pending, mode).toBe(false);
			expect(leftRoute.snapshot().handshakeFailures, mode).toBe(1);
			expect(left.peerConnections[0]?.listenerCount("icecandidate"), mode).toBe(0);
			expect(left.peerConnections[0]?.listenerCount("icegatheringstatechange"), mode).toBe(0);

			left.owner.close();
			right.owner.close();
			expect(vi.getTimerCount(), mode).toBe(0);
		}
	});

	it("cancels active settle timer and listeners cleanly when owner closes mid-gather", async () => {
		vi.useFakeTimers();
		const bus = new FakeSignalingBus();
		const left = makeOwner(bus, "peer-a", {
			emitCandidateDelayMs: 10,
			emitHostCandidates: 1,
			emitNullCandidate: false,
		});
		const right = makeOwner(bus, "peer-b", {
			emitCandidateDelayMs: 10,
			emitHostCandidates: 1,
			emitNullCandidate: false,
		});
		bus.connect("peer-a", "peer-b");

		const leftRoute = left.owner.openUnreliableWebRtcRoute("zone:abort-mid-gather");
		right.owner.openUnreliableWebRtcRoute("zone:abort-mid-gather");

		const pending = leftRoute.send(["peer-b"], Uint8Array.of(42));
		await vi.advanceTimersByTimeAsync(500);
		expect(left.peerConnections).toHaveLength(1);
		expect(left.peerConnections[0]?.listenerCount("icecandidate")).toBe(1);

		left.owner.close();
		expect(await pending).toBe(false);
		expect(left.peerConnections[0]?.listenerCount("icecandidate")).toBe(0);
		expect(left.peerConnections[0]?.listenerCount("icegatheringstatechange")).toBe(0);

		right.owner.close();
		expect(vi.getTimerCount()).toBe(0);
	});
});
