import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { GRID_ROLLOVER_BUDGET } from "../examples/grid/src/rollover.js";
import { createV3ZoneApi, type V3ZoneApi } from "../examples/grid/src/v3-zone.js";
import {
	type createV3RoomSession,
	type V3RoomSession,
	waitForV3RoomStartupForDiagnostics,
} from "../examples/v3-room/src/index.js";
import { DRPNode } from "../packages/node/src/index.js";
import { createNodeRoomHeadAuthority } from "../packages/storage-node/src/room-head.js";
import { createNodeV3RoomStorageHost } from "../packages/storage-node/src/v3-room-host.js";

// A player that is a referee and not a Writer signs one row per epoch, its author fence. Once that epoch
// closed, the player's client keeps the row in custody and re-authenticates it at every later install, and
// that check asked for a Writer of the epoch, so it refused the player's own fence: "creator retained source
// contract is unavailable", then on the reopen "creator issuance ACL authority is invalid", and the zone
// closed. The player followed for one more epoch and never again, whether it was removed, made referee again,
// or simply stayed a referee, and joining the zone again failed the same way.
// The shipped zone API on two real DRPNodes over local libp2p with native SQLite.

type RoomInput = Parameters<typeof createV3RoomSession>[0];
type InstallRequest = Parameters<V3RoomSession["installCreatorSuccessor"]>[0];
const wiring = vi.hoisted(() => ({
	hosts: new Map<string, unknown>(),
	sessions: new Map<string, Promise<unknown>>(),
	/** The installs the player's own checks refused, by message. */
	refused: [] as string[],
}));
vi.mock("@ts-drp/example-v3-room", async (original) => {
	const actual = await original<{ readonly createV3RoomSession: typeof createV3RoomSession }>();
	return {
		...actual,
		createV3RoomSession: async (input: RoomInput): Promise<unknown> => {
			const storageHost = wiring.hosts.get(input.author);
			if (storageHost === undefined) throw new TypeError("GRID_REFEREE_HOST_UNWIRED");
			const opened = actual.createV3RoomSession({ ...input, storageHost } as RoomInput);
			wiring.sessions.set(input.author, opened);
			const session = await opened;
			return Object.freeze({
				...session,
				installCreatorSuccessor: (request: InstallRequest) =>
					session.installCreatorSuccessor(request).catch((error: unknown) => {
						if (/contract is unavailable|chain-invalid|(?:preparation|authorization)-rejected/u.test(String(error)))
							wiring.refused.push(String(error));
						throw error;
					}),
			});
		},
	};
});

const directories = new Set<string>();
const nodes = new Set<DRPNode>();
const zones = new Set<V3ZoneApi>();
const heads = new Set<{ close(): Promise<void> }>();
let creatorZone: V3ZoneApi;
let playerZone: V3ZoneApi;
let openPlayerZone: () => V3ZoneApi;
let creator = "";
let player = "";
let placed = 0;

beforeEach(async () => {
	const root = mkdtempSync(join(tmpdir(), "grid-readded-referee-"));
	directories.add(root);
	const open = async (name: string): Promise<{ node: DRPNode; openZone(): V3ZoneApi }> => {
		const node = new DRPNode({
			keychain_config: { private_key_seed: `grid-readded-referee-${name}` },
			log_config: { level: "silent" },
			network_config: {
				bootstrap_peers: [],
				listen_addresses: ["/ip4/127.0.0.1/tcp/0/ws"],
				log_config: { level: "silent" },
			},
		});
		nodes.add(node);
		await node.start();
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
		const openZone = (): V3ZoneApi => {
			const zone = createV3ZoneApi(
				node,
				() => undefined,
				() => {
					const floor = createNodeRoomHeadAuthority({
						filename: join(directory, "external-floor.sqlite"),
						initialization: { kind: initialization("external-floor") },
					});
					heads.add(floor);
					return floor;
				}
			);
			zones.add(zone);
			return zone;
		};
		return { node, openZone };
	};
	const first = await open("creator");
	const second = await open("player");
	creator = first.node.keychain.localAuthorId;
	player = second.node.keychain.localAuthorId;
	creatorZone = first.openZone();
	openPlayerZone = second.openZone;
	playerZone = openPlayerZone();
	await second.node.networkNode.connect(first.node.networkNode.getMultiaddrs() ?? []);
	await expect
		.poll(() => first.node.networkNode.getAllPeers(), { timeout: 15_000 })
		.toContain(second.node.networkNode.peerId);
	await creatorZone.create([playerZone.snapshot().enrollment]);
	await playerZone.join(creatorZone.snapshot().invite);
	for (const session of wiring.sessions.values())
		await waitForV3RoomStartupForDiagnostics((await session) as V3RoomSession);
	await writes("by-player");
	await follows(["writer"]);
}, 120_000);

afterEach(async () => {
	const joined = [];
	for (const owners of [zones, heads]) {
		joined.push(...(await Promise.allSettled([...owners].map((owner) => owner.close()))));
		owners.clear();
	}
	joined.push(...(await Promise.allSettled([...nodes].map((node) => node.stop()))));
	nodes.clear();
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
	directories.clear();
	wiring.hosts.clear();
	wiring.sessions.clear();
	wiring.refused.length = 0;
	placed = 0;
	expect(
		joined.filter((result) => result.status === "rejected"),
		"native owners join"
	).toEqual([]);
}, 120_000);

