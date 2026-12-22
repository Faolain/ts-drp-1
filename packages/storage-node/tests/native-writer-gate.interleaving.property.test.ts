import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { DurableIssuanceStore, DurableIssueCommit, DurableIssueScope } from "@ts-drp/issuance-store";
import fc from "fast-check";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";

import {
	asHostTask,
	assertDistinctInterleavings,
	driveInterleaving,
	interleavingOrder,
	interleavingParameters,
	type InterleavingScheduler,
} from "../../test-utils/src/property-harness.js";
import {
	acquireNodeRoomOwnerLocks,
	acquireNodeRoomOwnerWriteLock,
	NODE_ROOM_LOCK_OWNERS,
	NodeRoomOwnerReadReservation,
} from "../src/internal/room-database.js";
import { createNodeDurableIssuanceStore } from "../src/issuance.js";

// The in-process writer gate (src/internal/native-writer-gate.ts) under interleavings of one room's writers on its
// issuance file: an issue holds the file's writer reservation across its signing await, a read reservation holds it
// across its reader's work, and a published mark is one synchronous write. The scheduler decides when each operation
// starts, when the signature arrives and when the reader finishes; the store and SQLite are the real ones.
//
// Contract (nativeWriterWaits): a writer that meets an in-process holder waits for it asynchronously, and no holder
// can enter between its last look at the gate and its BEGIN IMMEDIATE. So while every holder releases well inside
// the busy budget, no operation is ever refused busy.

const directories: string[] = [];
afterAll(async () => {
	for (const directory of directories) await rm(directory, { recursive: true, force: true });
});

const scope: DurableIssueScope = Object.freeze({ objectId: "writer-gate-room", author: "author" });
const OPERATIONS = ["issue", "reservation", "mark 0", "mark 1"] as const;
type Operation = (typeof OPERATIONS)[number];

function commitFor(sequence: number): DurableIssueCommit {
	const canonicalPreimageBytes = encodeCanonical({
		author: scope.author,
		authorSequence: sequence,
		epoch: 0,
		kind: "drp-vertex",
		objectId: scope.objectId,
		protocolMajor: 3,
	});
	const envelope = {
		canonicalPreimageBytes,
		digest: hashDomain("ts-drp/vertex/v3", canonicalPreimageBytes),
		signature: new Uint8Array(64).fill(sequence + 1),
	};
	return {
		authorSequence: sequence,
		envelope,
		issuedRecord: { authorSequence: sequence, envelope, scope },
		outboxEntry: { authorSequence: sequence, envelope, scope },
	};
}

async function operate(
	store: DurableIssuanceStore,
	seeded: readonly DurableIssueCommit[],
	operation: Operation,
	boundary: (label: string) => Promise<void>
): Promise<void> {
	await boundary(`${operation}: start`);
	if (operation === "issue") {
		await store.transactIssue(scope, async (sequence, admit) => {
			const commit = commitFor(sequence);
			if (admit === undefined) throw new Error("native sign admission is unavailable");
			await admit(commit.envelope.canonicalPreimageBytes, async () => {
				await boundary("issue: signed");
				return commit.envelope.signature;
			});
			return commit;
		});
	} else if (operation === "reservation") {
		const acquire = Reflect.get(store, "acquireNativeReadReservation") as (
			input: Readonly<{ objectId: string }>
		) => Promise<Readonly<{ check(): Promise<void>; release(): Promise<void> }>>;
		const reservation = await acquire.call(store, { objectId: scope.objectId });
		await boundary("reservation: read");
		await reservation.check();
		await reservation.release();
	} else {
		const { authorSequence, envelope } = seeded[Number(operation.slice(5))];
		await store.compareAndMarkOutboxPublished({ scope, authorSequence, digest: envelope.digest });
	}
}

/**
 * Runs the operations on a fresh store under one interleaving.
 * @param scheduler - Decides the order.
 * @param operations - The concurrent operations.
 * @returns Each operation's outcome and the released order.
 */
