import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { deserialize, serialize } from "node:v8";

import type * as CanvasModule from "../../../examples/canvas/src/canvas-room.js";
import type * as ChatModule from "../../../examples/chat/src/chat-room.js";
import type { V3RoomSession } from "../../../examples/v3-room/src/index.js";
import { DRPNode } from "../../../packages/node/src/index.js";
import { createBrowserArchiveStorage } from "../../../packages/storage-browser/src/archive.js";
import { createNodeRoomHeadAuthority } from "../../../packages/storage-node/src/room-head.js";
import { createNodeV3RoomStorageHost } from "../../../packages/storage-node/src/v3-room-host.js";
import { ROLLING } from "../rolling-archive/room.js";
import { sqliteDirectoryFileCensus } from "../track-m-apps/app-long-room.js";

/**
 * Every shipped example app that opens v3 rooms, as its page opens it: the app's own room module, policy,
 * successor delivery and presence on real DRPNodes over local libp2p, with IndexedDB present (fake-indexeddb),
 * so that every store the page opens beside the room's own is opened too (Chat's creator archive and device
 * history, rich text's archive, the host migration's stores). Only the room's own databases are Node SQLite.
 *
 * A new app that opens rooms belongs in SHIPPED_APPS; tests/room-lifetime.test.ts fails for one that is not.
 */
export const SHIPPED_APPS = ["grid", "canvas", "chat", "threejs-arena", "richtext-editor"] as const;
export type ShippedApp = (typeof SHIPPED_APPS)[number];

type Session = V3RoomSession<unknown>;

/**
 * Chat's creator archive as its page opens it, with the smallest budget: the shipped one fills only after thousands
 * of epochs, and here its deletion must be seen to keep up.
 * @param scope - The room and its database.
 * @returns The archive and the segment limits it was built with.
 */
async function openSmallChatArchive(
	scope: Readonly<{ databaseName: string; objectId: string; pinnedGenesisAnchorDigest: string }>
): Promise<unknown> {
	const { CHAT_ARCHIVE_DEFAULT_LIMITS } = await import("../../../examples/chat/src/archive-history.js");
	const store = await createBrowserArchiveStorage({
		...scope,
		databaseName: `${scope.databaseName}-archive`,
		initialization: "create",
		capacity: ROLLING.capacity,
		whenFull: ROLLING.whenFull,
	});
	return { store, limits: CHAT_ARCHIVE_DEFAULT_LIMITS, schemaVersion: 2 };
}

/** Filled by the `@ts-drp/example-v3-room` mock of the test file (its storage host is replaced). */
export interface RoomWiring {
	readonly hosts: Map<string, unknown>;
	readonly sessions: Map<string, Session>;
}

export interface ShippedPeer {
	readonly name: string;
	readonly node: DRPNode;
	readonly directory: string;
	epoch(): number;
}

export interface ShippedRoom {
	readonly creator: ShippedPeer;
	readonly member: ShippedPeer;
	/** One action of the creator, the k-th; the application's state stays bounded over many actions. */
	act(k: number): Promise<unknown>;
	/** One action of the member; undefined when members only watch (Canvas). */
	readonly memberAct: ((k: number) => Promise<unknown>) | undefined;
	close(): Promise<void>;
}

