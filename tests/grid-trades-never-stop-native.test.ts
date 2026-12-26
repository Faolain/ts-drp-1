import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
	createV3ZoneApi,
	GRID_ZONE_BOARD,
	GRID_ZONE_TRADES_KEPT,
	type V3ZoneApi,
	type ZoneProjection,
} from "../examples/grid/src/v3-zone.js";
import type { createV3RoomSession, V3RoomSession } from "../examples/v3-room/src/index.js";
import { DRPNode } from "../packages/node/src/index.js";
import { createNodeRoomHeadAuthority } from "../packages/storage-node/src/room-head.js";
import { createNodeV3RoomStorageHost } from "../packages/storage-node/src/v3-room-host.js";

// A zone kept every trade with its proof, about 2.3 KB each, so its state filled up: the 43rd trade was refused,
// and every trade after it, also after a rollover. The zone now keeps its latest trades only. Checked on the
// shipped Grid zone, on real DRPNodes over local libp2p with native SQLite: trading goes on across rollovers and
// within one epoch, a trade that left the zone's state is neither made twice nor called "not made", and a
// member that reopens, a late joiner and a referee still trade.

type RoomInput = Parameters<typeof createV3RoomSession>[0];
type Session = V3RoomSession<ZoneProjection>;
type Trade = Parameters<V3ZoneApi["commitTradeIntent"]>[0];
const wiring = vi.hoisted(() => ({
	/** Set by a test that must keep one epoch open; otherwise the shipped budget. */
	budget: undefined as Readonly<{ idleMs: number; movesPerAuthor: number }> | undefined,
	hosts: new Map<string, unknown>(),
	sessions: new Map<string, unknown>(),
}));
vi.mock("../examples/grid/src/rollover.js", async (original) => {
	const { GRID_ROLLOVER_BUDGET } = await original<{ GRID_ROLLOVER_BUDGET: NonNullable<typeof wiring.budget> }>();
	return {
		get GRID_ROLLOVER_BUDGET(): NonNullable<typeof wiring.budget> {
			return wiring.budget ?? GRID_ROLLOVER_BUDGET;
		},
	};
});
vi.mock("@ts-drp/example-v3-room", async (original) => {
	const actual = await original<{ readonly createV3RoomSession: typeof createV3RoomSession }>();
	return {
		...actual,
		createV3RoomSession: async ({
			storageBackend: _browser,
			...input
		}: RoomInput & { storageBackend?: unknown }): Promise<unknown> => {
			const session = await actual.createV3RoomSession({
				...input,
				storageHost: wiring.hosts.get(input.author),
			} as RoomInput);
			wiring.sessions.set(input.author, session);
			return session;
		},
	};
});

interface Peer {
	readonly author: string;
	readonly node: DRPNode;
	zone: V3ZoneApi;
	open(): V3ZoneApi;
}
const WAIT = { interval: 50, timeout: 60_000 };
const closers: (() => Promise<unknown>)[] = [];
let creator: Peer;
let member: Peer;
let third: Peer;

