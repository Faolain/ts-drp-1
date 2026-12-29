import type { Connection, Stream } from "@libp2p/interface";
import { streamPair } from "@libp2p/utils";
import type { DRPNetworkNodeConfig } from "@ts-drp/types";
import { afterEach, expect, test, vi } from "vitest";

import { DRPNetworkNode } from "../src/node.js";
import {
	createSnapshotChunkProtocolPort,
	CREATOR_SUCCESSOR_PROTOCOL,
	SNAPSHOT_CHUNK_PROTOCOL,
} from "../src/snapshot-transfer.js";

const running: DRPNetworkNode[] = [];

async function start(listen: string[]): Promise<DRPNetworkNode> {
	const node = new DRPNetworkNode(
		{
			bootstrap_peers: [],
			control_plane: {
				address_policy: { allowInsecureWebSocket: true, allowLoopback: true, allowPrivate: true, target: "node" },
			},
			listen_addresses: listen,
			log_config: { level: "error" },
		} as DRPNetworkNodeConfig,
		{ hostPolicy: { bootstrapDiscovery: false, coldStartPubsubDiscovery: false, gossipSubPeerExchange: false } }
	);
	running.push(node);
	await node.start();
	return node;
}

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	await Promise.all(running.splice(0).map((node) => node.stop()));
});

// A page that reloads leaves its connection open on the other side for up to 15 s. The port took the connection
// whose random id sorts first, so half of the time a member fetched the room's next checkpoint from the
// page that was gone, and waited until the fetch timed out.
test("a snapshot stream opens on the connection of a peer that connected again, not on its silent earlier one", async () => {
	const peer = await start(["/ip4/127.0.0.1/tcp/0/ws"]);
	const member = await start(["/ip4/127.0.0.1/tcp/0/ws"]);
	const silent = await member.safeDial(peer.getMultiaddrs()[0] ?? "");
	if (silent === undefined) throw new Error("the member did not connect");
	Object.defineProperty(silent, "id", { value: "0" });
	const opened = vi
		.spyOn(silent, "newStream")
		.mockImplementation((() => Promise.reject(new Error("nobody answers here"))) as Connection["newStream"]);
	await peer.safeDial(member.getMultiaddrs()[0] ?? "");
	await vi.waitFor(() => expect(member["_node"]?.getConnections(silent.remotePeer)).toHaveLength(2));
	opened.mockClear();

	const served = createSnapshotChunkProtocolPort(peer);
	const port = createSnapshotChunkProtocolPort(member);
	try {
		served.serve((stream) => stream.close());
		const stream = await port.open(peer.peerId, { signal: AbortSignal.timeout(3_000) });
		expect(stream.peerId).toBe(peer.peerId);
		expect(opened).not.toHaveBeenCalled();
	} finally {
		await Promise.all([served.close(), port.close()]);
	}
});

// Use libp2p's actual AbstractStream.close wait for a drain that never arrives.
function stalledStream(native: Stream): { node: DRPNetworkNode; connection: Connection; peer: string } {
	const node = new DRPNetworkNode({ bootstrap_peers: [], listen_addresses: [], log_config: { level: "silent" } });
	const peer = "16Uiu2HAmTY71bbCHtmYD3nvVKUGbk7NWqLBbPFNng4jhaXJHi3W5";
	const connection = {
		id: "stalled",
		remotePeer: peer,
		remoteAddr: "/ip4/127.0.0.1/tcp/1234/ws",
		status: "open",
		newStream: () => Promise.resolve(native),
	} as unknown as Connection;
	Reflect.set(node, "_node", { getConnections: () => [connection] });
	native.writableNeedsDrain = true;
	return { node, connection, peer };
}

test.each(["timeout", "abort", "port shutdown"])("interrupts an outbound close on %s", async (end) => {
	const [native] = await streamPair({ delay: 0 });
	const { node, connection, peer } = stalledStream(native);
	const port = createSnapshotChunkProtocolPort(node, CREATOR_SUCCESSOR_PROTOCOL);
	const stream = await port.open(peer, { signal: new AbortController().signal });
	const abort = vi.spyOn(native, "abort");
	vi.useFakeTimers();
	const pending = stream.close();
	const result = pending.catch((error: unknown) => error);
	expect(native.writeStatus).toBe("closing");
	expect(node["_snapshotOutboundCounts"].get(connection)).toBe(1);
	const second = stream.close();
	void second.catch(() => undefined);
	if (end === "port shutdown") await port.close();
	else if (end === "abort") {
		stream.abort(new Error("cancelled"));
		await vi.advanceTimersByTimeAsync(0);
	} else {
		await vi.advanceTimersByTimeAsync(9_999);
		expect(abort).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
	}
	expect(abort).toHaveBeenCalledTimes(1);
	expect(native.status).toBe("aborted");
	expect(node["_snapshotOutboundCounts"].has(connection)).toBe(false);
	expect(second).toBe(pending);
	expect(await result).toMatchObject(
		end === "abort" ? { message: "cancelled" } : { code: end === "timeout" ? "inactivity-timeout" : "aborted" }
	);
	await port.close();
});

