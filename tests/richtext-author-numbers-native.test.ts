import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { createRichTextRoom } from "../examples/richtext-editor/src/richtext-room.js";
import type { createV3RoomSession } from "../examples/v3-room/src/index.js";
import { DRPNode } from "../packages/node/src/index.js";
import { createNodeRoomHeadAuthority } from "../packages/storage-node/src/room-head.js";
import { createNodeV3RoomStorageHost } from "../packages/storage-node/src/v3-room-host.js";

// Each character has a number, counted per author. An edit is shown to others before it is saved here, and an edit
// made just before a new epoch can still be on its way into it. When the author then used a number again, one of the
// two edits vanished. The shipped rich-text room on a real DRPNode; only the storage host is wired (Node SQLite).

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
		keychain_config: { private_key_seed: `richtext-author-numbers-${name}` },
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

type Room = ReturnType<typeof createRichTextRoom>;

/** Inserts one letter and returns its number. */
async function numberOf({ room, node }: Readonly<{ room: Room; node: DRPNode }>, letter: string): Promise<number> {
	await room.applyEdit({ kind: "insert", offset: 0, text: letter });
	const run = room
		.snapshot()
		.richTextState.runs.find(({ id, text }) => id[0] === node.keychain.localAuthorId && text === letter);
	if (run === undefined) throw new Error(`${letter} is not in the document`);
	return run.id[1];
}

const disk = (): string => {
	const root = mkdtempSync(join(tmpdir(), "richtext-author-numbers-"));
	closers.push(() => Promise.resolve(rmSync(root, { recursive: true, force: true })));
	return root;
};

it("a new epoch does not start an author's numbers again", async () => {
	const author = await openPeer(disk(), "author");
	await author.room.create([]);
	const before = await numberOf(author, "a");
	const epoch = author.room.snapshot().epoch;
	await author.room.triggerRollover();
	await expect.poll(() => author.room.snapshot().epoch, { timeout: 30_000 }).toBeGreaterThan(epoch);
	expect(await numberOf(author, "b")).toBeGreaterThan(before);
}, 120_000);

it("an author whose disk lacks the last edits does not use their numbers again", async () => {
	const lost = await openPeer(disk(), "author");
	await lost.room.create([]);
	const before = await numberOf(lost, "a");
	await lost.room.close();
	// Nothing of it is left: the same author starts from an empty disk.
	const next = await openPeer(disk(), "author");
	await next.room.create([]);
	expect(await numberOf(next, "b")).toBeGreaterThan(before);
}, 120_000);
