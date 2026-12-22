import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { DurableIssuanceStore, DurableIssueCommit, DurableIssueScope } from "@ts-drp/issuance-store";
import {
	durableIssuancePruningMaintenanceForStore,
	durableIssuanceSequenceBlocksForStore,
	nativeIssuanceSignAdmissionForStore,
} from "@ts-drp/issuance-store/maintenance";
import { digestBlob, parseGenerationId, parseStorageObjectId } from "@ts-drp/storage";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test, vi } from "vitest";

import { createSqliteAheDurableStore } from "../src/index.js";
import { SqliteNativeReadReservationOwner } from "../src/internal/native-read-reservation.js";
import { holdNativeWriter, nativeWriterHeld, nativeWriterWaits } from "../src/internal/native-writer-gate.js";
import {
	acquireNodeRoomOwnerLocks,
	acquireNodeRoomOwnerWriteLock,
	NodeRoomOwnerReadReservation,
} from "../src/internal/room-database.js";
import { createNodeDurableIssuanceStore } from "../src/issuance.js";

// One release of an in-process writer reservation wakes every waiter, and each resumes some microtasks after its
// wake-up. The gate once answered "free" in its own async frame: two waiters both heard it, the first began and held
// across awaits, and the second's BEGIN IMMEDIATE met it. SQLite's busy handler then slept the only thread that
// could release it for the whole busy_timeout (1 s), and the second was refused "database is locked". The waiter now
// looks again in its own synchronous frame (nativeWriterWaits, formal/native-writer-gate-wakeup.qnt).
// native-writer-gate.interleaving.property.test.ts searches the interleavings; these are the shapes by name.

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function temporaryDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "ts-drp-writer-gate-wakeup-"));
	cleanups.push(() => rm(directory, { recursive: true, force: true }));
	return directory;
}

async function sqliteFile(): Promise<string> {
	const filename = join(await temporaryDirectory(), "store.sqlite");
	const created = new DatabaseSync(filename);
	created.exec("PRAGMA journal_mode=WAL; CREATE TABLE row (id INTEGER)");
	created.close();
	return filename;
}

const hostTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface Reservations {
	acquire(): Promise<Readonly<{ release(): Promise<void> }>>;
}

/**
 * Acquires, keeps the reservation across the reader's own host turn, and releases.
 * @param owner - The reservation owner.
 * @returns "ok", or the refusal's message.
 */
async function reserve(owner: Reservations): Promise<string> {
	try {
		const reservation = await owner.acquire();
		await hostTurn();
		await reservation.release();
		return "ok";
	} catch (error) {
		return (error as Error).message;
	}
}

const outcomeOf = (operation: Promise<unknown>): Promise<string> =>
	operation.then(
		() => "ok",
		(error: unknown) => (error as Error).message
	);

/**
 * Releases the holder every flow is waiting for, and joins the flows.
 * @param held - The holder.
 * @param flows - The waiting flows.
 * @returns Their outcomes and the longest time this thread was not serving timers, in ms (a busy handler sleeping
 * it for busy_timeout shows as 1000).
 */
async function wake(
	held: Readonly<{ release(): Promise<void> }>,
	flows: readonly Promise<string>[]
): Promise<Readonly<{ outcomes: string[]; longestFreezeMs: number }>> {
	await hostTurn();
	await hostTurn(); // a flow that awaits before it waits is waiting by now
	let last = performance.now();
	let longestFreezeMs = 0;
	const tick = (): void => {
		const now = performance.now();
		longestFreezeMs = Math.max(longestFreezeMs, now - last);
		last = now;
	};
	const ticker = setInterval(tick, 5);
	await held.release();
	const outcomes = await Promise.all(flows);
	tick();
	clearInterval(ticker);
	return { outcomes, longestFreezeMs };
}

