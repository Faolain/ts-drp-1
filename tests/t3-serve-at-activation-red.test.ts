import { decodeCanonical } from "@ts-drp/canonical";
import type { DurableIssuanceOutboxRecord } from "@ts-drp/issuance-store";
import { afterEach, expect, it } from "vitest";

import { closeFixtures, hex, required } from "./fixtures/track-m/room-retention-fixture.js";
import {
	type HookPeer,
	type ReadinessHoldPeer,
	type ReadinessHoldRoom,
	readinessHoldRoom,
} from "./fixtures/track-x/readiness-hold-room.js";
import { linkSuccessorProtocol, type SuccessorLink } from "./fixtures/track-x/successor-link.js";
import { createV3RoomRolloverPolicy, type V3RoomSuccessorOffer } from "../examples/v3-room/src/rollover.js";

// Lag loop T3, option A (decision row 117, amending row 61). The creator serves its new successor,
// and announces its offer, once its adoption has activated the Adopted successor and committed its
// projection. The adoption tail (publication, the settlement drain and its fence, readiness) runs
// behind an ingress hold taken atomically at activation: a received row waits in the bounded input
// pool, outside the plane's FIFO and outside pending ingress, and is admitted in order after the
// tail. The hold is released on every path. The creator's own moves are never refused for it.
// Design: docs/realtime-latency/tracks/lagloop-t3-successor-serving-at-activation/DESIGN.md.
// Model: packages/node/formal/successor-serving-tail-hold.qnt.
//
// Each case stretches the creator's adoption tail: the first native read reservation of the
// creator's room-head floor after its adoption's successor projection (the projection commit is the
// creator's first projection of the adoption) waits TAIL_MS. RED at 36fd306a4: the material is
// served, and the offer published, only after the adoption settles, so no Writer installs during
// the tail.
//
// Real Grid rooms on the node SQLite host (the readiness-hold room) and the in-memory successor
// link with real request/response framing (tests/fixtures/track-x/successor-link.ts).

