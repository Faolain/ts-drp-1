/* eslint-disable @typescript-eslint/explicit-function-return-type -- Transparent fixture inference preserves the native capability signatures. */
/** Two devices, each with its own disk, in one room of a shipped example app; the app's own room code runs. */
import "fake-indexeddb/auto";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, vi } from "vitest";

import { crashDisk } from "./disk.js";
import type { Wiring } from "./wiring.js";
import type * as canvasModule from "../../../examples/canvas/src/canvas-room.js";
import type * as chatModule from "../../../examples/chat/src/chat-room.js";
import { createV3ZoneApi } from "../../../examples/grid/src/v3-zone.js";
import { createRichTextRoom } from "../../../examples/richtext-editor/src/richtext-room.js";
import { createArenaRoom } from "../../../examples/threejs-arena/src/arena-room.js";
import { DRPNode } from "../../../packages/node/src/index.js";
import { createNodeRoomHeadAuthority } from "../../../packages/storage-node/src/room-head.js";
import { createNodeV3RoomStorageHost } from "../../../packages/storage-node/src/v3-room-host.js";
import { createProcessLockManager } from "../track-m/room-retention-fixture.js";

/** Web Locks as a page has them (Node 22 has none), with nobody holding one. */
function installLocks(): void {
	Object.defineProperty(navigator, "locks", { configurable: true, value: createProcessLockManager() });
}
installLocks();

/**
 *
 * @param milliseconds
 */
export const sleep = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

const closers: (() => unknown)[] = [];

/** Closes everything the test opened. */
export async function closeDevices(): Promise<void> {
	// A crashed device's handles are gone already.
	for (const close of closers.splice(0).reverse())
		await Promise.race([Promise.resolve().then(close), sleep(10_000)]).catch(() => undefined);
}

/** One device: its node, its disk and its account floor. */
export interface Device {
	readonly node: DRPNode;
	readonly author: string;
	readonly directory: string;
	head(): never;
	/** The process dies now; the next one starts from what is on the disk. */
	crash(): Promise<Device>;
}

/**
 * Starts a device.
 * @param wiring - The test's registry.
 * @param name - Its identity.
 * @param directory - Its disk.
 * @param known - The stores already on it.
 * @returns The device.
 */
export async function startDevice(
	wiring: Wiring,
	name: string,
	directory = temporaryDisk(),
	known: ReadonlySet<string> = new Set()
): Promise<Device> {
	const node = new DRPNode({
		keychain_config: { private_key_seed: `full-disk-${name}` },
		log_config: { level: "silent" },
		network_config: {
			bootstrap_peers: [],
			listen_addresses: ["/ip4/127.0.0.1/tcp/0/ws"],
			log_config: { level: "silent" },
		},
	});
	await node.start();
	closers.push(() => node.stop());
	const stores = new Set(known);
	const initialization = (key: string): "create" | "reopen" => {
		const kind = stores.has(key) ? "reopen" : "create";
		stores.add(key);
		return kind;
	};
	const author = node.keychain.localAuthorId;
	wiring.hosts.set(
		author,
		createNodeV3RoomStorageHost({
			directory,
			initialization: ({ name: store, family }) => initialization(`${family}/${store}`),
		})
	);
	return {
		node,
		author,
		directory,
		head: () => {
			const floor = createNodeRoomHeadAuthority({
				filename: join(directory, "floor.sqlite"),
				initialization: { kind: initialization("floor") },
			});
			closers.push(() => floor.close());
			return floor as never;
		},
		crash: async () => {
			const next = temporaryDisk();
			crashDisk(directory, next);
			// The dead process's Web Locks end with it; here its successor lives in the same process.
			installLocks();
			await node.stop().catch(() => undefined);
			return startDevice(wiring, name, next, stores);
		},
	};
}

