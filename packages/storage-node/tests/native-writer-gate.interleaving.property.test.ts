import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { DurableIssuanceStore, DurableIssueCommit, DurableIssueScope } from "@ts-drp/issuance-store";
import { digestBlob, parseGenerationId, parseStorageObjectId } from "@ts-drp/storage";
import fc from "fast-check";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";

import { anchorMaterial } from "../../../tests/fixtures/journal-anchor-read/material.js";
import { d109cMust } from "../../../tests/fixtures/phase-6b/ahe-reclamation-contract.js";
import {
	asHostTask,
	assertDistinctInterleavings,
	driveInterleaving,
	interleavingOrder,
	interleavingParameters,
	type InterleavingScheduler,
} from "../../test-utils/src/property-harness.js";
import { createNodeRoomAheDurableStore } from "../src/internal/create-scaffold.js";
import { holdNativeWriter, nativeWriterHeld, nativeWriterWaits } from "../src/internal/native-writer-gate.js";
import { createNodeRoomDurableIssuanceStore } from "../src/internal/node-issuance-store.js";
import {
	acquireNodeRoomOwnerLocks,
	acquireNodeRoomOwnerWriteLock,
	NODE_ROOM_LOCK_OWNERS,
	NodeRoomOwnerReadReservation,
	openNodeRoomRetirementSession,
	prepareNodeRoomDatabase,
} from "../src/internal/room-database.js";
import { createNodeDurableIssuanceStore } from "../src/issuance.js";
import { createNodeRoomLiveJournalStore } from "../src/live-journal.js";

// The in-process writer gate (src/internal/native-writer-gate.ts) under interleavings of one room's writers on its
// issuance file: an issue holds the file's writer reservation across its signing await, a read reservation holds it
// across its reader's work, and a published mark is one synchronous write. The scheduler decides when each operation
// starts, when the signature arrives and when the reader finishes; the store and SQLite are the real ones.
//
// Contract (nativeWriterWaits): a writer that meets an in-process holder waits for it asynchronously, and no holder
// can enter between its last look at the gate and its BEGIN IMMEDIATE. So while every holder releases well inside
// the busy budget, no operation is ever refused busy. In a room database the holders hold the issuance owner's lock
// file, an issue the room file too, and the writers wait for both.

const directories: string[] = [];
afterAll(async () => {
	for (const directory of directories) await rm(directory, { recursive: true, force: true });
});

const scope: DurableIssueScope = Object.freeze({ objectId: "writer-gate-room", author: "author" });
const OPERATIONS = ["issue", "reservation", "mark 0", "mark 1"] as const;
type Operation = (typeof OPERATIONS)[number];

