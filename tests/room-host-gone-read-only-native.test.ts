import "fake-indexeddb/auto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createV3ZoneApi } from "../examples/grid/src/v3-zone.js";
import { createRichTextRoom } from "../examples/richtext-editor/src/richtext-room.js";
import { createArenaRoom } from "../examples/threejs-arena/src/arena-room.js";
import { V3_ROOM_HOST_GONE_NOTICE } from "../examples/v3-room/src/host-migration.js";
import type * as V3Room from "../examples/v3-room/src/index.js";
import { DRPNode } from "../packages/node/src/index.js";
import type { V3RoomStorageHost } from "../packages/node/src/v3-room-host.js";
import type { V3RoomHeadAuthority } from "../packages/node/src/v3-room.js";
import { createNodeRoomHeadAuthority } from "../packages/storage-node/src/room-head.js";
import { createNodeV3RoomStorageHost } from "../packages/storage-node/src/v3-room-host.js";

// A room's epochs are closed under the signer set of its genesis: the creator alone. The host-migration
// actions rotate the signers of a certified chain beside the room, so with the creator gone every
// takeover (1/2 backup, 1/1 handoff, 2-of-3, 3-of-4) was one in name only: the new host accepted 64
// moves into an epoch nobody could close and then refused everything, its "rollover" advanced the
// certified chain and left the room's epoch where it was. These cases run the shipped rooms on real
// nodes and storage, in each mode.

const wiring = vi.hoisted(() => ({
	hosts: new Map<string, unknown>(),
	sessions: new Map<string, { authority(): { epoch: number } | null }>(),
}));
vi.mock("@ts-drp/example-v3-room", async (original) => {
	const actual = await original<typeof V3Room>();
	return {
		...actual,
		createV3RoomSession: async (input: Parameters<typeof actual.createV3RoomSession>[0]): Promise<unknown> => {
			const session = await actual.createV3RoomSession({
				...input,
				storageHost: wiring.hosts.get(input.author) as V3RoomStorageHost,
			});
			wiring.sessions.set(input.author, session);
			return session;
		},
	};
});

interface Peer {
	readonly author: string;
	readonly directory: string;
	readonly name: string;
	readonly node: DRPNode;
	readonly peerId: string;
	head(): V3RoomHeadAuthority;
}

const closers: (() => unknown)[] = [];
let root = "";
const heads = new Set<string>();

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "room-host-gone-"));
	// The members of a room whose creator left report it on the console.
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await Promise.resolve(close()).catch(() => undefined);
	rmSync(root, { force: true, recursive: true });
	vi.restoreAllMocks();
}, 60_000);

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Starts a peer; the same name again is the same player on the same device.
 * @param name - The player.
 * @param others - The peers it connects to.
 * @returns The peer.
 */
