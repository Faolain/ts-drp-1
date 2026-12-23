import { privateKeyFromRaw } from "@libp2p/crypto/keys";
import { type Address, type PeerId } from "@libp2p/interface";
import { peerIdFromPublicKey } from "@libp2p/peer-id";
import type { SignedDrpRecordV1 } from "@ts-drp/rendezvous";
import type { ControlPlaneEvent, DRPNetworkNode, DRPNodeConfig } from "@ts-drp/types";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DRPNode } from "../src/index.js";
import { log } from "../src/logger.js";

const NAMESPACE = `drp-network:v1:${"a".repeat(43)}`;
const ENDPOINTS = ["http://127.0.0.1:18301/readiness-a", "http://127.0.0.1:18302/readiness-b"] as const;

interface RegistrationRunner {
	fn(): Promise<boolean>;
	stop(): void;
}

interface Peer {
	readonly connect: ReturnType<typeof vi.fn>;
	readonly events: ControlPlaneEvent[];
	readonly node: DRPNode;
	addressesReady: boolean;
	publish(): Promise<void>;
}

/** Stores whatever it is sent, as the shared Playwright registry fixture did. */
class UncheckedRegistry {
	readonly records = new Map<string, SignedDrpRecordV1>();
	available = true;

	fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
		if (!this.available) return Promise.reject(new Error("registry offline"));
		const url = new URL(input instanceof Request ? input.url : input.toString());
		if (typeof init?.body !== "string") throw new Error("registry request omitted its body");
		const body = JSON.parse(init.body) as { namespace?: string; record?: SignedDrpRecordV1 };
		if (url.pathname.endsWith("/v1/register") && body.record !== undefined) {
			this.records.set(`${url.port}:${body.record.namespace}:${body.record.peerId}`, body.record);
			return json({ accepted: true, endpointId: url.port, sequence: body.record.sequence });
		}
		const prefix = `${url.port}:${body.namespace}:`;
		const records = [...this.records].filter(([key]) => key.startsWith(prefix));
		return json({ endpointId: url.port, records: records.map(([, record]) => ({ admissionMode: "invite", record })) });
	}
}

describe("rendezvous before a peer has any address", () => {
	const nodes: DRPNode[] = [];

	afterEach(async () => {
		await Promise.allSettled(nodes.splice(0).map((node) => node.stop()));
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("lets a member that has no address yet find and dial the creator", async () => {
		const registry = installRegistry();
		const creator = await startPeer("readiness-creator", true);
		const member = await startPeer("readiness-member", false);
		await creator.publish();
		await member.publish();
		const error = vi.spyOn(log, "error");

		await member.node["_connectRoomCreator"](`${creator.node.networkNode.peerId}:readiness-room`);

		expect(error).not.toHaveBeenCalled();
		expect(member.connect).toHaveBeenCalledWith(creator.node.networkNode.getMultiaddrs());
		expect([...registry.records.values()].every(({ addresses }) => addresses.length > 0)).toBe(true);
	});

	it("reports the missing address, then publishes once one exists", async () => {
		const registry = installRegistry();
		const member = await startPeer("readiness-late", false);
		await member.publish();

		expect(registry.records.size).toBe(0);
		expect(registrations(member).at(-1)).toMatchObject({ outcome: "failed", reason: "no-addresses" });

		member.addressesReady = true;
		await member.publish();

		expect(registry.records.size).toBe(ENDPOINTS.length);
		expect(registrations(member).at(-1)).toMatchObject({ acceptedSourceCount: 2, outcome: "accepted" });
	});

	it("still reports an error when the registries really are unreachable", async () => {
		const registry = installRegistry();
		const member = await startPeer("readiness-outage", true);
		const creator = await startPeer("readiness-outage-creator", true);
		registry.available = false;
		const error = vi.spyOn(log, "error");

		await member.node["_connectRoomCreator"](`${creator.node.networkNode.peerId}:outage-room`);

		expect(error).toHaveBeenCalledWith(
			"::connectObject: Targeted creator rendezvous failed",
			expect.objectContaining({ name: "RendezvousExhaustedError" })
		);
		expect(member.connect).not.toHaveBeenCalled();
	});

	async function startPeer(seed: string, addressesReady: boolean): Promise<Peer> {
		const events: ControlPlaneEvent[] = [];
		const connect = vi.fn((): Promise<void> => Promise.resolve());
		const readiness = { addressesReady };
		const networkNode = fakeNetwork(connect, () => readiness.addressesReady);
		const node = new DRPNode(nodeConfig(seed, events), { networkNode, reconnect: false });
		nodes.push(node);
		await node.start();
		await node["_rendezvousBootstrap"];
		await node["_rendezvousRegistration"];
		const runner = node["_intervals"].get("interval::rendezvous") as unknown as RegistrationRunner;
		runner.stop();
		return Object.assign(readiness, {
			connect,
			events,
			node,
			publish: async (): Promise<void> => void (await runner.fn()),
		});
	}
});

function installRegistry(): UncheckedRegistry {
	const registry = new UncheckedRegistry();
	vi.stubGlobal(
		"fetch",
		vi.fn<typeof globalThis.fetch>((input, init) => registry.fetch(input, init))
	);
	return registry;
}

function registrations(peer: Peer): ControlPlaneEvent[] {
	return peer.events.filter(({ kind }) => kind === "rendezvous-registration");
}

function json(value: unknown): Promise<Response> {
	return Promise.resolve(new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } }));
}

