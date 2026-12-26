import "fake-indexeddb/auto";
import {
	type ArchiveRetentionPolicy,
	type ArchiveStorage,
	freeArchiveCapacity,
	keepEverythingArchivePolicy,
	minimumRollingArchiveBytes,
	rollingArchivePolicy,
} from "@ts-drp/storage";
import fc from "fast-check";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Creator, type Epoch, GENESIS, OBJECT, SMALL, stored, verifyKept } from "./fixtures/rolling-archive/epochs.js";
import { createBrowserArchiveStorage } from "../packages/storage-browser/src/archive.js";
import { createNodeArchiveStorage } from "../packages/storage-node/src/archive.js";

// The two shipped archive stores when their budget is used up: they delete their oldest epochs, or keep everything
// and say clearly that the disk is full.

const MINIMUM = minimumRollingArchiveBytes(SMALL);
const EPOCH: Epoch = { segments: [2], chunkBytes: 200 };
const LARGE: Epoch = { segments: [3, 1], chunkBytes: 900 };
const scratch: string[] = [];
const owners = new Set<ArchiveStorage>();
let names = 0;

interface Host {
	open(policy: ArchiveRetentionPolicy): Promise<ArchiveStorage>;
	/** The rows' own sizes, read behind the store's back. */
	charges(): Promise<{ bytes: number; metadata: number; artifacts: number; index: number }>;
}
const track = (store: ArchiveStorage): ArchiveStorage => {
	owners.add(store);
	return store;
};
const nodeFile = (): string => {
	const directory = mkdtempSync(join(tmpdir(), "rolling-archive-"));
	scratch.push(directory);
	return join(directory, "archive.sqlite");
};
const openNode = (filename: string, policy: ArchiveRetentionPolicy): ArchiveStorage =>
	track(
		createNodeArchiveStorage({
			filename,
			initialization: existsSync(filename) ? "reopen" : "create",
			objectId: OBJECT,
			pinnedGenesisAnchorDigest: GENESIS,
			...policy,
		})
	);
function nodeHost(filename = nodeFile()): Host {
	return {
		open: async (policy): Promise<ArchiveStorage> => Promise.resolve(openNode(filename, policy)),
		charges: (): ReturnType<Host["charges"]> => {
			const database = new DatabaseSync(filename, { readOnly: true });
			const row = database
				.prepare(
					"SELECT (SELECT coalesce(sum(length(bytes)),0) FROM archive_artifacts) AS bytes, (SELECT coalesce(sum(length(ref_bytes)),0) FROM archive_artifacts) AS metadata, (SELECT count(*) FROM archive_artifacts) AS artifacts, (SELECT coalesce(sum(charge),0) FROM archive_leaves)+(SELECT coalesce(sum(charge),0) FROM archive_nodes) AS idx"
				)
				.get() as Record<string, number>;
			database.close();
			return Promise.resolve({
				bytes: row.bytes,
				metadata: row.metadata,
				artifacts: row.artifacts,
				index: row.idx,
			});
		},
	};
}
function browserHost(databaseName = `rolling-archive-${names++}`): Host {
	let created = false;
	return {
		open: async (policy): Promise<ArchiveStorage> => {
			const store = await createBrowserArchiveStorage({
				databaseName,
				initialization: created ? "reopen" : "create",
				objectId: OBJECT,
				pinnedGenesisAnchorDigest: GENESIS,
				...policy,
			});
			created = true;
			return track(store);
		},
		charges: async (): ReturnType<Host["charges"]> => {
			const answer = <T>(request: IDBRequest<T>): Promise<T> =>
				new Promise((resolve, reject) => {
					request.onsuccess = (): void => resolve(request.result);
					request.onerror = (): void => reject(request.error as Error);
				});
			const database = await answer(indexedDB.open(databaseName));
			const all = async (name: string): Promise<Record<string, never>[]> =>
				answer(database.transaction(name).objectStore(name).getAll());
			const artifacts = (await all("archive_artifacts")) as unknown as { bytes: Uint8Array; refBytes: Uint8Array }[];
			const index = [...(await all("archive_leaves")), ...(await all("archive_nodes"))] as { charge: number }[];
			database.close();
			return {
				bytes: artifacts.reduce((total, row) => total + row.bytes.byteLength, 0),
				metadata: artifacts.reduce((total, row) => total + row.refBytes.byteLength, 0),
				artifacts: artifacts.length,
				index: index.reduce((total, row) => total + row.charge, 0),
			};
		},
	};
}
const HOSTS = [
	["Node", nodeHost],
	["browser", browserHost],
] as const;
const refusal = (work: Promise<unknown>): Promise<string> =>
	work.then(
		() => "ok",
		(error: unknown) => (error as { code?: string }).code ?? String(error)
	);

