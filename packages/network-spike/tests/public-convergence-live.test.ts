import { createDnsResolver, RecordValidator } from "@ts-drp/rendezvous";
import type { DRPNodeConfig } from "@ts-drp/types";
import type { Libp2p } from "libp2p";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { createV3ZoneApi, type V3ZoneApi } from "../../../examples/grid/src/v3-zone.js";
import type { createV3RoomSession } from "../../../examples/v3-room/src/index.js";
import { createConfiguredRendezvousRegistries, type DRPNode } from "../../node/src/index.js";
import { createNodeRuntime } from "../../node/src/runtime.js";
import { createNodeRoomHeadAuthority } from "../../storage-node/src/room-head.js";
import { createNodeV3RoomStorageHost } from "../../storage-node/src/v3-room-host.js";

// LIVE fully-public two-node convergence — OPT-IN ONLY (`RUN_PUBLIC_LIVE=true`), never a CI gate.
// It sends real traffic to public Nostr relays (relay.damus.io, nos.lol) and the canonical public
// Amino bootstrappers, and depends on ephemeral third-party circuit relays, so it is skipped by
// default. Run it with: `pnpm test:public-convergence`.
//
// What it proves — the COMPLETE "boot on public infra with no DRP-operated relay" story at the
// NODE level: two real DRP nodes each (1) reserve a REAL public Circuit Relay v2 node via the warm
// HOP harvest, (2) publish their record to PUBLIC Nostr and discover each other's record over it
// (read back through the production rendezvous directory), (3) connect through a public relay and
// upgrade to WebRTC, and (4) sync a shared grid object to identical state. Every hop is public.
//
// Note: DRP's sync protocol will NOT run over the *limited* relayed connection itself
// (LimitedConnectionError) — the relay is first-contact/signalling; data flows over the
// `/p2p-circuit -> /webrtc` upgrade, exactly the browser grid's contract. That is why the nodes
// listen on `["/p2p-circuit", "/webrtc"]` (the production default) rather than relay-only.
const RUN_LIVE = process.env.RUN_PUBLIC_LIVE === "true";
const describeLive = RUN_LIVE ? describe : describe.skip;

const NOSTR_RELAYS = ["wss://relay.damus.io", "wss://nos.lol"];
const RUN_TAG = `pubconv-${Date.now().toString(36)}`;
const NAMESPACE = `drp-network:v1:${Buffer.from(RUN_TAG).toString("base64url")}`;
const TEST_TIMEOUT_MS = 200_000;

// The Grid example normally uses IndexedDB. Give each real node its own SQLite host,
// keeping the shipped zone, room, signing and network paths unchanged.
type RoomInput = Parameters<typeof createV3RoomSession>[0];
const hosts = vi.hoisted(() => new Map<string, ReturnType<typeof createNodeV3RoomStorageHost>>());
vi.mock("@ts-drp/example-v3-room", async (original) => {
	const actual = await original<{ createV3RoomSession: typeof createV3RoomSession }>();
	return {
		...actual,
		createV3RoomSession: (input: RoomInput): Promise<unknown> => {
			const storageHost = hosts.get(input.author);
			if (!storageHost) throw new Error("missing Node Grid storage");
			return actual.createV3RoomSession({ ...input, storageHost });
		},
	};
});