function nodeConfig(seed: string, events: ControlPlaneEvent[]): DRPNodeConfig {
	return {
		keychain_config: { private_key_seed: seed },
		log_config: { level: "silent" },
		network_config: {
			bootstrap_peers: [],
			control_plane: {
				observability: { sink: (event): void => void events.push(event) },
				rollout: { public_components: { public_rendezvous: { enabled: true } } },
				rendezvous: {
					allow_insecure_loopback_fixture: true,
					endpoints: ENDPOINTS,
					namespace: NAMESPACE,
					publish: true,
				},
			},
		},
	} as DRPNodeConfig;
}

function fakeNetwork(connect: ReturnType<typeof vi.fn>, addressesReady: () => boolean): DRPNetworkNode {
	const networkNode = {
		membershipVerifier: undefined,
		peerId: "",
		start: vi.fn((rawPrivateKey?: Uint8Array): Promise<void> => {
			if (rawPrivateKey === undefined) return Promise.reject(new Error("fixture identity key is required"));
			networkNode.peerId = peerIdFromPublicKey(privateKeyFromRaw(rawPrivateKey).publicKey).toString();
			return Promise.resolve();
		}),
		stop: vi.fn((): Promise<void> => Promise.resolve()),
		restart: vi.fn((): Promise<void> => Promise.resolve()),
		isDialable: vi.fn((): Promise<boolean> => Promise.resolve(false)),
		changeTopicScoreParams: vi.fn((): void => undefined),
		removeTopicScoreParams: vi.fn((): void => undefined),
		subscribe: vi.fn((): void => undefined),
		unsubscribe: vi.fn((): void => undefined),
		connectToBootstraps: vi.fn((): Promise<void> => Promise.resolve()),
		connect,
		disconnect: vi.fn((): Promise<void> => Promise.resolve()),
		getPeerMultiaddrs: vi.fn((_peerId: PeerId | string): Promise<Address[]> => Promise.resolve([])),
		getBootstrapNodes: vi.fn((): string[] => []),
		getSubscribedTopics: vi.fn((): string[] => []),
		getMultiaddrs: vi.fn((): string[] =>
			addressesReady() ? [`/ip4/93.184.216.34/tcp/4600/p2p/${networkNode.peerId}`] : []
		),
		getAllPeers: vi.fn((): string[] => []),
		getGroupPeers: vi.fn((): string[] => []),
		broadcastMessage: vi.fn((): Promise<void> => Promise.resolve()),
		publishMessage: vi.fn((): Promise<true> => Promise.resolve(true)),
		gossipTopicFor: vi.fn((): undefined => undefined),
		sendMessage: vi.fn((): Promise<void> => Promise.resolve()),
		sendGroupMessageRandomPeer: vi.fn((): Promise<void> => Promise.resolve()),
		subscribeToMessageQueue: vi.fn((): void => undefined),
		subscribeToGroupPeerChanges: vi.fn((): (() => void) => (): void => undefined),
	} satisfies DRPNetworkNode;
	return networkNode;
}