function temporaryDisk(): string {
	const directory = mkdtempSync(join(tmpdir(), "full-disk-"));
	closers.push(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

/** One device's open room, as its page uses it. */
export interface OpenApp {
	/** Makes one change of its own; settles as the page's call does. Undefined where this role only reads. */
	readonly change: ((name: number) => Promise<unknown>) | undefined;
	/** The changes this device shows, one entry each time it shows one. */
	shown(): readonly string[];
	/** The page's storage notice. */
	notice(): string | undefined;
	readonly invite: string;
	close(): Promise<void>;
}

/** An example app. */
export interface App {
	/** Own changes after which its creator rolls the room over. */
	readonly perEpoch: number;
	/** The name `shown` gives a change. */
	id(role: Role, name: number): string;
	/** Whose change `id` is. */
	by(id: string): Role;
	create(device: Device, member: Device): Promise<OpenApp>;
	join(device: Device, invite: string, role: Role): Promise<OpenApp>;
}

export type Role = "creator" | "member";

const byName = (id: string): Role => (id.includes("creator") ? "creator" : "member");
const row = (role: string): number => (role === "creator" ? 0 : 1);

function grid(): App {
	const api = (device: Device) => createV3ZoneApi(device.node, () => undefined, device.head);
	const open = (zone: ReturnType<typeof api>, role: Role): OpenApp => {
		closers.push(() => zone.close());
		return {
			change: (name) =>
				zone.placeCell({ kind: `${role}${name}`, x: name % 32, y: row(role) + 2 * Math.floor(name / 32) }),
			shown: () => zone.snapshot().blocks.map((block) => block.kind),
			notice: () => zone.snapshot().storageNotice ?? undefined,
			invite: zone.snapshot().invite,
			close: () => zone.close(),
		};
	};
	return {
		perEpoch: 7,
		id: (role, name) => `${role}${name}`,
		by: byName,
		create: async (device, member) => {
			const enrollment = api(member).snapshot().enrollment;
			const zone = api(device);
			await zone.create([enrollment]);
			return open(zone, "creator");
		},
		join: async (device, invite, role) => {
			const zone = api(device);
			await zone.join(invite);
			return open(zone, role);
		},
	};
}

function arena(): App {
	const api = (device: Device) => createArenaRoom(device.node, () => undefined, device.head);
	const open = (room: ReturnType<typeof api>, role: Role): OpenApp => {
		closers.push(() => room.close());
		return {
			change: (name) =>
				room.placeCell({ x: name % 24, z: row(role) + 2 * Math.floor(name / 24), style: "cyan", height: 1 }),
			shown: () => room.snapshot().blocks.map((block) => `${block.x}:${block.z}`),
			notice: () => room.snapshot().storageNotice ?? undefined,
			invite: room.snapshot().invite,
			close: () => room.close(),
		};
	};
	return {
		perEpoch: 20,
		id: (role, name) => `${name % 24}:${row(role) + 2 * Math.floor(name / 24)}`,
		by: (id) => (Number(id.split(":")[1]) % 2 === 0 ? "creator" : "member"),
		create: async (device, member) => {
			const enrollment = api(member).snapshot().enrollment;
			const room = api(device);
			await room.create([enrollment]);
			return open(room, "creator");
		},
		join: async (device, invite, role) => {
			const room = api(device);
			await room.join(invite);
			return open(room, role);
		},
	};
}

function richText(): App {
	const api = (device: Device) => createRichTextRoom(device.node, () => undefined, device.head);
	const open = (room: ReturnType<typeof api>, role: Role): OpenApp => {
		closers.push(() => room.close());
		// The page makes one edit at a time.
		let edits: Promise<unknown> = Promise.resolve();
		return {
			change: (name) => {
				const edit = edits.then(() => room.applyEdit({ kind: "insert", offset: 0, text: `<${role}${name}>` }));
				edits = edit.catch(() => undefined);
				return edit;
			},
			shown: () => room.snapshot().visibleText.match(/<[^<>]*>/gu) ?? [],
			notice: () => room.snapshot().storageNotice ?? undefined,
			invite: room.snapshot().invite,
			close: () => room.close(),
		};
	};
	return {
		perEpoch: 12,
		id: (role, name) => `<${role}${name}>`,
		by: byName,
		create: async (device, member) => {
			const enrollment = api(member).snapshot().enrollment;
			const room = api(device);
			await room.create([enrollment]);
			return open(room, "creator");
		},
		join: async (device, invite, role) => {
			const room = api(device);
			await room.join(invite);
			return open(room, role);
		},
	};
}

// Canvas and Chat host one room per module (a page or a worker), so each device loads its own.
let modules = 0;
const ownModule = (path: string): Promise<unknown> =>
	import(/* @vite-ignore */ `${new URL(`../../../examples/${path}`, import.meta.url).pathname}?device=${modules++}`);

function canvas(): App {
	const open = async (device: Device, role: Role, invite: string): Promise<OpenApp> => {
		const { createCanvasRoom } = (await ownModule("canvas/src/canvas-room.ts")) as typeof canvasModule;
		const room = createCanvasRoom(
			device.node,
			{
				roomHeadAuthorityForOpen: () => device.head,
				approveSettlementSourceSelection: () => undefined,
				publishSuccessor: () => undefined,
			},
			() => undefined
		);
		closers.push(() => room.close());
		await room.open(role === "creator" ? "create" : "join", invite);
		return {
			change: role === "creator" ? (name) => room.paint(name % 10, Math.floor(name / 10), [9, 9, 9]) : undefined,
			shown: () => {
				const pixels = room.view().pixels ?? [];
				const side = Math.sqrt(pixels.length / 3);
				const painted: string[] = [];
				for (let at = 0; at < pixels.length / 3; at++)
					if (pixels[at * 3] === 9) painted.push(`${Math.floor(at / side)}:${at % side}`);
				return painted;
			},
			notice: () => room.view().storageNotice,
			invite: room.view().invite,
			close: () => room.close(),
		};
	};
	return {
		perEpoch: 7,
		id: (_role, name) => `${name % 10}:${Math.floor(name / 10)}`,
		by: () => "creator",
		create: (device) => open(device, "creator", ""),
		join: (device, invite) => open(device, "member", invite),
	};
}

/** @param writesFrom - The member only reads until the room is in this epoch. */
function chat(writesFrom = 0): App {
	// What each device's page remembers: the rooms it writes in (its browser's local storage).
	const replicas = new Set<string>();
	let creatorRoom: ReturnType<typeof chatModule.createChatRoom> | undefined;
	const open = async (device: Device, role: Role, invite: string): Promise<OpenApp> => {
		const { createChatRoom } = (await ownModule("chat/src/chat-room.ts")) as typeof chatModule;
		const room = createChatRoom(
			device.node,
			{
				// Chat wraps it to open a member again as a Writer, which a frozen object does not allow.
				roomHeadAuthorityForOpen: () => () => Object.assign({}, device.head()),
				approveSettlementSourceSelection: () => undefined,
				publishSuccessor: () => undefined,
				readWriterReplica: (key) => replicas.has(`${device.author}/${key}`),
				markWriterReplica: (key, writer) =>
					void (writer ? replicas.add(`${device.author}/${key}`) : replicas.delete(`${device.author}/${key}`)),
			},
			{ view: () => undefined, status: () => undefined }
		);
		closers.push(() => room.close());
		const { role: opened } = await room.open(role === "creator" ? "create" : "join", invite);
		if (role === "creator") {
			creatorRoom = room;
			await room.changeWriter("grant", memberAuthor);
		} else if (opened === "observer") {
			// Its first message, once its share is in force and it followed a whole checkpoint, makes it a Writer.
			await vi.waitFor(
				async () => {
					creatorRoom?.refresh();
					await creatorRoom?.send(`checkpoint ${".".repeat(450)}`);
					expect(room.view().epoch).toBeGreaterThanOrEqual(writesFrom);
					expect(await room.send("hello")).toBe("sent");
				},
				{ timeout: 120_000, interval: 500 }
			);
		}
		// The page sends one message at a time.
		let sends: Promise<unknown> = Promise.resolve();
		return {
			change: (name) => {
				const sent = sends.then(async () => {
					try {
						const outcome = await room.send(`${role}${name}`);
						if (outcome !== "sent") throw new Error(`not sent: ${outcome} (${room.view().sendBlocked})`);
					} catch (error) {
						// Its checkpoint's allowance is used up: the open page keeps it and sends it in the next one.
						if (!(error instanceof Error) || error.name !== "V3RoomSuccessorUnavailable") throw error;
					}
				});
				sends = sent.catch(() => undefined);
				return sent;
			},
			shown: () =>
				room
					.view()
					.messages.map((message) => message.text)
					.filter((text) => /^(?:creator|member)\d+$/u.test(text)),
			notice: () => room.view().storageNotice,
			invite: room.view().invite,
			close: () => room.close(),
		};
	};
	let memberAuthor = "";
	return {
		perEpoch: 7,
		id: (role, name) => `${role}${name}`,
		by: byName,
		create: (device, member) => {
			memberAuthor = member.author;
			return open(device, "creator", "");
		},
		join: (device, invite, role) => open(device, role, invite),
	};
}

export const APPS = { grid, canvas, chat, arena, "rich text": richText } as const;

/** The changes a test made, by what the app answered. */
export class Changes {
	readonly accepted = new Set<string>();
	readonly refused = new Map<string, unknown>();
	readonly pending = new Set<string>();
	/** Unanswered or unsaved when their device stopped: such a change may be there, but only once. */
	readonly unknown = new Set<string>();
	private next = 0;

	/**
	 * @param app - The app.
	 * @param rooms - Its open room on each device; a reopened one replaces its predecessor there.
	 */
	constructor(
		private readonly app: App,
		private readonly rooms: Record<Role, OpenApp>
	) {}

	/**
	 * Each device that can makes one change.
	 * @param roles - Only these devices.
	 * @returns Settles once every one was answered.
	 */
	make(roles: readonly Role[] = ["creator", "member"]): Promise<void> {
		const name = this.next++;
		const made = roles.flatMap((role) => {
			const change = this.rooms[role].change;
			if (change === undefined) return [];
			const id = this.app.id(role, name);
			this.pending.add(id);
			const answer = (record: () => unknown): void => {
				if (this.pending.delete(id)) record();
			};
			return [
				change(name).then(
					() => answer(() => this.accepted.add(id)),
					(error: unknown) =>
						answer(() =>
							// The room keeps this one and sends it once its moves reach the host again.
							error instanceof Error && error.name === "V3RoomNotReachingHost"
								? this.accepted.add(id)
								: this.refused.set(id, error)
						)
				),
			];
		});
		return Promise.all(made).then(() => undefined);
	}

	/**
	 * A device crashed, or its page was closed, while it could not save: nobody answers its open changes, and what
	 * it accepted without having saved it yet (the apps' write-behind) may be gone.
	 * @param role - The device.
	 * @param saved - The changes known to be saved.
	 */
	abandon(role: Role, saved: ReadonlySet<string>): void {
		for (const answered of [this.pending, this.accepted])
			for (const id of [...answered])
				if (this.app.by(id) === role && !saved.has(id)) {
					answered.delete(id);
					this.unknown.add(id);
				}
	}

	/** Every change was answered, and both devices show each accepted one once and no refused one. */
	async expectExact(): Promise<void> {
		await vi.waitFor(() => expect([...this.pending], "unanswered changes").toEqual([]), 90_000);
		const shown = (role: Role): string[] => [...this.rooms[role].shown()].sort();
		// The app sends a change it kept in a later epoch, so all of them may take long: only a standstill fails.
		let [shownSoFar, movedAt] = [-1, Date.now()];
		for (;;) {
			try {
				for (const role of ["creator", "member"] as const) {
					const all = shown(role);
					expect(new Set(all).size, `the ${role} shows nothing twice`).toBe(all.length);
					expect(
						all.filter((id) => !this.unknown.has(id)),
						`what the ${role} shows`
					).toEqual([...this.accepted].sort());
				}
				expect(shown("creator")).toEqual(shown("member"));
				return;
			} catch (error) {
				const count = shown("creator").length + shown("member").length;
				if (count > shownSoFar) [shownSoFar, movedAt] = [count, Date.now()];
				if (Date.now() - movedAt > 90_000) throw error;
			}
			await sleep(200);
		}
	}
}

/**
 * Opens an app's room on two connected devices.
 * @param wiring - The test's registry.
 * @param app - The app.
 * @param tag - Names the devices of this test.
 * @returns The devices, their open rooms and the changes made in them.
 */
export async function openPair(wiring: Wiring, app: App, tag: string) {
	const creator = await startDevice(wiring, `${tag}-creator`);
	const member = await startDevice(wiring, `${tag}-member`);
	await connect(member, creator);
	const creatorRoom = await app.create(creator, member);
	const rooms: Record<Role, OpenApp> = {
		creator: creatorRoom,
		member: await app.join(member, creatorRoom.invite, "member"),
	};
	const devices: Record<Role, Device> = { creator, member };
	return { devices, rooms, changes: new Changes(app, rooms) };
}

/**
 * Connects one device to another.
 * @param from
 * @param to
 */
export async function connect(from: Device, to: Device): Promise<void> {
	await from.node.networkNode.connect(to.node.networkNode.getMultiaddrs() ?? []);
	await sleep(500);
}

/**
 * The epoch a device's room is in.
 * @param wiring - The test's registry.
 * @param device - The device.
 * @returns The epoch.
 */
export const epochOf = (wiring: Wiring, device: Device): number =>
	wiring.sessions.get(device.author)?.authority()?.epoch ?? 0;

type Pair = Awaited<ReturnType<typeof openPair>>;

/**
 * Uses the room until a device says that it cannot save.
 * @param root0
 * @param root0.rooms
 * @param root0.changes
 * @param victim
 */
export async function useUntilUnsaved({ rooms, changes }: Pair, victim: Role): Promise<void> {
	await vi.waitFor(
		() => {
			void changes.make();
			expect(rooms[victim].notice()).toMatch(/^This device /u);
		},
		{ timeout: 60_000, interval: 250 }
	);
}

/**
 * Both devices take changes, roll the room over, and show every accepted change once.
 * @param wiring
 * @param app
 * @param root0
 * @param root0.devices
 * @param root0.rooms
 * @param root0.changes
 */
export async function expectWorking(wiring: Wiring, app: App, { devices, rooms, changes }: Pair): Promise<void> {
	await vi.waitFor(
		() => {
			for (const role of ["creator", "member"] as const) expect(rooms[role].notice(), role).toBeUndefined();
		},
		{ timeout: 60_000, interval: 100 }
	);
	const before = epochOf(wiring, devices.creator);
	for (let made = 0; made <= app.perEpoch; made++) await changes.make();
	await changes.expectExact();
	await vi.waitFor(
		() => {
			expect(epochOf(wiring, devices.creator)).toBeGreaterThan(before);
			expect(epochOf(wiring, devices.member)).toBe(epochOf(wiring, devices.creator));
		},
		{ timeout: 60_000, interval: 100 }
	);
	await changes.expectExact();
	expect(wiring.equivocations, "two signed changes at one place of an author").toEqual([]);
}