/** Every rule of the bookkeeping, against what is really stored. */
async function verify(host: Host, store: ArchiveStorage, policy: ArchiveRetentionPolicy): Promise<void> {
	const status = await verifyKept(store);
	const { capacityPromise, pending } = status;
	const free = freeArchiveCapacity(
		{
			...status,
			capacityPromise,
			pending: pending === null ? null : { reservedBytes: status.reservedAppendBytes, reservedArtifacts: 0 },
		},
		policy.capacity
	);
	expect(free.bytes, "stored and reserved fit the budget").toBeGreaterThanOrEqual(0);
	expect(free.artifacts).toBeGreaterThanOrEqual(0);
	expect(await host.charges(), "the totals are what is stored").toEqual({
		bytes: status.storedArtifactBytes,
		metadata: status.storedArtifactMetadataBytes,
		artifacts: status.storedArtifacts,
		index: status.storedIndexMetadataBytes,
	});
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const store of owners) await store.close().catch(() => undefined);
	owners.clear();
	for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe.each(HOSTS)("the %s archive store", (_name, createHost) => {
	it("goes on far past its budget and keeps the newest epochs, each provable", async () => {
		const policy = rollingArchivePolicy(SMALL, MINIMUM);
		const host = createHost();
		let store = await host.open(policy);
		const creator = new Creator();
		for (let epoch = 0; epoch < 240; epoch++) {
			await creator.reserve(store, EPOCH, EPOCH);
			await creator.close(store, EPOCH);
			await store.trim();
			if (epoch % 60 === 59) {
				await verify(host, store, policy);
				await store.close();
				store = await host.open(policy);
			}
		}
		const { kept, position } = await store.inspect();
		expect(position.size).toBe(240);
		expect(kept.firstLeafIndex).toBeGreaterThan(150);
		expect(position.size - kept.firstLeafIndex).toBeGreaterThan(5);
	}, 240_000);

	it("stops at its limit when it must keep everything, and goes on once it may delete", async () => {
		const { capacity } = rollingArchivePolicy(SMALL, MINIMUM);
		const host = createHost();
		let store = await host.open({ capacity, whenFull: "refuse" });
		const creator = new Creator();
		const next = async (): Promise<void> => {
			await creator.reserve(store, EPOCH, EPOCH);
			await creator.close(store, EPOCH);
		};
		let answer = "ok";
		while (answer === "ok") answer = await refusal(next());
		expect(answer).toBe("ARCHIVE_CAPACITY");
		expect(await store.trim()).toMatchObject({ deletedSegments: 0, more: false });
		await store.close();
		const stuckAt = creator.epoch;
		const policy = rollingArchivePolicy(SMALL, MINIMUM);
		store = await host.open(policy);
		for (let turn = 0; turn < 20; turn++) await next();
		expect(creator.epoch).toBe(stuckAt + 20);
		await verify(host, store, policy);
	}, 240_000);

	it("moves to another budget at a reopen, and refuses one that would lose history it must keep", async () => {
		const host = createHost();
		const everything = keepEverythingArchivePolicy(SMALL);
		let store = await host.open(everything);
		const creator = new Creator();
		for (let epoch = 0; epoch < 60; epoch++) {
			await creator.reserve(store, EPOCH, EPOCH);
			await creator.close(store, EPOCH);
		}
		expect((await store.inspect()).kept.firstLeafIndex).toBe(0);
		await store.close();
		const small = rollingArchivePolicy(SMALL, MINIMUM);
		expect(await refusal(host.open({ ...small, whenFull: "refuse" }))).toBe("ARCHIVE_CAPACITY");
		// The refused reopen changed nothing.
		store = await host.open(everything);
		expect((await verifyKept(store)).kept.firstLeafIndex).toBe(0);
		await store.close();
		store = await host.open(small);
		await verify(host, store, small);
		const { firstLeafIndex } = (await store.inspect()).kept;
		expect(firstLeafIndex).toBeGreaterThan(0);
		await store.close();
		store = await host.open(everything);
		await creator.reserve(store, EPOCH, EPOCH);
		await creator.close(store, EPOCH);
		expect((await verifyKept(store)).kept.firstLeafIndex).toBe(firstLeafIndex);
	}, 240_000);

	it("deletes nothing under an open reader, and right after it", async () => {
		const policy = rollingArchivePolicy(SMALL, MINIMUM);
		const host = createHost();
		const store = await host.open(policy);
		const creator = new Creator();
		let wanted = false;
		while (!wanted) {
			await creator.reserve(store, EPOCH, EPOCH);
			await creator.close(store, EPOCH);
			const status = await store.inspect();
			wanted = freeArchiveCapacity({ ...status, pending: null }, policy.capacity).bytes < MINIMUM / 16;
		}
		const { position, kept } = await store.inspect();
		const read = await store.acquireRead(position);
		const trimming = refusal(store.trim());
		const [oldest] = await read.readIndexPage({ afterLeafIndex: null, limit: 1 });
		expect(oldest?.leafIndex).toBe(kept.firstLeafIndex);
		await read.release();
		expect(await trimming).toBe("ok");
		expect((await verifyKept(store)).kept.firstLeafIndex).toBeGreaterThan(kept.firstLeafIndex);
	}, 240_000);

	it("a write and the next reader wait for the open reader, whose operations overtake them, in the order they came", async () => {
		const store = await createHost().open(rollingArchivePolicy(SMALL, MINIMUM));
		const creator = new Creator();
		await creator.reserve(store, EPOCH, EPOCH);
		await creator.close(store, EPOCH);
		const { position } = await store.inspect();
		const first = await store.acquireRead(position);
		const order: string[] = [];
		const note = async (name: string, work: Promise<unknown>): Promise<void> => {
			order.push(`${name} ${await refusal(work)}`);
		};
		const queuedBefore = note("read queued before", first.readIndexFrontier());
		const write = note("write", store.reserveCapacity(creator.declaration(position, EPOCH, EPOCH)));
		const later = note("later", store.inspect());
		const second = store.acquireRead(position);
		const last = note("last", store.inspect());
		await queuedBefore;
		await note("read during", first.readIndexPage({ afterLeafIndex: null, limit: 1 }));
		// Longer than a machine under load needs for a page.
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		await note("read later", first.readIndexFrontier());
		await first.release();
		const next = await second;
		await note("next reader", next.readIndexFrontier());
		await next.release();
		await Promise.all([write, later, last]);
		expect(order.filter((name) => name !== "last ok")).toEqual([
			"read queued before ok",
			"read during ok",
			"read later ok",
			"write ok",
			"later ok",
			"next reader ok",
		]);
	}, 60_000);

	it("closing refuses a write that waits for a reader at once; a reader never released does not hold it for ever", async () => {
		const host = createHost();
		const policy = rollingArchivePolicy(SMALL, MINIMUM);
		let store = await host.open(policy);
		const creator = new Creator();
		const reader = await store.acquireRead((await store.inspect()).position);
		expect(await refusal(creator.reserve(store, EPOCH, EPOCH))).toBe("ARCHIVE_BUSY");
		const waiting = refusal(creator.reserve(store, EPOCH, EPOCH));
		await new Promise((resolve) => setTimeout(resolve, 50));
		const started = performance.now();
		await store.close();
		expect(await waiting).toBe("ARCHIVE_CLOSED");
		expect(performance.now() - started).toBeLessThan(5_000);
		await reader.release();
		store = await host.open(policy);
		await creator.reserve(store, EPOCH, EPOCH);
		await creator.close(store, EPOCH);
		await verify(host, store, policy);
	}, 60_000);

	it("keeps its books right through any history (property)", async () => {
		const epoch = fc.record({
			segments: fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 1, maxLength: 2 }),
			chunkBytes: fc.integer({ min: 8, max: 900 }),
		});
		const step = fc.oneof(
			{ weight: 6, arbitrary: fc.record({ kind: fc.constant("epoch" as const), epoch, next: epoch }) },
			{ weight: 2, arbitrary: fc.record({ kind: fc.constant("trim" as const) }) },
			{ weight: 1, arbitrary: fc.record({ kind: fc.constant("reopen" as const), extra: fc.nat(30_000) }) },
			{ weight: 1, arbitrary: fc.record({ kind: fc.constant("everything" as const) }) }
		);
		await fc.assert(
			fc.asyncProperty(fc.array(step, { minLength: 10, maxLength: 60 }), async (steps) => {
				const host = createHost();
				let policy = rollingArchivePolicy(SMALL, MINIMUM);
				let store = await host.open(policy);
				const creator = new Creator();
				let promised: Epoch = { segments: [1, 1], chunkBytes: 900 };
				for (const at of steps) {
					if (at.kind === "epoch") {
						const before = (await store.inspect()).kept.firstLeafIndex;
						await creator.reserve(store, promised, at.next);
						// What was reserved stays reserved through a deletion.
						const promise = (await store.inspect()).capacityPromise;
						await store.trim();
						expect((await store.inspect()).capacityPromise).toEqual(promise);
						const fitting =
							at.epoch.segments.length <= promised.segments.length && at.epoch.chunkBytes <= promised.chunkBytes;
						await creator.close(store, fitting ? at.epoch : promised);
						promised = at.next;
						const after = (await store.inspect()).kept.firstLeafIndex;
						expect(after).toBeGreaterThanOrEqual(before);
						if (policy.whenFull === "refuse") expect(after).toBe(before);
					} else if (at.kind === "trim") await store.trim();
					else {
						await store.close();
						policy =
							at.kind === "everything"
								? keepEverythingArchivePolicy(SMALL)
								: rollingArchivePolicy(SMALL, MINIMUM + at.extra);
						store = await host.open(policy);
					}
					await verify(host, store, policy);
				}
				await store.close();
			}),
			{ numRuns: Number(process.env.ROLLING_ARCHIVE_RUNS ?? 10) }
		);
	}, 300_000);
});

