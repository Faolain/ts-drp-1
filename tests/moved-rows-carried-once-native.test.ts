/* eslint-disable jsdoc/require-jsdoc -- The helpers are described in the comments above them. */
import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import type { DurableIssuanceOutboxRecord } from "@ts-drp/issuance-store";
import { type Message, MessageType, V3Envelope } from "@ts-drp/types";
import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { creatorCurrency } from "./fixtures/creator-currency.js";
import { expectedTargetObjectId, withChatMigration } from "./fixtures/phase-3h/migration-rehearsal-fixture.js";
import { closeFixtures, required } from "./fixtures/track-m/room-retention-fixture.js";
import { settlementDelivery, type SettlementRoom } from "./fixtures/track-m/settlement-room.js";
import {
	type ReadinessHoldPeer,
	type ReadinessHoldRoom,
	readinessHoldRoom,
	stackHere,
} from "./fixtures/track-x/readiness-hold-room.js";
import type { createV3ZoneApplication } from "../examples/grid/src/v3-zone.js";
import { createV3ChatApplication } from "../examples/v3-chat/src/index.js";

// A room moves to a new room. A row the old room had accepted is in the state the move took over, whatever
// became of its value since, and is never sent again; a row the old room never accepted is sent once. For the
// creator's and a member's own rows, from the last epoch and from an earlier one, in a room that inherits
// its authenticated state (Grid) and in one that does not (the Chat demo's application), and again after a reload.

type Peer = ReadinessHoldPeer & Readonly<{ source: ReadinessHoldPeer }>;
type Room = Readonly<{
	fixture: ReadinessHoldRoom;
	peers: [Peer, Peer];
	delivered: [number | null, number | null];
	// What each peer's network node sent, and how much of it the other peer was handed.
	sent: readonly [Message[], Message[]];
	handed: [number, number];
	app: App;
}>;
interface App {
	open(): Promise<ReadinessHoldRoom>;
	operation(id: string, at: number): Readonly<Record<string, unknown>>;
	// Each accepted move as "id@at", in the room's order.
	shown(peer: Pick<ReadinessHoldPeer, "room">): string[];
}

const grid: App = {
	open: () => readinessHoldRoom(),
	operation: (id, at) => ({ action: "placeBlock", id, kind: "stone", x: at, y: 1 }),
	shown: (peer) =>
		(peer.room.projection() as unknown as { blocks: readonly { id: string; x: number }[] }).blocks
			.map(({ id, x }) => `${id}@${x}`)
			.sort(),
};
const chat: App = {
	open: () =>
		readinessHoldRoom({
			wrapApplication: () =>
				withChatMigration(createV3ChatApplication("alice")) as unknown as ReturnType<typeof createV3ZoneApplication>,
		}),
	operation: (id, at) => ({ action: "message", clientOperationId: id, text: String(at) }),
	shown: (peer) =>
		(
			peer.room.projection() as unknown as { accepted: readonly { clientOperationId: string; text: string }[] }
		).accepted.map(({ clientOperationId, text }) => `${clientOperationId}@${text}`),
};

