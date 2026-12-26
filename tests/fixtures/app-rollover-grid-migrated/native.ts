/* eslint-disable @typescript-eslint/explicit-function-return-type -- Transparent fixture inference preserves the native owners' signatures. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, vi } from "vitest";

import { GRID_ROLLOVER_BUDGET } from "../../../examples/grid/src/rollover.js";
import { createV3ZoneApi, type V3ZoneApi } from "../../../examples/grid/src/v3-zone.js";
import {
	type createV3RoomSession,
	type V3RoomSession,
	waitForV3RoomStartupForDiagnostics,
} from "../../../examples/v3-room/src/index.js";
import { DRPNode } from "../../../packages/node/src/index.js";
import { createNodeRoomHeadAuthority } from "../../../packages/storage-node/src/room-head.js";
import { createNodeV3RoomStorageHost } from "../../../packages/storage-node/src/v3-room-host.js";

// Shared play of tests/app-rollover-delivery-grid-migrated*-native.test.ts.
// Grid successor delivery after a zone migration: the shipped zone API (createV3ZoneApi, its policy
// and successor delivery wiring) on three real DRPNodes over local libp2p. The creator migrates the
// zone (rehearse + activate); one Writer is open through the migration and follows the redirect,
// another joins afterwards with the creator's post-migration invite. The creator and the redirected
// Writer play on without a reload, then the creator's page reopens and its
// policy rolls the migrated room over; each Writer must install every offer through the zone's
// delivery. No offer is passed by the test. Delivery used to stay bound to the source object id and source session, so
// offers for the migrated room never reached its members.
// A fourth Writer, away since before the move, comes back with the old invite several epochs later;
// so does a fifth, whose last block before the move never reached anyone.
// Only the storage host is wired (Node SQLite instead of IndexedDB), as the other Grid native tests do.

type RoomInput = Parameters<typeof createV3RoomSession>[0];
const wiring = vi.hoisted(() => ({
	hosts: new Map<string, unknown>(),
	opened: [] as { author: string; session: Promise<unknown> }[],
	/** The accepted placements each author's room saw. */
	placements: [] as { seenBy: string; author: string; id: unknown; digest: string }[],
	/** How many of an author's next signatures take SLOW_SIGNATURE_MS. */
	slowSignatures: new Map<string, number>(),
}));
/** Long enough for the old zone's last row to arrive while an epoch is still being installed. */
const SLOW_SIGNATURE_MS = 2_000;
vi.mock("@ts-drp/example-v3-room", async (original) => {
	const actual = await original<{ readonly createV3RoomSession: typeof createV3RoomSession }>();
	return {
		...actual,
		createV3RoomSession: (input: RoomInput): Promise<unknown> => {
			const storageHost = wiring.hosts.get(input.author);
			if (storageHost === undefined) throw new TypeError("APP_ROLLOVER_MIGRATED_HOST_UNWIRED");
			const onAcceptedVertex: RoomInput["onAcceptedVertex"] = (vertex) => {
				const operation = Object(vertex.operation) as object;
				if (Reflect.get(operation, "action") === "placeBlock")
					wiring.placements.push({
						seenBy: input.author,
						author: vertex.author,
						id: Reflect.get(operation, "id"),
						digest: Buffer.from(vertex.digest).toString("hex"),
					});
				return input.onAcceptedVertex(vertex);
			};
			const signRegisteredVertexDigest: RoomInput["signRegisteredVertexDigest"] = async (...digest) => {
				const slow = wiring.slowSignatures.get(input.author) ?? 0;
				if (slow > 0) {
					wiring.slowSignatures.set(input.author, slow - 1);
					await new Promise((resolve) => setTimeout(resolve, SLOW_SIGNATURE_MS));
				}
				return input.signRegisteredVertexDigest(...digest);
			};
			const session = actual.createV3RoomSession({
				...input,
				onAcceptedVertex,
				signRegisteredVertexDigest,
				storageHost,
			} as RoomInput);
			wiring.opened.push({ author: input.author, session });
			return session;
		},
	};
});

