import { encodeCanonical } from "@ts-drp/canonical";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";

import { openNodeShippingChatArchiveStore } from "../examples/chat/src/v3-chat-archive-sqlite.js";
import {
	openBrowserShippingChatArchiveStore,
	openShippingChatLocalArchive,
	SHIPPING_CHAT_ARCHIVE_DEFAULT_BOUND,
	shippingChatArchiveDatabaseName,
	type ShippingChatArchiveStore,
	shippingChatDisplayOrder,
	shippingChatHistory,
} from "../examples/chat/src/v3-chat-archive.js";
import type { ShippingChatMessage } from "../examples/chat/src/v3-chat-message.js";

// Track W: the Chat device archive. Each device keeps the messages its room projection has shown
// in its own store, outside room storage, bounded, written after the projection callback in a
// later task, never read by the room. Stored bytes are untrusted and only displayed.

const directories: string[] = [];
afterAll(() => {
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});
function temporary(): string {
	const directory = mkdtempSync(join(tmpdir(), "chat-local-archive-"));
	directories.push(directory);
	return directory;
}
const A = "a".repeat(64);
const B = "b".repeat(64);
const T = 1_791_662_400_000;
const message = (author: string, id: string, text = `text of ${id}`, time = T): ShippingChatMessage =>
	Object.freeze({ author, clientOperationId: id, displayTimeMs: time, text });
const identity = (value: Readonly<{ author: string; clientOperationId: string }>): string =>
	`${value.author}\u0000${value.clientOperationId}`;
const size = (value: ShippingChatMessage): number => encodeCanonical(value).byteLength;

/** Counts the store's transactions; forwards everything unchanged. */
function counted(store: ShippingChatArchiveStore): {
	store: ShippingChatArchiveStore;
	calls: { load: number; commit: number };
} {
	const calls = { load: 0, commit: 0 };
	const wrapped: ShippingChatArchiveStore = {
		load: () => {
			calls.load++;
			return store.load();
		},
		commit: (append, remove) => {
			calls.commit++;
			return store.commit(append, remove);
		},
		close: () => store.close(),
	};
	return { store: wrapped, calls };
}

