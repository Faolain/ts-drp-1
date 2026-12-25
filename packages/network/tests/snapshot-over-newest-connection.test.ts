import type { Connection } from "@libp2p/interface";
import type { DRPNetworkNodeConfig } from "@ts-drp/types";
import { afterEach, expect, test, vi } from "vitest";

import { DRPNetworkNode } from "../src/node.js";
import { createSnapshotChunkProtocolPort } from "../src/snapshot-transfer.js";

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
