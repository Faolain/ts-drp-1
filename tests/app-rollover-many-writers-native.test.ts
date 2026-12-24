/* eslint-disable @typescript-eslint/explicit-function-return-type, @typescript-eslint/no-non-null-assertion -- Native fixture inference preserves the owners' signatures; optional room methods are checked before use. */
// fix/creator-material-session-bound at the application level: a settlement-profile Grid zone room
// with five, then eight, Writers. Every Writer installs every successor the creator publishes. Before,
// the creator's material server kept every member it had served for an epoch until that member
// disconnected and refused any requester beyond SNAPSHOT_PULL_MAX_GLOBAL_SESSIONS (4): the fifth
// Writer's install expired after 120 s, again and again, and its moves waited in the closing until
// they failed. Now the bound is concurrent serving sessions, released when a member's pull completes.
//
// Genuine local libp2p (nativePlayNetwork), each page's own composition (the shipped rollover policy
// and successor delivery), one native storage host per peer. The creator rolls on the shipped budget
// trigger (movesPerAuthor), the idle trigger set too high to fire.
import { expect, it } from "vitest";

import { nativePlayNetwork } from "./fixtures/active-endurance/native-network.js";
import { creatorDeliveryRoom, sleep } from "./fixtures/track-aa/creator-delivery-room.js";
import { closeFixtures, directories, required } from "./fixtures/track-m/room-retention-fixture.js";
import { GRID_ROLLOVER_BUDGET } from "../examples/grid/src/rollover.js";
import {
	createV3RoomRolloverPolicy,
	V3RoomKeptMoveSuperseded,
	type V3RoomRolloverPolicy,
} from "../examples/v3-room/src/rollover.js";
import {
	createV3RoomSuccessorChannel,
	createV3RoomSuccessorDelivery,
	type V3RoomSuccessorDelivery,
} from "../examples/v3-room/src/successor-delivery.js";

const env = process.env;
const ROLLOVERS = Number(env.MANY_WRITERS_ROLLOVERS ?? 3);
const MOVES_PER_EPOCH = Number(env.MANY_WRITERS_MOVES ?? 3);
// Every member installs a published successor within this bound (the install deadline is 120 s).
const INSTALL_BOUND_MS = Number(env.MANY_WRITERS_INSTALL_BOUND_MS ?? 90_000);
const errorText = (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error));