async function openPeer(root: string, name: string): Promise<Peer> {
	const node = new DRPNode({
		keychain_config: { private_key_seed: `grid-trades-never-stop-${name}` },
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
	const initialization = (store: string): "create" | "reopen" => {
		if (created.has(store)) return "reopen";
		created.add(store);
		return "create";
	};
	wiring.hosts.set(
		node.keychain.localAuthorId,
		createNodeV3RoomStorageHost({
			directory,
			initialization: ({ name: store, family }) => initialization(`${store}/${family}`),
		})
	);
	const open = (): V3ZoneApi => {
		const zone = createV3ZoneApi(
			node,
			() => undefined,
			() => {
				const floor = createNodeRoomHeadAuthority({
					filename: join(directory, "external-floor.sqlite"),
					initialization: { kind: initialization("external-floor") },
				});
				closers.push(() => floor.close());
				return floor;
			}
		);
		closers.push(() => zone.close());
		return zone;
	};
	return { author: node.keychain.localAuthorId, node, open, zone: open() };
}

beforeEach(async () => {
	const root = mkdtempSync(join(tmpdir(), "grid-trades-never-stop-"));
	closers.push(() => Promise.resolve(rmSync(root, { force: true, recursive: true })));
	creator = await openPeer(root, "creator");
	member = await openPeer(root, "member");
	third = await openPeer(root, "third");
	await member.node.networkNode.connect(creator.node.networkNode.getMultiaddrs() ?? []);
	await third.node.networkNode.connect(creator.node.networkNode.getMultiaddrs() ?? []);
	await third.node.networkNode.connect(member.node.networkNode.getMultiaddrs() ?? []);
}, 60_000);

afterEach(async () => {
	const failed: unknown[] = [];
	for (const close of closers.splice(0).reverse()) await close().catch((error: unknown) => failed.push(error));
	wiring.budget = undefined;
	wiring.hosts.clear();
	wiring.sessions.clear();
	expect(failed, "native owners join").toEqual([]);
}, 60_000);

const anchor = ({ zone }: Peer): string | undefined => zone.snapshot().outcomeContext?.anchorDigest;
const epoch = ({ zone }: Peer): number => zone.snapshot().outcomeContext?.epoch ?? -1;
const kept = ({ author }: Peer): readonly string[] =>
	(wiring.sessions.get(author) as Session).projection().outcomes.map(({ proof }) => proof.clientOperationId);
const follows = (peer: Peer): Promise<void> => expect.poll(() => anchor(peer), WAIT).toBe(anchor(creator));

async function agree(
	proposer: Peer,
	signers: readonly Peer[],
	clientOperationId: string,
	counterparty = signers.at(-1)
): Promise<Trade> {
	const { exactCanonicalIntentHex, exactCanonicalPayloadHex } = await proposer.zone.prepareTradeIntent({
		clientOperationId,
		counterpartyAuthor: counterparty?.author ?? "",
		offeredAsset: "sword",
		requestedAsset: "shield",
	});
	const intent = { exactCanonicalIntentHex, exactCanonicalPayloadHex };
	const approvals = [];
	for (const signer of signers) approvals.push(await signer.zone.approveTradeIntent(intent));
	return { ...intent, approvals };
}

// Two players make a trade; one that a rollover cut in two is prepared again, as the players would.
async function make(proposer: Peer, counterparty: Peer, clientOperationId: string): Promise<Trade> {
	for (let attempt = 0; ; attempt++) {
		await follows(proposer);
		await follows(counterparty);
		const before = anchor(creator);
		try {
			const trade = await agree(proposer, [proposer, counterparty], clientOperationId);
			await proposer.zone.commitTradeIntent(trade);
			await expect.poll(() => kept(creator).includes(clientOperationId) || anchor(creator) !== before, WAIT).toBe(true);
			if (!kept(creator).includes(clientOperationId)) continue;
			// Everyone has it before the next one is made, so the trades are made one after another.
			for (const peer of [creator, member, third])
				if (wiring.sessions.has(peer.author))
					await expect.poll(() => kept(peer).includes(clientOperationId), WAIT).toBe(true);
			return trade;
		} catch (error) {
			// Only a rollover may cut a trade in two: the epoch it was in has closed, or is closing.
			if (attempt >= 5) throw error;
			await vi.waitFor(() => {
				if (anchor(creator) === before) throw error;
			}, WAIT);
		}
	}
}

it("60 trades across rollovers, a member that reopens, a late joiner and a referee", async () => {
	await creator.zone.create([member.zone.snapshot().enrollment, third.zone.snapshot().enrollment]);
	await member.zone.join(creator.zone.snapshot().invite);
	const made: string[] = [];
	let first: Trade | undefined;
	for (let index = 0; index < 60; index++) {
		const id = `trade-${index}`;
		const trade = index % 2 === 0 ? await make(creator, member, id) : await make(member, creator, id);
		first ??= trade;
		made.push(id);
		if (index === 45) {
			await member.zone.close();
			member.zone = member.open();
			await member.zone.join(creator.zone.snapshot().invite);
		}
	}
	const latest = (): readonly string[] => made.slice(-GRID_ZONE_TRADES_KEPT);
	expect(epoch(creator)).toBeGreaterThanOrEqual(3);
	await expect.poll(() => kept(creator), WAIT).toEqual(latest());
	await expect.poll(() => kept(member), WAIT).toEqual(latest());
	expect(creator.zone.snapshot().outcomeCount).toBe(GRID_ZONE_TRADES_KEPT);

	// The first trade left the zone's state long ago. Its proof is of a closed epoch: nobody can make it again,
	// neither by the page nor by a client that offers the operation itself.
	const replayed = first as Trade;
	for (const peer of [creator, member])
		await expect(peer.zone.commitTradeIntent(replayed)).rejects.toThrow("v3 zone trade intent context differs");

	await third.zone.join(creator.zone.snapshot().invite);
	await follows(third);
	await expect.poll(() => kept(third), WAIT).toEqual(latest());
	made.push("late-joiner");
	await make(third, member, "late-joiner");
	for (const peer of [creator, member, third]) await expect.poll(() => kept(peer), WAIT).toEqual(latest());

	await creator.zone.setRefereeRole({ author: third.author, enabled: true });
	for (const peer of [member, third]) await follows(peer);
	expect(third.zone.snapshot().localRoles).toContain("referee");
	const { approvals: _none, ...intent } = await agree(member, [], "refereed", creator);
	const approvals = [await third.zone.approveTradeIntentAsReferee(intent)];
	await expect(member.zone.commitTradeIntent({ ...intent, approvals })).resolves.toEqual({ kind: "accepted" });
	made.push("refereed");
	for (const peer of [creator, member, third]) await expect.poll(() => kept(peer), WAIT).toEqual(latest());

	// A trade lost to a rollover, in a zone that has dropped trades: older ones are still kept, so it was not made.
	const network = member.node.networkNode;
	const before = anchor(creator);
	const lost = await agree(member, [member, creator], "lost");
	const mute = [
		vi.spyOn(network, "publishMessage").mockResolvedValue(true),
		vi.spyOn(network, "sendMessage").mockResolvedValue(undefined),
		vi.spyOn(network, "sendSyncResponseMessage").mockResolvedValue(undefined),
		vi.spyOn(network, "sendSyncBatches").mockRejectedValue(new Error("lost")),
	];
	await member.zone.commitTradeIntent(lost);
	await creator.zone.sealEpoch();
	await creator.zone.adoptCreatorSuccessor();
	expect(anchor(creator)).not.toBe(before);
	for (const send of mute) send.mockRestore();
	for (let index = 0; index < 8; index++) await creator.zone.placeCell({ kind: "stone", x: index, y: 0 });
	await expect
		.poll(() => member.zone.snapshot().tradeIntent, WAIT)
		.toMatchObject({ clientOperationId: "lost", status: "expired" });
	expect(kept(creator)).toEqual(latest());
}, 600_000);

it("50 trades in one epoch, none of them made twice", async () => {
	wiring.budget = { idleMs: 3_600_000, movesPerAuthor: 1_000 };
	await creator.zone.create([member.zone.snapshot().enrollment, third.zone.snapshot().enrollment]);
	await member.zone.join(creator.zone.snapshot().invite);
	await third.zone.join(creator.zone.snapshot().invite);
	const genesis = anchor(creator);
	const watched = await make(member, creator, "watched");
	const made = ["watched"];
	// The member is in no later trade, so its page keeps following this one while newer trades replace it.
	for (let index = 0; index < 50; index++) {
		await make(third, creator, `trade-${index}`);
		made.push(`trade-${index}`);
	}
	expect(anchor(creator), "one epoch").toBe(genesis);
	const latest = made.slice(-GRID_ZONE_TRADES_KEPT);
	for (const peer of [creator, member, third]) await expect.poll(() => kept(peer), WAIT).toEqual(latest);
	expect(member.zone.snapshot().tradeIntent).toMatchObject({ clientOperationId: "watched", status: "accepted" });

	// The same proof again, from either party, is a duplicate; other terms under its name are refused.
	const vertices = creator.zone.snapshot().durableVertexCount;
	for (const peer of [creator, member])
		await expect(peer.zone.commitTradeIntent(watched)).resolves.toEqual({ kind: "duplicate" });
	const { exactCanonicalIntentHex, exactCanonicalPayloadHex } = await member.zone.prepareTradeIntent({
		clientOperationId: "watched",
		counterpartyAuthor: creator.author,
		offeredAsset: "dagger",
		requestedAsset: "shield",
	});
	const other = { exactCanonicalIntentHex, exactCanonicalPayloadHex };
	const approvals = [await member.zone.approveTradeIntent(other), await creator.zone.approveTradeIntent(other)];
	await expect(member.zone.commitTradeIntent({ ...other, approvals })).rejects.toThrow();
	await member.zone.close();
	member.zone = member.open();
	await member.zone.join(creator.zone.snapshot().invite);
	await expect.poll(() => kept(member), WAIT).toEqual(latest);
	await expect(member.zone.commitTradeIntent(watched)).resolves.toEqual({ kind: "duplicate" });
	expect(creator.zone.snapshot().durableVertexCount).toBe(vertices);
}, 600_000);

it("a trade that newer ones replaced before the rollover is not called lost", async () => {
	wiring.budget = { idleMs: 3_600_000, movesPerAuthor: GRID_ZONE_TRADES_KEPT + 1 };
	await creator.zone.create([member.zone.snapshot().enrollment, third.zone.snapshot().enrollment]);
	await member.zone.join(creator.zone.snapshot().invite);
	await third.zone.join(creator.zone.snapshot().invite);
	const genesis = anchor(creator);
	await make(member, creator, "watched");
	for (let index = 0; index <= GRID_ZONE_TRADES_KEPT; index++) await make(third, creator, `trade-${index}`);
	await expect.poll(() => anchor(creator), WAIT).not.toBe(genesis);
	await follows(member);
	expect(kept(member)).not.toContain("watched");
	await expect
		.poll(() => member.zone.snapshot().tradeIntent, WAIT)
		.toMatchObject({ clientOperationId: "watched", status: "unlisted" });
	// The creator closed the epoch itself, with the trade in it.
	expect(creator.zone.snapshot().tradeIntent.status).not.toBe("expired");
	expect(creator.zone.snapshot().tradeIntent.status).not.toBe("unlisted");
}, 300_000);

it("a zone whose every cell holds a block still trades", async () => {
	wiring.budget = { idleMs: 3_600_000, movesPerAuthor: 2_000 };
	await creator.zone.create([member.zone.snapshot().enrollment, third.zone.snapshot().enrollment]);
	await member.zone.join(creator.zone.snapshot().invite);
	const kind = "k".repeat(GRID_ZONE_BOARD.maxKindLength);
	for (let y = 0; y < GRID_ZONE_BOARD.height; y++)
		for (let x = 0; x < GRID_ZONE_BOARD.width; x += 16)
			// Placed at once: the room signs them as one move.
			await Promise.all(Array.from({ length: 16 }, (_, offset) => creator.zone.placeCell({ kind, x: x + offset, y })));
	const made: string[] = [];
	for (let index = 0; index <= GRID_ZONE_TRADES_KEPT; index++) {
		made.push(`trade-${index}`);
		await make(member, creator, `trade-${index}`);
	}
	await creator.zone.sealEpoch();
	await creator.zone.adoptCreatorSuccessor();
	await follows(member);
	made.push("after-rollover");
	await make(member, creator, "after-rollover");
	for (const peer of [creator, member]) {
		await expect.poll(() => kept(peer), WAIT).toEqual(made.slice(-GRID_ZONE_TRADES_KEPT));
		expect(peer.zone.snapshot().blocks).toHaveLength(GRID_ZONE_BOARD.width * GRID_ZONE_BOARD.height);
	}
}, 600_000);