describe("the gate", () => {
	test("a free file needs no wait, so the caller begins in its own frame", async () => {
		expect([...nativeWriterWaits(join(await temporaryDirectory(), "free.sqlite"), 1000)]).toEqual([]);
	});

	test("each waiter looks again before it begins: one release never admits two holders", async () => {
		const file = join(await temporaryDirectory(), "gate.sqlite");
		const release = holdNativeWriter(file);
		let holding = 0;
		let most = 0;
		const flows = [1, 2, 3, 4].map(async () => {
			for (const wait of nativeWriterWaits(file, 60_000)) await wait;
			const done = holdNativeWriter(file);
			most = Math.max(most, ++holding);
			await hostTurn();
			holding--;
			done();
		});
		release();
		await Promise.all(flows);
		expect(most).toBe(1);
		expect(nativeWriterHeld(file)).toBe(false);
	});

	test("a waiter that throws after its wake-up, or never begins, delays no other", async () => {
		const file = join(await temporaryDirectory(), "gate.sqlite");
		const release = holdNativeWriter(file);
		const order: string[] = [];
		const flow = async (name: string, begin: () => void): Promise<void> => {
			for (const wait of nativeWriterWaits(file, 60_000)) await wait;
			order.push(name);
			begin();
		};
		const flows = [
			flow("throws", () => {
				throw new Error("before its write");
			}),
			flow("leaves", () => undefined),
			flow("holds", () => holdNativeWriter(file)()),
		];
		release();
		expect((await Promise.allSettled(flows)).map(({ status }) => status)).toEqual([
			"rejected",
			"fulfilled",
			"fulfilled",
		]);
		expect(order).toEqual(["throws", "leaves", "holds"]);
	});

	test("the bound covers all the waits together, and one waiter's expiry leaves the others waiting", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		const file = join(await temporaryDirectory(), "gate.sqlite");
		let release = holdNativeWriter(file);
		const started = performance.now();
		const flow = async (boundMs: number): Promise<string> => {
			for (const wait of nativeWriterWaits(file, boundMs)) await wait;
			return `free after ${performance.now() - started}`;
		};
		const expiring = flow(1000).catch(
			(error: unknown) => `${(error as Error).message} after ${performance.now() - started}`
		);
		const patient = flow(5000);
		// The file changes hands every 400 ms: each release wakes both, and a new holder is in before they look.
		for (let handover = 0; handover < 3; handover++) {
			await vi.advanceTimersByTimeAsync(400);
			release();
			release = holdNativeWriter(file);
		}
		expect(await expiring).toBe("database is locked after 1000");
		release();
		expect(await patient).toBe("free after 1200");
	});
});

describe("native read reservations", () => {
	test("two reservations waiting for the same holder are both acquired, without freezing the event loop", async () => {
		const filename = await sqliteFile();
		const [holder, ...waiting] = [0, 1, 2].map(() => new SqliteNativeReadReservationOwner(filename));
		const { outcomes, longestFreezeMs } = await wake(await holder.acquire(), waiting.map(reserve));
		expect(outcomes).toEqual(["ok", "ok"]);
		expect(longestFreezeMs).toBeLessThan(900); // the busy handler slept 1 s
	});

	test("five waiting reservations each get their turn", async () => {
		const filename = await sqliteFile();
		const [holder, ...waiting] = [0, 1, 2, 3, 4, 5].map(() => new SqliteNativeReadReservationOwner(filename));
		const { outcomes } = await wake(await holder.acquire(), waiting.map(reserve));
		expect(outcomes).toEqual(["ok", "ok", "ok", "ok", "ok"]);
	});

	test("an owner closed while it waits is refused as released, and the waiter behind it still acquires", async () => {
		const filename = await sqliteFile();
		const [holder, closing, behind] = [0, 1, 2].map(() => new SqliteNativeReadReservationOwner(filename));
		const held = await holder.acquire();
		const flows = [closing, behind].map(reserve);
		const closed = closing.close();
		expect((await wake(held, flows)).outcomes).toEqual(["NATIVE_READ_RESERVATION_RELEASED", "ok"]);
		await closed;
		expect(nativeWriterHeld(filename)).toBe(false);
	});
});

const scope: DurableIssueScope = Object.freeze({ objectId: "writer-gate-room", author: "author" });

function commitFor(authorSequence: number): DurableIssueCommit {
	const canonicalPreimageBytes = encodeCanonical({
		author: scope.author,
		authorSequence,
		epoch: 0,
		kind: "drp-vertex",
		objectId: scope.objectId,
		protocolMajor: 3,
	});
	const envelope = {
		canonicalPreimageBytes,
		digest: hashDomain("ts-drp/vertex/v3", canonicalPreimageBytes),
		signature: new Uint8Array(64).fill(authorSequence + 1),
	};
	return {
		authorSequence,
		envelope,
		issuedRecord: { authorSequence, envelope, scope },
		outboxEntry: { authorSequence, envelope, scope },
	};
}

/**
 * An issue whose private connection holds the file across its signature.
 * @param store - The issuance store.
 * @param room - Whether the room's own native sign admission holds, instead of the issue job's.
 * @returns The issue.
 */
function issue(store: DurableIssuanceStore, room = false): Promise<unknown> {
	return store.transactIssue(scope, async (sequence, ownAdmission) => {
		const commit = commitFor(sequence);
		const admit = room ? nativeIssuanceSignAdmissionForStore(store, scope) : ownAdmission;
		if (admit === undefined) throw new Error("native sign admission is unavailable");
		await admit(commit.envelope.canonicalPreimageBytes, async () => {
			await hostTurn();
			return commit.envelope.signature;
		});
		return commit;
	});
}