async function verifyGridConvergence(creator: DRPNode, writer: DRPNode): Promise<void> {
	const directories: string[] = [];
	const zones: V3ZoneApi[] = [];
	const heads: ReturnType<typeof createNodeRoomHeadAuthority>[] = [];
	function open(node: DRPNode): V3ZoneApi {
		const directory = mkdtempSync(join(tmpdir(), "public-convergence-"));
		directories.push(directory);
		hosts.set(node.keychain.localAuthorId, createNodeV3RoomStorageHost({ directory, initialization: () => "create" }));
		const zone = createV3ZoneApi(
			node,
			() => undefined,
			() => {
				const head = createNodeRoomHeadAuthority({
					filename: join(directory, "external-floor.sqlite"),
					initialization: { kind: "create" },
				});
				heads.push(head);
				return head;
			}
		);
		zones.push(zone);
		return zone;
	}
	try {
		const first = open(creator);
		const second = open(writer);
		await first.create([second.snapshot().enrollment]);
		await second.join(first.snapshot().invite);
		await waitFor(() => first.snapshot().ready && second.snapshot().ready, 15_000, "both writers ready");
		const blocks = [
			{ id: "alice-1", kind: "stone", x: 2, y: 1 },
			{ id: "bob-1", kind: "stone", x: 1, y: 3 },
			{ id: "alice-2", kind: "stone", x: 3, y: 1 },
			{ id: "bob-2", kind: "stone", x: 1, y: 4 },
		] as const;
		await Promise.all([first.placeBlock(blocks[0]), second.placeBlock(blocks[1])]);
		await Promise.all([first.placeBlock(blocks[2]), second.placeBlock(blocks[3])]);
		await waitFor(
			() => zones.every((zone) => zone.snapshot().blocks.length === blocks.length),
			90_000,
			"grid convergence"
		);
		const a = first.snapshot();
		const b = second.snapshot();
		expect(a.blocks).toEqual(expect.arrayContaining(blocks));
		expect(b.blocks).toEqual(a.blocks);
		expect(a.durableVertexCount).toBeGreaterThan(2);
		expect(b.durableVertexCount).toBe(a.durableVertexCount);
		expect(b.acceptedOperationDigest).toBe(a.acceptedOperationDigest);
	} finally {
		await Promise.allSettled(zones.map((zone) => zone.close()));
		await Promise.allSettled(heads.map((head) => head.close()));
		hosts.clear();
		for (const directory of directories) rmSync(directory, { recursive: true, force: true });
	}
}

function makeConfig(seed: string): DRPNodeConfig {
	return {
		keychain_config: { private_key_seed: seed },
		log_config: { level: "error" },
		network_config: {
			bootstrap_peers: [],
			listen_addresses: ["/p2p-circuit", "/webrtc"],
			log_config: { level: "error" },
			control_plane: {
				address_policy: { target: "node" },
				rendezvous: {
					endpoints: [],
					namespace: NAMESPACE,
					nostr: { relays: NOSTR_RELAYS },
					publish: true,
					record_ttl_ms: 60_000,
					refresh_interval_ms: 2_000,
				},
				rollout: {
					public_components: { delegated_routing: { enabled: true }, public_rendezvous: { enabled: true } },
				},
				routing: {
					node: {
						enabled: true,
						network: "public",
						public_network_acknowledgement: "I_ACKNOWLEDGE_PUBLIC_NETWORK_TRAFFIC",
					},
				},
			},
		},
	};
}

async function waitFor(fn: () => boolean | Promise<boolean>, ms: number, label: string, pollMs = 500): Promise<void> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (await fn()) return;
		await new Promise((resolve) => setTimeout(resolve, pollMs));
	}
	throw new Error(`timeout waiting for ${label} after ${ms}ms`);
}

const circuitAddrs = (node: DRPNode): string[] =>
	(node.networkNode.getMultiaddrs() ?? [])
		.map(String)
		.filter((a) => a.includes("/p2p-circuit"));
const libp2pOf = (node: DRPNode): Libp2p => Reflect.get(node.networkNode, "_node") as Libp2p;
const connectionsToPeer = (node: DRPNode, peerId: string): ReturnType<Libp2p["getConnections"]> =>
	libp2pOf(node)
		.getConnections()
		.filter((c) => c.remotePeer.toString() === peerId);

/**
 * Read-only production Nostr directory — proves public discovery through the real reader path.
 * @param node
 */
function makeReader(node: DRPNode): ReturnType<typeof createConfiguredRendezvousRegistries> {
	return createConfiguredRendezvousRegistries({
		clientId: `${node.networkNode.peerId}-reader`,
		publicRendezvousEnabled: true,
		rendezvousConfig: { endpoints: [], namespace: NAMESPACE, nostr: { relays: NOSTR_RELAYS }, publish: false },
		secp256k1PrivateKey: node.keychain.secp256k1PrivateKey,
		validatorFactory: () => new RecordValidator({ addressPolicyOptions: {}, resolver: createDnsResolver() }),
	});
}

