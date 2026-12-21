import { Message, MessageType } from "@ts-drp/types";
import { setTimeout as delay } from "node:timers/promises";

import { DRPNode } from "../src/index.js";

const topic = "benchmark-topic";

export function createPeer(seed: string): DRPNode {
	const log = { level: "silent" } as const;
	return new DRPNode(
		{
			network_config: { bootstrap_peers: [], listen_addresses: ["/ip4/127.0.0.1/tcp/0/ws"], log_config: log },
			keychain_config: { private_key_seed: seed },
			log_config: log,
		},
		{ reconnect: false }
	);
}

export async function startPeer(node: DRPNode, receive: (message: Message) => void): Promise<string> {
	await node.start();
	node.messageQueueManager.subscribe(topic, receive);
	node.addCustomGroup(topic);
	const address = node.networkNode.getMultiaddrs()?.find((addr) => addr.startsWith("/ip4/127.0.0.1/"));
	if (!address) throw new Error("Missing loopback address");
	return address;
}

export async function waitForPeers(node: DRPNode, count: number): Promise<void> {
	const deadline = Date.now() + 15000;
	while (node.networkNode.getGroupPeers(topic).length < count) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for GossipSub subscriptions");
		await delay(25);
	}
}

// The product wire permits CUSTOM (8). Supply the queue key for DRPNode.dispatchMessage.
export async function publish(node: DRPNode, sequence: number, size: number): Promise<void> {
	const data = Buffer.alloc(size);
	data.writeUInt32BE(sequence);
	await node.networkNode.publishMessage(
		topic,
		Message.create({
			sender: node.networkNode.peerId,
			type: MessageType.MESSAGE_TYPE_CUSTOM,
			objectId: topic,
			data,
		})
	);
}
