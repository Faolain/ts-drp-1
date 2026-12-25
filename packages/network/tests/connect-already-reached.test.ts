import type { Connection, Libp2p } from "@libp2p/interface";
import { multiaddr } from "@multiformats/multiaddr";
import type { DRPNetworkNodeConfig } from "@ts-drp/types";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { DRPNetworkNode } from "../src/node.js";

const REMOTE = "16Uiu2HAmT72TapomemeWskZbmzd4hZcakAzYnTwLtbdsvdaSUvXU";
const hostPolicy = { bootstrapDiscovery: false, coldStartPubsubDiscovery: false, gossipSubPeerExchange: false };

const running: DRPNetworkNode[] = [];
let consoleError: ReturnType<typeof vi.spyOn>;
let consoleWarn: ReturnType<typeof vi.spyOn>;

async function start(config: Partial<DRPNetworkNodeConfig>): Promise<DRPNetworkNode> {
	const node = new DRPNetworkNode(
		{
			bootstrap_peers: [],
			control_plane: {
				address_policy: { allowInsecureWebSocket: true, allowLoopback: true, allowPrivate: true, target: "node" },
			},
			listen_addresses: [],
			log_config: { level: "warn" },
			...config,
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

function reportedFailures(level = consoleWarn): unknown[] {
	return level.mock.calls.filter((args: unknown[]) => args.join(" ").includes("::connect:group:"));
}

describe("connect() when the dial fails", () => {
	beforeEach(() => {
		// The logger takes hold of the console's methods when a node is constructed.
		consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
	});

	afterEach(async () => {
		await Promise.all(running.splice(0).map((node) => node.stop()));
		vi.restoreAllMocks();
	});

	test("reports nothing to callers sharing a dial whose connection duplicates an open relayed one", async () => {
		const relay = await start({ listen_addresses: ["/ip4/127.0.0.1/tcp/0/ws"], relay_service: { enabled: true } });
		const relayAddress = relay.getMultiaddrs().find((address) => address.includes("/ws/p2p/"));
		const remote = await start({ listen_addresses: [`${relayAddress}/p2p-circuit`] });
		await vi.waitFor(() => expect(remote.getMultiaddrs().some((a) => a.includes("/p2p-circuit"))).toBe(true), {
			timeout: 5_000,
		});
		const caller = await start({});
		const relayedAddress = `${relayAddress}/p2p-circuit/p2p/${remote.peerId}`;
		const dialNow = host(caller).dial.bind(host(caller));
		let release = (): void => undefined;
		const released = new Promise<void>((resolve) => (release = resolve));
		const dial = vi.spyOn(host(caller), "dial").mockImplementation(async (...args) => {
			await released;
			return dialNow(...args);
		});

		// All three set out while the peer is unconnected; a relayed link opens before their dial gets through.
		const connecting = [1, 2, 3].map(() => caller.connect(relayedAddress));
		const first = await dialNow(multiaddr(relayedAddress));
		expect(first.limits).toBeDefined();
		release();
		await Promise.all(connecting);

		const outcomes = await Promise.allSettled(dial.mock.results.map(({ value }) => value as Promise<Connection>));
		expect(outcomes.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected", "rejected"]);
		expect(first.status).toBe("open");
		expect(reportedFailures()).toEqual([]);
	});

	test.each([
		{ left: "a direct connection", connections: [{ status: "open" }], reports: 0 },
		{ left: "only a relayed connection", connections: [{ limits: {}, status: "open" }], reports: 1 },
		{ left: "only a closed connection", connections: [{ status: "closed" }], reports: 1 },
		{ left: "no connection", connections: [], reports: 1 },
	])("reports $reports failure(s) when every address failed and $left is left", async ({ connections, reports }) => {
		const caller = await start({});
		vi.spyOn(host(caller), "dial").mockRejectedValue(new AggregateError([], "All multiaddr dials failed"));
		vi.spyOn(host(caller), "getConnections").mockReturnValue(connections as Connection[]);

		await caller.connect(multiaddr(`/ip4/127.0.0.1/tcp/34060/p2p/${REMOTE}`));

		expect(reportedFailures()).toHaveLength(reports);
		// The peer may simply have left: a warning, not an error.
		expect(reportedFailures(consoleError)).toEqual([]);
	});
});
