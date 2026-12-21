import { setTimeout as delay } from "node:timers/promises";

import { createPeer, publish, startPeer, waitForPeers } from "../benchmark-peer.js";

async function run(): Promise<void> {
	const [seed, rate, address] = process.argv.slice(2);
	const messagesPerSecond = Number(rate);
	const count = 10 * messagesPerSecond;
	const node = createPeer(seed);
	const received = new Set<number>();
	try {
		const local = await startPeer(node, (message) => {
			if (message.sender !== node.networkNode.peerId && message.data.length === 64) {
				received.add(Buffer.from(message.data).readUInt32BE());
			}
		});
		if (address) await node.networkNode.connect(address);
		else process.send?.(local);
		await waitForPeers(node, 1);
		for (let i = 0; i < count; i++) {
			await publish(node, i, 64);
			await delay(1000 / messagesPerSecond);
		}
		const deadline = Date.now() + 5000;
		while (received.size < count) {
			if (Date.now() >= deadline) throw new Error(`Received ${received.size}/${count} messages`);
			await delay(25);
		}
		process.send?.(process.resourceUsage().maxRSS);
	} finally {
		await node.stop();
	}
}
void run();
