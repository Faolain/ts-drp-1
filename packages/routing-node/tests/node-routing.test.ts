import { DRPNetworkNode } from "@ts-drp/network";
import {
	AMINO_DHT_PROTOCOL,
	createNodeRouting,
	namespaceCid,
	type NodeRouting,
	PUBLIC_NETWORK_ACKNOWLEDGEMENT,
	type RoutingPeer,
} from "@ts-drp/routing-node";
import { describe, expect, it, vi } from "vitest";

describe("NodeRouting", () => {
	it("performs local Amino peer lookup and provider publication through the production host seam", async () => {
		const nodes: NodeRouting[] = [];
		const signal = AbortSignal.timeout(9_000);
		try {
			const server = await createNodeRouting({
				limits: { maxResults: 1 },
				mode: "server",
				network: "local",
			});
			nodes.push(server);
			const serverStatus = await server.status(signal);
			const bootstrapAddress = serverStatus.addresses.find(({ decision }) => decision.dialable)?.address;
			expect(bootstrapAddress).toBeDefined();
			if (bootstrapAddress === undefined) throw new Error("server has no dialable bootstrap address");

			const publisher = await createNodeRouting({
				bootstrapPeers: [],
				mode: "client",
				network: "local",
			});
			nodes.push(publisher);
			await publisher.connect(withPeerId(bootstrapAddress, server.peerId), signal);
			await publisher.waitForRoutingTable(1, signal);

			await expect(publisher.findPeer(server.peerId, signal)).resolves.toMatchObject({ peerId: server.peerId });

			const cid = await namespaceCid("drp/phase-02/local-provider");
			await publisher.provide(cid, signal);
			// ADD_PROVIDER is a one-way Kademlia RPC (no response frame), so publisher.provide()
			// resolves once the outbound write completes — before the server finishes committing
			// the provider record and peerStore entry. Poll bounded by the test signal until visible.
			const providers = await waitForProvider(server, cid, publisher.peerId, signal);
			expect(providers.some(({ peerId }) => peerId === publisher.peerId)).toBe(true);
			await publisher.cancelReprovide(cid, signal);

			expect(publisher.measurements.map(({ operation }) => operation)).toEqual(
				expect.arrayContaining(["bootstrap", "connect", "findPeer", "provide", "cancelReprovide"])
			);
		} finally {
			await Promise.allSettled(nodes.reverse().map((node) => node.stop()));
		}
	}, 10_000);

	it("freezes Amino constants, stable namespace CIDs, and constructor bounds", async () => {
		const first = await namespaceCid("drp/testing");
		const repeated = await namespaceCid("drp/testing");
		const different = await namespaceCid("drp/other");
		expect(first.toString()).toBe(repeated.toString());
		expect(first.toString()).not.toBe(different.toString());
		expect(AMINO_DHT_PROTOCOL).toBe("/ipfs/kad/1.0.0");
		expect(PUBLIC_NETWORK_ACKNOWLEDGEMENT).toBe("I_ACKNOWLEDGE_PUBLIC_NETWORK_TRAFFIC");

		await expect(createNodeRouting({ limits: { maxOperations: 0 } })).rejects.toThrow(/maxOperations/u);
		await expect(createNodeRouting({ limits: { maxNetworkRequests: 0 } })).rejects.toThrow(/maxNetworkRequests/u);
		await expect(createNodeRouting({ limits: { maxResults: 129 } })).rejects.toThrow(/maxResults/u);
		await expect(createNodeRouting({ limits: { maxAddressesPerPeer: Number.NaN } })).rejects.toThrow(
			/maxAddressesPerPeer/u
		);
	});

	it("routes explicit connects through the production bounded-dial owner", async (context) => {
		if (
			typeof Object.getOwnPropertyDescriptor(DRPNetworkNode.prototype, "getPeerSelectionSnapshot")?.value !== "function"
		) {
			context.skip();
			return;
		}
		const safeDial = vi.spyOn(DRPNetworkNode.prototype, "safeDial").mockResolvedValue(undefined);
		const routing = await createNodeRouting({
			bootstrapPeers: [],
			mode: "client",
			network: "local",
		});
		try {
			safeDial.mockClear();
			const address = "/ip4/127.0.0.1/tcp/65530/p2p/12D3KooWJ5w8fHqYvP6SgT4DcNeRuXMxLPrTbW1YsAqkH8u9mZ2R";
			await routing.connect(address);
			expect(safeDial).toHaveBeenCalledOnce();
			expect(safeDial.mock.calls[0]?.[0].toString()).toBe(address);
			expect(safeDial.mock.calls[0]?.[2]).toBeInstanceOf(AbortSignal);
		} finally {
			await routing.stop();
			safeDial.mockRestore();
		}
	});

	it("retries provider discovery across delayed one-way ADD_PROVIDER server ingest and honors abort", async () => {
		vi.useFakeTimers();
		try {
			const expectedPeerId = "12D3KooWJ5w8fHqYvP6SgT4DcNeRuXMxLPrTbW1YsAqkH8u9mZ2R";
			let attempts = 0;
			const delayedServer: Pick<NodeRouting, "findProviders"> = {
				findProviders(): AsyncIterable<RoutingPeer> {
					attempts += 1;
					if (attempts === 1) return toAsyncIterable([]);
					return toAsyncIterable([
						{
							addressDecisions: [],
							addresses: [],
							inputAddressCount: 0,
							peerId: expectedPeerId,
							truncatedAddressCount: 0,
						},
					]);
				},
			};
			const cid = await namespaceCid("drp/phase-02/delayed-provider");
			const pending = waitForProvider(delayedServer, cid, expectedPeerId, new AbortController().signal);
			await vi.advanceTimersByTimeAsync(100);
			const providers = await pending;
			expect(attempts).toBe(2);
			expect(providers.some(({ peerId }) => peerId === expectedPeerId)).toBe(true);

			const emptyServer: Pick<NodeRouting, "findProviders"> = {
				findProviders(): AsyncIterable<RoutingPeer> {
					// Simulates a server that never receives the provider record.
					return toAsyncIterable([]);
				},
			};
			const abortController = new AbortController();
			const abortedWait = waitForProvider(emptyServer, cid, expectedPeerId, abortController.signal);
			const rejection = expect(abortedWait).rejects.toThrow("provider wait aborted");
			abortController.abort(new Error("provider wait aborted"));
			await rejection;
		} finally {
			vi.useRealTimers();
		}
	});
});