async function openPeer(
	root: string,
	name: string,
	wiring: RoomWiring,
	closers: (() => unknown)[]
): Promise<ShippedPeer> {
	const node = new DRPNode({
		keychain_config: { private_key_seed: `room-lifetime-${name}` },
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
	const created = new Set<string>();
	const author = node.keychain.localAuthorId;
	wiring.hosts.set(
		author,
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
	return { name, node, directory, epoch: () => wiring.sessions.get(author)?.authority()?.epoch ?? 0 };
}

/**
 * Opens one app's room with a creator and a member.
 * @param app - The app.
 * @param root - An empty directory for both peers' databases.
 * @param wiring - The test file's mock wiring.
 * @returns The open room.
 */
export async function openShippedRoom(app: ShippedApp, root: string, wiring: RoomWiring): Promise<ShippedRoom> {
	const closers: (() => unknown)[] = [];
	const creator = await openPeer(root, "creator", wiring, closers);
	const member = await openPeer(root, "member", wiring, closers);
	await member.node.networkNode.connect(creator.node.networkNode.getMultiaddrs() ?? []);
	const headOf = (peer: ShippedPeer) => (): ReturnType<typeof createNodeRoomHeadAuthority> => {
		const head = createNodeRoomHeadAuthority({
			filename: join(peer.directory, "external-floor.sqlite"),
			initialization: { kind: "create" },
		});
		closers.push(() => head.close());
		return head;
	};
	const close = async (): Promise<void> => {
		for (const closer of closers.splice(0).reverse()) await closer();
	};
	const silent = (): undefined => undefined;
	if (app === "grid") {
		const { createV3ZoneApi } = await import("../../../examples/grid/src/v3-zone.js");
		const [host, guest] = [creator, member].map((peer) => createV3ZoneApi(peer.node, silent, headOf(peer)));
		closers.push(
			() => host.close(),
			() => guest.close()
		);
		await host.create([guest.snapshot().enrollment]);
		await guest.join(host.snapshot().invite);
		const place =
			(zone: typeof host, kind: string, row: number) =>
			(k: number): Promise<unknown> =>
				zone.placeCell({ kind, x: k % 16, y: row });
		return { creator, member, act: place(host, "stone", 0), memberAct: place(guest, "wood", 1), close };
	}
	if (app === "threejs-arena") {
		const { createArenaRoom } = await import("../../../examples/threejs-arena/src/arena-room.js");
		const [host, guest] = [creator, member].map((peer) => createArenaRoom(peer.node, silent, headOf(peer)));
		closers.push(
			() => host.close(),
			() => guest.close()
		);
		await host.create([guest.snapshot().enrollment]);
		await guest.join(host.snapshot().invite);
		const place =
			(arena: typeof host, z: number) =>
			(k: number): Promise<unknown> =>
				arena.placeCell({ x: k % 8, z, style: "cyan", height: 1 + (k % 2) });
		return { creator, member, act: place(host, 0), memberAct: place(guest, 1), close };
	}
	if (app === "richtext-editor") {
		const { createRichTextRoom } = await import("../../../examples/richtext-editor/src/richtext-room.js");
		const [host, guest] = [creator, member].map((peer) => createRichTextRoom(peer.node, silent, headOf(peer)));
		closers.push(
			() => host.close(),
			() => guest.close()
		);
		await host.create([guest.snapshot().enrollment]);
		await guest.join(host.snapshot().invite);
		// The document stays at about 60 characters: past that an edit deletes what the last ones wrote.
		const edit = (document: typeof host) => (): Promise<unknown> => {
			const { length } = document.snapshot().visibleText;
			return document.applyEdit(
				length > 60 ? { kind: "delete", start: 0, end: length - 5 } : { kind: "insert", offset: length, text: "words " }
			);
		};
		return { creator, member, act: edit(host), memberAct: edit(guest), close };
	}
	// These two modules host one room each, as one page does: every peer gets its own instance.
	if (app === "canvas") {
		const openCanvas = async (
			peer: ShippedPeer,
			operation: "create" | "join",
			invite: string
		): Promise<CanvasModule.CanvasRoom> => {
			const { createCanvasRoom } = (await import(
				/* @vite-ignore */ `../../../examples/canvas/src/canvas-room.ts?peer=${peer.name}`
			)) as typeof CanvasModule;
			const canvas = createCanvasRoom(
				peer.node,
				{
					roomHeadAuthorityForOpen: () => headOf(peer) as never,
					approveSettlementSourceSelection: silent,
					publishSuccessor: silent,
				},
				silent
			);
			closers.push(() => canvas.close());
			await canvas.open(operation, invite);
			return canvas;
		};
		const host = await openCanvas(creator, "create", "");
		await openCanvas(member, "join", host.view().invite);
		return {
			creator,
			member,
			act: (k) => host.paint(k % 10, Math.floor(k / 10) % 10, [k % 256, 1, 2]),
			memberAct: undefined,
			close,
		};
	}
	const openChat = async (
		peer: ShippedPeer,
		operation: "create" | "join",
		invite: string
	): Promise<ChatModule.ChatRoom> => {
		const { createChatRoom } = (await import(
			/* @vite-ignore */ `../../../examples/chat/src/chat-room.ts?peer=${peer.name}`
		)) as typeof ChatModule;
		const chat = createChatRoom(
			peer.node,
			{
				roomHeadAuthorityForOpen: () => headOf(peer) as never,
				approveSettlementSourceSelection: silent,
				publishSuccessor: silent,
				readWriterReplica: () => false,
				markWriterReplica: silent,
				openCreatorArchive: () => openSmallChatArchive as never,
			},
			{ view: silent, status: silent }
		);
		closers.push(() => chat.close());
		await chat.open(operation, invite);
		return chat;
	};
	const host = await openChat(creator, "create", "");
	await openChat(member, "join", host.view().invite);
	return { creator, member, act: (k) => host.send(`message ${k}`), memberAct: undefined, close };
}

/** Rows and payload bytes per durable table, by `<peer or device>/<store>/<table>`. */
export type LifetimeCensus = Readonly<Record<string, readonly [rows: number, bytes: number]>>;

const request = <Value>(input: IDBRequest<Value>): Promise<Value> =>
	new Promise((resolve, reject) => {
		input.onsuccess = (): void => resolve(input.result);
		input.onerror = (): void => reject(input.error ?? new Error("census request failed"));
	});

/**
 * A database's name without the parts that differ between rooms and authors.
 * @param name - The database's name.
 * @returns The name with those parts as `*`.
 */
const family = (name: string): string => name.replace(/[0-9a-f]{32,}|16Uiu2[0-9A-Za-z]+/gu, "*");

/**
 * Every durable row either peer holds: each SQLite file of both directories and each IndexedDB database.
 * @param room - The open room.
 * @returns The census.
 */
export async function lifetimeCensus(room: ShippedRoom): Promise<LifetimeCensus> {
	const out: Record<string, readonly [number, number]> = {};
	const add = (key: string, rows: number, bytes: number): void => {
		const prior = out[key] ?? [0, 0];
		out[key] = [prior[0] + rows, prior[1] + bytes];
	};
	for (const peer of [room.creator, room.member])
		for (const file of readdirSync(peer.directory, { recursive: true, encoding: "utf8" })) {
			if (!/\.sqlite(\.[a-z-]+)?$/u.test(file) || /dependency-\d+/u.test(file)) continue;
			for (const [table, [rows, bytes]] of Object.entries(sqliteDirectoryFileCensus(join(peer.directory, file))))
				add(`${peer.name}/sqlite/${table}`, rows, bytes);
		}
	for (const { name } of await indexedDB.databases()) {
		if (name === undefined) continue;
		const database = await request(indexedDB.open(name));
		try {
			for (const store of database.objectStoreNames) {
				const values = await request(database.transaction(store, "readonly").objectStore(store).getAll());
				// A database is keyed by its author where a device has its own.
				const owner = [room.creator, room.member].find((peer) => name.includes(peer.node.keychain.localAuthorId));
				add(
					`${owner?.name ?? "device"}/idb/${family(name)}/${store}`,
					values.length,
					values.reduce((sum: number, value: unknown) => sum + serialize(clonable(value)).byteLength, 0)
				);
			}
		} finally {
			database.close();
		}
	}
	return Object.freeze(out);
}

/**
 * CryptoKeys do not serialize; every other stored value does.
 * @param value - A stored value.
 * @returns The value, or its number of fields when it does not serialize.
 */
function clonable(value: unknown): unknown {
	try {
		deserialize(serialize(value));
		return value;
	} catch {
		return Object.keys(Object(value)).length;
	}
}

/**
 * Plays until the creator has closed `epochs` more epochs and the member has followed.
 * @param room - The open room.
 * @param epochs - Epochs to close.
 * @param from - The next action's number.
 * @returns The next action's number after this play.
 */
export async function playEpochs(room: ShippedRoom, epochs: number, from: number): Promise<number> {
	const target = room.creator.epoch() + epochs;
	const deadline = Date.now() + 60_000 + epochs * 20_000;
	let k = from;
	const refused: string[] = [];
	while (room.creator.epoch() < target) {
		if (Date.now() > deadline)
			throw new Error(`room lifetime: epoch ${room.creator.epoch()} of ${target}; ${refused.slice(-3).join(" | ")}`);
		await room.act(k).catch(async (error: unknown) => {
			refused.push(String(error));
			await new Promise((resolve) => setTimeout(resolve, 100));
		});
		if (room.memberAct !== undefined && k % 4 === 0)
			await room.memberAct(k).catch((error: unknown) => refused.push(String(error)));
		k++;
	}
	while (room.member.epoch() < room.creator.epoch()) {
		if (Date.now() > deadline) throw new Error(`room lifetime: member at ${room.member.epoch()} of ${target}`);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return k;
}
