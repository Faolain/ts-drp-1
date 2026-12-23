/* eslint-disable @typescript-eslint/explicit-function-return-type -- Transparent fixture inference preserves the native owners' signatures. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createV3ZoneApi, type V3ZoneApi } from "../examples/grid/src/v3-zone.js";
import {
	type createV3RoomSession,
	type V3RoomAcceptedVertex,
	type V3RoomSession,
	waitForV3RoomStartupForDiagnostics,
} from "../examples/v3-room/src/index.js";
import { DRPNode } from "../packages/node/src/index.js";
import { createNodeRoomHeadAuthority } from "../packages/storage-node/src/room-head.js";
import { createNodeV3RoomStorageHost } from "../packages/storage-node/src/v3-room-host.js";

// Grid's referee change (setRefereeRole: two ACL operations and a seal) asked while the creator's own
// rollover closes the epoch. It went to the room directly, so the closing room refused it ("not-active:
// v3 plane is not accepting new application operations") and the change was lost, or half of it was: a
// closing between its two operations made a player a referee who could still write.
// The shipped zone API on two real DRPNodes over local libp2p with native SQLite. The closing is held
// open by order, not by time: the creator's rollover has sealed its epoch, and its adoption waits.

type RoomInput = Parameters<typeof createV3RoomSession>[0];
type Operation = Readonly<Record<string, unknown>>;
interface CreatorHold {
	/** The rollover sealed its epoch and now asks for the adoption, which waits for `release`. */
	readonly sealed: Promise<void>;
	release(): void;
}
const wiring = vi.hoisted(() => ({
	hosts: new Map<string, unknown>(),
	sessions: [] as Promise<unknown>[],
	creator: "",
	/** The ACL vertices the creator's room accepted, in order. */
	acl: [] as string[],
	/** Runs at the creator's next adoption, before it. */
	beforeAdoption: undefined as (() => Promise<void>) | undefined,
	/** Runs once the creator's room admitted an ACL operation, before its issuer hears of it. */
	afterAclIssue: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("@ts-drp/example-v3-room", async (original) => {
	const actual = await original<{ readonly createV3RoomSession: typeof createV3RoomSession }>();
	return {
		...actual,
		createV3RoomSession: async (input: RoomInput): Promise<unknown> => {
			const storageHost = wiring.hosts.get(input.author);
			if (storageHost === undefined) throw new TypeError("GRID_REFEREE_HOST_UNWIRED");
			const isCreator = input.author === wiring.creator;
			const opened = actual.createV3RoomSession({
				...input,
				storageHost,
				onAcceptedVertex: (vertex: V3RoomAcceptedVertex) => {
					const { action, group, kind } = vertex.operation;
					if (isCreator && action === "acl") wiring.acl.push(`${String(kind)} ${String(group)}`);
					return input.onAcceptedVertex?.(vertex);
				},
			} as RoomInput);
			wiring.sessions.push(opened);
			const session = await opened;
			if (!isCreator) return session;
			return Object.freeze({
				...session,
				issue: async (operation: Operation, options?: Parameters<V3RoomSession["issue"]>[1]): Promise<void> => {
					await session.issue(operation, options);
					if (operation.action !== "acl") return;
					const next = wiring.afterAclIssue;
					wiring.afterAclIssue = undefined;
					await next?.();
				},
				adoptCreatorSuccessor: async (
					options?: Parameters<V3RoomSession["adoptCreatorSuccessor"]>[0]
				): Promise<void> => {
					const before = wiring.beforeAdoption;
					wiring.beforeAdoption = undefined;
					await before?.();
					return session.adoptCreatorSuccessor(options);
				},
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
let player = "";
let release: (() => void) | undefined;

beforeEach(async () => {
	const root = mkdtempSync(join(tmpdir(), "grid-referee-change-"));
	directories.add(root);
	const open = async (name: string) => {
		const node = new DRPNode({
			keychain_config: { private_key_seed: `grid-referee-change-${name}` },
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
		wiring.hosts.set(
			node.keychain.localAuthorId,
			createNodeV3RoomStorageHost({ directory, initialization: () => "create" })
		);
		const zone = createV3ZoneApi(
			node,
			() => undefined,
			() => {
				const floor = createNodeRoomHeadAuthority({
					filename: join(directory, "external-floor.sqlite"),
					initialization: { kind: "create" },
				});
				heads.add(floor);
				return floor;
			}
		);
		zones.add(zone);
		return { node, zone };
	};
	const creator = await open("creator");
	const other = await open("player");
	wiring.creator = creator.node.keychain.localAuthorId;
	player = other.node.keychain.localAuthorId;
	creatorZone = creator.zone;
	playerZone = other.zone;
	await other.node.networkNode.connect(creator.node.networkNode.getMultiaddrs() ?? []);
	await expect
		.poll(() => creator.node.networkNode.getAllPeers(), { timeout: 15_000 })
		.toContain(other.node.networkNode.peerId);
	await creatorZone.create([playerZone.snapshot().enrollment]);
	await playerZone.join(creatorZone.snapshot().invite);
	for (const session of wiring.sessions) await waitForV3RoomStartupForDiagnostics((await session) as V3RoomSession);
	expect(groups(creatorZone)).toEqual(["writer"]);
}, 120_000);

afterEach(async () => {
	release?.();
	release = undefined;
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
	wiring.sessions.length = 0;
	wiring.acl.length = 0;
	wiring.beforeAdoption = undefined;
	wiring.afterAclIssue = undefined;
	expect(
		joined.filter((result) => result.status === "rejected"),
		"native owners join"
	).toEqual([]);
}, 120_000);

const groups = (zone: V3ZoneApi) => zone.snapshot().aclMembers.find((member) => member.author === player)?.groups;

// The creator places blocks until its rollover policy has sealed the epoch; the adoption then waits.
async function closeEpoch(): Promise<CreatorHold & { readonly placed: Promise<void>[] }> {
	let isSealed = false;
	let sealed!: () => void;
	const hold: CreatorHold = {
		sealed: new Promise((resolve) => {
			sealed = resolve;
		}),
		release: () => release?.(),
	};
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	wiring.beforeAdoption = (): Promise<void> => {
		isSealed = true;
		sealed();
		return released;
	};
	const placed: Promise<void>[] = [];
	for (let index = 0; !isSealed; index++) {
		if (index > 40) throw new Error("GRID_REFEREE_NEVER_SEALED");
		const placement = creatorZone.placeBlock({ id: `fill-${placed.length}`, kind: "stone", x: index, y: 0 });
		placed.push(placement);
		await Promise.race([placement, hold.sealed]);
	}
	return { ...hold, placed };
}

// What a promise came to, without leaving its rejection unhandled.
function outcome(work: Promise<void>): { value: string } {
	const seen = { value: "waiting" };
	void work.then(
		() => (seen.value = "done"),
		(error: unknown) => (seen.value = String(error))
	);
	return seen;
}

it("a referee change asked while the epoch closes is made after it, once, and holds up nothing else", async () => {
	const closing = await closeEpoch();
	const epoch = creatorZone.snapshot().outcomeContext?.epoch ?? 0;
	const change = creatorZone.setRefereeRole({ author: player, enabled: true });
	const changed = outcome(change);
	// A change that can never succeed is still refused at once.
	await expect(playerZone.setRefereeRole({ author: player, enabled: true })).rejects.toThrow(/requires an admin/u);
	await new Promise((resolve) => setTimeout(resolve, 500));
	expect(changed.value).toBe("waiting");
	expect(wiring.acl).toEqual([]);
	closing.release();
	await change;
	await Promise.all(closing.placed);
	for (const zone of [creatorZone, playerZone])
		await expect.poll(() => groups(zone), { timeout: 60_000 }).toEqual(["referee"]);
	expect(wiring.acl).toEqual(["grant referee", "revoke writer"]);
	// The closing epoch's rollover and the change's own.
	expect(creatorZone.snapshot().outcomeContext?.epoch).toBe(epoch + 2);
	expect(creatorZone.snapshot().blocks.length).toBe(closing.placed.length);
}, 180_000);

it("a closing between a referee change's two operations does not leave the player half changed", async () => {
	let closing: Awaited<ReturnType<typeof closeEpoch>> | undefined;
	wiring.afterAclIssue = async (): Promise<void> => {
		closing = await closeEpoch();
	};
	const change = creatorZone.setRefereeRole({ author: player, enabled: true });
	const changed = outcome(change);
	await expect.poll(() => closing, { timeout: 30_000 }).toBeDefined();
	await new Promise((resolve) => setTimeout(resolve, 500));
	expect(changed.value).toBe("waiting");
	expect(wiring.acl).toEqual(["grant referee"]);
	closing?.release();
	await change;
	for (const zone of [creatorZone, playerZone])
		await expect.poll(() => groups(zone), { timeout: 60_000 }).toEqual(["referee"]);
	expect(wiring.acl).toEqual(["grant referee", "revoke writer"]);
	await Promise.all(closing?.placed ?? []);
}, 180_000);

it("opposite referee changes asked together while the epoch closes are made in the order asked", async () => {
	const closing = await closeEpoch();
	const changes = [true, false, true, false].map((enabled) => creatorZone.setRefereeRole({ author: player, enabled }));
	const all = Promise.all(changes);
	void all.catch(() => undefined);
	closing.release();
	await all;
	expect(wiring.acl).toEqual(["grant referee", "revoke writer", "revoke referee", "grant referee", "revoke referee"]);
	expect(groups(creatorZone) ?? []).toEqual([]);
	await Promise.all(closing.placed);
}, 180_000);