afterEach(async () => {
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

interface SignedRow {
	readonly author: string;
	readonly objectId: string;
	readonly operation: Readonly<Record<string, unknown>>;
}
const isMove = (row: DurableIssuanceOutboxRecord): boolean => {
	const { operation } = decodeCanonical(row.commit.envelope.canonicalPreimageBytes) as SignedRow;
	return ["placeBlock", "message", "$drp.application-batch.v1"].includes(String(operation.action));
};

type OpenOptions = NonNullable<Parameters<ReadinessHoldRoom["open"]>[1]>;

// Opens a peer whose `room` is the new room's session once the room has moved, as the apps do.
async function openPeer(fixture: ReadinessHoldRoom, index: 0 | 1, options: OpenOptions = {}): Promise<Peer> {
	let target: ReadinessHoldPeer["room"] | undefined;
	const source = await fixture.open(index, {
		...options,
		onMigrationTarget: (session) => {
			target = session;
		},
	});
	return Object.create(source, { room: { get: () => target ?? source.room }, source: { value: source } }) as Peer;
}

// The member's page is reloaded with the old room's invite.
async function reload(room: Room): Promise<void> {
	const member = room.peers[1];
	if (member.room !== member.source.room) await member.room.close();
	await room.fixture.stop(member.source);
	room.peers[1] = await openPeer(room.fixture, 1, { reopen: true, onNetwork: recordSends(room.sent[1]) });
	await follow(room, room.peers[0].room.objectId);
}

async function openRoom(app: App, member: OpenOptions = {}): Promise<Room> {
	const fixture = await app.open();
	const sent: [Message[], Message[]] = [[], []];
	const open = (index: 0 | 1): Promise<Peer> =>
		openPeer(fixture, index, { ...(index === 1 ? member : {}), onNetwork: recordSends(sent[index]) });
	return { app, fixture, peers: [await open(0), await open(1)], delivered: [null, null], sent, handed: [0, 0] };
}

const recordSends =
	(sent: Message[]): NonNullable<OpenOptions["onNetwork"]> =>
	(node) => {
		Reflect.set(node, "publishMessage", (_topic: string, message: Message) => {
			sent.push(message);
			return Promise.resolve(true);
		});
		Reflect.set(node, "sendMessage", (_peer: string, message: Message) => {
			sent.push(message);
			return Promise.resolve();
		});
	};

// Hands one peer's new rows of the old room to the other one.
async function deliver(room: Room, from: 0 | 1): Promise<void> {
	const rows = await room.fixture.publishedAfter(from, room.delivered[from]);
	const to = room.peers[1 - from] as Peer;
	const last = rows.findLastIndex(isMove);
	if (last >= 0) await to.receive(rows.slice(0, last + 1), from);
	to.inject(rows.slice(last + 1), from);
	if (rows.length !== 0) room.delivered[from] = required(rows.at(-1)).commit.authorSequence;
}

async function play(room: Room, from: 0 | 1, id: string, at: number): Promise<void> {
	await room.peers[from].room.issue(room.app.operation(id, at));
	await deliver(room, from);
}

// The old room rolls over; the member follows and, unless it is cut off, its rows reach the creator.
async function rollOver(room: Room, memberReachesCreator = true): Promise<void> {
	await sealAndAdopt(room);
	await install(room);
	if (memberReachesCreator) await deliver(room, 1);
	await deliver(room, 0);
}

async function sealAndAdopt(room: Room): Promise<void> {
	expect(await room.peers[0].room.sealEpoch()).toMatchObject({ ok: true });
	await room.peers[0].room.adoptCreatorSuccessor();
}

// The member installs the epoch the creator is in.
async function install(room: Room, currency = creatorCurrency(room.peers[0].room)): Promise<void> {
	const member = room.peers[1];
	const transfer = await settlementDelivery(room.fixture as unknown as SettlementRoom);
	Reflect.set(member.networkNode, "createSnapshotChunkProtocolHost", () => transfer.port);
	await member.room.installCreatorSuccessor({
		offer: transfer.offer,
		peers: transfer.peers,
		...currency,
	});
}

// A returning member installs the old room's last epoch and gets the creator's rows of it, the move last.
async function catchUp(room: Room, currency: ReturnType<typeof creatorCurrency>): Promise<void> {
	await install(room, currency);
	room.peers[1].injectRetained(await room.fixture.publishedAfter(0, null), 0);
}

// The creator moves the room, and the member is led to the new one.
async function move(room: Room): Promise<string> {
	const target = await activate(room);
	await deliver(room, 0);
	await follow(room, target);
	return target;
}

async function activate(room: Room): Promise<string> {
	const [creator] = room.peers;
	const nonce = new Uint8Array(32).fill(0x72);
	const target = expectedTargetObjectId(room.fixture.objectId, nonce);
	const invite = await room.fixture.material(target);
	const rehearsal = await creator.room.rehearseMigration({ rehearsalNonce: nonce, targetCreatorInvite: invite });
	expect(
		await creator.room.activateMigration({
			exactCanonicalRecordBytes: rehearsal.exactCanonicalRecordBytes,
			recordVertexDigest: rehearsal.recordVertexDigest,
			targetCreatorInvite: invite,
		})
	).toMatchObject({ activated: true });
	return target;
}

// The signed row a message carries, or undefined when it carries none of this room.
function signedRow(message: Message, objectId: string): SignedRow | undefined {
	if (message.type !== MessageType.MESSAGE_TYPE_V3_ENVELOPE) return undefined;
	const row = decodeCanonical(V3Envelope.decode(message.data).canonicalPreimage) as SignedRow;
	return row.objectId === objectId ? row : undefined;
}

// Hands each peer what the other one sent in the new room since the last time.
async function exchange(room: Room, target: string): Promise<void> {
	for (const from of [0, 1] as const) {
		const messages = room.sent[from].slice(room.handed[from]);
		room.handed[from] += messages.length;
		for (const message of messages)
			if (signedRow(message, target) !== undefined) (room.peers[1 - from] as Peer).deliver(message, true);
	}
	await new Promise((resolve) => setTimeout(resolve, 100));
}

const id = (shown: string): string => required(shown.split("@")[0]);

// Hands the member the new room's first rows, as the creator's page serves them, until it is there.
async function follow(room: Room, target: string): Promise<void> {
	const [creator, member] = room.peers;
	await expect
		.poll(
			async () => {
				if (creator.room.objectId !== target) return false;
				await creator.republish();
				await exchange(room, target);
				if (member.room.objectId !== target) return false;
				const shown = room.app.shown(member).map(id);
				return room.app.shown(creator).every((entry) => shown.includes(id(entry)));
			},
			{ timeout: 60_000, interval: 200 }
		)
		.toBe(true);
	// The creator's page tells the member that it is up to date, as the apps' successor delivery does.
	const statement = creator.room.currencyStatement?.();
	if (statement !== undefined) await member.room.confirmCurrent?.(statement);
	for (let turn = 0; turn < 10; turn++) await exchange(room, target);
}

// The moves the member signed in the new room, each once, as "id@at".
function memberSent(room: Room, target: string): string[] {
	const author = required(room.fixture.identities[1]).author;
	const signedRows = new Map<string, Record<string, unknown>>();
	for (const message of room.sent[1]) {
		const row = signedRow(message, target);
		if (row?.author === author) signedRows.set(Buffer.from(encodeCanonical(row)).toString("hex"), row.operation);
	}
	return [...signedRows.values()].flatMap((operation) => {
		const batch = operation.operations as Record<string, unknown>[] | undefined;
		return (batch ?? [operation])
			.map((entry) => (entry.operation ?? entry) as Record<string, unknown>)
			.filter((entry) => entry.action === "placeBlock" || entry.action === "message")
			.map((entry) => `${String(entry.id ?? entry.clientOperationId)}@${String(entry.x ?? entry.text)}`);
	});
}

// Both peers can still play in the new room, and see the same.
async function expectLive(room: Room, target: string): Promise<void> {
	const [creator, member] = room.peers;
	await member.room.issue(room.app.operation("after-member", 20));
	await creator.room.issue(room.app.operation("after-creator", 21));
	await expect
		.poll(
			async () => {
				await exchange(room, target);
				return [creator, member].every((peer) =>
					["after-member", "after-creator"].every((each) => room.app.shown(peer).map(id).includes(each))
				);
			},
			{ timeout: 30_000 }
		)
		.toBe(true);
	expect([...room.app.shown(member)].sort()).toEqual([...room.app.shown(creator)].sort());
}

const count = (peer: Peer, app: App, wanted: string): number =>
	app.shown(peer).filter((entry) => id(entry) === wanted).length;

describe.each([
	["a room that inherits its authenticated state (Grid)", grid],
	["a room that does not (Chat)", chat],
] as const)("%s", (_name, app) => {
	it("a member's row accepted before a rollover is not sent again", async () => {
		const room = await openRoom(app);
		await play(room, 1, "early", 3);
		await play(room, 0, "creator-early", 4);
		await rollOver(room);
		await play(room, 1, "late", 5);
		const target = await move(room);
		expect(memberSent(room, target)).toEqual([]);
		await expectLive(room, target);
		for (const each of ["early", "late", "creator-early"]) expect(count(room.peers[0], app, each), each).toBe(1);
	}, 240_000);

	it.each([0, 1])(
		"the creator has written and moves the room after %i rollovers",
		async (rollovers) => {
			const room = await openRoom(app);
			await play(room, 1, "member", 2);
			await play(room, 0, "one", 3);
			await play(room, 0, "two", 4);
			for (let epoch = 0; epoch < rollovers; epoch++) await rollOver(room);
			await play(room, 0, "three", 5);
			const before = app.shown(room.peers[0]);
			const target = await move(room);
			expect(memberSent(room, target)).toEqual([]);
			expect([...app.shown(room.peers[0])].sort()).toEqual([...before].sort());
			await expectLive(room, target);
		},
		240_000
	);

	it.each([0, 1])(
		"a member's row the old room never accepted is sent once (%i rollovers since)",
		async (rollovers) => {
			const room = await openRoom(app);
			await play(room, 1, "accepted", 3);
			await play(room, 0, "creator", 4);
			await room.peers[1].room.issue(app.operation("unsent", 6));
			for (let epoch = 0; epoch < rollovers; epoch++) await rollOver(room, false);
			const target = await move(room);
			expect(memberSent(room, target)).toEqual(["unsent@6"]);
			await expectLive(room, target);
			for (const each of ["accepted", "creator", "unsent"]) expect(count(room.peers[0], app, each), each).toBe(1);
			// And not again after a reload.
			await reload(room);
			expect(memberSent(room, target)).toEqual(["unsent@6", "after-member@20"]);
		},
		240_000
	);
});

it.each([
	["a member's block", ["member"]],
	["a member's block and one of its own", ["member", "own"]],
] as const)(
	"the creator re-placed %s from an earlier epoch: its newer positions stay after the move",
	async (_name, ids) => {
		const room = await openRoom(grid);
		await play(room, 1, "member", 3);
		await play(room, 0, "own", 4);
		await rollOver(room);
		for (const [index, each] of ids.entries()) await play(room, 0, each, 10 + index);
		const expected = grid.shown(room.peers[0]);
		expect(expected).toContain("member@10");
		const target = await move(room);
		expect(memberSent(room, target)).toEqual([]);
		for (const peer of room.peers) expect(grid.shown(peer)).toEqual(expected);
		await expectLive(room, target);
		await reload(room);
		expect(memberSent(room, target)).toEqual(["after-member@20"]);
		for (const peer of room.peers) expect(grid.shown(peer)).toEqual(expect.arrayContaining(expected));
	},
	240_000
);

it.each([0, 1])(
	"blocks placed again in the epoch of the move keep the place the zone shows, and nobody sends them again (%i rollovers before)",
	async (rollovers) => {
		const room = await openRoom(grid);
		const [creator, member] = room.peers;
		for (let epoch = 0; epoch < rollovers; epoch++) {
			await play(room, 0, "creators", 1);
			await play(room, 1, "members", 1);
			await play(room, 0, "both", 1);
			await rollOver(room);
		}
		for (const at of [3, 4]) await play(room, 0, "creators", at);
		await play(room, 1, "members", 5);
		await play(room, 0, "members", 6);
		for (const at of [7, 8, 7]) await play(room, 1, "back", at);
		// Both place the same block without having seen the other's: the room's order, the same for both, decides.
		await creator.room.issue(grid.operation("both", 10));
		await member.room.issue(grid.operation("both", 11));
		await deliver(room, 0);
		await deliver(room, 1);
		const placed = (both: number): string[] => ["back@7", `both@${both}`, "creators@4", "members@6"];
		await expect.poll(() => grid.shown(member)).toEqual(grid.shown(creator));
		const expected = grid.shown(creator);
		expect([placed(10), placed(11)]).toContainEqual(expected);
		const target = await move(room);
		expect(memberSent(room, target)).toEqual([]);
		for (const peer of room.peers) expect(grid.shown(peer)).toEqual(expected);
		await expectLive(room, target);
		await reload(room);
		expect(memberSent(room, target)).toEqual(["after-member@20"]);
		for (const peer of room.peers) expect(grid.shown(peer)).toEqual(expect.arrayContaining(expected));
	},
	240_000
);

it("a member placed its block twice, and twice more unsent: the new zone shows the last one", async () => {
	const room = await openRoom(grid);
	for (const at of [3, 4]) await play(room, 1, "block", at);
	for (const at of [6, 7]) await room.peers[1].room.issue(grid.operation("block", at));
	const target = await move(room);
	const sent = memberSent(room, target);
	expect(sent.at(-1)).toBe("block@7");
	expect(new Set(sent).size).toBe(sent.length);
	expect(sent.filter((each) => !["block@6", "block@7"].includes(each))).toEqual([]);
	await expectLive(room, target);
	for (const peer of room.peers) expect(grid.shown(peer)).toContain("block@7");
	await reload(room);
	expect(memberSent(room, target)).toEqual([...sent, "after-member@20"]);
	for (const peer of room.peers) expect(grid.shown(peer)).toContain("block@7");
}, 240_000);

it.each([1, 2])(
	"a member away during the last %i rollovers and the move: accepted rows stay, the unsent one is sent once",
	async (missed) => {
		const room = await openRoom(grid);
		await play(room, 1, "accepted", 3);
		await play(room, 1, "accepted-too", 4);
		await room.peers[1].room.issue(grid.operation("unsent", 6));
		const away = room.peers[1];
		await room.fixture.stop(away.source);
		for (let epoch = 0; epoch < missed; epoch++) {
			await sealAndAdopt(room);
			await room.peers[0].room.issue(grid.operation("accepted", 10 + epoch));
		}
		const currency = creatorCurrency(room.peers[0].room);
		const target = await activate(room);
		room.peers[1] = await openPeer(room.fixture, 1, { reopen: true, onNetwork: recordSends(room.sent[1]) });
		await catchUp(room, currency);
		await follow(room, target);
		expect(memberSent(room, target)).toEqual(["unsent@6"]);
		const expected = [`accepted@${9 + missed}`, "accepted-too@4", "unsent@6"].sort();
		await expect.poll(async () => (await exchange(room, target), grid.shown(room.peers[0]))).toEqual(expected);
		await expectLive(room, target);
	},
	240_000
);

// A member that installs several epochs at once keeps its rows as undecided in its plan until its drain has
// resolved them (which signs a receipt). The move can come first.
describe.each([
	["before the old room has resolved the member's rows", false, 0],
	["after it", true, 0],
	["one rollover after it", true, 1],
] as const)("the move reaches a member that skipped epochs %s", (_name, resolves, more) => {
	// A member that was a reader first writes no row of its own before its first blocks: none of them follows an
	// author fence of their epoch, unlike those of a member that opened as a Writer.
	it.each([
		{ unsent: 1, reader: false },
		{ unsent: 2, reader: false },
		{ unsent: 2, reader: true },
		{ unsent: 3, reader: true },
	])(
		"accepted rows stay, $unsent unsent ones are sent once, nothing is unproven (its first ones, no fence: $reader)",
		async ({ unsent, reader }) => {
			const room = await openRoom(grid, reader ? { receiveOnly: true } : {});
			if (reader) {
				await play(room, 0, "accepted", 3);
				await sealAndAdopt(room);
				await install(room);
				await room.fixture.stop(room.peers[1].source);
				room.peers[1] = await openPeer(room.fixture, 1, { reopen: true, onNetwork: recordSends(room.sent[1]) });
			} else {
				await play(room, 1, "accepted", 3);
				await play(room, 1, "accepted-too", 4);
			}
			const blocks = Array.from({ length: unsent }, (_, index) => `unsent-${index}`);
			for (const [index, block] of blocks.entries()) await room.peers[1].room.issue(grid.operation(block, 6 + index));
			if (reader) {
				const rows = await room.fixture.publishedAfter(1, null);
				expect(rows.map(isMove)).toEqual(blocks.map(() => true));
			}
			await room.fixture.stop(room.peers[1].source);
			for (let epoch = 0; epoch < 2; epoch++) {
				await sealAndAdopt(room);
				await room.peers[0].room.issue(grid.operation("accepted", 10 + epoch));
			}
			let refuse = !resolves;
			let refused = 0;
			const back = (): Promise<Peer> =>
				openPeer(room.fixture, 1, {
					reopen: true,
					onNetwork: recordSends(room.sent[1]),
					sign: (digest, _request, sign) => {
						if (!refuse || !stackHere().includes("withOwnedCreatorSourceExpiryRequest")) return sign(digest);
						refused++;
						return Promise.reject(new Error("the drain has not come to it yet"));
					},
				});
			let target: string;
			if (more === 0) {
				const currency = creatorCurrency(room.peers[0].room);
				target = await activate(room);
				room.peers[1] = await back();
				await install(room, currency);
				expect(refused > 0).toBe(!resolves);
				refuse = false;
				room.peers[1].injectRetained(await room.fixture.publishedAfter(0, null), 0);
			} else {
				room.peers[1] = await back();
				await catchUp(room, creatorCurrency(room.peers[0].room));
				// Its fence of this epoch reaches the creator, so the next frontier passes its unsent rows.
				const rows = await room.fixture.publishedAfter(1, room.delivered[1]);
				room.peers[0].inject(rows, 1);
				room.delivered[1] = required(rows.at(-1)).commit.authorSequence;
				await new Promise((resolve) => setTimeout(resolve, 1_000));
				for (let epoch = 0; epoch < more; epoch++) await rollOver(room);
				target = await activate(room);
				await deliver(room, 0);
			}
			await follow(room, target);
			const shown = [...blocks.map((block, index) => `${block}@${6 + index}`)];
			const expected = ["accepted@11", ...(reader ? [] : ["accepted-too@4"]), ...shown].sort();
			await expect.poll(async () => (await exchange(room, target), grid.shown(room.peers[0]))).toEqual(expected);
			// Each once, in the old room or in the new one, and never an accepted one again.
			const sent = memberSent(room, target);
			expect(new Set(sent).size).toBe(sent.length);
			expect(sent.filter((each) => !shown.includes(each))).toEqual([]);
			expect(room.peers[1].room.settlementStatus?.()?.unproven ?? []).toEqual([]);
			await expectLive(room, target);
		},
		240_000
	);
});

it("a member removed and let in again: what the old room cannot prove is not sent, and the member is told", async () => {
	const room = await openRoom(grid);
	const target = required(room.fixture.identities[1]).author;
	await play(room, 1, "accepted", 3);
	await room.peers[1].room.issue(grid.operation("unknown", 6));
	for (const kind of ["revoke", "grant"]) {
		await room.peers[0].room.issue({ action: "acl", kind, group: "writer", target });
		await rollOver(room, false);
	}
	await play(room, 0, "accepted", 10);
	const moved = await move(room);
	expect(memberSent(room, moved)).toEqual([]);
	const unproven = (room.peers[1].room.settlementStatus?.()?.unproven ?? []).flatMap((each) => each.operations);
	expect(unproven).toEqual(expect.arrayContaining([grid.operation("unknown", 6)]));
	for (const peer of room.peers) expect(grid.shown(peer)).toEqual(["accepted@10"]);
	await expectLive(room, moved);
}, 240_000);

it.each([false, true])(
	"under a review policy an accepted row is not held again, an unsent one is (%s)",
	async (unsent) => {
		const room = await openRoom(grid, { policies: { placeBlock: "manual-review" } });
		await play(room, 1, "accepted", 3);
		if (!unsent) {
			const target = await move(room);
			expect(memberSent(room, target)).toEqual([]);
			await expectLive(room, target);
			return;
		}
		await room.peers[1].room.issue(grid.operation("unsent", 6));
		const target = await activate(room);
		await deliver(room, 0);
		await expect
			.poll(
				async () => {
					await room.peers[0].republish();
					await exchange(room, target);
					return room.peers[1].room.issue(grid.operation("after-member", 20)).then(() => "issued", String);
				},
				{ timeout: 60_000, interval: 200 }
			)
			.toMatch(/manual review/u);
		expect(memberSent(room, target)).toEqual([]);
	},
	240_000
);

// The new room's floor is made before the move is journaled. A peer that dies anywhere on the way opens the new
// room afterwards; one whose floor was made and is gone is refused, since it may have signed there.
const DEATHS = [
	"before the new room's floor file",
	"before the floor file has its row",
	"before the move is journaled",
	"before the journaled move opens the floor",
	"before openAhe",
	"before openIssuance",
	"before openJournal",
] as const;

type Host = Parameters<NonNullable<OpenOptions["host"]>>[0];
type Floor = Awaited<ReturnType<Host["openRoomHead"]>>;

// A host that fails at `death`, and from then on, as if the process were gone.
function dying(death: (typeof DEATHS)[number]): Readonly<{
	host: NonNullable<OpenOptions["host"]>;
	arm(): void;
	dead(): boolean;
}> {
	let armed = false;
	let floorMade = false;
	let dead = false;
	const at = (point: string): void => {
		dead ||= armed && point === death;
		if (dead) throw new Error("the process died here");
	};
	return {
		arm: () => (armed = true),
		dead: () => dead,
		host: (host): Host => ({
			...host,
			openRoomHead: async (...args): Promise<Floor> => {
				at(floorMade ? "before the journaled move opens the floor" : "before the new room's floor file");
				const floor = await host.openRoomHead(...args);
				return {
					...floor,
					create: async (...input): ReturnType<Floor["create"]> => {
						at("before the floor file has its row");
						const made = await floor.create(...input);
						at("before the move is journaled");
						floorMade = true;
						return made;
					},
				};
			},
			...Object.fromEntries(
				(["openAhe", "openIssuance", "openJournal"] as const).map((open) => [
					open,
					(name: string): Promise<unknown> => {
						at(floorMade && name.includes("-migration--") ? `before ${open}` : "");
						return host[open](name);
					},
				])
			),
		}),
	};
}

describe.each(DEATHS)("a peer dies %s", (death) => {
	it.each([0, 1])(
		"the member opens the new room afterwards (%i rollovers)",
		async (rollovers) => {
			const process = dying(death);
			const room = await openRoom(grid, { host: process.host });
			await play(room, 1, "member", 2);
			await play(room, 0, "creator", 3);
			for (let epoch = 0; epoch < rollovers; epoch++) await rollOver(room);
			process.arm();
			const target = await activate(room);
			room.peers[1].inject(await room.fixture.publishedAfter(0, room.delivered[0]), 0);
			await expect.poll(process.dead, { timeout: 20_000 }).toBe(true);
			await room.fixture.stop(room.peers[1].source).catch(() => undefined);
			room.peers[1] = await openPeer(room.fixture, 1, { reopen: true, onNetwork: recordSends(room.sent[1]) });
			// The creator's page still serves the old room's rows, the move last.
			if (room.peers[1].room.objectId !== target)
				room.peers[1].injectRetained(await room.fixture.publishedAfter(0, room.delivered[0]), 0);
			await follow(room, target);
			await expectLive(room, target);
		},
		120_000
	);

	it("the creator opens the new room afterwards", async () => {
		const process = dying(death);
		const room = await openRoom(grid);
		await room.fixture.stop(room.peers[0].source);
		room.peers[0] = await openPeer(room.fixture, 0, {
			reopen: true,
			host: process.host,
			onNetwork: recordSends(room.sent[0]),
		});
		await play(room, 0, "creator", 3);
		process.arm();
		await expect(activate(room)).rejects.toThrow();
		expect(process.dead()).toBe(true);
		await room.fixture.stop(room.peers[0].source).catch(() => undefined);
		room.peers[0] = await openPeer(room.fixture, 0, { reopen: true, onNetwork: recordSends(room.sent[0]) });
		const target = expectedTargetObjectId(room.fixture.objectId, new Uint8Array(32).fill(0x72));
		if (room.peers[0].room.objectId !== target) await activate(room);
		await deliver(room, 0);
		await follow(room, target);
		await expectLive(room, target);
	}, 120_000);
});

it.each([
	["a member", 1, "before the new room is used"],
	["a member", 1, "after the new room was used"],
	["the creator", 0, "after the new room was used"],
] as const)(
	"%s (%i) whose new room's floor is lost %s is refused, and no floor is made again",
	async (_name, index, when) => {
		const process = dying("before openAhe");
		let floor = "";
		const room = await openRoom(grid);
		await room.fixture.stop(room.peers[index].source);
		room.peers[index] = await openPeer(room.fixture, index, {
			reopen: true,
			onNetwork: recordSends(room.sent[index]),
			host: (host): Host => {
				const wrapped = process.host(host);
				return {
					...wrapped,
					openRoomHead: (name, initialization): Promise<Floor> => {
						floor = createHash("sha256")
							.update(JSON.stringify(["room-head", name]))
							.digest("hex");
						return wrapped.openRoomHead(name, initialization);
					},
				};
			},
		});
		await play(room, 0, "creator", 3);
		if (when === "before the new room is used") {
			process.arm();
			await activate(room);
			room.peers[1].inject(await room.fixture.publishedAfter(0, room.delivered[0]), 0);
			await expect.poll(process.dead, { timeout: 20_000 }).toBe(true);
		} else {
			await expectLive(room, await move(room));
			await room.peers[index].room.close();
		}
		await room.fixture.stop(room.peers[index].source).catch(() => undefined);
		const file = join(room.fixture.directory, `${floor}.sqlite`);
		expect(existsSync(file)).toBe(true);
		for (const suffix of ["", "-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true });
		await expect(openPeer(room.fixture, index, { reopen: true })).rejects.toThrow("unable to open database file");
		expect(existsSync(file)).toBe(false);
	},
	120_000
);

// The new room's own first epoch change: its stores and its floor move on one after the other.
describe.each(["begin", "commit"] as const)(
	"a peer dies in the new room's first rollover, before its floor's %s",
	(step) => {
		it.each([
			["the creator", 0],
			["the member", 1],
		] as const)(
			"%s opens the new room afterwards",
			async (_name, index) => {
				let armed = false;
				let dead = false;
				const host = (inner: Host): Host => ({
					...inner,
					openRoomHead: async (name, initialization): Promise<Floor> => {
						const floor = await inner.openRoomHead(name, initialization);
						return {
							...floor,
							[step]: (input: never): Promise<unknown> => {
								dead ||= armed;
								return dead ? Promise.reject(new Error("the process died here")) : floor[step](input);
							},
						};
					},
				});
				const room = await openRoom(grid, index === 1 ? { host } : {});
				// The creator's store names are read here too, to hand its successor to the member.
				let creatorDatabase = "";
				await room.fixture.stop(room.peers[0].source);
				room.peers[0] = await openPeer(room.fixture, 0, {
					reopen: true,
					onNetwork: recordSends(room.sent[0]),
					host:
						index === 0
							? host
							: (inner): Host => ({
									...inner,
									openRoomHead: (name, initialization): Promise<Floor> => {
										creatorDatabase = name.slice(0, -"--room-head".length);
										return inner.openRoomHead(name, initialization);
									},
								}),
				});
				await play(room, 0, "creator", 3);
				const target = await move(room);
				await room.peers[index].room.issue(grid.operation("in-the-new-room", 8));
				await exchange(room, target);
				armed = index === 0;
				const rolled = (async (): Promise<void> => {
					await sealAndAdopt(room);
					armed = true;
					const { storageHost } = room.fixture.host;
					const transfer = await settlementDelivery({
						...(room.fixture as unknown as SettlementRoom),
						objectId: target,
						invite: await room.fixture.material(target),
						host: {
							storageHost: {
								openAhe: () => storageHost.openAhe(`${creatorDatabase}--ahe`),
								openJournal: () => storageHost.openJournal(creatorDatabase),
								openSnapshots: () => storageHost.openSnapshots(creatorDatabase),
							},
						},
					});
					Reflect.set(room.peers[1].networkNode, "createSnapshotChunkProtocolHost", () => transfer.port);
					await room.peers[1].room.installCreatorSuccessor({
						offer: transfer.offer,
						peers: transfer.peers,
						...creatorCurrency(room.peers[0].room),
					});
				})();
				await expect(rolled).rejects.toThrow("D110C_FLOOR_UNAVAILABLE");
				expect(dead).toBe(true);
				await room.fixture.stop(room.peers[index].source).catch(() => undefined);
				const reopened = await openPeer(room.fixture, index, {
					reopen: true,
					onNetwork: recordSends(room.sent[index]),
				});
				room.peers[index] = reopened;
				expect(reopened.room.objectId).toBe(target);
				expect(reopened.room.authority()?.epoch).toBe(1);
				expect(grid.shown(reopened)).toEqual(expect.arrayContaining(["creator@3", "in-the-new-room@8"]));
			},
			120_000
		);
	}
);

it("a member that cannot make the new room's floor (its disk is full) takes the move once it can", async () => {
	let full = true;
	const room = await openRoom(grid, {
		host: (host): Host => ({
			...host,
			openRoomHead: (...args): Promise<Floor> =>
				full ? Promise.reject(new Error("database or disk is full")) : host.openRoomHead(...args),
		}),
	});
	await play(room, 0, "creator", 3);
	const target = await activate(room);
	const rows = await room.fixture.publishedAfter(0, room.delivered[0]);
	room.peers[1].inject(rows, 0);
	await new Promise((resolve) => setTimeout(resolve, 1_000));
	expect(room.peers[1].room.objectId).not.toBe(target);
	full = false;
	room.peers[1].injectRetained(rows, 0);
	await follow(room, target);
	await expectLive(room, target);
}, 120_000);