afterEach(async () => {
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

const TAIL_MS = 6_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const settled = <T>(promise: Promise<T>): Promise<string> =>
	promise.then(
		() => "ok",
		(error: unknown) => `failed: ${error instanceof Error ? error.message : String(error)}`
	);
const until = async (check: () => boolean, ms: number): Promise<boolean> => {
	const deadline = performance.now() + ms;
	while (!check() && performance.now() < deadline) await sleep(20);
	return check();
};

type Rows = readonly DurableIssuanceOutboxRecord[];

const preimageOf = (row: DurableIssuanceOutboxRecord): { epoch?: unknown; operation?: { action?: unknown } } =>
	decodeCanonical(row.commit.envelope.canonicalPreimageBytes) as { epoch?: unknown; operation?: { action?: unknown } };
/**
 * Each row's epoch and action, for failure messages.
 * @param rows - Signed rows.
 * @returns "epoch:action" per row.
 */
const describeRows = (rows: Rows): string =>
	JSON.stringify(rows.map((row) => `${String(preimageOf(row).epoch)}:${String(preimageOf(row).operation?.action)}`));
/**
 * The Writer's moves at the successor epoch (its placeBlock rows at epoch 1), which reach the creator's
 * application (onAcceptedVertex). Its install's settlement fence is admitted by the plane too, but it is not an
 * application move.
 * @param rows - The Writer's rows.
 * @returns Their envelope digests.
 */
const successorMoveDigests = (rows: Rows): string[] =>
	rows
		.filter((row) => preimageOf(row).epoch === 1 && preimageOf(row).operation?.action === "placeBlock")
		.map((row) => hex(row.commit.envelope.digest));

/** The stretched tail: armed just before the adoption, it fires on the adoption's projection. */
interface Tail {
	/** Arms the hook for the next adoption. */
	arm(): void;
	/** When the adoption's successor projection was committed (0 before). */
	projectedAt: number;
	/** When the floor wait in the tail began and ended (0 before). */
	delayStart: number;
	delayEnd: number;
	/** The stack of the delayed reservation (which tail step it was). */
	stack: string;
	/** Runs while the tail waits; a throw fails the tail (the room's terminal failure). */
	during?(peer: HookPeer): Promise<void>;
	/** Throws this after `during`, failing the tail. */
	fail?: Error;
}

interface Room {
	fixture: ReadinessHoldRoom;
	/** The current creator (0) and Writer (1); a reopen replaces its entry. */
	peers: [ReadinessHoldPeer, ReadinessHoldPeer];
	link: SuccessorLink;
	tail: Tail;
	/** Each peer's last author sequence delivered to the other peer. */
	delivered: [number | null, number | null];
	move(from: 0 | 1, id: string, x: number): Promise<void>;
}

/**
 * A creator and one Writer that have played; the creator's adoption tail is stretched once armed.
 * @returns The room.
 */
async function openRoom(): Promise<Room> {
	const fixture = await readinessHoldRoom();
	const tail: Tail = { arm: () => undefined, projectedAt: 0, delayStart: 0, delayEnd: 0, stack: "" };
	let projectionArmed = false;
	let floorArmed = false;
	tail.arm = (): void => {
		projectionArmed = true;
	};
	const creator = await fixture.open(0, {
		onProjection: () => {
			if (!projectionArmed) return;
			projectionArmed = false;
			tail.projectedAt = performance.now();
			floorArmed = true;
		},
		floor: {
			beforeReserve: async (stack, peer) => {
				if (!floorArmed) return;
				floorArmed = false;
				tail.stack = stack;
				tail.delayStart = performance.now();
				try {
					await Promise.all([sleep(TAIL_MS), tail.during?.(peer)]);
				} finally {
					tail.delayEnd = performance.now();
				}
				if (tail.fail !== undefined) throw tail.fail;
			},
		},
	});
	const writer = await fixture.open(1);
	const peers: [ReadinessHoldPeer, ReadinessHoldPeer] = [creator, writer];
	const delivered: [number | null, number | null] = [null, null];
	const link = linkSuccessorProtocol(creator, writer);
	const move = async (from: 0 | 1, id: string, x: number): Promise<void> => {
		await peers[from].room.issue({ action: "placeBlock", id, kind: "stone", x, y: from });
		const rows: Rows = await fixture.publishedAfter(from, delivered[from]);
		if (rows.length === 0) return;
		await peers[from === 0 ? 1 : 0].receive(rows, from);
		delivered[from] = required(rows.at(-1)).commit.authorSequence;
	};
	await move(1, "writer-0", 1);
	await move(0, "creator-0", 2);
	// Harness only, as Track M's settlement fixture: let the creator's post-admission work release
	// the journal's native read reservation before the seal.
	await sleep(300);
	return { fixture, peers, link, tail, delivered, move };
}

/**
 * Seals and exports the successor (the offer exists before the adoption, row 61) and starts the
 * Writer's install of it, whose material request the creator holds until it serves.
 * @param room - The room.
 * @returns The offer and the install's outcome with the time it ended.
 */
async function sealAndInstall(
	room: Room
): Promise<{ offer: Offer; installed: Promise<{ outcome: string; at: number }> }> {
	const sealed = await room.peers[0].room.sealEpoch();
	expect((sealed as { ok?: boolean }).ok, JSON.stringify(sealed)).toBe(true);
	const offer = await room.peers[0].room.exportCreatorSuccessor();
	const installed = settled(
		room.peers[1].room.installCreatorSuccessor({ offer, peers: [room.peers[0].networkNode.peerId] })
	).then((outcome) => ({ outcome, at: performance.now() }));
	expect(await until(() => room.link.requests.length >= 1, 60_000), "the Writer's material request").toBe(true);
	return { offer, installed };
}

const blockIds = (peer: ReadinessHoldPeer): string[] =>
	(peer.room.projection() as unknown as { blocks: readonly { id: string }[] }).blocks.map((block) => block.id);

async function expectLive(room: Room, label: string): Promise<void> {
	await room.move(1, `${label}-writer`, 30);
	await room.move(0, `${label}-creator`, 31);
	expect(room.peers[1].room.projection()).toEqual(room.peers[0].room.projection());
	expect(blockIds(room.peers[0])).toEqual(expect.arrayContaining([`${label}-writer`, `${label}-creator`]));
}

/**
 * While the creator's tail waits: waits for the Writer's install, then the Writer moves and its rows
 * reach the creator's successor plane at once (gossip), before the tail's fence.
 * @param room - The room.
 * @param state - What happened in the tail.
 * @param state.installedInTail - Set when the Writer installed while the tail waited.
 * @param state.writerRows - The Writer's rows that reached the creator.
 * @param state.injectedAt - When those rows reached the creator.
 * @param state.creatorMove - The creator's in-tail move, when one is issued.
 * @param creatorMove - Also issue a creator move in the tail (it must be accepted, not refused).
 * @returns The tail's `during` hook.
 */
function playDuringTail(
	room: Room,
	state: { installedInTail: boolean; writerRows: Rows; injectedAt: number; creatorMove?: Promise<string> },
	creatorMove: boolean
): (peer: HookPeer) => Promise<void> {
	return async (peer) => {
		if (creatorMove) {
			const session = await peer.session;
			state.creatorMove = settled(
				session.issue({ action: "placeBlock", id: "creator-in-tail", kind: "gold", x: 7, y: 0 })
			);
		}
		state.installedInTail = await until(() => room.peers[1].room.authority()?.epoch === 1, TAIL_MS - 1_000);
		if (!state.installedInTail) return;
		await room.peers[1].room.issue({ action: "placeBlock", id: "writer-in-tail-0", kind: "gold", x: 9, y: 9 });
		await room.peers[1].room.issue({ action: "placeBlock", id: "writer-in-tail-1", kind: "gold", x: 10, y: 9 });
		const rows: Rows = await room.fixture.publishedAfter(1, room.delivered[1]);
		state.writerRows = rows;
		state.injectedAt = performance.now();
		peer.inject(rows, 1);
	};
}

it("the creator serves the successor at activation while its adoption tail runs; a Writer installs before the adoption settles", async () => {
	const room = await openRoom();
	const { installed } = await sealAndInstall(room);
	room.tail.arm();
	const adoptedAt = settled(room.peers[0].room.adoptCreatorSuccessor()).then((outcome) => ({
		outcome,
		at: performance.now(),
	}));
	const adopted = await adoptedAt;
	const install = await installed;
	console.log(
		`T3_SERVE_AT_ACTIVATION ${JSON.stringify({
			adopted: adopted.outcome,
			install: install.outcome,
			projectedToAdoptedMs: Math.round(adopted.at - room.tail.projectedAt),
			delay: [
				Math.round(room.tail.delayStart - room.tail.projectedAt),
				Math.round(room.tail.delayEnd - room.tail.projectedAt),
			],
			firstResponseMs:
				room.link.responses[0] === undefined ? null : Math.round(room.link.responses[0] - room.tail.projectedAt),
			installedMs: Math.round(install.at - room.tail.projectedAt),
			stack: room.tail.stack
				.split("\n")
				.slice(1, 14)
				.map((line) => line.trim()),
		})}`
	);
	expect(adopted.outcome, "the creator's adoption").toBe("ok");
	expect(room.tail.delayStart, "the adoption tail was stretched after the projection commit").toBeGreaterThan(0);
	expect(install.outcome, "the Writer's install").toBe("ok");
	expect(
		required(room.link.responses[0]),
		"nothing served before the creator's projection commit"
	).toBeGreaterThanOrEqual(room.tail.projectedAt);
	expect(required(room.link.responses[0]), "served while the adoption tail runs").toBeLessThan(room.tail.delayEnd);
	expect(install.at, "the Writer installed before the creator's adoption settled").toBeLessThan(adopted.at);
	expect(room.peers[1].room.authority()?.epoch).toBe(1);
	await expectLive(room, "after");
}, 240_000);

it("a Writer's rows that reach the creator's successor plane during the adoption tail wait for the hold and are admitted after it, in order; the creator's own move in the tail is accepted", async () => {
	const room = await openRoom();
	const { installed } = await sealAndInstall(room);
	const state: { installedInTail: boolean; writerRows: Rows; injectedAt: number; creatorMove?: Promise<string> } = {
		installedInTail: false,
		writerRows: [],
		injectedAt: 0,
	};
	room.tail.during = playDuringTail(room, state, true);
	room.tail.arm();
	const adopted = await settled(room.peers[0].room.adoptCreatorSuccessor());
	const adoptedAt = performance.now();
	expect(adopted, "the creator's adoption").toBe("ok");
	expect((await installed).outcome, "the Writer's install").toBe("ok");
	expect(state.installedInTail, "the Writer installed while the creator's tail ran").toBe(true);
	expect(state.writerRows.length, "the Writer's rows reached the creator during the tail").toBeGreaterThan(0);
	expect(state.injectedAt, "injected while the tail waited").toBeLessThan(room.tail.delayEnd);
	expect(await required(state.creatorMove), "the creator's own move in the tail is accepted, never refused").toBe("ok");
	// Every move of the Writer reaches the creator's application, after the hold.
	const digests = successorMoveDigests(state.writerRows);
	expect(digests.length, `the Writer's two moves in the tail (rows ${describeRows(state.writerRows)})`).toBe(2);
	const creator = room.peers[0];
	expect(
		await until(() => digests.every((digest) => creator.accepted.has(digest)), 60_000),
		`every Writer move is admitted after the tail (rows ${describeRows(state.writerRows)})`
	).toBe(true);
	const admittedAt = digests.map((digest) => required(creator.accepted.get(digest)));
	console.log(
		`T3_HOLD ${JSON.stringify({
			rows: digests.length,
			injectedMs: Math.round(state.injectedAt - room.tail.projectedAt),
			delayEndMs: Math.round(room.tail.delayEnd - room.tail.projectedAt),
			adoptedMs: Math.round(adoptedAt - room.tail.projectedAt),
			admittedMs: admittedAt.map((at) => Math.round(at - room.tail.projectedAt)),
		})}`
	);
	for (const at of admittedAt)
		expect(at, "no Writer row is admitted while the tail runs").toBeGreaterThanOrEqual(room.tail.delayEnd);
	expect(
		admittedAt.every((at, index) => index === 0 || at >= required(admittedAt[index - 1])),
		"admitted in arrival order"
	).toBe(true);
	room.delivered[1] = required(state.writerRows.at(-1)).commit.authorSequence;
	expect(blockIds(creator)).toEqual(
		expect.arrayContaining(["writer-in-tail-0", "writer-in-tail-1", "creator-in-tail"])
	);
	await expectLive(room, "after");
}, 240_000);

it("a failed adoption tail after serving opened releases the hold with the plane, nothing waiting is admitted, and the creator reopens forward at the successor the Writer installed", async () => {
	const room = await openRoom();
	const { installed } = await sealAndInstall(room);
	const state: { installedInTail: boolean; writerRows: Rows; injectedAt: number } = {
		installedInTail: false,
		writerRows: [],
		injectedAt: 0,
	};
	room.tail.during = playDuringTail(room, state, false);
	room.tail.fail = new Error("T3_TAIL_FAILED");
	room.tail.arm();
	const adopted = await settled(room.peers[0].room.adoptCreatorSuccessor());
	expect(adopted, "the tail's failure is the adoption's failure").toMatch(/T3_TAIL_FAILED/u);
	expect(state.installedInTail, "the Writer installed while the creator's tail ran").toBe(true);
	expect((await installed).outcome, "the Writer's install of the Adopted successor").toBe("ok");
	expect(state.writerRows.length).toBeGreaterThan(0);
	const digests = successorMoveDigests(state.writerRows);
	expect(digests.length, `the Writer's two moves in the tail (rows ${describeRows(state.writerRows)})`).toBe(2);
	await sleep(1_000);
	expect(
		state.writerRows
			.map((row) => hex(row.commit.envelope.digest))
			.filter((digest) => room.peers[0].accepted.has(digest)),
		"nothing that waited behind the failed tail's hold is admitted"
	).toEqual([]);
	// The failed creator's close joins: its plane's shutdown released the hold (closeFixtures also
	// checks that every admitted job joined).
	const closing = performance.now();
	await room.fixture.stop(room.peers[0]);
	expect(performance.now() - closing, "the failed creator's close does not wait on the hold").toBeLessThan(30_000);
	// The reopened creator starts at the Adopted successor, the one the Writer installed (G15, G17).
	room.peers[0] = await room.fixture.open(0, {
		reopen: true,
		onNetwork: (networkNode) => room.link.rebindCreator(networkNode),
	});
	expect(room.peers[0].room.authority()?.epoch, "the creator resumes forward at the Adopted successor").toBe(1);
	expect(room.peers[1].room.authority()?.epoch).toBe(1);
	expect(room.peers[0].room.authority()?.anchorDigest).toBe(room.peers[1].room.authority()?.anchorDigest);
	// The Writer offers its moves again (as its delivery repair would); the creator admits them.
	room.peers[0].injectRetained(state.writerRows, 1);
	expect(
		await until(() => digests.every((digest) => room.peers[0].accepted.has(digest)), 60_000),
		"the Writer's moves are admitted by the reopened creator"
	).toBe(true);
	room.delivered[1] = required(state.writerRows.at(-1)).commit.authorSequence;
	room.delivered[0] = null;
	expect(blockIds(room.peers[0])).toEqual(expect.arrayContaining(["writer-in-tail-0", "writer-in-tail-1"]));
	await room.move(1, "after-writer", 30);
	expect(blockIds(room.peers[0])).toContain("after-writer");
}, 300_000);

it("the creator's rollover policy publishes the offer while the adoption tail runs, before the adoption settles", async () => {
	const room = await openRoom();
	const creator = room.peers[0];
	const marks: { kind: string; at: number }[] = [];
	let published: V3RoomSuccessorOffer | undefined;
	const bound = {
		authority: (): ReturnType<typeof creator.room.authority> => creator.room.authority(),
		issue: (operation: Readonly<Record<string, unknown>>): ReturnType<typeof creator.room.issue> =>
			creator.room.issue(operation),
		sealEpoch: async (): ReturnType<typeof creator.room.sealEpoch> => {
			marks.push({ kind: "seal", at: performance.now() });
			return creator.room.sealEpoch();
		},
		adoptCreatorSuccessor: (
			...args: Parameters<typeof creator.room.adoptCreatorSuccessor>
		): ReturnType<typeof creator.room.adoptCreatorSuccessor> => {
			room.tail.arm();
			marks.push({ kind: "adopt", at: performance.now() });
			return creator.room
				.adoptCreatorSuccessor(...args)
				.finally(() => marks.push({ kind: "adopted", at: performance.now() }));
		},
		exportCreatorSuccessor: (): ReturnType<typeof creator.room.exportCreatorSuccessor> => {
			marks.push({ kind: "export", at: performance.now() });
			return creator.room.exportCreatorSuccessor();
		},
	};
	const policy = createV3RoomRolloverPolicy({
		role: "creator",
		budget: { movesPerAuthor: 1, idleMs: 600_000 },
		hooks: {
			publishSuccessor: (offer) => {
				published = offer;
				marks.push({ kind: "publish", at: performance.now() });
			},
			onError: (error) => marks.push({ kind: `error: ${String(error)}`, at: performance.now() }),
		},
	});
	try {
		policy.bind(bound as unknown as Parameters<typeof policy.bind>[0]);
		policy.observe({ author: required(room.fixture.identities[0]).author, epoch: 0 });
		expect(await until(() => marks.some(({ kind }) => kind === "adopted"), 120_000), "the policy rolled over").toBe(
			true
		);
		await policy.settled();
	} finally {
		policy.close();
	}
	const at = (kind: string): number => required(marks.find((mark) => mark.kind === kind)).at;
	console.log(
		`T3_POLICY ${JSON.stringify({
			marks: marks.map(({ kind, at: when }) => `${kind}@${Math.round(when - at("seal"))}`),
			delayStart: Math.round(room.tail.delayStart - at("seal")),
		})}`
	);
	expect(room.tail.delayStart, "the adoption tail was stretched").toBeGreaterThan(0);
	expect(published, "the policy published an offer").toBeDefined();
	expect(at("publish"), "the offer is published after the projection commit").toBeGreaterThanOrEqual(
		room.tail.projectedAt
	);
	expect(at("publish"), "the offer is published while the adoption tail runs").toBeLessThan(room.tail.delayEnd);
	expect(at("publish"), "before the adoption settles").toBeLessThan(at("adopted"));
	expect(creator.room.authority()?.epoch).toBe(1);
	// The published offer installs on the Writer.
	expect(
		await settled(
			room.peers[1].room.installCreatorSuccessor({ offer: required(published), peers: [creator.networkNode.peerId] })
		)
	).toBe("ok");
	expect(room.peers[1].room.authority()?.epoch).toBe(1);
}, 240_000);