async function start(name: string, others: readonly Peer[]): Promise<Peer> {
	const node = new DRPNode({
		keychain_config: { private_key_seed: `host-gone-${name}` },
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
	mkdirSync(directory, { recursive: true });
	const author = node.keychain.localAuthorId;
	if (!wiring.hosts.has(`${root}:${author}`)) {
		const created = new Set<string>();
		const host = createNodeV3RoomStorageHost({
			directory,
			initialization: ({ family, name: store }) => {
				const key = `${store}/${family}`;
				if (created.has(key)) return "reopen";
				created.add(key);
				return "create";
			},
		});
		wiring.hosts.set(`${root}:${author}`, host);
		wiring.hosts.set(author, host);
	}
	for (const other of others) {
		await node.networkNode.connect(other.node.networkNode.getMultiaddrs() ?? []);
	}
	return {
		author,
		directory,
		name,
		node,
		peerId: node.networkNode.peerId,
		head: (): V3RoomHeadAuthority => {
			const filename = join(directory, "floor.sqlite");
			const head = createNodeRoomHeadAuthority({
				filename,
				initialization: { kind: heads.has(filename) ? "reopen" : "create" },
			});
			heads.add(filename);
			closers.push(() => head.close());
			return head;
		},
	};
}

async function startAll(tag: string, count: number): Promise<Peer[]> {
	const peers: Peer[] = [];
	for (let index = 0; index < count; index += 1) peers.push(await start(`${tag}-${index}`, peers));
	return peers;
}

const epochOf = (peer: Peer): number => wiring.sessions.get(peer.author)?.authority()?.epoch ?? 0;

type Arena = ReturnType<typeof createArenaRoom>;
function arenaOf(peer: Peer): Arena {
	const room = createArenaRoom(peer.node, () => undefined, peer.head);
	closers.push(() => room.close());
	return room;
}
const notice = (room: Pick<Arena, "snapshot">): string | null => room.snapshot().hostMigration.readOnlyNotice;
const cells = (room: Arena): string[] =>
	room
		.snapshot()
		.blocks.map((block) => `${block.x}:${block.z}`)
		.sort();
const place = (room: Arena, x: number, z: number): Promise<unknown> =>
	room.placeCell({ height: 1, style: "cyan", x, z });

async function openArena(tag: string, count: number): Promise<{ peers: Peer[]; rooms: Arena[] }> {
	const peers = await startAll(tag, count);
	const rooms = peers.map(arenaOf);
	const [creator, ...members] = rooms as [Arena, ...Arena[]];
	await creator.create(members.map((room) => room.snapshot().enrollment));
	for (const member of members) await member.join(creator.snapshot().invite);
	await vi.waitFor(() => expect(creator.snapshot().hostMigration.quorumPeerIds).toHaveLength(count - 1), 30_000);
	return { peers, rooms };
}

type Upgrade = Promise<{ epoch: number }>;
const MODES = [
	{ mode: "backup 1/2", peers: 3, act: (room: Arena, first: string): Upgrade => room.hostMigrationBackup(first) },
	{ mode: "handoff 1/1", peers: 3, act: (room: Arena, first: string): Upgrade => room.hostMigrationHandoff(first) },
	{ mode: "quorum 2-of-3", peers: 3, act: (room: Arena): Upgrade => room.hostMigrationQuorum2of3() },
	{ mode: "BFT 3-of-4", peers: 4, act: (room: Arena): Upgrade => room.hostMigrationBft3of4() },
] as const;

describe("a room whose creator is gone is read-only for everyone", () => {
	it.each(MODES)(
		"Arena after $mode: one notice, no move accepted, no host in name only",
		async ({ act, mode, peers: count }) => {
			const { peers, rooms } = await openArena(`arena-${mode.replace(/\W/gu, "")}`, count);
			const [creator, ...members] = rooms as [Arena, ...Arena[]];
			const upgraded = await act(creator, (peers[1] as Peer).peerId);
			await vi.waitFor(() => {
				for (const member of members) expect(member.snapshot().hostMigration.epoch).toBe(upgraded.epoch);
			}, 30_000);

			// With the creator present the room goes on in every mode, for every member.
			for (const [index, room] of rooms.entries()) await place(room, index, 1);
			await vi.waitFor(() => {
				for (const room of rooms) expect(cells(room)).toHaveLength(count);
			}, 30_000);
			for (const room of rooms) expect(notice(room)).toBeNull();

			await creator.close();
			await (peers[0] as Peer).node.stop();
			await vi.waitFor(() => {
				for (const member of members) {
					expect(notice(member)).toBe(V3_ROOM_HOST_GONE_NOTICE);
					expect(member.snapshot().rolloverStatus).toBe("read-only");
				}
			}, 30_000);

			const before = members.map((member, index) => ({
				cells: cells(member),
				chain: member.snapshot().hostMigration.epoch,
				epoch: epochOf(peers[index + 1] as Peer),
			}));
			for (const [index, member] of members.entries()) {
				await expect(place(member, index, 5)).rejects.toMatchObject({ name: "V3RoomReadOnly" });
				await expect(member.triggerRollover()).rejects.toThrow(V3_ROOM_HOST_GONE_NOTICE);
				await expect(member.hostMigrationSeal()).rejects.toThrow(V3_ROOM_HOST_GONE_NOTICE);
			}
			// Well past the leader timeout: no survivor takes over, so nothing diverges from the creator.
			await pause(4_000);
			expect(
				members.map((member, index) => ({
					cells: cells(member),
					chain: member.snapshot().hostMigration.epoch,
					epoch: epochOf(peers[index + 1] as Peer),
				}))
			).toEqual(before);
			for (const member of members) {
				expect(member.snapshot().hostMigration.failoverActive).toBe(false);
				expect(notice(member)).toBe(V3_ROOM_HOST_GONE_NOTICE);
			}
		},
		120_000
	);

	it("goes on by itself when the creator returns, with every accepted move", async () => {
		const { peers, rooms } = await openArena("return", 3);
		const [creatorPeer, first, second] = peers as [Peer, Peer, Peer];
		const [creator, firstRoom, secondRoom] = rooms as [Arena, Arena, Arena];
		await creator.hostMigrationQuorum2of3();
		await place(creator, 0, 0);
		await vi.waitFor(() => expect(cells(firstRoom)).toHaveLength(1), 30_000);
		const invite = creator.snapshot().invite;

		// The creator's process ends; within the debounce both members still place blocks, which the
		// room accepts and the creator never sees.
		await creator.close();
		const gone = creatorPeer.node.stop();
		const accepted: string[] = ["0:0"];
		for (let x = 1; x <= 40; x += 1) {
			for (const [z, room] of [firstRoom, secondRoom].entries()) {
				if (notice(room) !== null) continue;
				await place(room, x % 24, 1 + z + 4 * Math.floor(x / 24)).then(
					() => accepted.push(`${x % 24}:${1 + z + 4 * Math.floor(x / 24)}`),
					(error: unknown) => expect(error).toMatchObject({ name: "V3RoomReadOnly" })
				);
			}
		}
		await gone;
		expect(accepted.length).toBeGreaterThan(1);
		await vi.waitFor(() => {
			for (const room of [firstRoom, secondRoom]) expect(notice(room)).toBe(V3_ROOM_HOST_GONE_NOTICE);
		}, 30_000);

		const back = await start(creatorPeer.name, [first, second]);
		const reopened = arenaOf(back);
		await reopened.join(invite);
		expect(reopened.snapshot().role).toBe("creator");
		await vi.waitFor(() => {
			for (const room of [firstRoom, secondRoom]) expect(notice(room)).toBeNull();
		}, 30_000);

		// Every member writes again, the creator closes the epoch, and all hold the same room.
		await place(firstRoom, 20, 20);
		await place(secondRoom, 21, 20);
		accepted.push("20:20", "21:20");
		const everyone = [reopened, firstRoom, secondRoom];
		await vi.waitFor(() => {
			for (const room of everyone) expect(cells(room)).toEqual(expect.arrayContaining(accepted));
			const epochs = [back, first, second].map(epochOf);
			expect(Math.min(...epochs)).toBeGreaterThan(0);
			expect(new Set(epochs).size).toBe(1);
			expect(new Set(everyone.map((room) => cells(room).join())).size).toBe(1);
		}, 90_000);
		expect(new Set(cells(reopened)).size).toBe(cells(reopened).length);
	}, 180_000);

	it("stays open while the creator is present, though the co-signers' quorum is lost and regained", async () => {
		const { peers, rooms } = await openArena("quorum", 3);
		const [, first, second] = peers as [Peer, Peer, Peer];
		const [creator, firstRoom, secondRoom] = rooms as [Arena, Arena, Arena];
		await creator.hostMigrationQuorum2of3();
		const invite = creator.snapshot().invite;
		await secondRoom.close();
		await second.node.stop();
		await firstRoom.close();
		await vi.waitFor(() => expect(creator.snapshot().connectedRoomPeers).toHaveLength(0), 30_000);
		// Longer than the disconnect debounce and a heartbeat: the creator alone still closes epochs.
		await pause(1_500);
		await place(creator, 0, 0);
		expect((await creator.triggerRollover()).epoch).toBe(1);
		expect(notice(creator)).toBeNull();

		const returned = arenaOf(first);
		await returned.join(invite);
		await vi.waitFor(() => expect(epochOf(first)).toBe(1), 30_000);
		await vi.waitFor(() => expect(notice(returned)).toBeNull(), 10_000);
		await place(returned, 1, 0);
		await vi.waitFor(() => expect(cells(creator)).toEqual(["0:0", "1:0"]), 30_000);
	}, 120_000);

	it("rich text: the backup neither edits nor compacts in a room it cannot close", async () => {
		const [creatorPeer, memberPeer] = (await startAll("text", 2)) as [Peer, Peer];
		const creator = createRichTextRoom(creatorPeer.node, () => undefined, creatorPeer.head);
		const member = createRichTextRoom(memberPeer.node, () => undefined, memberPeer.head);
		closers.push(
			() => creator.close(),
			() => member.close()
		);
		await creator.create([member.snapshot().enrollment]);
		await member.join(creator.snapshot().invite);
		await creator.applyEdit({ kind: "insert", offset: 0, text: "kept" });
		await vi.waitFor(() => expect(creator.snapshot().hostMigration.quorumPeerIds).toHaveLength(1), 30_000);
		await creator.hostMigrationBackup();
		await vi.waitFor(() => {
			expect(member.snapshot().hostMigration.localRole).toBe("backup");
			expect(member.snapshot().authorizedHosts).toContain(memberPeer.author);
			expect(member.snapshot().visibleText).toBe("kept");
		}, 30_000);

		await creator.close();
		await creatorPeer.node.stop();
		await vi.waitFor(() => expect(notice(member)).toBe(V3_ROOM_HOST_GONE_NOTICE), 30_000);
		const { durableVertexCount, epoch } = member.snapshot();
		await expect(member.applyEdit({ kind: "insert", offset: 4, text: " lost" })).rejects.toMatchObject({
			name: "V3RoomReadOnly",
		});
		await expect(member.triggerRollover()).rejects.toThrow(V3_ROOM_HOST_GONE_NOTICE);
		await expect(member.hostMigrationHandoff()).rejects.toThrow(V3_ROOM_HOST_GONE_NOTICE);
		expect(member.snapshot()).toMatchObject({ durableVertexCount, epoch, visibleText: "kept" });
	}, 120_000);

	it("Grid: the backup places nothing in a zone it cannot close", async () => {
		const [creatorPeer, memberPeer] = (await startAll("grid", 2)) as [Peer, Peer];
		const creator = createV3ZoneApi(creatorPeer.node, () => undefined, creatorPeer.head);
		const member = createV3ZoneApi(memberPeer.node, () => undefined, memberPeer.head);
		closers.push(
			() => creator.close(),
			() => member.close()
		);
		await creator.create([member.snapshot().enrollment]);
		await member.join(creator.snapshot().invite);
		await vi.waitFor(() => expect(creator.snapshot().hostMigration.quorumPeerIds).toHaveLength(1), 30_000);
		await creator.hostMigrationBackup();
		await vi.waitFor(() => expect(member.snapshot().hostMigration.localRole).toBe("backup"), 30_000);

		await creator.close();
		await creatorPeer.node.stop();
		await vi.waitFor(() => expect(notice(member)).toBe(V3_ROOM_HOST_GONE_NOTICE), 30_000);
		await expect(member.placeCell({ kind: "stone", x: 1, y: 1 })).rejects.toMatchObject({ name: "V3RoomReadOnly" });
		await expect(member.hostMigrationSeal()).rejects.toThrow(V3_ROOM_HOST_GONE_NOTICE);
		expect(member.snapshot().blocks).toHaveLength(0);
	}, 120_000);
});