test("draining before the deadline closes gracefully without a later abort", async () => {
	const [native] = await streamPair({ delay: 0 });
	const { node, connection, peer } = stalledStream(native);
	const port = createSnapshotChunkProtocolPort(node);
	const stream = await port.open(peer, { signal: new AbortController().signal });
	const abort = vi.spyOn(native, "abort");
	vi.useFakeTimers();
	const pending = stream.close();
	await vi.advanceTimersByTimeAsync(9_999);
	native.dispatchEvent(new Event("drain"));
	await pending;
	expect(node["_snapshotOutboundCounts"].has(connection)).toBe(false);
	await vi.advanceTimersByTimeAsync(1);
	await port.close();
	expect(abort).not.toHaveBeenCalled();
});

test("port shutdown interrupts an inbound snapshot close and joins its handler", async () => {
	const [native] = await streamPair({ delay: 0 });
	const { node, connection } = stalledStream(native);
	const port = createSnapshotChunkProtocolPort(node);
	let joined = false;
	port.serve(async (stream) => {
		await expect(stream.close()).rejects.toMatchObject({ code: "aborted" });
		joined = true;
	});
	const incoming = node["_snapshotIncoming"].get(SNAPSHOT_CHUNK_PROTOCOL);
	if (incoming === undefined) throw new Error("missing snapshot handler");
	const handling = incoming(native, connection);
	await Promise.resolve();
	expect(native.writeStatus).toBe("closing");
	await port.close();
	expect(joined).toBe(true);
	await handling;
	expect(native.status).toBe("aborted");
});

test("an unresponsive close and failed native abort leave the outbound slot charged", async () => {
	const [native] = await streamPair({ delay: 0 });
	const { node, connection, peer } = stalledStream(native);
	const port = createSnapshotChunkProtocolPort(node);
	const stream = await port.open(peer, { signal: new AbortController().signal });
	vi.spyOn(native, "close").mockImplementation(() => new Promise(() => undefined));
	const abort = vi.spyOn(native, "abort").mockImplementation(() => {
		throw new Error("abort failed");
	});
	vi.useFakeTimers();
	const failed = expect(stream.close()).rejects.toThrow("snapshot stream close and abort failed");
	await vi.advanceTimersByTimeAsync(10_000);
	expect(abort).toHaveBeenCalledTimes(1);
	await failed;
	await port.close();
	expect(node["_snapshotOutboundCounts"].get(connection)).toBe(1);
});

test("a skip install keeps the full deadline for its one-shot departed carrier after a fast material open", async () => {
	const [native] = await streamPair({ delay: 0 });
	const { node, connection, peer } = stalledStream(native);
	Reflect.set(connection, "remoteAddr", "/webrtc");
	vi.spyOn(native, "close").mockResolvedValue(undefined);
	const port = createSnapshotChunkProtocolPort(node, CREATOR_SUCCESSOR_PROTOCOL);
	vi.useFakeTimers();
	const signal = new AbortController().signal;
	await (await port.open(peer, { signal })).close();
	const open = vi
		.spyOn(connection, "newStream")
		.mockImplementationOnce(() => new Promise<Stream>((resolve) => setTimeout(() => resolve(native), 600)));
	const departed = expect(port.open(peer, { signal }).then((stream) => stream.close())).resolves.toBeUndefined();
	await Promise.all([departed, vi.advanceTimersByTimeAsync(600)]);
	expect(open.mock.calls[0]?.[1]?.signal).toBe(signal);
	expect(node["_snapshotOutboundCounts"].has(connection)).toBe(false);
	await port.close();
});

