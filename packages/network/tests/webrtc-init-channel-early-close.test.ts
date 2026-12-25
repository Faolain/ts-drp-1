import { build } from "esbuild";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const RELAY = "16Uiu2HAmTY71bbCHtmYD3nvVKUGbk7NWqLBbPFNng4jhaXJHi3W5";
const REMOTE = "16Uiu2HAmT72TapomemeWskZbmzd4hZcakAzYnTwLtbdsvdaSUvXU";

type InitChannelCourse = "closed-before-connected" | "closes-without-opening" | "opens";

let course: InitChannelCourse = "opens";
const peerConnectionClosed = vi.fn();
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped bundle of an internal module
let dialer: any;

class FakeInitChannel extends EventTarget {
	readyState: RTCDataChannelState = "connecting";

	become(state: "closed" | "open"): void {
		this.readyState = state;
		this.dispatchEvent(new Event(state === "open" ? "open" : "close"));
	}

	close(): void {
		if (this.readyState === "closed" || this.readyState === "closing") return;
		this.readyState = "closing";
		setTimeout(() => this.become("closed"), 1);
	}
}

class FakePeerConnection extends EventTarget {
	connectionState: RTCPeerConnectionState = "new";
	readonly close = peerConnectionClosed;
	readonly #channel = new FakeInitChannel();

	createDataChannel(): FakeInitChannel {
		return this.#channel;
	}

	createOffer(): Promise<RTCSessionDescriptionInit> {
		return Promise.resolve({ sdp: "offer", type: "offer" });
	}

	setLocalDescription(): Promise<void> {
		return Promise.resolve();
	}

	setRemoteDescription(): Promise<void> {
		if (course === "closed-before-connected") {
			this.#channel.become("open");
			this.#channel.become("closed");
		} else {
			setTimeout(() => this.#channel.become(course === "opens" ? "open" : "closed"), 5);
		}
		this.connectionState = "connected";
		return Promise.resolve();
	}
}

function FakeSessionDescription(this: object, init: RTCSessionDescriptionInit): void {
	Object.assign(this, init);
}

describe("WebRTC dial: the remote side closes the init channel as soon as it sees it", () => {
	beforeAll(async () => {
		// The browser build reads these globals once, when it is loaded.
		vi.stubGlobal("RTCPeerConnection", FakePeerConnection);
		vi.stubGlobal("RTCSessionDescription", FakeSessionDescription);
		const webrtc = dirname(createRequire(import.meta.url).resolve("@libp2p/webrtc"));
		const bundle = await build({
			bundle: true,
			format: "esm",
			platform: "browser",
			stdin: {
				contents: `
					export { initiateConnection } from "./initiate-connection.js";
					export { Message } from "./pb/message.js";
					export { pbStream, streamPair } from "@libp2p/utils";
					export { multiaddr } from "@multiformats/multiaddr";
				`,
				resolveDir: join(webrtc, "private-to-private"),
			},
			write: false,
		});
		const source = Buffer.from(bundle.outputFiles[0]?.contents ?? []).toString("base64");
		dialer = await import(/* @vite-ignore */ `data:text/javascript;base64,${source}`);
	});

	beforeEach(() => peerConnectionClosed.mockClear());
	afterAll(() => vi.unstubAllGlobals());

	it.each<InitChannelCourse>(["opens", "closed-before-connected", "closes-without-opening"])(
		"completes the dial and keeps the connection when the init channel: %s",
		async (selected): Promise<void> => {
			course = selected;
			const [local, remote] = await dialer.streamPair();
			const signaling = dialer.pbStream(remote).pb(dialer.Message);
			const answered = signaling
				.read()
				.then(() => signaling.write({ data: "answer", type: dialer.Message.Type.SDP_ANSWER }));
			const address = dialer.multiaddr(`/ip4/127.0.0.1/tcp/1/ws/p2p/${RELAY}/p2p-circuit/webrtc/p2p/${REMOTE}`);
			const connection = { newStream: vi.fn().mockResolvedValue(local) };
			const log = Object.assign(vi.fn(), { error: vi.fn(), trace: vi.fn() });

			const result = await dialer.initiateConnection({
				connectionManager: { getConnections: vi.fn().mockReturnValue([connection]) },
				log,
				logger: { forComponent: vi.fn().mockReturnValue(log) },
				multiaddr: address,
				signal: AbortSignal.timeout(1_000),
				transportManager: {},
			});
			await answered;

			expect(result.remoteAddress.toString()).toBe(address.toString());
			expect(peerConnectionClosed).not.toHaveBeenCalled();
		}
	);
});
