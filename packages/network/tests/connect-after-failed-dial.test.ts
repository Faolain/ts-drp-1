import type { Libp2p } from "@libp2p/interface";
import { peerIdFromString } from "@libp2p/peer-id";
import { type DRPNetworkNodeConfig, Message, MessageType } from "@ts-drp/types";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { DRPNetworkNode } from "../src/node.js";

const hostPolicy = { bootstrapDiscovery: false, coldStartPubsubDiscovery: false, gossipSubPeerExchange: false };
const running: DRPNetworkNode[] = [];

async function start(listen: string[]): Promise<DRPNetworkNode> {
	const node = new DRPNetworkNode(
		{
			bootstrap_peers: [],
			control_plane: {
				address_policy: { allowInsecureWebSocket: true, allowLoopback: true, allowPrivate: true, target: "node" },
			},
			listen_addresses: listen,
			log_config: { level: "silent" },
		} as DRPNetworkNodeConfig,
		{ hostPolicy }
	);
	running.push(node);
	await node.start();
	return node;
}

function host(node: DRPNetworkNode): Libp2p {
	const value = node["_node"];
	if (value === undefined) throw new Error("expected a started node");
	return value;
}

// A page that was reloaded knows its peers' ids, but has no address of them until its rendezvous lookup answers.
// What it sends meanwhile fails, and must not stand in the way of the addresses once they are found.
describe("connect() with discovered addresses after a dial to the same peer failed", () => {
	let caller: DRPNetworkNode;
	let remote: DRPNetworkNode;
	let address: string;

	beforeEach(async () => {
		caller = await start([]);
		remote = await start(["/ip4/127.0.0.1/tcp/0/ws"]);
		address = remote.getMultiaddrs().find((value) => value.includes("/ws/p2p/")) ?? "";
	});

	afterEach(async () => {
		await Promise.all(running.splice(0).map((node) => node.stop()));
		vi.restoreAllMocks();
	});

	test("reaches the peer after a message to it could not be sent for want of an address", async () => {
		const message = Message.create({ data: new Uint8Array(), objectId: "", type: MessageType.MESSAGE_TYPE_CUSTOM });
		await expect(caller.sendMessage(remote.peerId, message)).rejects.toMatchObject({ code: "DIRECT_DIAL_FAILED" });

		await caller.connect([address]);

		expect(caller.getAllPeers()).toContain(remote.peerId);
	});

	test("reaches the peer at its new address after its old one no longer answers", async () => {
		await caller.connect([`/ip4/127.0.0.1/tcp/1/ws/p2p/${remote.peerId}`]);
		expect(caller.getAllPeers()).not.toContain(remote.peerId);

		await caller.connect([address]);

		expect(caller.getAllPeers()).toContain(remote.peerId);
	});

	test("reaches the peer after libp2p's own redial of a lost connection failed", async () => {
		await caller.connect([address]);
		await caller.disconnect(remote.peerId);
		await vi.waitFor(() => expect(caller.getAllPeers()).not.toContain(remote.peerId));
		const peerId = peerIdFromString(remote.peerId);
		await host(caller).peerStore.delete(peerId);
		await expect(host(caller).dial(peerId)).rejects.toThrow();

		await caller.connect([address]);

		expect(caller.getAllPeers()).toContain(remote.peerId);
	});

	test("dials a peer that left less and less often, and reaches it once it is back", async () => {
		const dial = vi.spyOn(host(caller), "dial");
		const left = `/ip4/127.0.0.1/tcp/1/ws/p2p/${remote.peerId}`;
		// Every lookup still finds the peer.
		for (let lookup = 0; lookup < 60; lookup++) {
			await caller.connect([left]);
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		expect(dial.mock.calls.length).toBeGreaterThan(2);
		expect(dial.mock.calls.length).toBeLessThan(20);

		await vi.waitFor(
			async () => {
				await caller.connect([address]);
				expect(caller.getAllPeers()).toContain(remote.peerId);
			},
			{ interval: 50, timeout: 3_000 }
		);
	});
});