export const ROLLOVERS = Number(process.env.APP_ROLLOVER_MIGRATED_ROLLOVERS ?? 3);
const directories = new Set<string>();
const nodes = new Set<DRPNode>();
const zones = new Set<V3ZoneApi>();
const heads = new Set<{ close(): Promise<void> }>();
function required<Value>(value: Value | null | undefined): Value {
	if (value === undefined || value === null) throw new TypeError("APP_ROLLOVER_MIGRATED_REQUIRED");
	return value;
}
afterEach(async () => {
	const zoneJoined = await Promise.allSettled([...zones].map((zone) => zone.close()));
	zones.clear();
	const headJoined = await Promise.allSettled([...heads].map((head) => head.close()));
	heads.clear();
	const nodeJoined = await Promise.allSettled([...nodes].map((node) => node.stop()));
	nodes.clear();
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
	directories.clear();
	wiring.hosts.clear();
	wiring.opened.length = 0;
	wiring.placements.length = 0;
	wiring.slowSignatures.clear();
	expect(
		[...zoneJoined, ...headJoined, ...nodeJoined].filter((result) => result.status === "rejected"),
		"native owners join"
	).toEqual([]);
});

async function until(predicate: () => boolean, timeoutMs: number, label: () => string): Promise<void> {
	const deadline = performance.now() + timeoutMs;
	while (!predicate()) {
		if (performance.now() > deadline) throw new Error(`APP_ROLLOVER_MIGRATED_TIMEOUT ${label()}`);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

/**
 * Moves a Grid zone with players online, then plays the moved zone over ROLLOVERS rollovers.
 * @param move - How the zone moves.
 * @param move.sourceRollovers - How often the old zone has rolled over before it moves.
 * @param move.writerPauseMs - A Writer keeps placing during the move, with this pause; undefined for nobody.
 * @param move.slowReturn - The Writers that come back sign slowly, so the move reaches them while they still
 * install the old zone's last epoch.
 */
export async function playMigratedGrid({
	sourceRollovers = 0,
	writerPauseMs,
	slowReturn = false,
}: Readonly<{ sourceRollovers?: number; writerPauseMs?: number; slowReturn?: boolean }> = {}): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "app-rollover-migrated-grid-"));
	directories.add(root);
	const peers = await Promise.all(
		["creator", "redirected", "joined", "returning", "unsent"].map(async (name) => {
			const node = new DRPNode({
				keychain_config: { private_key_seed: `app-rollover-migrated-grid-${name}` },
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
			return { name, node, directory, zone: undefined as V3ZoneApi | undefined, floorOpened: false };
		})
	);
	const [creator, redirected, joined, returning, unsent] = peers.map((peer) => required(peer));
	for (const peer of [redirected, joined, returning, unsent]) {
		await peer.node.networkNode.connect(creator.node.networkNode.getMultiaddrs() ?? []);
		await expect
			.poll(() => creator.node.networkNode.getAllPeers(), { timeout: 15_000 })
			.toContain(peer.node.networkNode.peerId);
	}
	const zoneFor = (peer: typeof creator) => {
		const reopen = peer.floorOpened;
		peer.floorOpened = true;
		const zone = createV3ZoneApi(
			peer.node,
			() => undefined,
			() => {
				const floor = createNodeRoomHeadAuthority({
					filename: join(peer.directory, "external-floor.sqlite"),
					initialization: { kind: reopen ? "reopen" : "create" },
				});
				heads.add(floor);
				return floor;
			}
		);
		zones.add(zone);
		peer.zone = zone;
		return zone;
	};
	// The session the zone opened; after a migration redirect it forwards authority and projection
	// to its target, so its epoch is the migrated room's epoch.
	const roomOf = async (peer: typeof creator) =>
		(await required(wiring.opened.findLast((entry) => entry.author === peer.node.keychain.localAuthorId))
			.session) as V3RoomSession<{
			blocks: readonly { id: string }[];
		}>;
	const redirectedZone = zoneFor(redirected);
	const joinedZone = zoneFor(joined);
	const returningZone = zoneFor(returning);
	const unsentZone = zoneFor(unsent);
	const creatorZone = zoneFor(creator);
	await creatorZone.create([
		redirectedZone.snapshot().enrollment,
		joinedZone.snapshot().enrollment,
		returningZone.snapshot().enrollment,
		unsentZone.snapshot().enrollment,
	]);
	const sourceInvite = creatorZone.snapshot().invite;
	const sourceZoneId = creatorZone.snapshot().zoneId;
	await redirectedZone.join(sourceInvite);
	await returningZone.join(sourceInvite);
	await unsentZone.join(sourceInvite);
	let creatorRoom = await roomOf(creator);
	const redirectedRoom = await roomOf(redirected);
	for (const room of [creatorRoom, redirectedRoom]) await waitForV3RoomStartupForDiagnostics(room);
	const epochOf = (room: V3RoomSession<{ blocks: readonly { id: string }[] }>) => room.authority()?.epoch ?? 0;
	const blocksOf = (room: V3RoomSession<{ blocks: readonly { id: string }[] }>) =>
		room
			.projection()
			.blocks.map((block) => block.id)
			.sort();
	const placed: string[] = [];
	const kept: string[] = [];
	const place = async (peer: typeof creator, id: string, index: number) => {
		try {
			await required(peer.zone).placeBlock({ id, kind: "stone", x: index % 16, y: Math.floor(index / 16) % 16 });
			placed.push(id);
		} catch (error) {
			// A Writer's placement kept for want of a successor is re-offered by its policy.
			if (error instanceof Error && error.name === "V3RoomSuccessorUnavailable") {
				kept.push(id);
				placed.push(id);
				return;
			}
			throw error;
		}
	};
	await place(creator, "source-creator", 0);
	await place(redirected, "source-redirected", 1);
	await place(returning, "source-returning", 2);
	await place(unsent, "source-unsent", 3);
	await until(
		() => blocksOf(redirectedRoom).join() === blocksOf(creatorRoom).join() && blocksOf(creatorRoom).length === 4,
		60_000,
		() => `source sync ${blocksOf(creatorRoom).join()} / ${blocksOf(redirectedRoom).join()}`
	);
	await returningZone.close();
	zones.delete(returningZone);
	// Cut off: nothing this Writer sends leaves its page any more. It places one more block and closes.
	const network = unsent.node.networkNode;
	const cut = [
		vi.spyOn(network, "broadcastMessage").mockResolvedValue(undefined),
		vi.spyOn(network, "publishMessage").mockResolvedValue(true),
		vi.spyOn(network, "sendMessage").mockResolvedValue(undefined),
		vi.spyOn(network, "sendGroupMessageRandomPeer").mockResolvedValue(undefined),
	];
	await unsentZone.placeBlock({ id: "unsent", kind: "stone", x: 7, y: 7 });
	expect(blocksOf(await roomOf(unsent))).toContain("unsent");
	await unsentZone.close();
	zones.delete(unsentZone);
	for (const send of cut) send.mockRestore();
	for (const room of [creatorRoom, redirectedRoom]) expect(blocksOf(room)).not.toContain("unsent");

	// The old zone rolls over before it moves, and everybody online follows.
	for (let early = 0; epochOf(creatorRoom) < sourceRollovers; early++) {
		if (early > sourceRollovers * GRID_ROLLOVER_BUDGET.movesPerAuthor * 4)
			throw new Error("APP_ROLLOVER_MIGRATED_NO_PROGRESS before the move");
		await place(creator, `early-${early}`, 50 + early);
	}
	await until(
		() =>
			epochOf(redirectedRoom) === epochOf(creatorRoom) &&
			blocksOf(redirectedRoom).join() === blocksOf(creatorRoom).join(),
		60_000,
		() => `before the move ${epochOf(creatorRoom)} / ${epochOf(redirectedRoom)}`
	);
	// Ordinary play before the move: the creator moves its own block twice, and another player's.
	const placedAgain = ["source-creator", "source-redirected"];
	for (const [id, x] of [
		["source-creator", 10],
		["source-creator", 11],
		["source-redirected", 11],
	] as const)
		await creatorZone.placeBlock({ id, kind: "stone", x, y: 11 });
	let moving = writerPauseMs !== undefined;
	const playedOn = (async () => {
		for (let during = 0; moving; during++) {
			// The old zone refuses a placement between its end and the redirect; the player is told, nothing is accepted.
			await place(redirected, `during-${during}`, 40 + (during % 200)).catch((error: unknown) => {
				if (!/cannot issue operations|not-active/u.test(String(error))) throw error;
			});
			await new Promise((resolve) => setTimeout(resolve, writerPauseMs));
		}
	})();
	playedOn.catch(() => undefined);
	for (;;) {
		try {
			await creatorZone.activateMigration(await creatorZone.rehearseMigration());
			break;
		} catch (error) {
			// A placement or a rollover between the rehearsal and the move: the creator rehearses again.
			if (
				writerPauseMs === undefined ||
				!/source changed after rehearsal|activation failed: not-active|activation authority is invalid/u.test(
					String(error)
				)
			)
				throw error;
		}
	}
	const targetZoneId = creatorZone.snapshot().zoneId;
	const targetInvite = creatorZone.snapshot().invite;
	expect(targetZoneId).not.toBe(sourceZoneId);
	await until(
		() => redirectedZone.snapshot().zoneId === targetZoneId,
		90_000,
		() => `redirected Writer zone ${redirectedZone.snapshot().zoneId} (target ${targetZoneId})`
	);
	moving = false;
	await playedOn;
	// Everybody online plays on in the migrated room without a reload.
	await place(creator, "moved-creator", 14);
	await place(redirected, "moved-redirected", 15);
	await until(
		() =>
			[creatorRoom, redirectedRoom].every((room) =>
				["moved-creator", "moved-redirected"].every((id) => blocksOf(room).includes(id))
			),
		60_000,
		() => `after the migration ${blocksOf(creatorRoom).join()} / ${blocksOf(redirectedRoom).join()}`
	);
	await creatorZone.close();
	zones.delete(creatorZone);
	const reopenedCreatorZone = zoneFor(creator);
	await reopenedCreatorZone.join(sourceInvite);
	expect(reopenedCreatorZone.snapshot().zoneId).toBe(targetZoneId);
	creatorRoom = await roomOf(creator);
	await waitForV3RoomStartupForDiagnostics(creatorRoom);
	await joinedZone.join(targetInvite);
	const joinedRoom = await roomOf(joined);
	await waitForV3RoomStartupForDiagnostics(joinedRoom);
	expect(joinedZone.snapshot().zoneId).toBe(targetZoneId);
	const migratedEpoch = epochOf(creatorRoom);

	// The players that are away placed these blocks before the move; the creator moves them on.
	await reopenedCreatorZone.placeBlock({ id: "source-returning", kind: "stone", x: 9, y: 9 });
	await reopenedCreatorZone.placeBlock({ id: "source-unsent", kind: "stone", x: 9, y: 9 });
	let index = 4;
	const budget = GRID_ROLLOVER_BUDGET.movesPerAuthor;
	while (epochOf(creatorRoom) < migratedEpoch + ROLLOVERS) {
		await place(creator, `creator-${index}`, index);
		if (index % 3 === 1) await place(joined, `joined-${index}`, index);
		// Some of these are still unsettled when an epoch closes, so the Writer has to send them again.
		await place(redirected, `redirected-${index}`, index);
		index++;
		if (index > ROLLOVERS * budget * 4 + 4) throw new Error("APP_ROLLOVER_MIGRATED_NO_PROGRESS");
	}
	const finalEpoch = epochOf(creatorRoom);
	const rooms = [creatorRoom, redirectedRoom, joinedRoom];
	const target = [...placed].sort();
	const state = () =>
		JSON.stringify({
			sourceZoneId,
			targetZoneId,
			zones: [reopenedCreatorZone, redirectedZone, joinedZone].map((zone) => zone.snapshot().zoneId),
			migratedEpoch,
			finalEpoch,
			epochs: rooms.map(epochOf),
			missing: rooms.map((room) => target.filter((id) => !blocksOf(room).includes(id))),
			kept,
		});
	await until(
		() =>
			rooms.every((room) => epochOf(room) >= finalEpoch) &&
			rooms.every((room) => blocksOf(room).join() === target.join()),
		90_000,
		state
	);
	console.log("APP_ROLLOVER_MIGRATED_GRID", state());
	expect(finalEpoch).toBeGreaterThanOrEqual(migratedEpoch + ROLLOVERS);
	for (const room of rooms) expect(blocksOf(room)).toEqual(target);

	// The old invite still leads into the migrated room, although its first epoch, which holds the
	// moved blocks, is closed and no longer served; and again after the page was closed.
	const comeBack = async (peer: typeof creator, visit: string) => {
		if (slowReturn && visit === "first") wiring.slowSignatures.set(peer.node.keychain.localAuthorId, 2);
		const returnedZone = zoneFor(peer);
		void returnedZone.join(sourceInvite).catch((error: unknown) => console.error(error));
		await until(
			() => returnedZone.snapshot().zoneId === targetZoneId,
			90_000,
			() => `${peer.name} Writer (${visit}) zone ${returnedZone.snapshot().zoneId} (target ${targetZoneId})`
		);
		const returnedIds = () =>
			returnedZone
				.snapshot()
				.blocks.map((block) => block.id)
				.sort()
				.join();
		await until(
			() => returnedIds() === target.join(),
			90_000,
			() => `${peer.name} Writer (${visit}) blocks ${returnedIds()}; expected ${target.join()}`
		);
		return returnedZone;
	};
	const leave = async (zone: V3ZoneApi) => {
		await zone.close();
		zones.delete(zone);
	};
	for (const visit of ["first", "second"]) await leave(await comeBack(returning, visit));
	// The block that never left the other Writer's page is sent in the migrated room, once.
	target.push("unsent");
	target.sort();
	const firstVisit = await comeBack(unsent, "first");
	await until(
		() => rooms.every((room) => blocksOf(room).join() === target.join()),
		60_000,
		() => `unsent block ${rooms.map((room) => blocksOf(room).join()).join(" / ")}`
	);
	const sentRows = wiring.placements.filter(
		(row) =>
			row.id === "unsent" &&
			row.seenBy === creator.node.keychain.localAuthorId &&
			row.author === unsent.node.keychain.localAuthorId
	);
	expect(new Set(sentRows.map((row) => row.digest)).size, "the unsent block is sent once").toBe(1);
	await leave(firstVisit);
	await reopenedCreatorZone.placeBlock({ id: "unsent", kind: "stone", x: 9, y: 9 });
	await leave(await comeBack(unsent, "second"));
	// The creator's last placement is still under way to the others, and an epoch may close meanwhile.
	const positions = () =>
		rooms.map((room) =>
			["source-returning", "source-unsent", "unsent"].map((id) => {
				const block = room.projection().blocks.find((each) => each.id === id);
				return block === undefined ? `${id} missing` : `${id}@${block.x},${block.y}`;
			})
		);
	await until(
		() =>
			rooms.every((room) => blocksOf(room).join() === target.join()) &&
			positions().every((room) => room.every((each) => each.endsWith("@9,9"))),
		60_000,
		() => `the last placement ${JSON.stringify(positions())}; ${state()}`
	);
	// Their own blocks came along with the move, or were sent since: no old placement is sent again over the
	// creator's newer one.
	for (const room of rooms) {
		expect(blocksOf(room)).toEqual(target);
		for (const id of ["source-returning", "source-unsent", "unsent"])
			expect(room.projection().blocks.find((block) => block.id === id)).toMatchObject({ x: 9, y: 9 });
		for (const id of placedAgain)
			expect(room.projection().blocks.find((block) => block.id === id)).toMatchObject({ x: 11, y: 11 });
	}
}
