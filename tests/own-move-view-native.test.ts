/* eslint-disable @typescript-eslint/explicit-function-return-type -- Native room helpers retain fixture types. */
import type { DurableIssuanceOutboxRecord } from "@ts-drp/issuance-store";
import { afterEach, expect, it } from "vitest";

import { closeFixtures, required } from "./fixtures/track-m/room-retention-fixture.js";
import { settlementDelivery, type SettlementRoom } from "./fixtures/track-m/settlement-room.js";
import { isControl } from "./fixtures/track-x/outside-rows-room.js";
import { readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";

// A member's accepted move stays on its own screen until it settles or is declined
// (docs/realtime-latency/tracks/47-own-move-overlay). A rollover may seal the epoch without the move; the
// room signs it again in a later epoch. In between, the move is in neither the sealed state nor the epoch's
// rows, so the authoritative projection lacks it: rendered from that alone, the move vanishes and returns.
//
// Each test records everything the member renders (`onViewProjection`; `onProjection` in a room without it)
// and checks every recorded screen, not only the last. The gap is held open deterministically: the wire loses
// the member's rows, and an install whose caller holds a newer offer signs one replacement and stops.

afterEach(async () => {
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

const DOOM_EPOCH = 2;
let doomLifted = false;
afterEach(() => {
	doomLifted = false;
});
const fresh = Object.freeze({ kind: "fresh" as const, commit: () => "committed" as const, release: () => undefined });
/** Admits every move, except a "doomed" block from DOOM_EPOCH on: refused at its replay, and handed back. */
const doomingPolicy = (context: Readonly<{ epoch: number }>) =>
	Object.freeze({
		reserve: (operation: Readonly<Record<string, unknown>>) =>
			!doomLifted && context.epoch >= DOOM_EPOCH && String(operation.id ?? "").startsWith("doomed")
				? Object.freeze({ kind: "rejected" as const })
				: fresh,
	});

type Operation = Readonly<Record<string, unknown>>;
type Screen = Readonly<{ blocks: ReadonlyMap<string, number>; pending: readonly string[] }>;
type LeftView = Readonly<{ kind: string; reason?: string; cause?: string; operation?: Operation }>;
const block = (id: string, x: number): Operation => ({ action: "placeBlock", id, kind: "stone", x, y: 0 });
const labelOf = (operation: Operation, state: unknown): string =>
	`${String(state)} ${String(operation.id)}@${String(operation.x)}`;

/** One peer's recorded screens. */
function recorder() {
	const authoritative: Screen[] = [];
	const views: Screen[] = [];
	const diagnostics: LeftView[] = [];
	const screen = (projection: unknown, pending: readonly string[]): Screen =>
		Object.freeze({
			blocks: new Map(
				(projection as { blocks: readonly Readonly<{ id: string; x: number }>[] }).blocks.map(({ id, x }) => [id, x])
			),
			pending,
		});
	const screens = (): readonly Screen[] => (views.length > 0 ? views : authoritative);
	return {
		hooks: {
			onProjection: (_peer: unknown, projection: unknown): void => void authoritative.push(screen(projection, [])),
			onViewProjection: (projection: unknown, pending: readonly unknown[]): void =>
				void views.push(
					screen(
						projection,
						pending.map((move) => {
							const { operation, state } = move as Readonly<{ operation: Operation; state: unknown }>;
							return labelOf(operation, state);
						})
					)
				),
			onDiagnostic: (event: unknown): void => void diagnostics.push(event as LeftView),
		},
		screens,
		diagnostics,
		/** The x of `id` on the last screen, or null when it does not show it. */
		x: (id: string): number | null => screens().at(-1)?.blocks.get(id) ?? null,
		pending: (): readonly string[] => screens().at(-1)?.pending ?? [],
	};
}

/** A creator and one member over a wire that can lose the member's rows. */
async function viewRoom() {
	const fixture = await readinessHoldRoom({ writers: 1, createOperationAdmissionPolicy: doomingPolicy as never });
	const mine = recorder();
	const theirs = recorder();
	let signatures = 0;
	const memberOptions = {
		...mine.hooks,
		sign: (digest: Uint8Array, _: unknown, sign: (value: Uint8Array) => Promise<Uint8Array>) => {
			signatures++;
			return sign(digest);
		},
	};
	const creator = await fixture.open(0, theirs.hooks);
	let writer = await fixture.open(1, memberOptions);
	const cursor: { member: number | null; creator: number | null } = { member: null, creator: null };
	const deliver = async (): Promise<void> => {
		const rows: readonly DurableIssuanceOutboxRecord[] = await fixture.publishedAfter(1, cursor.member);
		for (let start = 0; start < rows.length; start += 16) {
			const chunk = rows.slice(start, start + 16);
			const last = chunk.findLastIndex((row) => !isControl(row));
			if (last >= 0) await creator.receive(chunk.slice(0, last + 1), 1);
			creator.inject(chunk.slice(last + 1), 1);
		}
		if (rows.length !== 0) cursor.member = required(rows.at(-1)).commit.authorSequence;
	};
	/** Delivers the member's leading control rows (its author fence) and loses the rest. */
	const lose = async (): Promise<number> => {
		const rows = await fixture.publishedAfter(1, cursor.member);
		const lead = rows.findIndex((row) => !isControl(row));
		creator.inject(lead === -1 ? rows : rows.slice(0, lead), 1);
		if (rows.length !== 0) cursor.member = required(rows.at(-1)).commit.authorSequence;
		return rows.filter((row) => !isControl(row)).length;
	};
	const fromCreator = async (): Promise<void> => {
		const rows = await fixture.publishedAfter(0, cursor.creator);
		if (rows.length === 0) return;
		await writer.receive(rows, 0);
		cursor.creator = required(rows.at(-1)).commit.authorSequence;
	};
	/** The caller of an install "holds a newer offer" once the drain signed one replacement. */
	const afterOneReplacement = (): (() => boolean) => {
		let first: number | undefined;
		return () => {
			first ??= signatures;
			return signatures > first;
		};
	};
	/** The creator seals; the member installs. `partial`: the drain signs one replacement and stops. */
	const rollover = async (epoch: number, partial = false): Promise<void> => {
		const sealed = await creator.room.sealEpoch();
		expect((sealed as { ok?: boolean }).ok, JSON.stringify(sealed)).toBe(true);
		await creator.room.adoptCreatorSuccessor();
		const transfer = await settlementDelivery(fixture as unknown as SettlementRoom, 1);
		Reflect.set(writer.networkNode, "createSnapshotChunkProtocolHost", () => transfer.port);
		await writer.room.installCreatorSuccessor({
			offer: transfer.offer,
			peers: transfer.peers,
			...(partial ? { queued: afterOneReplacement() } : {}),
		});
		expect(writer.room.authority()?.epoch).toBe(epoch);
	};
	/** Closes and reopens the member; returns how many screens it had shown. */
	const reload = async (): Promise<number> => {
		await fixture.stop(writer);
		const before = mine.screens().length;
		writer = await fixture.open(1, { ...memberOptions, reopen: true });
		return before;
	};
	/** Where the confirmed projection has a block. */
	const confirmedX = (peer: typeof creator, id: string): number | null =>
		(peer.room.projection() as unknown as { blocks: readonly { id: string; x: number }[] }).blocks.find(
			(value) => value.id === id
		)?.x ?? null;
	return { creator, member: () => writer, mine, theirs, deliver, lose, fromCreator, rollover, reload, confirmedX };
}
type ViewRoom = Awaited<ReturnType<typeof viewRoom>>;

/** An epoch both peers share, with the member fenced into it. */
async function settledRoom(): Promise<ViewRoom> {
	const room = await viewRoom();
	await room.member().room.issue(block("w-0", 0));
	await room.deliver();
	await room.rollover(1);
	await room.deliver();
	return room;
}

/** What each screen from `from` on shows for `id`, where that is not `x`. */
const wrong = (room: ViewRoom, from: number, id: string, x: number): (number | null)[] =>
	room.mine
		.screens()
		.slice(from)
		.map((screen) => screen.blocks.get(id) ?? null)
		.filter((shown) => shown !== x);

it("displaced moves stay on the author's screen while they come back one at a time, across two rollovers in a row", async () => {
	const room = await settledRoom();
	const moves = ["m-1", "m-2", "m-3"] as const;
	for (const [index, id] of moves.entries()) await room.member().room.issue(block(id, index + 1));
	const from = room.mine.screens().length - 1;
	expect(await room.lose()).toBe(3);
	// The epoch closes without them, and the install signs one of them again.
	await room.rollover(2, true);
	expect(
		moves.map((id) => room.confirmedX(room.member(), id)),
		"the setup: one move is back in the room, two are not"
	).toEqual([1, null, null]);
	expect(moves.map((id) => room.mine.x(id))).toEqual([1, 2, 3]);
	expect(room.mine.pending(), "what is not confirmed is named").toEqual(["displaced m-2@2", "displaced m-3@3"]);
	// That one is lost too: the next rollover displaces it again.
	await room.lose();
	await room.rollover(3);
	await room.deliver();
	await room.rollover(4);
	await room.deliver();
	await room.rollover(5);
	for (const [index, id] of moves.entries())
		expect(wrong(room, from, id, index + 1), `every screen since the call shows ${id}`).toEqual([]);
	expect(room.mine.pending()).toEqual([]);
	for (const [index, id] of moves.entries()) expect(room.confirmedX(room.creator, id)).toBe(index + 1);
	// The other peer saw them only once they were in the room, and never a pending move of anybody.
	expect(room.theirs.screens().flatMap(({ pending }) => pending)).toEqual([]);
	expect(room.mine.diagnostics.filter(({ kind }) => kind === "own-move-left-view")).toEqual([]);
}, 600_000);

it("a later write by another peer to the same cell: the author sees its own move, as every replica will", async () => {
	const room = await settledRoom();
	await room.member().room.issue(block("other", 1));
	await room.member().room.issue(block("cell", 2));
	const from = room.mine.screens().length - 1;
	await room.lose();
	await room.rollover(2, true);
	// The move is not back yet; the creator writes the cell. Signed again, the move sorts after that write.
	await room.creator.room.issue(block("cell", 50));
	await room.fromCreator();
	expect(room.confirmedX(room.member(), "cell"), "the room's own order so far").toBe(50);
	expect(room.mine.x("cell")).toBe(2);
	expect(room.mine.pending()).toEqual(["displaced cell@2"]);
	expect(room.theirs.x("cell"), "the other peer's view is not affected").toBe(50);
	await room.deliver();
	await room.rollover(3);
	await room.deliver();
	await room.rollover(4);
	expect(wrong(room, from, "cell", 2)).toEqual([]);
	expect(room.confirmedX(room.creator, "cell")).toBe(2);
	// Settled, the overlay is gone: the next write by the other peer shows at once.
	await room.creator.room.issue(block("cell", 51));
	await room.fromCreator();
	expect(room.mine.x("cell")).toBe(51);
}, 600_000);

it("a later move by the author to the same cell stands from its call on: the older one never shows again", async () => {
	const room = await settledRoom();
	await room.member().room.issue(block("other", 1));
	await room.member().room.issue(block("cell", 2));
	await room.lose();
	await room.rollover(2, true);
	expect(room.mine.x("cell")).toBe(2);
	await room.member().room.issue(block("cell", 3));
	const from = room.mine.screens().length - 1;
	expect(room.mine.pending(), "the older move waits for its end, unseen").toEqual([]);
	await room.lose();
	await room.rollover(3);
	await room.deliver();
	await room.rollover(4);
	await room.deliver();
	await room.rollover(5);
	expect(wrong(room, from, "cell", 3)).toEqual([]);
	expect(room.confirmedX(room.creator, "cell")).toBe(3);
}, 600_000);

it("a reload during the gap: the reopened room shows the move, and it never leaves after that", async () => {
	const room = await settledRoom();
	await room.member().room.issue(block("other", 1));
	await room.member().room.issue(block("cell", 2));
	await room.lose();
	await room.rollover(2, true);
	const before = await room.reload();
	const first = room.mine.screens().findIndex((screen, index) => index >= before && screen.blocks.get("cell") === 2);
	expect(first, "the reopened room shows the move").toBeGreaterThanOrEqual(before);
	await room.lose();
	await room.rollover(3);
	await room.deliver();
	await room.rollover(4);
	expect(wrong(room, first, "cell", 2)).toEqual([]);
	expect(room.confirmedX(room.creator, "cell")).toBe(2);
}, 600_000);

/** A room whose member's move doomed-1 at x=1 was lost, displaced, refused at its replay and handed back. */
async function givenBackRoom() {
	const room = await settledRoom();
	await room.member().room.issue(block("doomed-1", 1));
	expect(await room.lose()).toBe(1);
	await room.rollover(2);
	const given = required(required(room.member().room.settlementStatus?.()).undelivered[0]);
	expect(Reflect.get(given, "reason")).toBe("admission-rejected");
	expect(room.mine.x("doomed-1"), "a move handed back is still the author's").toBe(1);
	expect(room.mine.pending()).toEqual(["given-back doomed-1@1"]);
	/** Declines the record with the application's reason. */
	const decline = (reason: string) =>
		Reflect.apply(required(room.member().room.declineHandBack), room.member().room, [
			given.handBack,
			{ reason },
		]) as Promise<{ kind: string }>;
	const exits = (): string[] =>
		room.mine.diagnostics
			.filter(({ kind }) => kind === "own-move-left-view")
			.map(({ reason, cause, operation }) => labelOf(operation ?? {}, `${String(reason)}:${String(cause)}`));
	return { ...room, decline, exits };
}

it("a declined move leaves the author's screen with the decline, reported once with its reason", async () => {
	const room = await givenBackRoom();
	expect((await room.decline("admission-rejected")).kind).toBe("declined");
	expect(room.mine.x("doomed-1")).toBeNull();
	expect(room.exits()).toEqual(["declined:admission-rejected doomed-1@1"]);
	const from = room.mine.screens().length;
	await room.deliver();
	await room.rollover(3);
	await room.deliver();
	await room.rollover(4);
	expect(
		room.mine
			.screens()
			.slice(from)
			.filter((screen) => screen.blocks.has("doomed-1"))
	).toEqual([]);
	expect(room.exits()).toHaveLength(1);
}, 600_000);

it("a handed-back move the author replaced is declined as superseded; the newer one stays on the screen", async () => {
	const room = await givenBackRoom();
	doomLifted = true;
	await room.deliver();
	await room.member().room.issue(block("doomed-1", 7));
	const from = room.mine.screens().length - 1;
	expect((await room.decline("superseded")).kind).toBe("declined");
	expect(room.exits()).toEqual(["declined:superseded doomed-1@1"]);
	await room.deliver();
	await room.rollover(3);
	await room.deliver();
	await room.rollover(4);
	expect(wrong(room, from, "doomed-1", 7)).toEqual([]);
	expect(room.exits()).toHaveLength(1);
}, 600_000);

it("moves the application keeps show as kept, in the order they were asked, until their own rows do", async () => {
	const room = await settledRoom();
	const present = required(room.member().room.setPendingLocalMoves).bind(room.member().room);
	await room.member().room.issue(block("cell", 2));
	present([
		{ order: 1, operation: block("cell", 3), state: "kept" },
		{ order: 2, operation: block("far", 9), state: "kept" },
	]);
	expect([room.mine.x("cell"), room.mine.x("far")]).toEqual([3, 9]);
	expect(room.mine.pending()).toEqual(["kept cell@3", "kept far@9"]);
	const from = room.mine.screens().length - 1;
	// A newer move of the cell is accepted while the application still lists the older one as kept.
	present([
		{ order: 1, operation: block("cell", 3), state: "kept" },
		{ order: 2, operation: block("far", 9), state: "kept" },
		{ order: 3, operation: block("cell", 4), state: "issuing" },
	]);
	await room.member().room.issue(block("cell", 4));
	const newer = room.mine.screens().findIndex((screen, index) => index >= from && screen.blocks.get("cell") === 4);
	expect(newer).toBeGreaterThan(from);
	expect(wrong(room, newer, "cell", 4), "the older kept move never shows over the accepted one").toEqual([]);
	// The other kept move lands: its row takes over, with no screen in between.
	await room.member().room.issue(block("far", 9));
	present([]);
	expect(room.mine.pending()).toEqual([]);
	expect(wrong(room, from, "far", 9)).toEqual([]);
}, 600_000);
