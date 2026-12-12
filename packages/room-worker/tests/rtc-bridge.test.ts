import { createPageRtcHost } from "@ts-drp/room-worker/page";
import { installWorkerRtc, roomWorkerRtcStats } from "@ts-drp/room-worker/worker";
import { afterEach, describe, expect, it } from "vitest";

class FakeDataChannel extends EventTarget {
	readonly label: string;
	readonly ordered: boolean;
	readonly maxRetransmits: number | null;
	readonly maxPacketLifeTime: number | null;
	readonly negotiated: boolean;
	readonly protocol: string;
	id: number | null;
	readyState: RTCDataChannelState;
	binaryType: BinaryType = "blob";
	bufferedAmount = 0;
	bufferedAmountLowThreshold = 0;
	readonly sent: unknown[] = [];

	constructor(label: string, init: RTCDataChannelInit = {}, readyState: RTCDataChannelState = "connecting", id = 7) {
		super();
		this.label = label;
		this.ordered = init.ordered ?? true;
		this.maxRetransmits = init.maxRetransmits ?? null;
		this.maxPacketLifeTime = init.maxPacketLifeTime ?? null;
		this.negotiated = init.negotiated ?? false;
		this.protocol = init.protocol ?? "";
		this.readyState = readyState;
		this.id = id;
	}

	send(data: unknown): void {
		if (this.readyState !== "open") throw new DOMException("RTCDataChannel is not open", "InvalidStateError");
		this.sent.push(data);
	}

	close(): void {
		if (this.readyState === "closed") return;
		this.readyState = "closed";
		this.dispatchEvent(new Event("close"));
	}

	emitOpen(): void {
		this.readyState = "open";
		this.dispatchEvent(new Event("open"));
	}

	emitMessage(data: unknown): void {
		this.dispatchEvent(new MessageEvent("message", { data }));
	}
}

class FakePeerConnection extends EventTarget {
	static instances: FakePeerConnection[] = [];
	static throwOnCreateChannel = false;
	connectionState: RTCPeerConnectionState = "new";
	iceConnectionState: RTCIceConnectionState = "new";
	iceGatheringState: RTCIceGatheringState = "new";
	signalingState: RTCSignalingState = "stable";
	localDescription: RTCSessionDescriptionInit | null = null;
	remoteDescription: RTCSessionDescriptionInit | null = null;
	sctp: unknown = { maxMessageSize: 65_536, state: "connected", transport: undefined };
	readonly created: FakeDataChannel[] = [];

	constructor(readonly configuration?: RTCConfiguration) {
		super();
		FakePeerConnection.instances.push(this);
	}

	createDataChannel(label: string, init: RTCDataChannelInit = {}): FakeDataChannel {
		if (FakePeerConnection.throwOnCreateChannel) throw new DOMException("PC is closed", "InvalidStateError");
		const channel = new FakeDataChannel(label, init);
		this.created.push(channel);
		return channel;
	}

	createOffer(): Promise<RTCSessionDescriptionInit> {
		return Promise.resolve({ type: "offer", sdp: "v=0" });
	}

	createAnswer(): Promise<RTCSessionDescriptionInit> {
		return Promise.resolve({ type: "answer", sdp: "v=0" });
	}

	setLocalDescription(desc?: RTCSessionDescriptionInit): Promise<void> {
		this.localDescription = desc ?? { type: "offer", sdp: "v=0" };
		return Promise.resolve();
	}

	setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
		this.remoteDescription = desc;
		return Promise.resolve();
	}

	async addIceCandidate(): Promise<void> {}

	getStats(): Promise<Map<string, unknown>> {
		return Promise.resolve(new Map());
	}

	close(): void {
		this.signalingState = "closed";
		this.connectionState = "closed";
	}
}

const originalPc = Reflect.get(globalThis, "RTCPeerConnection");
const originalSdp = Reflect.get(globalThis, "RTCSessionDescription");
const originalIce = Reflect.get(globalThis, "RTCIceCandidate");

afterEach(() => {
	FakePeerConnection.instances = [];
	FakePeerConnection.throwOnCreateChannel = false;
	Reflect.set(globalThis, "RTCPeerConnection", originalPc);
	Reflect.set(globalThis, "RTCSessionDescription", originalSdp);
	Reflect.set(globalThis, "RTCIceCandidate", originalIce);
});

const settle = async (ms = 25): Promise<void> => {
	await new Promise((resolve) => setTimeout(resolve, ms));
};