const WAIT = { timeout: 60_000 };
const session = async (author: string): Promise<V3RoomSession> => (await wiring.sessions.get(author)) as V3RoomSession;
const view = (zone: V3ZoneApi): Readonly<Record<string, unknown>> => ({
	epoch: zone.snapshot().outcomeContext?.epoch,
	groups: zone.snapshot().aclMembers.find((member) => member.author === player)?.groups ?? [],
	blocks: zone
		.snapshot()
		.blocks.map((block) => block.id)
		.sort(),
});

/**
 * The player installs the creator's epoch and shows its state, and without the Writer role it cannot write.
 * @param groups - The player's groups in that epoch.
 */
async function follows(groups: readonly string[]): Promise<void> {
	const expected = view(creatorZone);
	expect(expected.groups).toEqual(groups);
	const seen = (): unknown => (wiring.refused.length > 0 ? wiring.refused : view(playerZone));
	await expect.poll(() => wiring.refused.length > 0 || isDeepStrictEqual(seen(), expected), WAIT).toBe(true);
	expect(seen()).toEqual(expected);
	if (groups.includes("writer")) return;
	await expect(
		(await session(player)).issue({ action: "placeBlock", id: "not-a-writer", kind: "stone", x: 9, y: 9 })
	).rejects.toThrow(/not a current/u);
}

async function writes(id: string): Promise<void> {
	await playerZone.placeBlock({ id, kind: "stone", x: 0, y: 1 });
	await expect.poll(() => view(creatorZone).blocks, WAIT).toContain(id);
}

// The creator places blocks until its rollover policy has closed the epoch.
async function nextEpoch(): Promise<void> {
	const epoch = creatorZone.snapshot().outcomeContext?.epoch ?? 0;
	for (let index = 0; index < GRID_ROLLOVER_BUDGET.movesPerAuthor; index++) {
		placed += 1;
		await creatorZone.placeBlock({ id: `by-creator-${placed}`, kind: "stone", x: placed, y: 0 });
	}
	await expect.poll(() => creatorZone.snapshot().outcomeContext?.epoch, WAIT).toBe(epoch + 1);
}

async function leave(): Promise<void> {
	await playerZone.close();
	zones.delete(playerZone);
}

async function rejoin(): Promise<void> {
	if (zones.has(playerZone)) await leave();
	playerZone = openPlayerZone();
	await playerZone.join(creatorZone.snapshot().invite);
}

it("a player removed from every role and made referee again follows the room", async () => {
	await creatorZone.setRefereeRole({ author: player, enabled: true });
	await follows(["referee"]);
	await creatorZone.setRefereeRole({ author: player, enabled: false });
	await follows([]);
	await creatorZone.setRefereeRole({ author: player, enabled: true });
	await follows(["referee"]);
	for (let epoch = 0; epoch < 3; epoch++) {
		await nextEpoch();
		await follows(["referee"]);
	}
	// Removed again: every row it now holds is a fence of a referee epoch.
	await creatorZone.setRefereeRole({ author: player, enabled: false });
	await follows([]);
	for (let epoch = 0; epoch < 2; epoch++) {
		await nextEpoch();
		await follows([]);
	}
	// Made Writer again, it writes and the creator shows it.
	await (await session(creator)).issue({ action: "acl", group: "writer", kind: "grant", target: player });
	await nextEpoch();
	await follows(["writer"]);
	await writes("by-player-again");
	await nextEpoch();
	await follows(["writer"]);
}, 300_000);

it("a Writer made referee follows the room for as long as it stays one", async () => {
	await creatorZone.setRefereeRole({ author: player, enabled: true });
	await follows(["referee"]);
	for (let epoch = 0; epoch < 6; epoch++) {
		await nextEpoch();
		await follows(["referee"]);
	}
}, 300_000);

it("a removed referee that joins the zone again still follows it", async () => {
	await creatorZone.setRefereeRole({ author: player, enabled: true });
	await follows(["referee"]);
	await creatorZone.setRefereeRole({ author: player, enabled: false });
	await follows([]);
	await nextEpoch();
	await follows([]);
	await rejoin();
	await follows([]);
	await nextEpoch();
	await follows([]);
	await creatorZone.setRefereeRole({ author: player, enabled: true });
	await follows(["referee"]);
	await rejoin();
	await follows(["referee"]);
	await nextEpoch();
	await follows(["referee"]);
}, 300_000);

// Offline while it was given a role again, and back only after one more epoch closed: recovery took the epoch
// it left in as the source of its own old rows only if it had been admitted in the very epoch it came back to.
it.each(["referee", "writer"])(
	"a removed player made %s again while it was away follows the room",
	async (role) => {
		const grant = { action: "acl", group: "writer", kind: "grant", target: player } as const;
		await (await session(creator)).issue({ ...grant, kind: "revoke" });
		await nextEpoch();
		await follows([]);
		await leave();
		if (role === "referee") await creatorZone.setRefereeRole({ author: player, enabled: true });
		else await (await session(creator)).issue(grant);
		await nextEpoch();
		await nextEpoch();
		expect(view(creatorZone).groups).toEqual([role]);
		await rejoin();
		await follows([role]);
		if (role === "writer") await writes("by-player-again");
		await nextEpoch();
		await follows([role]);
	},
	300_000
);