// Every operation reaches #writerWaits at another call site of the store.
const WRITES: Readonly<Record<string, (store: DurableIssuanceStore, seeded: DurableIssueCommit) => Promise<unknown>>> =
	{
		"issue's signing connection": (store) => issue(store),
		"room's native sign admission": (store) => issue(store, true),
		"issue's own commit": (store) => store.transactIssue(scope, (sequence) => Promise.resolve(commitFor(sequence))),
		"published mark": (store, { authorSequence, envelope }) =>
			store.compareAndMarkOutboxPublished({ scope, authorSequence, digest: envelope.digest }),
		"settlement plan": (store, { authorSequence, envelope }) => {
			const exactCanonicalContextBytes = encodeCanonical({ historicalSource: "writer-gate" });
			const digest = hashDomain("ts-drp/settlement-source-context/v1", exactCanonicalContextBytes);
			return store.transactWriteSettlementPlan({
				scope,
				expectedRevision: null,
				plan: {
					scope,
					revision: 0,
					fenceSequence: authorSequence,
					sourceContexts: [{ digest, exactCanonicalContextBytes }],
					entries: [
						{
							sourceContextDigest: digest,
							sourceSequence: authorSequence,
							sourceDigest: envelope.digest,
							disposition: "rebase",
							replacementSequence: authorSequence + 1,
						},
					],
				},
			});
		},
		"sequence block reservation": async (store) => {
			const blocks = durableIssuanceSequenceBlocksForStore(store);
			if (blocks === undefined) throw new Error("sequence blocks are unavailable");
			await blocks.reserveBlock({ scope, blockSize: 4 });
		},
		"retirement control birth": async (store) => {
			const maintenance = durableIssuancePruningMaintenanceForStore(store);
			const acquire = Reflect.get(maintenance ?? {}, "acquireRetirementControl") as (
				input: Readonly<{ objectId: string }>
			) => Promise<unknown>;
			await acquire({ objectId: scope.objectId });
		},
	};

describe("the issuance store", () => {
	async function open(): Promise<
		Readonly<{
			store: DurableIssuanceStore;
			seeded: DurableIssueCommit;
			reservations: SqliteNativeReadReservationOwner[];
		}>
	> {
		const primaryFilename = join(await temporaryDirectory(), "primary.sqlite");
		const store = createNodeDurableIssuanceStore({ primaryFilename });
		cleanups.push(() => store.close());
		const seeded = await store.transactIssue(scope, (sequence) => Promise.resolve(commitFor(sequence)));
		const file = `${primaryFilename}.drp-issuance-v1.sqlite`;
		return { store, seeded, reservations: [0, 1].map(() => new SqliteNativeReadReservationOwner(file)) };
	}

	test.each(Object.entries(WRITES))(
		"a %s waiting behind another waiter is not refused when that one holds first",
		async (_name, write) => {
			const { store, seeded, reservations } = await open();
			const [holder, first] = reservations;
			const held = await holder.acquire();
			const { outcomes, longestFreezeMs } = await wake(held, [reserve(first), outcomeOf(write(store, seeded))]);
			expect(outcomes).toEqual(["ok", "ok"]);
			expect(longestFreezeMs).toBeLessThan(900);
		}
	);

	test("a single waiting write is not refused when a newcomer takes the file before it resumes", async () => {
		const { store, seeded, reservations } = await open();
		const [holder, newcomer] = reservations;
		const outcomes: string[] = [];
		// Two parties suffice: the flow that released takes the file again some microtasks later.
		for (let microtasks = 0; microtasks < 12; microtasks++) {
			const held = await holder.acquire();
			const mark = outcomeOf(WRITES["published mark"](store, seeded));
			await hostTurn();
			void held.release();
			for (let turn = 0; turn < microtasks; turn++) await Promise.resolve();
			const again = await reserve(newcomer);
			outcomes.push(`${microtasks}: ${again}, ${await mark}`);
		}
		expect(outcomes).toEqual(outcomes.map((_, microtasks) => `${microtasks}: ok, ok`));
	});

	test("a write whose holders together outlive the busy budget fails transient at the budget's end", async () => {
		const { store, seeded, reservations } = await open();
		const [holder, first] = reservations;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		const held = await holder.acquire();
		const next = first.acquire();
		const started = performance.now();
		const refused = WRITES["published mark"](store, seeded).then(
			() => "ok",
			(error: unknown) =>
				`${(error as Error).message}, ${String(Reflect.get(error as Error, "code"))}, ` +
				`${String(Reflect.get(error as Error, "retryClass"))}, after ${performance.now() - started}`
		);
		await vi.advanceTimersByTimeAsync(600);
		await held.release();
		const second = await next; // holds from 600 ms on; a budget restarted by the wake-up would end at 1600
		await vi.advanceTimersByTimeAsync(1100);
		expect(await refused).toBe("publication write failed, ISSUANCE_SUBSTRATE_FAILURE, transient, after 1000");
		await second.release();
		await WRITES["published mark"](store, seeded);
	});

	test("a write waiting when its store closes is refused as closed, and the waiter behind it still acquires", async () => {
		const { store, seeded, reservations } = await open();
		const [holder, behind] = reservations;
		const held = await holder.acquire();
		const code = WRITES["published mark"](store, seeded).then(
			() => "ok",
			(error: unknown) => String(Reflect.get(error as Error, "code"))
		);
		const flows = [code, reserve(behind)];
		await hostTurn();
		const closed = store.close();
		expect((await wake(held, flows)).outcomes).toEqual(["ISSUANCE_STORE_CLOSED", "ok"]);
		await closed;
	});
});

