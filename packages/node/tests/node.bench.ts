import Benchmark from "benchmark";

import { createPeer, publish, startPeer, waitForPeers } from "./benchmark-peer.js";

async function run(): Promise<void> {
	const nodes = [0, 1, 2].map((i) => createPeer(`peer${i}`));
	let sequence = 0;
	const pending = new Set<number>();
	let delivered: (() => void) | undefined;
	try {
		const addresses: string[] = [];
		for (const [index, node] of nodes.entries()) {
			const address = await startPeer(node, (message) => {
				if (message.data.length !== 1024 || Buffer.from(message.data).readUInt32BE() !== sequence) return;
				if (pending.delete(index) && pending.size === 0) delivered?.();
			});
			for (const peer of addresses) await node.networkNode.connect(peer);
			addresses.push(address);
		}
		await Promise.all(nodes.map((node) => waitForPeers(node, nodes.length - 1)));
		await new Promise<void>((resolve, reject) => {
			const suite = new Benchmark.Suite();
			suite
				.add("Send 1 KiB to two other DRP nodes", {
					defer: true,
					maxTime: 10,
					fn(deferred: Benchmark.Deferred) {
						const sender = sequence++ % nodes.length;
						for (const i of nodes.keys()) if (i !== sender) pending.add(i);
						const timer = setTimeout(() => reject(new Error(`Delivery timeout for message ${sequence}`)), 5000);
						const received = new Promise<void>((done) => {
							delivered = done;
						});
						Promise.all([publish(nodes[sender], sequence, 1024), received]).then(
							() => {
								clearTimeout(timer);
								deferred.resolve();
							},
							(error) => {
								clearTimeout(timer);
								reject(error);
							}
						);
					},
				})
				.on("error", (event: Benchmark.Event) => reject(new Error(String(event.target))))
				.on("cycle", (event: Benchmark.Event) => console.log(String(event.target)))
				.on("complete", () => resolve())
				.run({ async: true });
		});
	} finally {
		await Promise.all(nodes.map((node) => node.stop()));
	}
}

void run();