function commitFor(sequence: number, author = scope.author): DurableIssueCommit {
	const owner = { ...scope, author };
	const canonicalPreimageBytes = encodeCanonical({
		author,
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
		issuedRecord: { authorSequence: sequence, envelope, scope: owner },
		outboxEntry: { authorSequence: sequence, envelope, scope: owner },
	};
}

const LAYOUTS = {
	"legacy-six-store": (directory: string): DurableIssuanceStore =>
		createNodeDurableIssuanceStore({ primaryFilename: join(directory, "primary.sqlite") }),
	"room-database": (directory: string): DurableIssuanceStore => {
		const filename = join(directory, "room.sqlite");
		prepareNodeRoomDatabase({ filename, initialization: "create" });
		return createNodeRoomDurableIssuanceStore({ filename });
	},
} as const;
type Layout = keyof typeof LAYOUTS;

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
 * @param layout - The store's layout.
 * @param scheduler - Decides the order.
 * @param operations - The concurrent operations.
 * @returns Each operation's outcome and the released order.
 */
async function interleave(
	layout: Layout,
	scheduler: InterleavingScheduler,
	operations: readonly Operation[]
): Promise<Readonly<{ outcomes: string[]; order: string }>> {
	const directory = await mkdtemp(join(tmpdir(), "ts-drp-writer-gate-"));
	directories.push(directory);
	const store = LAYOUTS[layout](directory);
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
	layout: Layout,
	operations: fc.Arbitrary<Operation[]>,
	seed: number,
	runs: number,
	atLeast: number
): Promise<void> {
	const orders = new Set<string>();
	await fc.assert(
		fc.asyncProperty(fc.scheduler({ act: asHostTask }), operations, async (scheduler, selected) => {
			const { outcomes, order } = await interleave(layout, scheduler, selected);
			orders.add(order);
			expect(outcomes).toEqual(selected.map((operation) => `${operation}: ok`));
		}),
		// A refused writer sleeps this thread for the whole busy budget (1 s), so a failure is not shrunk.
		{ ...interleavingParameters(seed, runs), endOnFailure: true }
	);
	assertDistinctInterleavings(orders, atLeast);
}

describe.each(Object.keys(LAYOUTS) as Layout[])(
	"one room's writers on its issuance file (%s), in every order",
	(layout) => {
		test("a writer that meets one holder waits for it and is never refused", async () => {
			const pairs = fc.constantFrom<Operation[][]>(
				["issue", "reservation"],
				["issue", "mark 0"],
				["reservation", "mark 0"]
			);
			// 3 pairs; at most 6, 3 and 3 orders of their boundaries.
			await check(layout, pairs, 0x5c4ed001, 40, 8);
		}, 30_000);

		test("two writers waiting for the same holder both get their turn", async () => {
			const several = fc.shuffledSubarray([...OPERATIONS], { minLength: 3 });
			await check(layout, several, 0x5c4ed002, 60, 30);
		}, 30_000);
	}
);

// A write that takes two files in one frame: a holder of either makes it wait, and during that wait the other file can
// be taken. It may begin only when both are free at once.
const HOLDERS: Readonly<Record<string, readonly number[]>> = {
	"first A": [0],
	"first B": [0],
	"second A": [1],
	"second B": [1],
};

test("a writer of two files never begins while either is held, in every order", async () => {
	const orders = new Set<string>();
	const holders = fc.shuffledSubarray(Object.keys(HOLDERS), { minLength: 3 });
	await fc.assert(
		fc.asyncProperty(fc.scheduler({ act: asHostTask }), holders, async (scheduler, selected) => {
			const files = [0, 1].map((index) => join(tmpdir(), "ts-drp-two-gates", String(index)));
			// Each takes the files it needs only once they are free, and keeps them across the scheduler's turn.
			const operate = async (name: string, taken: readonly string[]): Promise<string> => {
				await scheduler.schedule(Promise.resolve(), `${name}: start`);
				for (const wait of nativeWriterWaits(taken, 10_000)) await wait;
				if (taken.some(nativeWriterHeld)) return "began under a holder";
				const releases = taken.map(holdNativeWriter);
				await scheduler.schedule(Promise.resolve(), `${name}: held`);
				for (const release of releases) release();
				return "ok";
			};
			const operations = [
				...selected.map((name) =>
					operate(
						name,
						HOLDERS[name].map((index) => files[index])
					)
				),
				operate("writer A", files),
				operate("writer B", files),
			];
			const outcomes = await driveInterleaving(scheduler, Promise.all(operations));
			orders.add(interleavingOrder(scheduler));
			expect(outcomes).toEqual(operations.map(() => "ok"));
			expect(files.some(nativeWriterHeld)).toBe(false);
		}),
		{ ...interleavingParameters(0x5c4ed004, 200), endOnFailure: true }
	);
	assertDistinctInterleavings(orders, 100);
}, 30_000);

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

// Every owner of a room database writes the ONE room file, and an issue holds it across its signature.
const ROOM_WRITERS = ["issue A", "issue B", "AHE", "journal", "journal reservation", "retirement"] as const;
type RoomWriter = (typeof ROOM_WRITERS)[number];
const journalAnchor = anchorMaterial(0);

async function interleaveRoom(
	scheduler: InterleavingScheduler,
	selected: readonly RoomWriter[]
): Promise<Readonly<{ outcomes: string[]; order: string }>> {
	const directory = await mkdtemp(join(tmpdir(), "ts-drp-room-file-gate-"));
	directories.push(directory);
	const filename = join(directory, "room.sqlite");
	prepareNodeRoomDatabase({ filename, initialization: "create" });
	const issuance = createNodeRoomDurableIssuanceStore({ filename });
	const ahe = createNodeRoomAheDurableStore({ filename });
	const journal = createNodeRoomLiveJournalStore({ filename });
	const boundary = (label: string): Promise<void> => scheduler.schedule(Promise.resolve(), label);
	const settled = <Value>(result: Value): Value => {
		if (Reflect.get(Object(result), "ok") === false) throw new Error(JSON.stringify(result));
		return result;
	};
	const issue = async (author: string): Promise<void> => {
		await issuance.transactIssue({ ...scope, author }, async (sequence, admit) => {
			if (admit === undefined) throw new Error("native sign admission is unavailable");
			const commit = commitFor(sequence, author);
			await admit(commit.envelope.canonicalPreimageBytes, async () => {
				await boundary(`issue ${author}: signed`);
				return commit.envelope.signature;
			});
			return commit;
		});
	};
	const operations: Readonly<Record<RoomWriter, () => Promise<unknown>>> = {
		"issue A": () => issue("A"),
		"issue B": () => issue("B"),
		"AHE": async () => {
			const objectId = d109cMust(parseStorageObjectId(`room:${"a".repeat(32)}`));
			d109cMust(
				await ahe.beginGeneration({
					objectId,
					generationId: d109cMust(parseGenerationId("1".repeat(64))),
					baseExpectedHead: { kind: "none", objectId },
					closure: [{ digest: d109cMust(digestBlob(new Uint8Array([1]))), byteLength: 1 }],
				})
			);
		},
		"journal": async () => {
			settled(
				await journal.appendAccepted({
					scope: journalAnchor.scope,
					sourceKind: "local-issued",
					author: "A",
					authorSequence: 0,
					vertexDigest: "1".repeat(64),
				})
			);
			// Its birth write begins an await and a read after it took the journal owner's lock.
			const control = settled(await journal.acquireRetirementControl?.({ objectId: journalAnchor.scope.objectId }));
			if (control?.ok) await control.value.release();
		},
		"journal reservation": async () => {
			const held = await new NodeRoomOwnerReadReservation(filename, "journal").acquire();
			await boundary("journal reservation: read");
			await held.release();
		},
		"retirement": async () => {
			const session = await openNodeRoomRetirementSession({ filename });
			await session.runWrite(() => boundary("retirement: section"));
			await session.commit();
		},
	};
	try {
		settled(await journal.installGenesis(journalAnchor.install));
		const outcomes = await driveInterleaving(
			scheduler,
			Promise.all(
				selected.map(async (name) => {
					await boundary(`${name}: start`);
					return operations[name]().then(
						() => `${name}: ok`,
						(error: unknown) => `${name}: ${(error as Error).message}`
					);
				})
			)
		);
		expect(nativeWriterHeld(filename)).toBe(false);
		return { outcomes, order: interleavingOrder(scheduler) };
	} finally {
		await Promise.all([issuance.close(), ahe.close(), journal.close()]);
	}
}

test("every owner's writer of one room file gets its turn around the signatures, in every order", async () => {
	const orders = new Set<string>();
	const several = fc.shuffledSubarray([...ROOM_WRITERS], { minLength: 3 });
	await fc.assert(
		fc.asyncProperty(fc.scheduler({ act: asHostTask }), several, async (scheduler, selected) => {
			const { outcomes, order } = await interleaveRoom(scheduler, selected);
			orders.add(order);
			expect(outcomes).toEqual(selected.map((name) => `${name}: ok`));
		}),
		// A refused writer sleeps this thread for the whole busy budget (1 s), so a failure is not shrunk.
		{ ...interleavingParameters(0x5c4ed005, 60), endOnFailure: true }
	);
	assertDistinctInterleavings(orders, 40);
}, 60_000);
