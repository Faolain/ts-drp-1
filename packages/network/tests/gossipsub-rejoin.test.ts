import type { Connection, PeerId, Stream } from "@libp2p/interface";
import { peerIdFromString } from "@libp2p/peer-id";
import { streamPair } from "@libp2p/utils";
import { multiaddr } from "@multiformats/multiaddr";
import { expect, it, vi } from "vitest";

import { DRPNetworkNode } from "../src/node.js";

const remotePeer = peerIdFromString("16Uiu2HAmTY71bbCHtmYD3nvVKUGbk7NWqLBbPFNng4jhaXJHi3W5");
const protocol = "/meshsub/1.2.0";

// Exercise the pinned router with in-memory streams. Let the old transport
// stay open while a new connection arrives under exactly the same identity.
interface Router {
	onPeerConnected(peer: PeerId, connection: Connection): void;
	onIncomingStream(stream: Stream, connection: Connection): void;
	onPeerDisconnected(peer: PeerId): void;
	streamsOutbound: Map<string, unknown>;
}

async function link(): Promise<{ inbound: Stream; outbound: Stream; connection: Connection }> {
	const [inbound] = await streamPair({ protocol });
	const [outbound] = await streamPair({ protocol });
	vi.spyOn(outbound, "send");
	const open = vi.fn(() => Promise.resolve(outbound));
	const connection = {
		remotePeer,
		remoteAddr: multiaddr("/ip4/127.0.0.1/tcp/1234"),
		direction: "inbound",
		status: "open",
		newStream: open,
	} as unknown as Connection;
	return { inbound, outbound, connection };
}

it("resends subscriptions on a replacement inbound connection before stale transport shutdown", async () => {
	const node = new DRPNetworkNode({ bootstrap_peers: [], listen_addresses: [], log_config: { level: "silent" } });
	await node.start();
	try {
		const router = Reflect.get(node, "_pubsub") as Router;
		node.subscribe("rejoining-room");
		const old = await link();
		router.onIncomingStream(old.inbound, old.connection);
		await vi.waitFor(() => expect(old.outbound.send).toHaveBeenCalled());
		const replacement = await link();
		router.onIncomingStream(replacement.inbound, replacement.connection);
		await vi.waitFor(() => expect(replacement.outbound.send).toHaveBeenCalled());
		expect(replacement.connection.newStream).toHaveBeenCalledOnce();
		const sent = vi.mocked(replacement.outbound.send).mock.calls[0][0];
		expect(new TextDecoder().decode(sent.subarray())).toContain("rejoining-room");
		const selected = router.streamsOutbound.get(String(remotePeer));
		expect(selected).toBeDefined();
		old.outbound.abort(new Error("late transport teardown"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(router.streamsOutbound.get(String(remotePeer))).toBe(selected);
		router.onPeerDisconnected(remotePeer);
		await new Promise((resolve) => setImmediate(resolve));
		expect(router.streamsOutbound.has(String(remotePeer))).toBe(false);
		expect(replacement.connection.newStream).toHaveBeenCalledOnce();
	} finally {
		await node.stop();
	}
});
it("keeps a healthy outbound on an independent simultaneous dial", async () => {
	const node = new DRPNetworkNode({ bootstrap_peers: [], listen_addresses: [], log_config: { level: "silent" } });
	await node.start();
	try {
		const router = Reflect.get(node, "_pubsub") as Router;
		node.subscribe("independent-dial");
		const outgoing = await link();
		router.onPeerConnected(remotePeer, outgoing.connection);
		await vi.waitFor(() => expect(outgoing.outbound.send).toHaveBeenCalled());
		const original = router.streamsOutbound.get(String(remotePeer));
		const incoming = await link();
		router.onIncomingStream(incoming.inbound, incoming.connection);
		const replacement = await link();
		router.onIncomingStream(replacement.inbound, replacement.connection);
		await new Promise((resolve) => setImmediate(resolve));
		expect(router.streamsOutbound.get(String(remotePeer))).toBe(original);
		expect(incoming.connection.newStream).not.toHaveBeenCalled();
		expect(replacement.connection.newStream).not.toHaveBeenCalled();
		router.onPeerDisconnected(remotePeer);
	} finally {
		await node.stop();
	}
});
