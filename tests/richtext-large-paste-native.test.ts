import "fake-indexeddb/auto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { createRichTextRoom } from "../examples/richtext-editor/src/richtext-room.js";
import type { createV3RoomSession } from "../examples/v3-room/src/index.js";
import { DRPNode } from "../packages/node/src/index.js";
import { createNodeRoomHeadAuthority } from "../packages/storage-node/src/room-head.js";
import { createNodeV3RoomStorageHost } from "../packages/storage-node/src/v3-room-host.js";

// A paste above a write-behind sequence block's row bound (4,096 bytes). The block refused the row only
// after it was signed, which halts the author's operation admission: the pasting peer could write nothing
// more, and when that peer was the creator the room could not roll over and admitted no member's edits.
// The shipped rich-text room on real DRPNodes; only the storage host is wired (Node SQLite).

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

async function openPeer(
	root: string,
	name: string
): Promise<Readonly<{ node: DRPNode; room: ReturnType<typeof createRichTextRoom> }>> {
	const node = new DRPNode({
		keychain_config: { private_key_seed: `richtext-large-paste-${name}` },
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
	const room = createRichTextRoom(
		node,
		() => undefined,
		() => {
			const floor = createNodeRoomHeadAuthority({
				filename: join(directory, "external-floor.sqlite"),
				initialization: { kind: "create" },
			});
			closers.push(() => floor.close());
			return floor;
		}
	);
	closers.push(() => room.close());
	return { node, room };
}

/** The text as counts per letter: concurrent inserts have no fixed order. */
const counts = (text: string): Readonly<Record<string, number>> => {
	const result: Record<string, number> = {};
	for (const letter of text) result[letter] = (result[letter] ?? 0) + 1;
	return result;
};

it("a large paste by the creator and by a member lands, and the room goes on", async () => {
	const root = mkdtempSync(join(tmpdir(), "richtext-large-paste-"));
	closers.push(() => Promise.resolve(rmSync(root, { recursive: true, force: true })));
	const creator = await openPeer(root, "creator");
	const member = await openPeer(root, "member");
	await member.node.networkNode.connect(creator.node.networkNode.getMultiaddrs() ?? []);
	await creator.room.create([member.room.snapshot().enrollment]);
	await member.room.join(creator.room.snapshot().invite);
	const converge = async (expected: Readonly<Record<string, number>>): Promise<void> => {
		for (const { room } of [creator, member])
			await expect.poll(() => counts(room.snapshot().visibleText), { timeout: 30_000 }).toEqual(expected);
	};
	const insert = (peer: typeof creator, text: string): Promise<unknown> =>
		peer.room.applyEdit({ kind: "insert", offset: 0, text });

	// The small edit before each paste is a write-behind row that is still unsaved.
	await insert(creator, "a");
	await insert(creator, "p".repeat(20_000));
	await insert(creator, "b");
	await converge({ a: 1, b: 1, p: 20_000 });
	await insert(member, "c");
	await insert(member, "q".repeat(20_000));
	await insert(member, "d");
	await converge({ a: 1, b: 1, c: 1, d: 1, p: 20_000, q: 20_000 });

	const before = creator.room.snapshot().epoch;
	await creator.room.triggerRollover();
	for (const { room } of [creator, member])
		await expect.poll(() => room.snapshot().epoch, { timeout: 30_000 }).toBeGreaterThan(before);
	await insert(member, "e");
	await converge({ a: 1, b: 1, c: 1, d: 1, e: 1, p: 20_000, q: 20_000 });
}, 180_000);
