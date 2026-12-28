import "fake-indexeddb/auto";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { AUTHOR_SEQ_COUNT, reserveAuthorSeqFloor } from "../examples/richtext-editor/src/author-seq.js";
import { createRichTextRoom } from "../examples/richtext-editor/src/richtext-room.js";
import type { createV3RoomSession } from "../examples/v3-room/src/index.js";
import { createV3RichTextDescriptor } from "../packages/blueprints/src/richtext/index.js";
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
	name: string,
	stale?: string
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
	if (stale === undefined) mkdirSync(directory);
	else cpSync(join(stale, name), directory, { recursive: true });
	const created = new Set<string>();
	wiring.hosts.set(
		node.keychain.localAuthorId,
		createNodeV3RoomStorageHost({
			directory,
			initialization: ({ name: store, family }) => {
				const key = `${store}/${family}`;
				if (stale !== undefined || created.has(key)) return "reopen";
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
				initialization: { kind: stale === undefined ? "create" : "reopen" },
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

it("reopening the same document with stale storage reserves a fresh character range", async () => {
	const stale = disk();
	const original = await openPeer(stale, "author");
	const { invite, docId } = await original.room.create([]);
	await original.room.close();

	// Restore the same pre-edit SQLite image each time. The independent sequence reservation survives.
	const open = async (): ReturnType<typeof openPeer> => {
		const peer = await openPeer(disk(), "author", stale);
		const snap = await peer.room.join(invite);
		expect(snap.docId).toBe(docId);
		expect(snap.visibleText).toBe("");
		return peer;
	};
	const lost = await open();
	const before = await numberOf(lost, "abc");
	await lost.room.close();
	const next = await open();
	const after = await numberOf(next, "def");
	expect(after).toBe(before + AUTHOR_SEQ_COUNT);
	await next.room.close();

	const again = await open();
	expect(await numberOf(again, "g")).toBe(after + AUTHOR_SEQ_COUNT);
}, 120_000);

it("a stalled or backwards clock cannot reuse a character range", async () => {
	// Only freeze time around the allocator. Native room joins can start subscriber
	// waits whose wall-clock deadlines outlive the join and the mock.
	const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
	try {
		const first = await reserveAuthorSeqFloor("clock-author");
		expect(await reserveAuthorSeqFloor("clock-author")).toBe(first + AUTHOR_SEQ_COUNT);
		clock.mockReturnValue(1_799_999_990_000);
		expect(await reserveAuthorSeqFloor("clock-author")).toBe(first + 2 * AUTHOR_SEQ_COUNT);
	} finally {
		clock.mockRestore();
	}
});

it("concurrent openings reserve disjoint ranges in a single author database", async () => {
	const floors = await Promise.all(Array.from({ length: 4 }, () => reserveAuthorSeqFloor("same-author")));
	floors.sort((a, b) => a - b);
	expect(floors).toEqual(floors.map((_, index) => floors[0] + index * AUTHOR_SEQ_COUNT));
});

it("a precomputed paste cannot straddle two openings' ranges", async () => {
	const author = await openPeer(disk(), "author");
	const { authorSeqFloor, localAuthor, richTextState } = await author.room.create([]);
	const last = authorSeqFloor + AUTHOR_SEQ_COUNT - 1;
	const descriptor = createV3RichTextDescriptor("");
	const op = descriptor.createInsertOp(richTextState, localAuthor, last, 0, "ab");
	await expect(author.room.applyEdit({ kind: "precomputedOps", ops: [op] })).rejects.toThrow("sequence exhausted");
	expect(author.room.snapshot().visibleText).toBe("");
	expect(await numberOf(author, "c")).toBe(authorSeqFloor);
}, 120_000);