test.each(["manifest", "chunk"])(
	"one silent WebRTC successor %s open leaves the retry its full budget",
	async (phase) => {
		const [native] = await streamPair({ delay: 0 });
		const { node, connection, peer } = stalledStream(native);
		Reflect.set(connection, "remoteAddr", "/webrtc");
		vi.spyOn(native, "close").mockResolvedValue(undefined);
		const port = createSnapshotChunkProtocolPort(node, CREATOR_SUCCESSOR_PROTOCOL);
		vi.useFakeTimers();
		const signal = new AbortController().signal;
		await (await port.open(peer, { signal })).close();
		if (phase === "chunk") await (await port.open(peer, { signal, canRetry: true })).close();
		const open = vi.spyOn(connection, "newStream");
		open.mockImplementationOnce(
			(_, options) =>
				new Promise<Stream>((_resolve, reject) => {
					options?.signal?.addEventListener("abort", () => reject(new Error("silent negotiation")), { once: true });
				})
		);
		const failed = expect(port.open(peer, { signal, canRetry: true })).rejects.toMatchObject({
			code: "connection-unavailable",
		});
		await vi.advanceTimersByTimeAsync(499);
		expect(node["_snapshotOutboundCounts"].get(connection)).toBe(1);
		await vi.advanceTimersByTimeAsync(1);
		await failed;
		expect(node["_snapshotOutboundCounts"].has(connection)).toBe(false);

		// Even an unusually slow next negotiation can finish without another early abort.
		open.mockImplementationOnce(
			(_, options) =>
				new Promise<Stream>((resolve, reject) => {
					options?.signal?.addEventListener("abort", () => reject(new Error("slow negotiation")), { once: true });
					setTimeout(() => resolve(native), 9_999);
				})
		);
		const retry = port.open(peer, { signal, canRetry: true });
		expect(open.mock.calls[1]?.[1]?.signal).toBe(signal);
		await vi.advanceTimersByTimeAsync(9_999);
		await (await retry).close();
		await port.close();
	}
);

test.each(["slow", "ordinary", "websocket", "replacement"])(
	"keeps the full negotiation deadline on a %s connection",
	async (kind) => {
		const [native] = await streamPair({ delay: 0 });
		const { node, connection, peer } = stalledStream(native);
		if (kind !== "websocket") Reflect.set(connection, "remoteAddr", "/webrtc");
		vi.spyOn(native, "close").mockResolvedValue(undefined);
		const port = createSnapshotChunkProtocolPort(node, kind === "ordinary" ? undefined : CREATOR_SUCCESSOR_PROTOCOL);
		const signal = new AbortController().signal;
		vi.useFakeTimers();
		const open = vi.spyOn(connection, "newStream");
		if (kind === "slow")
			open.mockImplementationOnce(() => new Promise<Stream>((resolve) => setTimeout(() => resolve(native), 1_000)));
		const first = port.open(peer, { signal });
		expect(open.mock.calls[0]?.[1]?.signal).toBe(signal);
		await vi.advanceTimersByTimeAsync(1_000);
		await (await first).close();
		if (kind === "replacement")
			Reflect.set(node, "_node", { getConnections: () => [{ ...connection, newStream: open }] });
		await (await port.open(peer, { signal, canRetry: true })).close();
		expect(open.mock.calls[1]?.[1]?.signal).toBe(signal);
		await port.close();
	}
);

test.each(["deadline", "caller"])("aborts a stream arriving after the %s cancelled negotiation", async (reason) => {
	const [native] = await streamPair({ delay: 0 });
	const { node, connection, peer } = stalledStream(native);
	Reflect.set(connection, "remoteAddr", "/webrtc");
	vi.spyOn(native, "close").mockResolvedValue(undefined);
	const port = createSnapshotChunkProtocolPort(node, CREATOR_SUCCESSOR_PROTOCOL);
	const controller = new AbortController();
	const { signal } = controller;
	vi.useFakeTimers();
	await (await port.open(peer, { signal })).close();
	const abort = vi.spyOn(native, "abort");
	vi.spyOn(connection, "newStream").mockImplementationOnce(
		() => new Promise<Stream>((resolve) => setTimeout(() => resolve(native), 600))
	);
	const failed = expect(port.open(peer, { signal, canRetry: true })).rejects.toMatchObject({
		code: reason === "caller" ? "aborted" : "connection-unavailable",
	});
	if (reason === "caller") controller.abort();
	await vi.advanceTimersByTimeAsync(599);
	expect(node["_snapshotOutboundCounts"].get(connection)).toBe(1);
	await vi.advanceTimersByTimeAsync(1);
	await failed;
	expect(abort).toHaveBeenCalledTimes(1);
	expect(node["_snapshotOutboundCounts"].has(connection)).toBe(false);
	await port.close();
});