it("both stores delete the same epochs", async () => {
	const policy = rollingArchivePolicy(SMALL, MINIMUM);
	const stores = [await nodeHost().open(policy), await browserHost().open(policy)];
	const statuses = [];
	for (const store of stores) {
		const creator = new Creator();
		for (let epoch = 0; epoch < 70; epoch++) {
			const shape = epoch % 7 === 0 ? LARGE : EPOCH;
			await creator.reserve(store, shape, (epoch + 1) % 7 === 0 ? LARGE : EPOCH);
			await creator.close(store, shape);
			await store.trim();
		}
		statuses.push(await store.inspect());
	}
	expect(statuses[1]).toEqual(statuses[0]);
	expect(statuses[0]?.kept.firstLeafIndex).toBeGreaterThan(0);
}, 240_000);

it("a budget too small to always go on is refused when it is chosen, and the smallest one opens", async () => {
	// Whatever one append may hold: the artifact count follows the budget and never asks for a larger one.
	for (const maxAppendArtifacts of [SMALL.maxAppendArtifacts, 1024]) {
		const limits = { ...SMALL, maxAppendArtifacts };
		await openNode(nodeFile(), rollingArchivePolicy(limits, MINIMUM)).close();
		await (await browserHost().open(rollingArchivePolicy(limits, MINIMUM))).close();
	}
	expect(() => rollingArchivePolicy(SMALL, MINIMUM - 1)).toThrow(RangeError);
	expect(() =>
		openNode(nodeFile(), {
			...rollingArchivePolicy(SMALL, MINIMUM),
			capacity: { ...SMALL, maxTotalEncodedBytes: MINIMUM - 1, maxArtifacts: 1000 },
		})
	).toThrow("ARCHIVE_CAPACITY");
});