async function manyWriters(writers: number) {
	const network = await nativePlayNetwork(5, writers + 1);
	const errors: string[] = [];
	// Every accepted placement of a block, in the order its author asked for them (one author per block).
	const placements = new Map<string, Readonly<Record<string, unknown>>[]>();
	const superseded: { index: number; notice: V3RoomKeptMoveSuperseded }[] = [];
	const policies: (V3RoomRolloverPolicy | undefined)[] = [];
	const deliveries: (V3RoomSuccessorDelivery | undefined)[] = [];
	const rollovers: { epoch: number; successorEpoch: number; at: number }[] = [];
	const installedAt: (number | undefined)[][] = [];
	let cleanup: readonly unknown[];
	let failed = false;
	try {
		const fixture = await creatorDeliveryRoom({
			profile: "settlement",
			network: network as never,
			peerIds: network.peerIds,
			writers,
			separateStorage: true,
			onAccepted: (receiver, _digest, author, vertex) => {
				if (vertex !== undefined)
					policies[receiver]?.observe({ ...(vertex as object), author, epoch: vertex.epoch } as never);
			},
		});
		const peers: Awaited<ReturnType<typeof fixture.open>>[] = [];
		for (let index = 0; index <= writers; index++) peers.push(await fixture.open(index));
		const creatorPeer = required(peers[0]).peerId;
		// HARNESS ARTIFACT GUARD (as realtime-scorecard-rate-native): a member's snapshot pulls share one
		// process-wide session bound (SNAPSHOT_PULL_MAX_GLOBAL_SESSIONS), so in-process members installing
		// the same successor at once refuse each other; separate devices never share it. Members install
		// one at a time, so the last member's install time here is the serialized sum.
		let installTail: Promise<void> = Promise.resolve();
		const budget = Object.freeze({ ...GRID_ROLLOVER_BUDGET, movesPerAuthor: MOVES_PER_EPOCH, idleMs: 3_600_000 });
		for (const [index, peer] of peers.entries()) {
			const role = index === 0 ? "creator" : "member";
			const delivery = createV3RoomSuccessorDelivery({
				role,
				objectId: fixture.objectId,
				creatorPeer,
				channel: createV3RoomSuccessorChannel(network.successorNode(peer.peerId), fixture.objectId),
				hooks: {
					onRefused: (error) => errors.push(`delivery ${index}: ${errorText(error)}`),
					onInstalled: (epoch) => {
						(installedAt[epoch] ??= [])[index] = performance.now();
					},
				},
			});
			deliveries[index] = delivery;
			const policy = createV3RoomRolloverPolicy({
				role,
				budget,
				// As Grid builds its policy (examples/grid/src/v3-zone.ts): a placement's identity is its block.
				identity: (operation) =>
					operation.action === "placeBlock"
						? `placeBlock\u0000${fixture.application.displacedOperationIdentity(operation)}`
						: undefined,
				hooks: {
					publishSuccessor: (offer, successorEpoch) => delivery.publish(offer, successorEpoch),
					requestSuccessor: () => delivery.request(),
					creatorReachable: () => delivery.creatorReachable(),
					onError: (error) => {
						if (error instanceof V3RoomKeptMoveSuperseded) superseded.push({ index, notice: error });
						else errors.push(`policy ${index}: ${errorText(error)}`);
					},
					onRollover: (event) =>
						rollovers.push({ epoch: event.epoch, successorEpoch: event.successorEpoch, at: performance.now() }),
				},
			});
			policies[index] = policy;
			policy.bind(peer.room as never);
			const room = peer.room;
			delivery.bind(
				index === 0
					? room
					: ({
							authority: () => room.authority(),
							connectedPeers: () => room.connectedPeers(),
							currencyStatement: room.currencyStatement === undefined ? undefined : () => room.currencyStatement!(),
							confirmCurrent:
								room.confirmCurrent === undefined ? undefined : (statement: never) => room.confirmCurrent!(statement),
							localIssueCurrency: room.localIssueCurrency === undefined ? undefined : () => room.localIssueCurrency!(),
							installCreatorSuccessor: (input: never) => {
								const result = installTail.then(() => room.installCreatorSuccessor(input));
								installTail = result.then(
									() => undefined,
									() => undefined
								);
								return result;
							},
						} as never)
			);
		}
		const epochOf = (index: number) => peers[index]!.room.authority()?.epoch ?? 0;
		const lagging: number[][] = [];
		for (let round = 0; round < ROLLOVERS; round++) {
			const from = epochOf(0);
			// Every author's moves of this epoch; the creator rolls on the budget.
			for (let move = 0; move < MOVES_PER_EPOCH && epochOf(0) === from; move++)
				for (let index = 0; index <= writers && epochOf(0) === from; index++) {
					const id = `p${index}-${move % 8}`;
					const placement = { action: "placeBlock", id, kind: "stone", x: round * 16 + move, y: index };
					await required(policies[index]).issue(placement);
					placements.set(id, [...(placements.get(id) ?? []), placement]);
				}
			await required(policies[0]).settled();
			const target = epochOf(0);
			expect(target, "the creator rolled over on its budget").toBeGreaterThan(from);
			// Every member installs the published successor within the bound.
			const deadline = performance.now() + INSTALL_BOUND_MS;
			const behind = () => peers.map((_, index) => index).filter((index) => index > 0 && epochOf(index) < target);
			while (behind().length > 0 && performance.now() < deadline) await sleep(100);
			lagging.push(behind());
			if (behind().length > 0) break;
		}
		// Every replica ends at each author's newest placement of every block, with no older placement left
		// to offer again (kept by a policy, or still listed by a room as given back).
		const unsettled = () =>
			peers.flatMap(({ room }, index) => {
				const blocks = new Map(room.projection().blocks.map((block) => [block.id, block]));
				const wrong = [...placements].flatMap(([id, asked]) => {
					const { x, y } = asked[asked.length - 1]!;
					const block = blocks.get(id);
					return block?.x === x && block?.y === y ? [] : [`peer ${index}: ${id} at ${block?.x}, newest ${String(x)}`];
				});
				const waiting =
					required(policies[index]).status().kept.length + (room.settlementStatus?.().undelivered.length ?? 0);
				return waiting === 0 ? wrong : [...wrong, `peer ${index}: ${waiting} moves still to offer again`];
			});
		// The replayed moves can roll the creator again, so the bound runs from its last rollover.
		const settleFrom = performance.now();
		while (
			unsettled().length > 0 &&
			performance.now() < Math.max(settleFrom, ...rollovers.map(({ at }) => at)) + INSTALL_BOUND_MS
		)
			await sleep(100);
		const lastInstallMs = rollovers.map((rollover) => {
			const times = (installedAt[rollover.successorEpoch] ?? []).filter(
				(value): value is number => value !== undefined
			);
			return times.length === 0 ? null : Math.round(Math.max(...times) - rollover.at);
		});
		process.stdout.write(
			`MANY_WRITERS ${JSON.stringify({
				writers,
				rollovers: rollovers.map(({ epoch, successorEpoch }) => [epoch, successorEpoch]),
				installedPerEpoch: rollovers.map(
					(rollover) => (installedAt[rollover.successorEpoch] ?? []).filter(Boolean).length
				),
				lastInstallMs,
				lagging,
				epochs: peers.map((_, index) => epochOf(index)),
				superseded: superseded.map(({ index, notice }) => [
					index,
					notice.operation.id,
					notice.operation.x,
					notice.supersededBy.x,
				]),
				unsettled: unsettled().slice(0, 8),
				errors: errors.slice(0, 8),
			})}\n`
		);
		expect(
			lagging.every((behind) => behind.length === 0),
			"every member installed every successor"
		).toBe(true);
		expect(rollovers.length).toBeGreaterThanOrEqual(ROLLOVERS);
		// HARNESS ARTIFACT: in-process members share one snapshot session bound; the delivery backs off and retries.
		expect(errors.filter((error) => !error.includes("snapshot transfer session capacity is exhausted"))).toEqual([]);
		// A Writer's replayed moves can spend the next epoch's budget, so the creator may roll again before a
		// Writer has installed. That Writer installs two epochs ahead, the creator's frontier proves its rows
		// were never admitted, and the room gives those moves back. One whose block its author has placed again
		// since is superseded: a routine notice, but only for an older placement of the author's own block.
		for (const { index, notice } of superseded) {
			const asked = (placements.get(String(notice.operation.id)) ?? []).map(({ x }) => x);
			const older = asked.indexOf(notice.operation.x);
			const what = `policy ${index}: ${JSON.stringify([notice.operation, notice.supersededBy])}`;
			expect(notice.operation.y, `${what} is the author's own move`).toBe(index);
			expect(notice.supersededBy.id, `${what} names the same block`).toBe(notice.operation.id);
			expect(older, `${what} is a placement the author made`).toBeGreaterThanOrEqual(0);
			expect(asked.indexOf(notice.supersededBy.x), `${what} names a later placement`).toBeGreaterThan(older);
		}
		expect(unsettled(), "every replica holds each author's newest placement of every block").toEqual([]);
	} catch (error) {
		failed = true;
		throw error;
	} finally {
		for (const policy of policies) policy?.close();
		for (const delivery of deliveries) delivery?.close();
		cleanup = [...(await closeFixtures()), ...(await network.close())];
		if (failed || cleanup.length === 0) directories.clear();
	}
	if (cleanup.length > 0) throw new AggregateError(cleanup, "cleanup failed");
}

it(
	"five Writers: every Writer installs every successor (the creator serves a fifth member)",
	() => manyWriters(5),
	900_000
);

it("eight Writers: every Writer installs every successor", () => manyWriters(8), 1_200_000);