it("converges the live test's Grid on two loopback-only nodes", async () => {
	const start = (seed: string): ReturnType<typeof createNodeRuntime> =>
		createNodeRuntime({
			keychain_config: { private_key_seed: seed },
			log_config: { level: "silent" },
			network_config: {
				bootstrap_peers: [],
				listen_addresses: ["/ip4/127.0.0.1/tcp/0/ws"],
				log_config: { level: "silent" },
			},
		});
	const { node: creator } = await start("loopback-grid-creator");
	try {
		const { node: writer } = await start("loopback-grid-writer");
		try {
			const addresses = creator.networkNode.getMultiaddrs();
			if (!addresses?.length) throw new Error("loopback Grid did not bind a listener");
			await writer.networkNode.connect(addresses);
			await verifyGridConvergence(creator, writer);
		} finally {
			await writer.stop();
		}
	} finally {
		await creator.stop();
	}
}, 60_000);

describeLive("live fully-public two-node convergence (opt-in: RUN_PUBLIC_LIVE=true)", () => {
	it(
		"two DRP nodes discover over public Nostr, connect via a public relay, and converge a grid object",
		async () => {
			const runtimeA = await createNodeRuntime(makeConfig(`${RUN_TAG}-a`));
			const runtimeB = await createNodeRuntime(makeConfig(`${RUN_TAG}-b`));
			const A = runtimeA.node;
			const B = runtimeB.node;
			try {
				// 1. Both nodes reserve a REAL public circuit relay via the warm HOP harvest.
				await waitFor(
					() => circuitAddrs(A).length > 0 && circuitAddrs(B).length > 0,
					60_000,
					"public relay reservations"
				);
				expect(circuitAddrs(A).length).toBeGreaterThan(0);
				expect(circuitAddrs(B).length).toBeGreaterThan(0);

				// 2. Both records (incl. circuit addrs) are discoverable on PUBLIC Nostr.
				const reader = makeReader(B);
				expect(reader).toBeDefined();
				if (reader === undefined) throw new Error("rendezvous reader unavailable");
				let recA: { readonly peerId: string; readonly addresses: readonly string[] } | undefined;
				await waitFor(
					async () => {
						const validated = await reader.discover(NAMESPACE, AbortSignal.timeout(10_000)).catch(() => []);
						const records = validated.map((v) => v.record);
						recA = records.find(
							(r) => r.peerId === A.networkNode.peerId && r.addresses.some((x) => x.includes("/p2p-circuit"))
						);
						const recB = records.find(
							(r) => r.peerId === B.networkNode.peerId && r.addresses.some((x) => x.includes("/p2p-circuit"))
						);
						return recA !== undefined && recB !== undefined;
					},
					60_000,
					"both records with circuit addrs on public Nostr",
					2_000
				);
				expect(recA).toBeDefined();
				if (recA === undefined) throw new Error("A record not discovered on public Nostr");

				// 3. Connect B -> A through A's PUBLIC relay circuit address (from the Nostr record),
				//    upgrading to WebRTC (DRP sync will not run on the limited relayed connection).
				const webrtcAddrs = recA.addresses.filter((x) => x.includes("/p2p-circuit/webrtc/"));
				const circuitOnly = recA.addresses.filter((x) => x.includes("/p2p-circuit") && !x.includes("/webrtc"));
				const target = webrtcAddrs.length > 0 ? webrtcAddrs : circuitOnly;
				await B.networkNode.connect(target).catch(() => B.networkNode.connect(circuitOnly));
				await waitFor(() => connectionsToPeer(B, A.networkNode.peerId).length > 0, 30_000, "B connected to A");
				const conns = connectionsToPeer(B, A.networkNode.peerId).map((c) => c.remoteAddr.toString());
				// The connection path must go through a circuit relay (no local/direct listen exists).
				expect(conns.some((a) => a.includes("/p2p-circuit"))).toBe(true);

				// 4. Both enrolled writers publish independent edits over the connected transport.
				await verifyGridConvergence(A, B);
			} finally {
				await Promise.allSettled([A.stop(), B.stop()]);
			}
		},
		TEST_TIMEOUT_MS
	);
});