describe("a process killed at any point of a deletion", () => {
	it("leaves a Node archive that opens, verifies and goes on", async () => {
		const policy = rollingArchivePolicy(SMALL, MINIMUM);
		const file = nodeFile();
		const store = openNode(file, policy);
		const creator = new Creator();
		const images: string[] = [];
		let recording = false;
		// What a process killed right here would leave on disk.
		const image = (): void => {
			if (!recording) return;
			const target = nodeFile();
			copyFileSync(file, target);
			if (existsSync(`${file}-wal`)) copyFileSync(`${file}-wal`, `${target}-wal`);
			images.push(target);
		};
		const exec = DatabaseSync.prototype.exec;
		vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
			if (sql === "COMMIT") image();
			Reflect.apply(exec, this, [sql]);
			if (sql === "COMMIT") image();
		});
		for (let epoch = 0; epoch < 40; epoch++) {
			await creator.reserve(store, EPOCH, EPOCH);
			await creator.close(store, EPOCH);
		}
		// One whole message, close and background deletion, with reservations that must delete inline too.
		const from = (await store.inspect()).kept.firstLeafIndex;
		recording = true;
		await creator.reserve(store, EPOCH, LARGE);
		await store.trim();
		const during = Object.assign(new Creator(), creator);
		await creator.close(store, EPOCH);
		await store.trim();
		recording = false;
		expect((await store.inspect()).kept.firstLeafIndex).toBeGreaterThan(from);
		expect(images.length).toBeGreaterThan(20);
		const seen = new Set<number>();
		for (const target of images) {
			const revived = openNode(target, policy);
			const found = await verifyKept(revived);
			seen.add(found.kept.firstLeafIndex);
			// The close that was cut short, or had just completed, is completed; then the room goes on.
			const again = Object.assign(new Creator(), during);
			if (found.position.size === again.accumulator.size) await again.reserve(revived, EPOCH, LARGE);
			await again.close(revived, EPOCH);
			for (let turn = 0; turn < 3; turn++) {
				await again.reserve(revived, EPOCH, LARGE);
				await again.close(revived, EPOCH);
				await revived.trim();
			}
			await verify(nodeHost(target), revived, policy);
			await revived.close();
		}
		expect(seen.size, "images from before and after a deletion").toBeGreaterThan(1);
	}, 240_000);

	it("leaves a browser archive that opens, verifies and goes on", async () => {
		const policy = rollingArchivePolicy(SMALL, MINIMUM);
		const host = browserHost();
		let store = await host.open(policy);
		const creator = new Creator();
		for (let epoch = 0; epoch < 40; epoch++) {
			await creator.reserve(store, EPOCH, EPOCH);
			await creator.close(store, EPOCH);
		}
		const before = await store.inspect();
		// A killed tab aborts the open transaction: cut the deletion short at each of its deletes in turn.
		const remove = IDBObjectStore.prototype.delete;
		let cuts = 0;
		for (let cutAt = 1; ; cutAt++) {
			let deletes = 0;
			const spy = vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(function (
				this: IDBObjectStore,
				key: IDBValidKey | IDBKeyRange
			) {
				const request = Reflect.apply(remove, this, [key]);
				if (++deletes === cutAt) this.transaction.abort();
				return request;
			});
			const answer = await refusal(store.trim());
			spy.mockRestore();
			if (answer === "ok" && deletes < cutAt) break;
			cuts++;
			await store.close();
			store = await host.open(policy);
			expect(await store.inspect(), `cut at delete ${cutAt}`).toEqual(before);
			await verify(host, store, policy);
		}
		expect(cuts, "every row of the epoch, one at a time").toBeGreaterThanOrEqual(5);
		expect((await store.inspect()).kept.firstLeafIndex).toBeGreaterThan(before.kept.firstLeafIndex);
		await creator.reserve(store, EPOCH, LARGE);
		await creator.close(store, EPOCH);
		await verify(host, store, policy);
	}, 240_000);
});