function withPeerId(address: string, peerId: string): string {
	return address.includes("/p2p/") ? address : `${address}/p2p/${peerId}`;
}

async function waitForProvider(
	routing: Pick<NodeRouting, "findProviders">,
	cid: Parameters<NodeRouting["findProviders"]>[0],
	expectedPeerId: string,
	signal: AbortSignal
): Promise<RoutingPeer[]> {
	while (true) {
		signal.throwIfAborted();
		const providers = await collect(routing.findProviders(cid, signal));
		if (providers.some(({ peerId }) => peerId === expectedPeerId)) return providers;
		await abortableDelay(100, signal);
	}
}

function abortableDelay(durationMs: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason);
			return;
		}
		const onAbort = (): void => {
			clearTimeout(timeout);
			reject(signal.reason);
		};
		const timeout = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, durationMs);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

function toAsyncIterable<Value>(values: readonly Value[]): AsyncIterable<Value> {
	return {
		[Symbol.asyncIterator](): AsyncIterator<Value> {
			let index = 0;
			return {
				next(): Promise<IteratorResult<Value>> {
					if (index >= values.length) return Promise.resolve({ done: true, value: undefined });
					const value = values[index];
					index += 1;
					return Promise.resolve({ done: false, value });
				},
			};
		},
	};
}

async function collect<Value>(source: AsyncIterable<Value>): Promise<Value[]> {
	const values: Value[] = [];
	for await (const value of source) values.push(value);
	return values;
}
