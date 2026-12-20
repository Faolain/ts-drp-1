import { circuitRelayServer } from "@libp2p/circuit-relay-v2";
import { gossipsub } from "@libp2p/gossipsub";
import { identify } from "@libp2p/identify";
import { noise } from "@libp2p/noise";
import { pubsubPeerDiscovery } from "@libp2p/pubsub-peer-discovery";
import { tcp } from "@libp2p/tcp";
import { webSockets } from "@libp2p/websockets";
import { yamux } from "@libp2p/yamux";
import { createLibp2p, type Libp2pOptions } from "libp2p";

import type { OperatorOptions } from "../program.js";
import type { Service } from "./service.js";

export async function relay(
	options: OperatorOptions,
	privateKey: NonNullable<Libp2pOptions["privateKey"]>
): Promise<Service> {
	const node = await createLibp2p({
		privateKey,
		addresses: { listen: options.listen ?? ["/ip4/127.0.0.1/tcp/0/ws"] },
		transports: [tcp(), webSockets()],
		connectionEncrypters: [noise()],
		streamMuxers: [yamux()],
		peerDiscovery: [pubsubPeerDiscovery({ topics: [`ts-drp/discovery/${options.operatorGroup}`] })],
		services: {
			identify: identify(),
			relay: circuitRelayServer(),
			pubsub: gossipsub({ allowPublishToZeroTopicPeers: true }),
		},
	});
	return {
		status: () => ({ peerId: node.peerId.toString(), addresses: node.getMultiaddrs().map((a) => a.toString()) }),
		close: async () => node.stop(),
	};
}