describe("a full disk", () => {
	/** SQLite itself refuses to grow the file past this many pages, as it does on a full disk. */
	function limitNodeDisk(): (pages: number) => void {
		const connections = new Set<DatabaseSync>();
		const exec = DatabaseSync.prototype.exec;
		vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
			connections.add(this);
			Reflect.apply(exec, this, [sql]);
		});
		return (pages) => {
			for (const connection of connections)
				try {
					Reflect.apply(exec, connection, [`PRAGMA max_page_count=${pages}`]);
				} catch {
					/* A connection closed meanwhile. */
				}
		};
	}
	/** Ends a transaction that stores more than the quota with the browser's own quota error. */
	function limitBrowserDisk(): (rows: number) => void {
		let quota = Number.POSITIVE_INFINITY;
		const add = IDBObjectStore.prototype.add;
		vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore, value: unknown) {
			const request = Reflect.apply(add, this, [value]);
			const count = this.count();
			count.onsuccess = (): void => {
				if (this.name === "archive_artifacts" && count.result > quota)
					(this.transaction as unknown as { _abort(name: string): void })._abort("QuotaExceededError");
			};
			return request;
		});
		return (rows) => (quota = rows);
	}
	const DISKS = [
		["Node", nodeHost, limitNodeDisk, 28, 1_000_000],
		["browser", browserHost, limitBrowserDisk, 80, Number.POSITIVE_INFINITY],
	] as const;

	it.each(DISKS)(
		"%s: a rolling archive deletes its oldest epochs and goes on",
		async (_name, host, limit, full) => {
			const setDisk = limit();
			const policy = rollingArchivePolicy(SMALL, 4 * MINIMUM);
			const store = await host().open(policy);
			setDisk(full);
			const creator = new Creator();
			for (let epoch = 0; epoch < 120; epoch++) {
				await creator.reserve(store, EPOCH, EPOCH);
				await creator.close(store, EPOCH);
			}
			const status = await verifyKept(store);
			expect(stored(status), "the budget was never reached").toBeLessThan(2 * MINIMUM);
			expect(status.kept.firstLeafIndex).toBeGreaterThan(60);
			expect(status.position.size - status.kept.firstLeafIndex, "most of what fits is kept").toBeGreaterThan(8);
		},
		60_000
	);

	it.each(DISKS)(
		"%s: keeping everything refuses clearly, and recovers with the space",
		async (_name, host, limit, full, roomy) => {
			const setDisk = limit();
			const store = await host().open(keepEverythingArchivePolicy(SMALL));
			setDisk(full);
			const creator = new Creator();
			const next = async (): Promise<void> => {
				await creator.reserve(store, EPOCH, EPOCH);
				await creator.close(store, EPOCH);
			};
			let answer = "ok";
			while (answer === "ok") answer = await refusal(next());
			expect(answer).toBe("ARCHIVE_DISK_FULL");
			expect(await refusal(next())).toBe("ARCHIVE_DISK_FULL");
			expect((await verifyKept(store)).kept.firstLeafIndex).toBe(0);
			setDisk(roomy);
			const at = creator.epoch;
			for (let turn = 0; turn < 5; turn++) await next();
			expect(creator.epoch).toBe(at + 5);
			expect((await verifyKept(store)).kept.firstLeafIndex).toBe(0);
		},
		60_000
	);

	it("a disk that others filled does not cost the whole history", async () => {
		const policy = rollingArchivePolicy(SMALL, 4 * MINIMUM);
		const store = await browserHost().open(policy);
		const creator = new Creator();
		for (let epoch = 0; epoch < 64; epoch++) {
			await creator.reserve(store, EPOCH, EPOCH);
			await creator.close(store, EPOCH);
		}
		await creator.reserve(store, EPOCH, EPOCH);
		const add = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore) {
			throw new DOMException("the disk is full", "QuotaExceededError");
		});
		for (let attempt = 0; attempt < 10; attempt++)
			expect(await refusal(creator.close(store, EPOCH))).toBe("ARCHIVE_DISK_FULL");
		expect((await store.inspect()).kept.firstLeafIndex).toBeLessThanOrEqual(16);
		add.mockRestore();
		await creator.close(store, EPOCH);
		await verifyKept(store);
	}, 240_000);
});
