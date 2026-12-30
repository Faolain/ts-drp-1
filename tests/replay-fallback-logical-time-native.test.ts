import type { DurableIssuanceOutboxRecord, DurableIssuanceStore } from "@ts-drp/issuance-store";
import type { V3RoomStorageHost } from "@ts-drp/node/v3-room-host";
import { afterEach, expect, it } from "vitest";

import { closeFixtures, required } from "./fixtures/track-m/room-retention-fixture.js";
import { settlementDelivery, type SettlementRoom, vertexOf } from "./fixtures/track-m/settlement-room.js";
import { isControl } from "./fixtures/track-x/outside-rows-room.js";
import { type ReadinessHoldPeer, readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";
import { readV3RoomSettlementBatchCounts } from "../packages/node/src/v3-room.js";

// A member keeps playing while its install replays the moves the closed epoch lost. The replays and the new
// moves take their logical times from one room counter. A replay chunk that could not be issued as one
// batch gave its numbers back by setting the counter to where the chunk began, although new moves had
// taken numbers after it meanwhile:
//   - two held moves got the same number: the second was refused ("malformed-input: v3 local issue
//     operations are invalid") and never appeared (a 16-competitor browser leg, block 113, logical time 130);
//   - a later move got a lower number than an earlier one: held moves go out in logical-time order, so
//     the earlier placement of a cell was issued after the later one and won in every replica, unreported.
//
// One case per fallback. In each, the member's replays are held at their own storage reservation (the external
// floor the room is given): the chunk first, then each replay issued singly. The member places one new block
// each time, as it does on a loaded host.
//
// The last case: the creator's rows arrive while the chunk is out, numbered above the replays' own numbers.

afterEach(async () => {
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

const LOST = ["lost-1", "lost-2", "lost-3"] as const;
type Place = Readonly<{ action: "placeBlock"; id: string; kind: string; x: number; y: number }>;
const place = (id: string, kind: string, x: number): Place => ({ action: "placeBlock", id, kind, x, y: 0 });
const NEW_MOVES: readonly Place[] = [
	place("cell-a", "stone", 10),
	place("cell-a", "sand", 10),
	place("cell-b", "stone", 11),
	place("cell-b", "gold", 11),
];

const fresh = Object.freeze({ kind: "fresh" as const, commit: () => "committed" as const, release: () => undefined });
// Refuses the last lost move's replay in the epoch it is replayed into; every other move is admitted.
const refuseLastReplay = (
	context: Readonly<{ epoch: number }>
): Readonly<{ reserve(operation: Readonly<Record<string, unknown>>): typeof fresh | Readonly<{ kind: "rejected" }> }> =>
	Object.freeze({
		reserve: (operation: Readonly<Record<string, unknown>>) =>
			context.epoch === 2 && operation.id === "lost-3" ? Object.freeze({ kind: "rejected" as const }) : fresh,
	});

type Fallback = "batch-unavailable" | "batch-retry" | "refused before signing";
type Outcome = Readonly<{
	/** What each new move's caller was told, in the order the member made them. */
	moves: readonly string[];
	/** The new moves in the order they were signed, with their logical times. */
	issued: readonly Readonly<{ move: string; logicalTime: number }>[];
	/** The replays signed in the same epoch, in order. */
	replays: readonly Readonly<{ move: string; logicalTime: number }>[];
	/** The moves handed back to the member at the install. */
	handedBack: readonly unknown[];
	creator: readonly string[];
	member: readonly string[];
	fallbacks: Readonly<Record<string, number>>;
	retries: number;
	/** Replays not numbered above every row they depend on. */
	belowDependency: readonly string[];
	/** The highest logical time of a creator's row a replay depends on. */
	highestPeerDependency: number;
}>;

const label = (operation: Readonly<Record<string, unknown>>): string =>
	`${String(operation.id)}:${String(operation.kind)}`;
const operationsOf = (row: DurableIssuanceOutboxRecord): readonly Readonly<{ move: string; logicalTime: number }>[] => {
	const vertex = vertexOf(row);
	const operation = vertex.operation as Record<string, unknown>;
	const batch = operation.batch as
		| { entries: readonly { logicalTime: number; operation: Record<string, unknown> }[] }
		| undefined;
	return batch === undefined
		? [{ move: label(operation), logicalTime: vertex.logicalTime as number }]
		: batch.entries.map((entry) => ({ move: label(entry.operation), logicalTime: entry.logicalTime }));
};

async function playThroughFallback(fallback: Fallback, peerMoves = 0): Promise<Outcome> {
	const fixture = await readinessHoldRoom({
		writers: 1,
		...(fallback === "batch-unavailable" ? { parameters: { authorSequenceBlocks: 1 } as never } : {}),
		...(fallback === "refused before signing" ? { createOperationAdmissionPolicy: refuseLastReplay as never } : {}),
	});
	const creator = await fixture.open(0);
	let memberStore: DurableIssuanceStore | undefined;
	const answers: Promise<string>[] = [];
	let replaying = false;
	let creatorRows: readonly DurableIssuanceOutboxRecord[] = [];
	let planMoves = fallback === "batch-retry" ? NEW_MOVES.length - 1 : 0;
	const member: ReadinessHoldPeer = await fixture.open(1, {
		host: (host): V3RoomStorageHost => ({
			...host,
			openIssuance: async (name): Promise<DurableIssuanceStore> => {
				const store = await host.openIssuance(name);
				memberStore = store;
				return store;
			},
		}),
		floor: {
			beforeReserve: async (stack) => {
				if (!replaying || !/issueReplacement|acquireLocalReplacementCustody/u.test(stack)) return;
				const next = NEW_MOVES[answers.length];
				if (next === undefined) return;
				answers.push(
					member.room.issue(next).then(
						(): string => "ok",
						(error: unknown): string => (error instanceof Error ? error.message : String(error))
					)
				);
				// The new move takes its number while the replay waits here.
				for (let turn = 0; turn < 4; turn++) await new Promise((resolve) => setImmediate(resolve));
				// The creator's rows arrive while the chunk is out: the member accepts them once the chunk is refused,
				// between two of the replays issued singly (the plane does one thing at a time).
				if (peerMoves > 0 && answers.length === 1) member.inject(creatorRows, 0);
				if (planMoves > 0) {
					// Another writer of the member's settlement plan: the same plan, one revision on.
					planMoves--;
					const store = required(memberStore);
					const scope = { objectId: fixture.objectId, author: required(fixture.identities[1]).author };
					const plan = required((await store.readSettlementPlan(scope)) ?? undefined);
					await store.transactWriteSettlementPlan({
						expectedRevision: plan.revision,
						plan: { ...plan, revision: plan.revision + 1 },
						scope,
					});
				}
			},
		},
	});
	let delivered: number | null = null;
	const published = (): Promise<readonly DurableIssuanceOutboxRecord[]> => fixture.publishedAfter(1, delivered);
	const pass = (rows: readonly DurableIssuanceOutboxRecord[]): void => {
		if (rows.length !== 0) delivered = required(rows.at(-1)).commit.authorSequence;
	};
	// The member's stored rows, once they hold every one of these moves (a room may save a move after sending it).
	const saved = async (moves: readonly string[]): Promise<readonly DurableIssuanceOutboxRecord[]> => {
		for (;;) {
			const rows = await published();
			const held = new Set(
				rows.filter((row) => !isControl(row)).flatMap((row) => operationsOf(row).map(({ move }) => move))
			);
			if (moves.every((move) => held.has(move))) return rows;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	};
	const deliver = async (moves: readonly string[] = []): Promise<readonly DurableIssuanceOutboxRecord[]> => {
		const rows = await saved(moves);
		const last = rows.findLastIndex((row) => !isControl(row));
		if (last >= 0) await creator.receive(rows.slice(0, last + 1), 1);
		creator.inject(rows.slice(last + 1), 1);
		pass(rows);
		return rows;
	};
	const rollover = async (epoch: number): Promise<void> => {
		const before = (await fixture.publishedAfter(0, null)).at(-1)?.commit.authorSequence ?? null;
		const sealed = await creator.room.sealEpoch();
		expect((sealed as { ok?: boolean }).ok, JSON.stringify(sealed)).toBe(true);
		await creator.room.adoptCreatorSuccessor();
		if (epoch === 2 && peerMoves > 0) {
			// One batch and one more move: so few rows that all arrive in one gap, the last numbered well above the
			// member's replays.
			const peerMove = (index: number): Promise<unknown> =>
				creator.room.issue(place(`peer-${index}`, "brick", 20 + index));
			await Promise.all(Array.from({ length: peerMoves - 1 }, (_, index) => peerMove(index)));
			await peerMove(peerMoves - 1);
			// All of the creator's rows of this epoch (its moves depend on its own control rows), once they are saved.
			const last = `peer-${peerMoves - 1}:brick`;
			while (!creatorRows.some((row) => !isControl(row) && operationsOf(row).some(({ move }) => move === last))) {
				await new Promise((resolve) => setTimeout(resolve, 10));
				creatorRows = await fixture.publishedAfter(0, before);
			}
		}
		const transfer = await settlementDelivery(fixture as unknown as SettlementRoom, 1);
		Reflect.set(member.networkNode, "createSnapshotChunkProtocolHost", () => transfer.port);
		await member.room.installCreatorSuccessor({ offer: transfer.offer, peers: transfer.peers });
		expect(member.room.authority()?.epoch).toBe(epoch);
	};
	const blocks = (peer: ReadinessHoldPeer): readonly string[] =>
		(peer.room.projection() as { blocks: readonly Record<string, unknown>[] }).blocks.map(label).sort();

	await member.room.issue(place("kept", "stone", 0));
	await deliver(["kept:stone"]);
	await rollover(1);
	await deliver();
	for (const [index, id] of LOST.entries()) await member.room.issue(place(id, "wood", index + 1));
	pass(await saved(LOST.map((id) => `${id}:wood`)));

	const before = readV3RoomSettlementBatchCounts();
	replaying = true;
	await rollover(2);
	const moves = await Promise.all(answers);
	replaying = false;
	const after = readV3RoomSettlementBatchCounts();
	expect(moves.length, "every new move was made while the replays were out").toBe(NEW_MOVES.length);

	const handedBack = required(member.room.settlementStatus?.()).undelivered.map((move) => move.operations[0]?.id);

	const signed = NEW_MOVES.filter((_, index) => moves[index] === "ok").map(label);
	const rows = (await deliver(signed)).filter((row) => !isControl(row));
	const own = rows.flatMap(operationsOf);
	const digestOf = (row: DurableIssuanceOutboxRecord): string =>
		Buffer.from(row.commit.envelope.digest).toString("hex");
	const times = new Map([...creatorRows, ...rows].map((row) => [digestOf(row), vertexOf(row).logicalTime as number]));
	const fromCreator = new Set(creatorRows.map(digestOf));
	const replayRows = rows.filter((row) => operationsOf(row).some(({ move }) => move.startsWith("lost-")));
	const dependencies = (row: DurableIssuanceOutboxRecord): readonly string[] => vertexOf(row).dependencies as string[];
	await rollover(3);
	await deliver();
	const outcome: Outcome = {
		moves,
		issued: own.filter(({ move }) => move.startsWith("cell-")),
		replays: own.filter(({ move }) => move.startsWith("lost-")),
		handedBack,
		creator: blocks(creator),
		member: blocks(member),
		fallbacks: Object.fromEntries(
			Object.entries(after.fallbacks)
				.map(([reason, count]) => [reason, count - (before.fallbacks[reason] ?? 0)] as const)
				.filter(([, count]) => count > 0)
		),
		retries: after.retries - before.retries,
		belowDependency: replayRows
			.filter((row) => dependencies(row).some((id) => (times.get(id) ?? -1) >= (vertexOf(row).logicalTime as number)))
			.flatMap((row) => operationsOf(row).map(({ move }) => move)),
		highestPeerDependency: Math.max(
			-1,
			...replayRows
				.flatMap(dependencies)
				.filter((id) => fromCreator.has(id))
				.map((id) => required(times.get(id)))
		),
	};
	console.log(`REPLAY_FALLBACK ${fallback} ${JSON.stringify(outcome)}`);
	return outcome;
}

/** What each case's drain must have gone through: exactly one fallback, for exactly this reason. */
const FALLBACK_SEEN: Readonly<Record<Fallback, Pick<Outcome, "fallbacks" | "retries" | "handedBack">>> = {
	"batch-unavailable": { fallbacks: { "active sequence block tail issues singly": 1 }, retries: 0, handedBack: [] },
	"batch-retry": { fallbacks: { "retry-exhausted": 1 }, retries: 3, handedBack: [] },
	"refused before signing": {
		fallbacks: { "refused: v3 local operation was rejected before issuance": 1 },
		retries: 0,
		handedBack: ["lost-3"],
	},
};

it.each(["batch-unavailable", "batch-retry", "refused before signing"] as const)(
	"%s: moves made while a replay chunk is out keep their own numbers and their order",
	async (fallback) => {
		const outcome = await playThroughFallback(fallback);
		const seen = FALLBACK_SEEN[fallback];
		expect(outcome).toMatchObject(seen);
		expect(outcome.replays.map(({ move }) => move)).toEqual(
			LOST.filter((id) => !seen.handedBack.includes(id)).map((id) => `${id}:wood`)
		);
		const times = [...outcome.replays, ...outcome.issued].map(({ logicalTime }) => logicalTime);
		expect.soft(outcome.creator, "both peers agree").toEqual(outcome.member);
		expect.soft(outcome.moves, "no accepted new move is refused").toEqual(NEW_MOVES.map(() => "ok"));
		expect.soft(new Set(times).size, `no number is used twice: ${times.join(",")}`).toBe(times.length);
		expect
			.soft(
				outcome.issued.map(({ move }) => move),
				"new moves are signed in the order they were made"
			)
			.toEqual(NEW_MOVES.map(label));
		expect
			.soft(
				outcome.creator.filter((block) => block.startsWith("cell-")),
				"each cell keeps the member's last placement"
			)
			.toEqual(["cell-a:sand", "cell-b:gold"]);
		// The replays keep the numbers they were given before the first new move, however they were issued.
		expect
			.soft(times, "every new move comes after the replays")
			.toEqual([...times].sort((left, right) => left - right));
	},
	600_000
);

it("a replay issued singly is numbered above the peer row it depends on", async () => {
	const outcome = await playThroughFallback("batch-unavailable", 12);
	const times = [...outcome.replays, ...outcome.issued].map(({ logicalTime }) => logicalTime);
	expect(outcome).toMatchObject(FALLBACK_SEEN["batch-unavailable"]);
	// The chunk's three rows took this number and the next two (each two on); only a row numbered above all three can
	// show a replay that kept its number wrongly.
	const chunkEnd = required(outcome.replays[0]).logicalTime + 2 * (LOST.length - 1);
	expect(outcome.highestPeerDependency, "a replay depends on a peer row above the chunk's numbers").toBeGreaterThan(
		chunkEnd
	);
	expect.soft(outcome.belowDependency, "no replay is numbered below a row it depends on").toEqual([]);
	expect.soft(outcome.moves, "no accepted new move is refused").toEqual(NEW_MOVES.map(() => "ok"));
	expect.soft(new Set(times).size, `no number is used twice: ${times.join(",")}`).toBe(times.length);
	expect.soft(outcome.creator, "both peers agree").toEqual(outcome.member);
}, 600_000);