describe("room worker RTC bridge (Track 47 Firefox resilience)", () => {
	it("sets binaryType to arraybuffer before native transfer and handles undefined sctp.transport", async () => {
		const worker: { rtc?: ReturnType<typeof installWorkerRtc> } = {};
		const pageHost = createPageRtcHost((message) => worker.rtc?.receive(message));
		Reflect.set(globalThis, "RTCPeerConnection", FakePeerConnection);
		const PagePc = FakePeerConnection;
		worker.rtc = installWorkerRtc((message) => {
			// Page host executes with the real page RTCPeerConnection global.
			const workerPc = Reflect.get(globalThis, "RTCPeerConnection");
			Reflect.set(globalThis, "RTCPeerConnection", PagePc);
			try {
				pageHost.receive(message);
			} finally {
				Reflect.set(globalThis, "RTCPeerConnection", workerPc);
			}
		});

		const WorkerPc = Reflect.get(globalThis, "RTCPeerConnection") as typeof RTCPeerConnection;
		const pc = new WorkerPc();
		await pc.createOffer();
		expect(pc.sctp).toEqual({ maxMessageSize: 65_536, state: "connected", transport: { state: "new" } });

		const channel = pc.createDataChannel("ts-drp-ephemeral/1", { ordered: false, maxRetransmits: 0 });
		const real = FakePeerConnection.instances[0]?.created[0];
		expect(real).toBeDefined();
		expect(real?.binaryType).toBe("arraybuffer");

		let opened = false;
		channel.addEventListener("open", () => {
			opened = true;
		});
		real?.emitOpen();
		expect(opened).toBe(true);
		expect(channel.readyState).toBe("open");
		pageHost.close();
	});

	it("falls back cleanly to MessagePort bridge when RTCDataChannel transfer throws DataCloneError", async () => {
		const bridgedBefore = roomWorkerRtcStats().channelsBridged;
		const worker: { rtc?: ReturnType<typeof installWorkerRtc> } = {};
		const pageHost = createPageRtcHost((message, transfer) => {
			if (transfer?.some((item) => item instanceof FakeDataChannel)) {
				throw new DOMException("RTCDataChannel object could not be cloned", "DataCloneError");
			}
			worker.rtc?.receive(message);
		});
		const PagePc = FakePeerConnection;
		worker.rtc = installWorkerRtc((message) => {
			const workerPc = Reflect.get(globalThis, "RTCPeerConnection");
			Reflect.set(globalThis, "RTCPeerConnection", PagePc);
			try {
				pageHost.receive(message);
			} finally {
				Reflect.set(globalThis, "RTCPeerConnection", workerPc);
			}
		});

		const WorkerPc = Reflect.get(globalThis, "RTCPeerConnection") as typeof RTCPeerConnection;
		const pc = new WorkerPc();
		const createdChannel = pc.createDataChannel("ts-drp-ephemeral/1", { ordered: false, maxRetransmits: 0 });
		const pageCreated = FakePeerConnection.instances[0]?.created[0];
		expect(pageCreated).toBeDefined();

		const receivedOnWorker: Uint8Array[] = [];
		let createdOpened = false;
		createdChannel.addEventListener("open", () => {
			createdOpened = true;
		});
		createdChannel.addEventListener("message", (event) => {
			const data = (event as MessageEvent).data;
			if (data instanceof ArrayBuffer) receivedOnWorker.push(new Uint8Array(data));
		});

		pageCreated?.emitOpen();
		await settle();
		expect(createdOpened).toBe(true);
		expect(createdChannel.readyState).toBe("open");

		// Worker -> Page binary send over MessagePort bridge
		createdChannel.send(new Uint8Array([1, 2, 3, 4]));
		await settle();
		expect(pageCreated?.sent).toHaveLength(1);
		expect(new Uint8Array(pageCreated?.sent[0] as ArrayBuffer)).toEqual(new Uint8Array([1, 2, 3, 4]));

		// Page -> Worker binary message over MessagePort bridge
		pageCreated?.emitMessage(new Uint8Array([9, 8, 7]).buffer);
		await settle();
		expect(receivedOnWorker).toEqual([new Uint8Array([9, 8, 7])]);

		// Inbound remote datachannel fallback over MessagePort bridge
		const inbound: RTCDataChannel[] = [];
		pc.addEventListener("datachannel", (event) => {
			inbound.push((event as RTCDataChannelEvent).channel);
		});
		const pageInbound = new FakeDataChannel("remote-stream", { ordered: true }, "open", 9);
		const inboundEvent = new Event("datachannel");
		Object.defineProperty(inboundEvent, "channel", { value: pageInbound });
		FakePeerConnection.instances[0]?.dispatchEvent(inboundEvent);
		await settle();
		expect(inbound).toHaveLength(1);
		expect(inbound[0]?.label).toBe("remote-stream");
		expect(inbound[0]?.readyState).toBe("open");
		expect(roomWorkerRtcStats().channelsBridged).toBe(bridgedBefore + 2);

		let closedOnWorker = false;
		createdChannel.addEventListener("close", () => {
			closedOnWorker = true;
		});
		pageCreated?.close();
		await settle();
		expect(closedOnWorker).toBe(true);
		expect(createdChannel.readyState).toBe("closed");

		pageHost.close();
	});

	it("closes PendingDataChannel cleanly when page createDataChannel throws", async () => {
		FakePeerConnection.throwOnCreateChannel = true;
		const worker: { rtc?: ReturnType<typeof installWorkerRtc> } = {};
		const pageHost = createPageRtcHost((message) => worker.rtc?.receive(message));
		const PagePc = FakePeerConnection;
		worker.rtc = installWorkerRtc((message) => {
			const workerPc = Reflect.get(globalThis, "RTCPeerConnection");
			Reflect.set(globalThis, "RTCPeerConnection", PagePc);
			try {
				pageHost.receive(message);
			} finally {
				Reflect.set(globalThis, "RTCPeerConnection", workerPc);
			}
		});

		const WorkerPc = Reflect.get(globalThis, "RTCPeerConnection") as typeof RTCPeerConnection;
		const pc = new WorkerPc();
		const channel = pc.createDataChannel("will-fail");
		let closed = false;
		channel.addEventListener("close", () => {
			closed = true;
		});
		await settle();
		expect(channel.readyState).toBe("closed");
		expect(closed).toBe(true);
		pageHost.close();
	});
});