async function interleave(
	scheduler: InterleavingScheduler,
	operations: readonly Operation[]
): Promise<Readonly<{ outcomes: string[]; order: string }>> {
	const directory = await mkdtemp(join(tmpdir(), "ts-drp-writer-gate-"));
	directories.push(directory);
	const store = createNodeDurableIssuanceStore({ primaryFilename: join(directory, "primary.sqlite") });
	try {
		const seeded = [
			await store.transactIssue(scope, (sequence) => Promise.resolve(commitFor(sequence))),
			await store.transactIssue(scope, (sequence) => Promise.resolve(commitFor(sequence))),
		];
		const outcomes = await driveInterleaving(
			scheduler,
			Promise.all(
				operations.map((operation) =>
					operate(store, seeded, operation, (label) => scheduler.schedule(Promise.resolve(), label)).then(
						() => `${operation}: ok`,
						(error: unknown) => `${operation}: ${(error as Error).message}`
					)
				)
			)
		);
		return { outcomes, order: interleavingOrder(scheduler) };
	} finally {
		await store.close();
	}
}

async function check(
	operations: fc.Arbitrary<Operation[]>,
	seed: number,
	runs: number,
	atLeast: number
): Promise<void> {
	const orders = new Set<string>();
	await fc.assert(
		fc.asyncProperty(fc.scheduler({ act: asHostTask }), operations, async (scheduler, selected) => {
			const { outcomes, order } = await interleave(scheduler, selected);
			orders.add(order);
			expect(outcomes).toEqual(selected.map((operation) => `${operation}: ok`));
		}),
		// A refused writer sleeps this thread for the whole busy budget (1 s), so a failure is not shrunk.
		{ ...interleavingParameters(seed, runs), endOnFailure: true }
	);
	assertDistinctInterleavings(orders, atLeast);
}

describe("one room's writers on its issuance file, in every order", () => {
	test("a writer that meets one holder waits for it and is never refused", async () => {
		const pairs = fc.constantFrom<Operation[][]>(
			["issue", "reservation"],
			["issue", "mark 0"],
			["reservation", "mark 0"]
		);
		// 3 pairs; at most 6, 3 and 3 orders of their boundaries.
		await check(pairs, 0x5c4ed001, 40, 8);
	}, 30_000);

	test("two writers waiting for the same holder both get their turn", async () => {
		const several = fc.shuffledSubarray([...OPERATIONS], { minLength: 3 });
		await check(several, 0x5c4ed002, 60, 30);
	}, 30_000);
});

// The same gate over a room database's owner lock files. Each operation holds its locks until the scheduler lets it
// go on; the ones that take several locks wait for one while others wait for them.
type Lock = (room: string) => Promise<(() => void) | Readonly<{ release(): Promise<void> }>>;
const LOCKS: Readonly<Record<string, Lock>> = {
	"issuance reservation A": (room) => new NodeRoomOwnerReadReservation(room, "issuance").acquire(),
	"issuance reservation B": (room) => new NodeRoomOwnerReadReservation(room, "issuance").acquire(),
	"issuance write": (room) => acquireNodeRoomOwnerWriteLock(room, "issuance"),
	"journal reservation": (room) => new NodeRoomOwnerReadReservation(room, "journal").acquire(),
	"issuance and journal write": (room) => acquireNodeRoomOwnerLocks(room, ["issuance", "journal"]),
	"retirement": (room) => acquireNodeRoomOwnerLocks(room, NODE_ROOM_LOCK_OWNERS),
};

describe("one room database's owner locks, in every order", () => {
	test("whoever waits for a lock gets it, and no holder of one lock is stuck behind another", async () => {
		const orders = new Set<string>();
		const several = fc.shuffledSubarray(Object.keys(LOCKS), { minLength: 3 });
		await fc.assert(
			fc.asyncProperty(fc.scheduler({ act: asHostTask }), several, async (scheduler, selected) => {
				const directory = await mkdtemp(join(tmpdir(), "ts-drp-room-locks-"));
				directories.push(directory);
				const operate = async (name: string): Promise<string> => {
					await scheduler.schedule(Promise.resolve(), `${name}: start`);
					const held = await LOCKS[name](join(directory, "room.sqlite"));
					await scheduler.schedule(Promise.resolve(), `${name}: held`);
					await (typeof held === "function" ? held() : held.release());
					return "ok";
				};
				const outcomes = await driveInterleaving(
					scheduler,
					Promise.all(selected.map((name) => operate(name).catch((error: unknown) => (error as Error).message)))
				);
				orders.add(interleavingOrder(scheduler));
				expect(outcomes).toEqual(selected.map(() => "ok"));
			}),
			{ ...interleavingParameters(0x5c4ed003, 60), endOnFailure: true }
		);
		assertDistinctInterleavings(orders, 30);
	}, 30_000);
});
