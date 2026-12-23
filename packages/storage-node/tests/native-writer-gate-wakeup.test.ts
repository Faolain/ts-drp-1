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
import { createNodeRoomDurableIssuanceStore } from "../src/internal/node-issuance-store.js";
import {
	acquireNodeRoomOwnerLocks,
	acquireNodeRoomOwnerWriteLock,
	isNodeRoomOwnerLockHeldInProcess,
	NodeRoomOwnerReadReservation,
	prepareNodeRoomDatabase,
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
 * Watches this thread's timers.
 * @returns Stops, and answers the longest time they were not served, in ms (a busy handler sleeping the thread for
 * busy_timeout shows as 1000).
 */
function watchThread(): () => number {
	let last = performance.now();
	let longestFreezeMs = 0;
	const tick = (): void => {
		const now = performance.now();
		longestFreezeMs = Math.max(longestFreezeMs, now - last);
		last = now;
	};
	const ticker = setInterval(tick, 5);
	return () => {
		tick();
		clearInterval(ticker);
		return longestFreezeMs;
	};
}

/**
 * Releases the holder every flow is waiting for, and joins the flows.
 * @param held - The holder.
 * @param flows - The waiting flows.
 * @returns Their outcomes and the thread's longest freeze from the release on.
 */
async function wake(
	held: Readonly<{ release(): Promise<void> }>,
	flows: readonly Promise<string>[]
): Promise<Readonly<{ outcomes: string[]; longestFreezeMs: number }>> {
	await hostTurn();
	await hostTurn(); // a flow that awaits before it waits is waiting by now
	const longestFreeze = watchThread();
	await held.release();
	const outcomes = await Promise.all(flows);
	return { outcomes, longestFreezeMs: longestFreeze() };
}

describe("the gate", () => {
	test("a writer of two files begins only when both are free in its own frame, within one bound", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		const directory = await temporaryDirectory();
		const files = [join(directory, "owner.lock"), join(directory, "room.sqlite")];
		const started = performance.now();
		const flow = async (boundMs: number): Promise<string> => {
			for (const wait of nativeWriterWaits(files, boundMs)) await wait;
			return `${files.filter(nativeWriterHeld).length} held after ${performance.now() - started}`;
		};
		let release = holdNativeWriter(files[1]);
		const expiring = flow(1000).catch(
			(error: unknown) => `${(error as Error).message} after ${performance.now() - started}`
		);
		const patient = flow(5000);
		// While a writer waits for one file the other is taken, so neither look at a single file would do.
		for (const file of [files[0], files[1], files[0]]) {
			await vi.advanceTimersByTimeAsync(400);
			const next = holdNativeWriter(file);
			release();
			release = next;
		}
		expect(await expiring).toBe("database is locked after 1000");
		release();
		expect(await patient).toBe("0 held after 1200");
		expect([...nativeWriterWaits(files, 1000)]).toEqual([]);
	});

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

function commitFor(authorSequence: number, author = scope.author): DurableIssueCommit {
	const issued = { objectId: scope.objectId, author };
	const canonicalPreimageBytes = encodeCanonical({
		author,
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
		issuedRecord: { authorSequence, envelope, scope: issued },
		outboxEntry: { authorSequence, envelope, scope: issued },
	};
}

/**
 * An issue whose private connection holds the file across its signature.
 * @param store - The issuance store.
 * @param room - Whether the room's own native sign admission holds, instead of the issue job's.
 * @param author - Who issues.
 * @returns The issue.
 */
function issue(store: DurableIssuanceStore, room = false, author = scope.author): Promise<unknown> {
	return store.transactIssue({ objectId: scope.objectId, author }, async (sequence, ownAdmission) => {
		const commit = commitFor(sequence, author);
		const admit = room ? nativeIssuanceSignAdmissionForStore(store, scope) : ownAdmission;
		if (admit === undefined) throw new Error("native sign admission is unavailable");
		await admit(commit.envelope.canonicalPreimageBytes, async () => {
			await hostTurn();
			return commit.envelope.signature;
		});
		return commit;
	});
}

/**
 * A batch of two.
 * @param store - The issuance store.
 * @param admitted - Whether its private connection holds the file across the signatures.
 * @returns The batch.
 */
function issueBatch(store: DurableIssuanceStore, admitted: boolean): Promise<unknown> {
	if (store.transactIssueBatch === undefined) throw new Error("batches are unavailable");
	return store.transactIssueBatch({ scope, count: 2, expectedPlanRevision: null }, async (first, admit) => {
		const commits = [commitFor(first), commitFor(first + 1)];
		if (!admitted) return commits;
		if (admit === undefined) throw new Error("native batch sign admission is unavailable");
		await admit(
			commits.map(({ envelope }) => ({ exactCanonicalUnsignedVertexBytes: envelope.canonicalPreimageBytes })),
			async (index) => {
				await hostTurn();
				return commits[index].envelope.signature;
			}
		);
		return commits;
	});
}

// Every operation reaches the store's writer waits at another call site.
const WRITES: Readonly<Record<string, (store: DurableIssuanceStore, seeded: DurableIssueCommit) => Promise<unknown>>> =
	{
		"issue's signing connection": (store) => issue(store),
		"room's native sign admission": (store) => issue(store, true),
		"issue's own commit": (store) => store.transactIssue(scope, (sequence) => Promise.resolve(commitFor(sequence))),
		"batch's signing connection": (store) => issueBatch(store, true),
		"batch's own commit": (store) => issueBatch(store, false),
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

// In a room database a writer needs two files free: its owner's lock file, which a reservation, a signing issue or a
// sign admission holds, and the room file, which the coordinator and the retirement hold as well. The store looked at
// the room file only, so its synchronous BEGIN EXCLUSIVE on the lock file slept the thread the holder needed.
describe("a room database's issuance store", () => {
	const busy = "ISSUANCE_SUBSTRATE_FAILURE, transient";

	interface Room {
		readonly room: string;
		readonly store: DurableIssuanceStore;
		readonly seeded: DurableIssueCommit;
	}

	async function open(): Promise<Room> {
		const room = join(await temporaryDirectory(), "room.sqlite");
		prepareNodeRoomDatabase({ filename: room, initialization: "create" });
		const store = createNodeRoomDurableIssuanceStore({ filename: room });
		cleanups.push(() => store.close());
		const seeded = await store.transactIssue(scope, (sequence) => Promise.resolve(commitFor(sequence)));
		return { room, store, seeded };
	}

	async function reserveBlock(store: DurableIssuanceStore): Promise<void> {
		const blocks = durableIssuanceSequenceBlocksForStore(store);
		if (blocks === undefined) throw new Error("sequence blocks are unavailable");
		await blocks.reserveBlock({ scope, blockSize: 4 });
	}

	const refusalOf = (operation: Promise<unknown>): Promise<string> =>
		operation.then(
			() => "ok",
			(error: unknown) =>
				[Reflect.get(error as Error, "code"), Reflect.get(error as Error, "retryClass")].filter(Boolean).join(", ")
		);

	/**
	 * Writes while the store's own read reservation is held and another one already waits.
	 * @param opened - The open room.
	 * @param write - The write.
	 */
	async function expectWaits(opened: Room, write: () => Promise<unknown>): Promise<void> {
		const { room, store } = opened;
		const acquire = Reflect.get(store, "acquireNativeReadReservation") as (
			input: Readonly<{ objectId: string }>
		) => ReturnType<Reservations["acquire"]>;
		const longestFreeze = watchThread();
		const held = await acquire({ objectId: scope.objectId });
		let ended = false;
		const ahead = reserve(new NodeRoomOwnerReadReservation(room, "issuance"));
		const written = outcomeOf(write()).finally(() => {
			ended = true;
		});
		// The thread still runs its timers while the write waits, and the holder is still held.
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(ended).toBe(false);
		await held.release();
		expect([await ahead, await written]).toEqual(["ok", "ok"]);
		expect(longestFreeze()).toBeLessThan(900);
		expect(isNodeRoomOwnerLockHeldInProcess(room, "issuance")).toBe(false);
	}

	// The writes that hold the owner lock around their own look at the room file are here too: they must not wait for
	// themselves.
	test.each(Object.entries(WRITES))("a %s waits for a read reservation, then succeeds", async (_name, write) => {
		const opened = await open();
		await expectWaits(opened, () => write(opened.store, opened.seeded));
	});

	test.each(["issue's signing connection", "issue's own commit"])(
		"an active sequence block: a %s waits for a read reservation, then succeeds",
		async (name) => {
			const opened = await open();
			await reserveBlock(opened.store);
			await expectWaits(opened, () => WRITES[name](opened.store, opened.seeded));
		}
	);

	test("issues that meet another issue's signature each get their turn", async () => {
		const { room, store } = await open();
		const other = createNodeRoomDurableIssuanceStore({ filename: room });
		cleanups.push(() => other.close());
		const longestFreeze = watchThread();
		const issues = ["a", "b", "c", "d"].map((author, index) =>
			outcomeOf(issue(index % 2 ? other : store, false, author))
		);
		expect(await Promise.all(issues)).toEqual(["ok", "ok", "ok", "ok"]);
		expect(longestFreeze()).toBeLessThan(900);
	});

	test("an uncontended issue enters its signature in its own frame", async () => {
		const { room, store } = await open();
		let signing = false;
		const issued = store.transactIssue(scope, async (sequence, admit) => {
			const commit = commitFor(sequence);
			const signed = admit?.(commit.envelope.canonicalPreimageBytes, () => Promise.resolve(commit.envelope.signature));
			signing = isNodeRoomOwnerLockHeldInProcess(room, "issuance");
			await signed;
			return commit;
		});
		expect(signing).toBe(true);
		await issued;
	});

	test.each(["issue's signing connection", "room's native sign admission", "issue's own commit"])(
		"a %s behind a reservation that outlives the busy budget fails transient without a freeze",
		async (name) => {
			const { room, store, seeded } = await open();
			const held = await new NodeRoomOwnerReadReservation(room, "issuance").acquire();
			const longestFreeze = watchThread();
			const started = performance.now();
			expect(await refusalOf(WRITES[name](store, seeded))).toBe(busy);
			expect(performance.now() - started).toBeGreaterThanOrEqual(990);
			expect(longestFreeze()).toBeLessThan(900);
			await held.release();
			expect(await outcomeOf(WRITES[name](store, seeded))).toBe("ok");
		}
	);

	test("the busy budget spans the owner's lock file and the room file together", async () => {
		const { room, store, seeded } = await open();
		const held = await new NodeRoomOwnerReadReservation(room, "issuance").acquire();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		const started = performance.now();
		const refused = refusalOf(WRITES["issue's own commit"](store, seeded)).then(
			(refusal) => `${refusal}, after ${performance.now() - started}`
		);
		await vi.advanceTimersByTimeAsync(600);
		const releaseRoom = holdNativeWriter(room);
		await held.release();
		await vi.advanceTimersByTimeAsync(1100);
		expect(await refused).toBe(`${busy}, after 1000`);
		releaseRoom();
		expect(await outcomeOf(WRITES["issue's own commit"](store, seeded))).toBe("ok");
	});

	test("an issue waiting when its store closes is refused as closed, and the waiter behind it still acquires", async () => {
		const { room, store, seeded } = await open();
		const [holder, behind] = [0, 1].map(() => new NodeRoomOwnerReadReservation(room, "issuance"));
		const held = await holder.acquire();
		const flows = [refusalOf(WRITES["issue's own commit"](store, seeded)), reserve(behind)];
		await hostTurn();
		const closed = store.close();
		const { outcomes, longestFreezeMs } = await wake(held, flows);
		expect(outcomes).toEqual(["ISSUANCE_STORE_CLOSED", "ok"]);
		expect(longestFreezeMs).toBeLessThan(900);
		await closed;
	});
});