describe("the AHE store", () => {
	const objectId = parseStorageObjectId(`room:${"a".repeat(32)}`);
	const generationId = parseGenerationId("1".repeat(64));
	const digest = digestBlob(new Uint8Array([1]));

	async function open(): Promise<
		Readonly<{ begin(): Promise<string>; close(): Promise<void>; reservations: SqliteNativeReadReservationOwner[] }>
	> {
		if (!objectId.ok || !generationId.ok || !digest.ok) throw new Error("invalid AHE fixture");
		const filename = join(await temporaryDirectory(), "ahe.sqlite");
		const store = createSqliteAheDurableStore({ filename });
		cleanups.push(() => store.close());
		return {
			begin: async (): Promise<string> => {
				const result = await store.beginGeneration({
					objectId: objectId.value,
					generationId: generationId.value,
					baseExpectedHead: { kind: "none", objectId: objectId.value },
					closure: [{ digest: digest.value, byteLength: 1 }],
				});
				return result.ok ? "ok" : result.reason;
			},
			close: () => store.close(),
			reservations: [0, 1].map(() => new SqliteNativeReadReservationOwner(filename)),
		};
	}

	test("a write waiting behind another waiter is not refused when that one holds first", async () => {
		const { begin, reservations } = await open();
		const held = await reservations[0].acquire();
		const { outcomes, longestFreezeMs } = await wake(held, [reserve(reservations[1]), begin()]);
		expect(outcomes).toEqual(["ok", "ok"]);
		expect(longestFreezeMs).toBeLessThan(900);
	});

	test("a write waiting when its store closes is refused as closed", async () => {
		const { begin, close, reservations } = await open();
		const held = await reservations[0].acquire();
		const flows = [begin(), reserve(reservations[1])];
		const closed = close();
		expect((await wake(held, flows)).outcomes).toEqual(["STORE_CLOSED", "ok"]);
		await closed;
	});
});

describe("a room database's owner locks", () => {
	async function roomFile(): Promise<string> {
		return join(await temporaryDirectory(), "room.sqlite");
	}

	async function locked(lock: Promise<() => void>): Promise<string> {
		try {
			const release = await lock;
			await hostTurn();
			release();
			return "ok";
		} catch (error) {
			return (error as Error).message;
		}
	}

	test("reservations, a single lock and all locks waiting for one holder each get their turn", async () => {
		const room = await roomFile();
		const [holder, ...waiting] = [0, 1, 2].map(() => new NodeRoomOwnerReadReservation(room, "issuance"));
		const held = await holder.acquire();
		const { outcomes, longestFreezeMs } = await wake(held, [
			reserve(waiting[0]),
			locked(acquireNodeRoomOwnerWriteLock(room, "issuance")),
			locked(acquireNodeRoomOwnerLocks(room, ["ahe", "issuance", "journal", "signing"])),
			reserve(waiting[1]),
		]);
		expect(outcomes).toEqual(["ok", "ok", "ok", "ok"]);
		expect(longestFreezeMs).toBeLessThan(900);
	});

	test("a reservation closed while it waits is refused as closed, and the waiter behind it still acquires", async () => {
		const room = await roomFile();
		const [holder, closing, behind] = [0, 1, 2].map(() => new NodeRoomOwnerReadReservation(room, "journal"));
		const held = await holder.acquire();
		const flows = [closing, behind].map(reserve);
		const closed = closing.close();
		expect((await wake(held, flows)).outcomes).toEqual(["STORE_CLOSED", "ok"]);
		await closed;
	});
});
