import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { GRID_ROLLOVER_BUDGET } from "../examples/grid/src/rollover.js";
import { createV3ZoneApi, type V3ZoneApi } from "../examples/grid/src/v3-zone.js";
import type { createV3RoomSession } from "../examples/v3-room/src/index.js";
import { DRPNode } from "../packages/node/src/index.js";
import { createNodeRoomHeadAuthority } from "../packages/storage-node/src/room-head.js";
import { createNodeV3RoomStorageHost } from "../packages/storage-node/src/v3-room-host.js";

// A member commits a trade the creator never receives (a lost connection), and the creator rolls over. The
// trade's proof is signed for the closed epoch. The zone had no displacement policy for it, so installing
// the next checkpoint threw "v3 room settlement policy is unavailable", then and on every reopen: the member
// was shut out of the zone for good, with its later blocks. It now expires, and the page says so.
// The shipped Grid zone on real DRPNodes; only the storage host is wired (Node SQLite).

type RoomInput = Parameters<typeof createV3RoomSession>[0];
const wiring = vi.hoisted(() => ({ hosts: new Map<string, unknown>() }));
vi.mock("@ts-drp/example-v3-room", async (original) => {
	const actual = await original<{ readonly createV3RoomSession: typeof createV3RoomSession }>();
	return {
		...actual,
		createV3RoomSession: ({ storageBackend: _browser, ...input }: RoomInput & { storageBackend?: unknown }): unknown =>
			actual.createV3RoomSession({ ...input, storageHost: wiring.hosts.get(input.author) } as RoomInput),
	};
});

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	const failed: unknown[] = [];
	for (const close of closers.splice(0).reverse()) await close().catch((error: unknown) => failed.push(error));
	wiring.hosts.clear();
	expect(failed, "native owners join").toEqual([]);
});

async function openPeer(root: string, name: string): Promise<Readonly<{ node: DRPNode; open(): V3ZoneApi }>> {
	const node = new DRPNode({
		keychain_config: { private_key_seed: `grid-displaced-trade-${name}` },
		log_config: { level: "silent" },
		network_config: {
			bootstrap_peers: [],
			listen_addresses: ["/ip4/127.0.0.1/tcp/0/ws"],
			log_config: { level: "silent" },
		},
	});
	await node.start();
	closers.push(() => node.stop());
	const directory = join(root, name);
	mkdirSync(directory);
	const created = new Set<string>();
	wiring.hosts.set(
		node.keychain.localAuthorId,
		createNodeV3RoomStorageHost({
			directory,
			initialization: ({ name: store, family }) => {
				const key = `${store}/${family}`;
				if (created.has(key)) return "reopen";
				created.add(key);
				return "create";
			},
		})
	);
	let opened = false;
	const open = (): V3ZoneApi => {
		const zone = createV3ZoneApi(
			node,
			() => undefined,
			() => {
				const floor = createNodeRoomHeadAuthority({
					filename: join(directory, "external-floor.sqlite"),
					initialization: { kind: opened ? "reopen" : "create" },
				});
				opened = true;
				closers.push(() => floor.close());
				return floor;
			}
		);
		closers.push(() => zone.close());
		return zone;
	};
	return { node, open };
}

it("a member's trade displaced by a rollover expires, and the member stays in the zone", async () => {
	const root = mkdtempSync(join(tmpdir(), "grid-displaced-trade-"));
	closers.push(() => Promise.resolve(rmSync(root, { recursive: true, force: true })));
	const creatorPeer = await openPeer(root, "creator");
	const memberPeer = await openPeer(root, "member");
	const creator = creatorPeer.open();
	const member = memberPeer.open();
	await memberPeer.node.networkNode.connect(creatorPeer.node.networkNode.getMultiaddrs() ?? []);
	await creator.create([member.snapshot().enrollment]);
	await member.join(creator.snapshot().invite);
	const anchor = (zone: V3ZoneApi): string | undefined => zone.snapshot().outcomeContext?.anchorDigest;
	const kinds = (zone: V3ZoneApi): readonly string[] => zone.snapshot().blocks.map((block) => block.kind);

	const genesis = anchor(creator);
	const { exactCanonicalIntentHex, exactCanonicalPayloadHex } = await member.prepareTradeIntent({
		clientOperationId: "lost-trade",
		counterpartyAuthor: creator.snapshot().localAuthor,
		offeredAsset: "sword",
		requestedAsset: "shield",
	});
	const intent = { exactCanonicalIntentHex, exactCanonicalPayloadHex };
	const approvals = [await member.approveTradeIntent(intent), await creator.approveTradeIntent(intent)];
	// Nothing the member sends arrives until the creator has closed the epoch.
	const network = memberPeer.node.networkNode;
	const lost = [
		vi.spyOn(network, "publishMessage").mockResolvedValue(true),
		vi.spyOn(network, "sendMessage").mockResolvedValue(undefined),
		vi.spyOn(network, "sendSyncResponseMessage").mockResolvedValue(undefined),
		vi.spyOn(network, "sendSyncBatches").mockRejectedValue(new Error("lost")),
	];
	await member.commitTradeIntent({ ...intent, approvals });
	expect(member.snapshot().tradeIntent.status).toBe("accepted");
	for (let index = 0; index <= GRID_ROLLOVER_BUDGET.movesPerAuthor; index++)
		await creator.placeCell({ kind: "stone", x: index, y: 0 });
	await expect.poll(() => anchor(creator), { timeout: 30_000 }).not.toBe(genesis);

	for (const send of lost) send.mockRestore();
	await expect.poll(() => anchor(member), { timeout: 60_000 }).toBe(anchor(creator));
	await expect
		.poll(() => member.snapshot().tradeIntent, { timeout: 10_000 })
		.toMatchObject({ clientOperationId: "lost-trade", status: "expired" });
	expect(creator.snapshot().outcomeCount).toBe(0);
	await member.placeCell({ kind: "wood", x: 0, y: 1 });
	await expect.poll(() => kinds(creator), { timeout: 30_000 }).toContain("wood");

	await member.close();
	const reopened = memberPeer.open();
	await reopened.join(creator.snapshot().invite);
	await reopened.placeCell({ kind: "iron", x: 1, y: 1 });
	await expect.poll(() => kinds(creator), { timeout: 30_000 }).toContain("iron");
}, 240_000);