describe("Track W: Chat's device archive", () => {
	it("records each message the projection shows once, in the order first seen, with that projection's epoch", async () => {
		const file = join(temporary(), "archive.sqlite");
		const archive = await openShippingChatLocalArchive({ store: openNodeShippingChatArchiveStore(file) });
		const [m1, m2, m3] = [message(A, "one"), message(B, "two"), message(A, "three")];
		archive.observe({ messages: [m1, m2], epoch: 3 });
		await archive.flush();
		// m1 left the window; the archive keeps it.
		archive.observe({ messages: [m2, m3], epoch: 4 });
		await archive.flush();
		expect(archive.records().map((row) => [identity(row), row.epoch])).toEqual([
			[identity(m1), 3],
			[identity(m2), 3],
			[identity(m3), 4],
		]);
		expect(archive.records().map((row) => row.text)).toEqual([m1.text, m2.text, m3.text]);
		expect(archive.stats()).toMatchObject({ messages: 3, bytes: size(m1) + size(m2) + size(m3) });
		await archive.close();
	});

	it.each(["sqlite", "indexeddb"] as const)(
		"retains the same suffix after opposite arrival orders and a shared lane projection (%s)",
		async (backend) => {
			await import("fake-indexeddb/auto");
			const left = message(A, "left", "left", Number.MAX_SAFE_INTEGER);
			const right = message(B, "right", "right", 0);
			const next = message(A, "next");
			const last = message(B, "last");
			for (const initial of [
				[left, right],
				[right, left],
			]) {
				const path = join(temporary(), "order.sqlite");
				const open = async (): ReturnType<typeof openShippingChatLocalArchive> =>
					openShippingChatLocalArchive({
						store:
							backend === "sqlite"
								? openNodeShippingChatArchiveStore(path)
								: await openBrowserShippingChatArchiveStore(path),
						bound: { maxMessages: 3, maxBytes: 1_048_576 },
					});
				const archive = await open();
				// A peer sees its own send first. A checkpoint later reconciles the two lanes.
				archive.observe({ messages: initial, seq: 3, epoch: 1 });
				await archive.flush();
				archive.observe({ messages: [left, right, next], seq: 4, epoch: 2 });
				await archive.flush();
				expect(archive.records().map((row) => [row.clientOperationId, row.epoch])).toEqual([
					["left", 1],
					["right", 1],
					["next", 2],
				]);
				const writes = archive.stats().transactions;
				archive.observe({ messages: [left, right, next], seq: 4, epoch: 2 });
				await archive.close();
				expect(archive.stats().transactions).toBe(writes);

				// Both disputed rows have left the window. Eviction must use the persisted order.
				const reopened = await open();
				reopened.observe({ messages: [next, last], seq: 5, epoch: 3 });
				await reopened.flush();
				expect(reopened.records().map(identity)).toEqual([right, next, last].map(identity));
				expect(reopened.stats()).toMatchObject({ messages: 3, evicted: 1, invalidRows: 0 });
				await reopened.close();
			}
		}
	);

	it("reorders a late row before byte eviction and retains its tombstone across reopen", async () => {
		const file = join(temporary(), "order-bytes.sqlite");
		const first = message(B, "first");
		const second = message(A, "second");
		const third = message(B, "third");
		const bound = { maxMessages: 100, maxBytes: size(second) + size(third) };
		const archive = await openShippingChatLocalArchive({ store: openNodeShippingChatArchiveStore(file), bound });
		archive.observe({ messages: [second, third], seq: 3 });
		await archive.flush();
		archive.observe({ messages: [first, second, third], seq: 4 });
		await archive.close();
		const reopened = await openShippingChatLocalArchive({ store: openNodeShippingChatArchiveStore(file), bound });
		reopened.observe({ messages: [first, second, third], seq: 4 });
		await reopened.flush();
		expect(reopened.records().map(identity)).toEqual([second, third].map(identity));
		expect(reopened.stats()).toMatchObject({ bytes: bound.maxBytes, appended: 0, transactions: 0, invalidRows: 0 });
		await reopened.close();
	});

	it("evicts the same two rows at the default 2,000-message boundary after a late checkpoint", async () => {
		const messages = Array.from({ length: 2002 }, (_, i) => message(i % 2 === 0 ? A : B, String(i)));
		const archive = await openShippingChatLocalArchive({
			store: openNodeShippingChatArchiveStore(join(temporary(), "boundary.sqlite")),
		});
		archive.observe({ messages: messages.slice(0, 4).reverse(), seq: 5 });
		await archive.flush();
		for (let i = 0; i < messages.length; i += 100) {
			const window = messages.slice(i, i + 100);
			archive.observe({ messages: window, seq: i + window.length + 1 });
			await archive.flush();
		}
		expect(archive.records().map(identity)).toEqual(messages.slice(2).map(identity));
		expect(archive.stats()).toMatchObject({ messages: 2000, appended: 2002, evicted: 2 });
		await archive.close();
	});

	it("retries a failed slot swap without dropping a message or changing the durable order prematurely", async () => {
		const file = join(temporary(), "retry.sqlite");
		const store = openNodeShippingChatArchiveStore(file);
		let fail = false;
		const archive = await openShippingChatLocalArchive({
			store: {
				...store,
				commit(append, remove): Promise<void> {
					if (fail) return Promise.reject(new Error("commit refused"));
					return store.commit(append, remove);
				},
			},
			schedule: () => undefined,
		});
		const first = message(A, "first");
		const second = message(B, "second");
		archive.observe({ messages: [second, first], seq: 3 });
		await archive.flush();
		fail = true;
		archive.observe({ messages: [first, second], seq: 3 });
		await expect(archive.flush()).rejects.toThrow("commit refused");
		expect(archive.records().map(identity)).toEqual([second, first].map(identity));
		fail = false;
		await archive.flush();
		expect(archive.stats()).toMatchObject({ failures: 1, transactions: 2, appended: 2 });
		await archive.close();
		const reopened = await openShippingChatLocalArchive({ store: openNodeShippingChatArchiveStore(file) });
		expect(reopened.records().map(identity)).toEqual([first, second].map(identity));
		await reopened.close();
	});

	it("observing does no store work and reads no message until a later task, and one flush is one transaction", async () => {
		const { store, calls } = counted(openNodeShippingChatArchiveStore(join(temporary(), "archive.sqlite")));
		const archive = await openShippingChatLocalArchive({ store });
		expect(calls).toEqual({ load: 1, commit: 0 });
		let reads = 0;
		const rows = [message(A, "one"), message(A, "two")];
		const projection = {
			epoch: 1,
			get messages(): ShippingChatMessage[] {
				reads++;
				return rows;
			},
		};
		for (let index = 0; index < 100; index++) archive.observe(projection);
		expect({ reads, commits: calls.commit }).toEqual({ reads: 0, commits: 0 });
		await new Promise((resolve) => setTimeout(resolve, 0));
		await archive.flush();
		expect(calls.commit).toBe(1);
		expect(archive.records()).toHaveLength(2);
		// Nothing new: no transaction.
		archive.observe(projection);
		await archive.flush();
		expect(calls.commit).toBe(1);
		await archive.close();
	});

	it("keeps its bound by count and by bytes, dropping the oldest first; the default is 2,000 messages or 1 MiB", async () => {
		expect(SHIPPING_CHAT_ARCHIVE_DEFAULT_BOUND).toEqual({ maxMessages: 2000, maxBytes: 1_048_576 });
		const rows = Array.from({ length: 8 }, (_, index) => message(A, `m-${index}`, "same length text"));
		const byCount = await openShippingChatLocalArchive({
			store: openNodeShippingChatArchiveStore(join(temporary(), "count.sqlite")),
			bound: { maxMessages: 5, maxBytes: 1_048_576 },
		});
		// A growing window observed many times before one write (only the latest projection is kept).
		for (let index = 1; index <= rows.length; index++) byCount.observe({ messages: rows.slice(0, index), epoch: 1 });
		await byCount.flush();
		expect(byCount.records().map(identity)).toEqual(rows.slice(3).map(identity));
		await byCount.close();
		const byBytes = await openShippingChatLocalArchive({
			store: openNodeShippingChatArchiveStore(join(temporary(), "bytes.sqlite")),
			bound: { maxMessages: 100, maxBytes: 3 * size(rows[0]) },
		});
		for (const row of rows) {
			byBytes.observe({ messages: [row], epoch: 1 });
			await byBytes.flush();
		}
		expect(byBytes.records().map(identity)).toEqual(rows.slice(5).map(identity));
		expect(byBytes.stats().bytes).toBe(3 * size(rows[0]));
		await byBytes.close();
	});

	it("survives a reopen on the Node SQLite store and on the IndexedDB store, and keeps counting on", async () => {
		await import("fake-indexeddb/auto");
		const file = join(temporary(), "archive.sqlite");
		const name = shippingChatArchiveDatabaseName("creator:reopen-object", A);
		const stores = [
			(): ShippingChatArchiveStore => openNodeShippingChatArchiveStore(file),
			(): Promise<ShippingChatArchiveStore> => openBrowserShippingChatArchiveStore(name),
		] as const;
		for (const open of stores) {
			const first = await openShippingChatLocalArchive({ store: await open() });
			first.observe({ messages: [message(A, "one"), message(B, "two")], epoch: 5 });
			await first.close();
			const second = await openShippingChatLocalArchive({ store: await open() });
			expect(second.records().map((row) => [identity(row), row.epoch, row.seq])).toEqual([
				[identity(message(A, "one")), 5, 1],
				[identity(message(B, "two")), 5, 2],
			]);
			second.observe({ messages: [message(B, "two"), message(A, "three")], epoch: 6 });
			await second.flush();
			expect(second.records().map((row) => [identity(row), row.seq])).toEqual([
				[identity(message(A, "one")), 1],
				[identity(message(B, "two")), 2],
				[identity(message(A, "three")), 3],
			]);
			await second.close();
		}
	});

	it("discarding (a crash) loses only unwritten work; the next projection writes it again", async () => {
		const file = join(temporary(), "archive.sqlite");
		const archive = await openShippingChatLocalArchive({
			store: openNodeShippingChatArchiveStore(file),
			schedule: () => undefined,
		});
		archive.observe({ messages: [message(A, "kept")], epoch: 1 });
		await archive.flush();
		archive.observe({ messages: [message(A, "kept"), message(A, "admitted")], epoch: 1 });
		await archive.discard();
		const reopened = await openShippingChatLocalArchive({ store: openNodeShippingChatArchiveStore(file) });
		expect(reopened.records().map(identity)).toEqual([identity(message(A, "kept"))]);
		reopened.observe({ messages: [message(A, "kept"), message(A, "admitted")], epoch: 1 });
		await reopened.flush();
		expect(reopened.records().map(identity)).toEqual([identity(message(A, "kept")), identity(message(A, "admitted"))]);
		await reopened.close();
	});

	it("archives a new message even when an exact retry moved an archived message after it before the write", async () => {
		const archive = await openShippingChatLocalArchive({
			store: openNodeShippingChatArchiveStore(join(temporary(), "archive.sqlite")),
			schedule: () => undefined,
		});
		const [one, two, fresh] = [message(A, "one"), message(B, "two"), message(B, "fresh")];
		archive.observe({ messages: [one, two], epoch: 1 });
		await archive.flush();
		// `fresh` is admitted, then `one` is retried exactly and becomes the window's newest message.
		archive.observe({ messages: [two, fresh, one], epoch: 2 });
		await archive.flush();
		expect(archive.records().map((row) => [identity(row), row.epoch])).toEqual([
			[identity(one), 1],
			[identity(two), 1],
			[identity(fresh), 2],
		]);
		await archive.close();
	});

	it("never archives again a message its bound dropped while the message is still in the window, across a reopen", async () => {
		const file = join(temporary(), "archive.sqlite");
		const bound = { maxMessages: 2, maxBytes: 1_048_576 };
		const [m1, m2, m3, m4] = [message(A, "m1"), message(A, "m2"), message(A, "m3"), message(A, "m4")];
		const first = await openShippingChatLocalArchive({ store: openNodeShippingChatArchiveStore(file), bound });
		first.observe({ messages: [m1, m2, m3], epoch: 1 });
		await first.close();
		const second = await openShippingChatLocalArchive({ store: openNodeShippingChatArchiveStore(file), bound });
		expect(second.records().map(identity)).toEqual([m2, m3].map(identity));
		// m1 is still in the window: the bound dropped it, and it does not come back.
		second.observe({ messages: [m1, m2, m3], epoch: 2 });
		await second.flush();
		expect(second.records().map(identity)).toEqual([m2, m3].map(identity));
		// m1 leaves the window and m4 arrives: m2 is dropped, m1's marker goes.
		second.observe({ messages: [m2, m3, m4], epoch: 3 });
		await second.close();
		const check = new DatabaseSync(file, { readOnly: true });
		try {
			const rows = check.prepare("SELECT key, length(record) AS size FROM messages ORDER BY seq").all();
			const live = rows.filter((row) => Number(row.size) > 0).map((row) => String(row.key).split("/")[1]);
			const markers = rows.filter((row) => Number(row.size) === 0).map((row) => String(row.key).split("/")[1]);
			expect({ live, markers }).toEqual({ live: ["m3", "m4"], markers: ["m2"] });
		} finally {
			check.close();
		}
	});

	it("treats stored bytes as untrusted: a tampered or malformed row is dropped on load, never shown", async () => {
		const file = join(temporary(), "archive.sqlite");
		const archive = await openShippingChatLocalArchive({ store: openNodeShippingChatArchiveStore(file) });
		archive.observe({ messages: [message(A, "one"), message(A, "two"), message(A, "three")], epoch: 1 });
		await archive.close();
		const database = new DatabaseSync(file);
		try {
			// A changed text under the original key, and a row that is not a message at all.
			const tampered = encodeCanonical(message(A, "two", "something else"));
			database.prepare("UPDATE messages SET record=? WHERE seq=2").run(tampered);
			database.prepare("UPDATE messages SET record=? WHERE seq=3").run(new Uint8Array([0xff, 0x00]));
		} finally {
			database.close();
		}
		const reopened = await openShippingChatLocalArchive({ store: openNodeShippingChatArchiveStore(file) });
		expect(reopened.records().map(identity)).toEqual([identity(message(A, "one"))]);
		await reopened.close();
		const check = new DatabaseSync(file, { readOnly: true });
		try {
			expect(
				check
					.prepare("SELECT seq FROM messages ORDER BY seq")
					.all()
					.map((row) => Number(row.seq))
			).toEqual([1]);
		} finally {
			check.close();
		}
	});

	it("reuses immutable archive views but rereads a mutable external record", async () => {
		const archive = await openShippingChatLocalArchive({
			store: openNodeShippingChatArchiveStore(join(temporary(), "immutable.sqlite")),
		});
		archive.observe({ messages: [message(A, "a")] });
		await archive.flush();
		const rows = archive.records();
		const [shown] = shippingChatHistory([], rows);
		expect(Object.isFrozen(shown)).toBe(true);
		expect(shippingChatHistory([], rows)[0]).toBe(shown);
		const mutable = { ...required(rows[0]) };
		expect(shippingChatHistory([], [mutable])[0]).toEqual(shown);
		mutable.text = "edited";
		expect(shippingChatHistory([], [mutable])[0].text).toBe("edited");
		expect(shippingChatHistory(rows, rows)).toEqual([{ ...shown, inWindow: true }]);
		await archive.close();
	});

	it("shows the window and the archive as one history, each message once, the window's copy first", () => {
		const one = message(A, "one", "one", T + 1);
		const two = message(B, "two", "two", T + 2);
		const three = message(A, "three", "three", T);
		const history = shippingChatHistory(
			[two, three],
			[
				{ ...one, key: "k1", seq: 1, epoch: 1, bytes: size(one) },
				{ ...two, key: "k2", seq: 2, epoch: 1, bytes: size(two) },
			]
		);
		// Admitted order is the archive's message the window no longer holds (one), then the window (two,
		// three); A's messages take A's slots in A's display-time order (three, then one), B's stays put.
		expect(history.map(identity)).toEqual([three, two, one].map(identity));
		expect(history.map((row) => row.inWindow)).toEqual([true, true, false]);
	});

	it("orders each author's messages by their signed display time and interleaves authors by admitted order (C1)", () => {
		// A given-back message offered again lands after its author's newer message: admitted order
		// [newer, older], shown in the author's order.
		const older = message(A, "older", "older", T);
		const between = message(B, "between", "between", T + 5);
		const newer = message(A, "newer", "newer", T + 10);
		expect(shippingChatHistory([newer, between, older], []).map(identity)).toEqual(
			[older, between, newer].map(identity)
		);
		expect(shippingChatDisplayOrder([newer, between, older]).map(identity)).toEqual(
			[older, between, newer].map(identity)
		);
	});

	it("preserves the order and returns a separate list when every author is already ordered", () => {
		const admitted = Object.freeze([
			message(A, "a1", "a1", T + 30),
			message(B, "b1", "b1", T),
			message(A, "a2", "a2", T + 30),
			message(B, "b2", "b2", T + 1),
		]);
		const shown = shippingChatDisplayOrder(admitted);
		expect(shown).toEqual(admitted);
		expect(shown).not.toBe(admitted);
	});

	it("a forged or skewed display time reorders only its own author's messages, never another author's", () => {
		const b1 = message(B, "b1", "b1", T + 1);
		const b2 = message(B, "b2", "b2", T + 2);
		const b3 = message(B, "b3", "b3", T + 3);
		// A claims a time before everything (and one far in the future): B's messages keep their slots.
		const early = message(A, "early", "early", 0);
		const late = message(A, "late", "late", Number.MAX_SAFE_INTEGER);
		const admitted = [b1, late, b2, early, b3];
		const shown = shippingChatHistory(admitted, []);
		expect(shown.map(identity)).toEqual([b1, early, b2, late, b3].map(identity));
		// Every slot keeps its admitted author, and B's messages stay in B's admitted order.
		expect(shown.map((row) => row.author)).toEqual(admitted.map((row) => row.author));
		expect(shown.filter((row) => row.author === B).map(identity)).toEqual([b1, b2, b3].map(identity));
		// Equal display times keep admitted order.
		const tie1 = message(A, "tie1", "tie1", T);
		const tie2 = message(A, "tie2", "tie2", T);
		expect(shippingChatDisplayOrder([tie2, tie1]).map(identity)).toEqual([tie2, tie1].map(identity));
	});

	it("lives in its own database, never a room database", () => {
		const name = shippingChatArchiveDatabaseName("creator:object", A);
		expect(name).toMatch(/^ts-drp-chat-archive-v1--[0-9a-f]{64}$/u);
		expect(name.startsWith("ts-drp-v3-chat--")).toBe(false);
		expect(shippingChatArchiveDatabaseName("creator:object", B)).not.toBe(name);
	});

	it.each(["before-commit", "after-commit"] as const)(
		"a SIGKILL %s of an append leaves the old or the new archive, never part of one",
		async (checkpoint) => {
			const file = join(temporary(), "archive.sqlite");
			const stopBatch = 4;
			const batchSize = 25;
			const maxMessages = 60;
			const killed = await new Promise<{ signal: NodeJS.Signals | null; reached: boolean; stderr: string }>(
				(accept, reject) => {
					const child = spawn(
						process.execPath,
						[
							"--import",
							"tsx",
							new URL("./fixtures/chat-rolling-window/archive-crash-child.ts", import.meta.url).pathname,
							file,
							checkpoint,
							String(stopBatch),
							String(batchSize),
							String(maxMessages),
						],
						{ stdio: ["ignore", "ignore", "pipe", "ipc"] }
					);
					let reached = false;
					let stderr = "";
					const watchdog = setTimeout(() => child.kill("SIGKILL"), 60_000);
					child.stderr?.setEncoding("utf8");
					child.stderr?.on("data", (value: string) => {
						stderr += value;
					});
					child.on("message", (value: { kind?: string; batch?: number }) => {
						if (value.kind === "checkpoint" && value.batch === stopBatch) {
							reached = true;
							child.kill("SIGKILL");
						}
					});
					child.once("error", (error) => {
						clearTimeout(watchdog);
						reject(error);
					});
					child.once("close", (_code, signal) => {
						clearTimeout(watchdog);
						accept({ signal, reached, stderr });
					});
				}
			);
			expect(killed, killed.stderr).toMatchObject({ signal: "SIGKILL", reached: true });
			const archive = await openShippingChatLocalArchive({
				store: openNodeShippingChatArchiveStore(file),
				bound: { maxMessages, maxBytes: 64 * 1024 * 1024 },
			});
			const ids = archive.records().map((row) => row.clientOperationId);
			const lastBatch = checkpoint === "before-commit" ? stopBatch - 1 : stopBatch;
			const written = Array.from({ length: lastBatch }, (_, batch) =>
				Array.from({ length: batchSize }, (__, index) => `b${batch + 1}-m${index}`)
			).flat();
			// Old XOR new: exactly the newest `maxMessages` of the committed batches, in order.
			expect(ids).toEqual(written.slice(-maxMessages));
			const seqs = archive.records().map((row) => row.seq);
			expect(seqs).toEqual(seqs.map((_, index) => required(seqs[0]) + index));
			await archive.close();
		},
		120_000
	);
});

function required<Value>(value: Value | undefined): Value {
	if (value === undefined) throw new TypeError("CHAT_ARCHIVE_REQUIRED");
	return value;
}
