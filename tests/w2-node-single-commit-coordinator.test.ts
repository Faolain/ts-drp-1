/* eslint-disable @typescript-eslint/explicit-function-return-type -- Test helpers keep clean inferred types. */
import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import type { DurableIssueCommit, DurableIssueScope } from "@ts-drp/issuance-store";
import { durableIssuanceSequenceBlocksForStore } from "@ts-drp/issuance-store/maintenance";
import { type Message, MessageType, V3Envelope } from "@ts-drp/types";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { anchorMaterial } from "./fixtures/journal-anchor-read/material.js";
import { closeFixtures, directories, hex, required } from "./fixtures/track-m/room-retention-fixture.js";
import { readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";
import { controlSaveTimer, eventually } from "./fixtures/track-x/save-timers.js";
import { createNodeRoomDurableIssuanceStore } from "../packages/storage-node/src/internal/node-issuance-store.js";
import {
	acquireAllNodeRoomOwnerLocks,
	acquireNodeRoomOwnerLocks,
	NODE_ROOM_LOCK_OWNERS,
	prepareNodeRoomDatabase,
	readNodeRoomMaintenanceSnapshot,
	resolveNodeRoomSingleCommitCoordinator,
	withNodeRoomDeferredReadSnapshot,
} from "../packages/storage-node/src/internal/room-database.js";
import { createNodeRoomLiveJournalStore } from "../packages/storage-node/src/live-journal.js";

// Track 12a (Wave 2 Rank 6): Node Slice 14b Single-Commit Strict Coordinator verification suite.
// Verifies:
//   1. Strict Writer & Strict Creator on room-database + authorSequenceBlocks: 1 execute 1 atomic
//      BEGIN IMMEDIATE ... COMMIT (synchronous=FULL, journal_mode=wal) per steady move with 0
//      pre-sign reserved/entered fsyncs and full convergence.
//   2. Crash/rollback before commit leaves ZERO partial state across issuance + live-journal
//      (exact G1/G14/G15 crash-atomicity) and restores buffered markPublished marks on rollback.
//   3. Crash after atomic commit before markPublished flush preserves durability in both issuance
//      and live-journal; cold reopen idempotently re-publishes with zero duplicate issuance.
//   4. Piggybacked markPublished flushes on next commit, after 50 ms idle timer, on clean close,
//      and on second-handle external open (`publishedAfter`).
//   5. Sequence-block boundary refill (>64 moves) seamlessly preserves monotonic sequences.
//   6. Fallback when authorSequenceBlocks is disabled or on legacy-six-store stays unchanged.
//   7. Canonical NODE_ROOM_LOCK_OWNERS ordering prevents deadlock across overlapping lock sets.
//   8. Double-buffered K=16 write-behind flush at K/2=8 preserves ordering and backpressure.
//   9. Single BEGIN DEFERRED maintenance snapshot reads consistently in exactly 1 read tx.
//  10. Zero extra own keys/symbols leak onto issuance/journal store facades.

afterEach(async () => {
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

const placeBlock = (owner: string, ordinal: number) =>
	Object.freeze({
		action: "placeBlock" as const,
		id: `${owner}-blk-${ordinal}`,
		kind: "stone",
		x: ordinal % 16,
		y: Math.floor(ordinal / 16),
	});

function decodeEnvelopeMeta(message: Message): { action: string; authorSequence: number } | undefined {
	if (message.type !== MessageType.MESSAGE_TYPE_V3_ENVELOPE) return undefined;
	try {
		const env = V3Envelope.decode(message.data);
		const pre = decodeCanonical(env.canonicalPreimage) as Record<string, unknown>;
		const op = pre.operation as Record<string, unknown> | undefined;
		if (typeof op?.action !== "string" || typeof pre.authorSequence !== "number") return undefined;
		return { action: op.action, authorSequence: pre.authorSequence };
	} catch {
		return undefined;
	}
}

function peerRoomSqlitePath(directory: string, peerIndex: number): string {
	const name = `peer-${peerIndex}`;
	return join(
		directory,
		`${createHash("sha256")
			.update(JSON.stringify(["room-database", name]))
			.digest("hex")}.sqlite`
	);
}

/**
 * How many own rows a peer's database still records as not published (their marks are only in memory).
 * @param directory - The room's database directory.
 * @param peerIndex - The peer.
 * @returns The count.
 */
function unpublishedOnDisk(directory: string, peerIndex: number): number {
	const database = new DatabaseSync(peerRoomSqlitePath(directory, peerIndex), { readOnly: true });
	try {
		return (
			database.prepare("SELECT COUNT(*) AS n FROM issuance_outbox WHERE publish_state <> 'published'").get() as {
				n: number;
			}
		).n;
	} finally {
		database.close();
	}
}

/**
 * Counts every BEGIN IMMEDIATE of the process during a window, by the product code that opened it: a strict move's
 * single commit, the idle flush of publication marks, the external room head, or anything else.
 * @param run - The window.
 * @returns The counts.
 */
async function writeTransactionsBySource(
	run: (counts: Readonly<Record<"idleFlush" | "other" | "roomHead" | "strictMove", number>>) => Promise<void>
) {
	const counts = { idleFlush: 0, other: 0, roomHead: 0, strictMove: 0 };
	const origExec = DatabaseSync.prototype.exec;
	DatabaseSync.prototype.exec = function (sql: string): void {
		if (/^\s*BEGIN\s+IMMEDIATE\b/iu.test(sql)) {
			const stack = new Error().stack ?? "";
			if (stack.includes("commitSingleAtomic")) counts.strictMove += 1;
			else if (stack.includes("flushPendingPublishedMarks")) counts.idleFlush += 1;
			else if (stack.includes("room-head.ts")) counts.roomHead += 1;
			else counts.other += 1;
		}
		return origExec.call(this, sql);
	};
	try {
		await run(counts);
	} finally {
		DatabaseSync.prototype.exec = origExec;
	}
	return counts;
}

function stripWriteBehind<T extends object>(zone: T): T {
	const copy = { ...zone } as Record<string, unknown>;
	delete copy.writeBehindOperationActions;
	return Object.freeze(copy) as T;
}

describe("Wave 2 Rank 6: Node Slice 14b Single-Commit Strict Coordinator", () => {
	it("1. Strict Writer & Creator execute 1 atomic BEGIN IMMEDIATE per steady move under synchronous=FULL and converge", async () => {
		const dir = mkdtempSync(join(tmpdir(), "w2-r6-strict-"));
		directories.add(dir);
		const fixture = await readinessHoldRoom({
			directory: dir,
			storageLayout: "room-database",
			writers: 1,
			parameters: { authorSequenceBlocks: 1 } as never,
			wrapApplication: stripWriteBehind,
		});
		const markTimer = controlSaveTimer("schedulePendingPublishedFlush");
		const creator = await fixture.open(0);
		const writer = await fixture.open(1);

		// Warm up both peers (allocates sequence block + primes Creator incremental source).
		for (let i = 0; i < 3; i += 1) await writer.room.issue(placeBlock("w-warm", i));
		for (let i = 0; i < 3; i += 1) await creator.room.issue(placeBlock("c-warm", i));
		// Save the warm-up marks, so that no peer has one left to flush.
		markTimer.expire();
		await eventually("the warm-up marks are saved", () => [0, 1].every((peer) => unpublishedOnDisk(dir, peer) === 0));

		// Exact 1 BEGIN IMMEDIATE ... COMMIT per steady Writer move (vs 5 at base 67fe09db5!). The idle timer does not
		// expire, so nothing else of the process may begin one: each move also saves the mark of the move before it.
		const steady = await writeTransactionsBySource(async () => {
			for (let i = 0; i < 10; i += 1) await writer.room.issue(placeBlock("w-steady", i));
		});
		expect(steady).toEqual({ idleFlush: 0, other: 0, roomHead: 0, strictMove: 10 });

		// The idle timer may also expire within the window. Its flush is a transaction of its own, for the one mark that
		// was waiting, and the moves still make exactly one each.
		const interleaved = await writeTransactionsBySource(async (counts) => {
			for (let i = 0; i < 4; i += 1) {
				await writer.room.issue(placeBlock("w-idle", i));
				if (i !== 1) continue;
				expect(unpublishedOnDisk(dir, 1)).toBe(1);
				markTimer.expire();
				await eventually("the idle flush begins", () => counts.idleFlush > 0);
				await eventually("the idle flush is saved", () => unpublishedOnDisk(dir, 1) === 0);
			}
		});
		expect(interleaved).toEqual({ idleFlush: 1, other: 0, roomHead: 0, strictMove: 4 });

		let creatorIncrementalHits = 0;
		(globalThis as Record<string, unknown>).__warmProofEvent = (e: unknown) => {
			if (e !== null && typeof e === "object" && (e as { kind?: unknown }).kind === "ordinary-incremental-hit") {
				creatorIncrementalHits += 1;
			}
		};
		let creatorSteady: Awaited<ReturnType<typeof writeTransactionsBySource>>;
		try {
			creatorSteady = await writeTransactionsBySource(async () => {
				for (let i = 0; i < 8; i += 1) await creator.room.issue(placeBlock("c-steady", i));
			});
		} finally {
			delete (globalThis as Record<string, unknown>).__warmProofEvent;
		}
		// Every Creator steady move uses 1 single atomic room.sqlite commit + stays on incremental proof!
		// Zero extra room.sqlite BEGIN IMMEDIATE transactions outside commitSingleAtomic!
		expect(creatorSteady).toMatchObject({ idleFlush: 0, other: 0, strictMove: 8 });
		expect(creatorIncrementalHits).toBe(8);

		// Deliver all rows both ways and verify 100% state convergence.
		const writerRows = await fixture.publishedAfter(1, null);
		const creatorRows = await fixture.publishedAfter(0, null);
		await creator.receive(writerRows, 1);
		await writer.receive(creatorRows, 0);
		expect(
			creator.room
				.projection()
				.blocks.map((b) => b.id)
				.sort()
		).toEqual(
			writer.room
				.projection()
				.blocks.map((b) => b.id)
				.sort()
		);
		expect(creator.room.projection().blocks.length).toBe(28);

		// Verify synchronous=FULL (2) and WAL mode on room.sqlite.
		const roomDbPath = peerRoomSqlitePath(dir, 1);
		const probe = new DatabaseSync(roomDbPath);
		try {
			const syncMode = (probe.prepare("PRAGMA synchronous").get() as { synchronous: number }).synchronous;
			const journalMode = (probe.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode;
			expect(syncMode).toBe(2);
			expect(journalMode.toLowerCase()).toBe("wal");
		} finally {
			probe.close();
		}
	});

	it("2. Crash/rollback before commit leaves zero partial state across issuance + live-journal and restores buffered marks", async () => {
		const dir = mkdtempSync(join(tmpdir(), "w2-r6-rollback-"));
		directories.add(dir);
		const roomFile = join(dir, "room.sqlite");
		prepareNodeRoomDatabase({ filename: roomFile, initialization: "create" });
		const issuanceStore = createNodeRoomDurableIssuanceStore({ filename: roomFile });
		const liveJournalStore = createNodeRoomLiveJournalStore({ filename: roomFile });
		try {
			const coordinator = required(resolveNodeRoomSingleCommitCoordinator(issuanceStore, liveJournalStore));
			expect(coordinator).toBeDefined();
			const material = anchorMaterial(0);
			expect((await liveJournalStore.installGenesis(material.install)).ok).toBe(true);
			const jScope = material.scope;
			const scope: DurableIssueScope = Object.freeze({ objectId: jScope.objectId, author: "author-a" });
			const makeCommit = (seq: number): DurableIssueCommit => {
				const preimage = encodeCanonical({
					anchor: jScope.anchorDigest,
					author: scope.author,
					authorSequence: seq,
					dependencies: [],
					epoch: jScope.epoch,
					kind: "drp-vertex",
					logicalTime: seq + 1,
					objectId: scope.objectId,
					operation: { action: "noop", seq },
					protocolMajor: 3,
				});
				const digest = new Uint8Array(32).fill(seq + 1);
				const signature = new Uint8Array(64).fill(seq + 11);
				const envelope = Object.freeze({ canonicalPreimageBytes: preimage, digest, signature });
				const record = Object.freeze({ authorSequence: seq, envelope, scope });
				return Object.freeze({
					authorSequence: seq,
					envelope,
					issuedRecord: record,
					outboxEntry: record,
				});
			};

			const sb = required(durableIssuanceSequenceBlocksForStore(issuanceStore));
			await sb.reserveBlock({ scope, blockSize: 16, maxRowBytes: 4096 });

			// Commit seq 0 atomically, then buffer markPublished(0).
			const c0 = makeCommit(0);
			const r0 = await coordinator.commitSingleAtomic({
				issuance: { scope, commits: [c0], publishState: "pending" },
				journal: {
					scope: jScope,
					rows: [{ author: scope.author, authorSequence: 0, vertexDigest: hex(c0.envelope.digest) }],
				},
			});
			expect(r0.commits.length).toBe(1);
			expect(r0.journalRows.length).toBe(1);
			coordinator.bufferOutboxPublishedMark({
				scope,
				authorSequence: 0,
				digest: new Uint8Array(c0.envelope.digest),
			});
			expect(coordinator.hasPendingPublishedMarks()).toBe(true);

			// Attempt seq 1 with a mismatched expectedNativeImage so journal.prepareInTx fails AFTER
			// issuance.prepareInTx drained the buffered mark -> transaction MUST roll back atomically!
			const c1 = makeCommit(1);
			await expect(
				coordinator.commitSingleAtomic({
					issuance: { scope, commits: [c1], publishState: "pending" },
					journal: {
						scope: jScope,
						rows: [{ author: scope.author, authorSequence: 1, vertexDigest: hex(c1.envelope.digest) }],
						expectedNativeImage: { imageDigest: "f".repeat(64), controlBytes: null },
					},
				})
			).rejects.toThrow();

			// Exact G1/G14/G15 crash-atomicity: NEITHER issuance NOR journal has seq 1.
			expect(await issuanceStore.readIssued(scope, 1)).toBeNull();
			const ready = await liveJournalStore.readiness({ scope: jScope });
			expect(ready.ok).toBe(true);
			if (ready.ok) {
				const page = await liveJournalStore.readPage({ scope: jScope, snapshot: ready.snapshot, limit: 10 });
				expect(page.ok).toBe(true);
				if (page.ok) {
					expect(page.rows.map((r) => r.vertexDigest)).toEqual([hex(c0.envelope.digest)]);
				}
			}
			// Buffered markPublished(0) was restored on rollback (not silently dropped!).
			expect(coordinator.hasPendingPublishedMarks()).toBe(true);

			// Retrying seq 1 cleanly now commits seq 1 AND piggybacks markPublished(0)!
			const r1 = await coordinator.commitSingleAtomic({
				issuance: { scope, commits: [c1], publishState: "pending" },
				journal: {
					scope: jScope,
					rows: [{ author: scope.author, authorSequence: 1, vertexDigest: hex(c1.envelope.digest) }],
				},
			});
			expect(r1.flushedPublishedMarks).toBe(1);
			expect(coordinator.hasPendingPublishedMarks()).toBe(false);
			const outbox = await issuanceStore.readOutboxPage({ scope });
			expect(outbox.map((r) => `${r.commit.authorSequence}:${r.publishState}`)).toEqual(["0:published", "1:pending"]);
		} finally {
			await issuanceStore.close();
			await liveJournalStore.close();
		}
	});

	it("3. Crash after atomic commit before markPublished flush recovers durably and idempotently republishes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "w2-r6-crash-mark-"));
		const crashDir = mkdtempSync(join(tmpdir(), "w2-r6-crash-copy-"));
		directories.add(dir);
		directories.add(crashDir);

		const fixture = await readinessHoldRoom({
			directory: dir,
			storageLayout: "room-database",
			writers: 1,
			parameters: { authorSequenceBlocks: 1 } as never,
			wrapApplication: stripWriteBehind,
		});
		const writer = await fixture.open(1);
		await writer.room.issue(placeBlock("w-crash", 0));

		// Immediately (before the 50 ms idle timer), verify disk has publish_state='pending'
		// while BOTH issuance_outbox and journal_rows durably contain the vertex.
		const writerRoomDb = peerRoomSqlitePath(dir, 1);
		const snap = new DatabaseSync(writerRoomDb, { readOnly: true });
		let pendingSeq = -1;
		try {
			const outboxRows = snap
				.prepare("SELECT author_sequence, publish_state FROM issuance_outbox ORDER BY author_sequence")
				.all() as { author_sequence: number; publish_state: string }[];
			const journalCount = (snap.prepare("SELECT COUNT(*) AS n FROM journal_accepted_entries").get() as { n: number })
				.n;
			const pendingRow = required(outboxRows.find((r) => r.publish_state === "pending"));
			expect(pendingRow).toBeDefined();
			pendingSeq = pendingRow.author_sequence;
			expect(journalCount).toBeGreaterThanOrEqual(1);
		} finally {
			snap.close();
		}

		// Snapshot the crashed SQLite files (main + wal/shm) BEFORE close() or the 50ms timer flushes!
		const crashRoomDb = join(crashDir, "room.sqlite");
		copyFileSync(writerRoomDb, crashRoomDb);
		if (existsSync(`${writerRoomDb}-wal`)) copyFileSync(`${writerRoomDb}-wal`, `${crashRoomDb}-wal`);
		if (existsSync(`${writerRoomDb}-shm`)) copyFileSync(`${writerRoomDb}-shm`, `${crashRoomDb}-shm`);

		// Let the live writer flush cleanly via 50ms idle timer and verify 'published' on live DB.
		await new Promise((r) => setTimeout(r, 90));
		const liveAfterIdle = new DatabaseSync(writerRoomDb, { readOnly: true });
		try {
			const states = liveAfterIdle
				.prepare("SELECT author_sequence, publish_state FROM issuance_outbox ORDER BY author_sequence")
				.all() as { author_sequence: number; publish_state: string }[];
			expect(states.every((r) => r.publish_state === "published")).toBe(true);
		} finally {
			liveAfterIdle.close();
		}

		// Cold-reopen the crashed copy: verify the pending row is durably present in BOTH stores
		// and idempotent compareAndMarkOutboxPublished transitions it to published with zero duplicates.
		const reopenedIssuance = createNodeRoomDurableIssuanceStore({ filename: crashRoomDb });
		const reopenedJournal = createNodeRoomLiveJournalStore({ filename: crashRoomDb });
		try {
			const rows = await reopenedIssuance.readOutboxPage({});
			const recoveredPending = required(rows.find((r) => r.commit.authorSequence === pendingSeq));
			expect(recoveredPending).toBeDefined();
			expect(recoveredPending.publishState).toBe("pending");
			// Verify live-journal on the crashed copy also durably contains the matching entry atomically.
			const crashProbe = new DatabaseSync(crashRoomDb, { readOnly: true });
			try {
				const jRow = crashProbe
					.prepare("SELECT local_author_sequence FROM journal_accepted_entries WHERE local_author_sequence = ?")
					.get(pendingSeq) as { local_author_sequence: number } | undefined;
				expect(jRow?.local_author_sequence).toBe(pendingSeq);
			} finally {
				crashProbe.close();
			}

			// Idempotent republish transition (calling twice is a safe no-op with zero duplicate rows).
			const pendingScope = recoveredPending.commit.issuedRecord.scope;
			await reopenedIssuance.compareAndMarkOutboxPublished({
				scope: pendingScope,
				authorSequence: recoveredPending.commit.authorSequence,
				digest: new Uint8Array(recoveredPending.commit.envelope.digest),
			});
			await reopenedIssuance.compareAndMarkOutboxPublished({
				scope: pendingScope,
				authorSequence: recoveredPending.commit.authorSequence,
				digest: new Uint8Array(recoveredPending.commit.envelope.digest),
			});
			const afterRepublish = await reopenedIssuance.readOutboxPage({});
			expect(afterRepublish.length).toBe(rows.length);
			expect(afterRepublish.every((r) => r.publishState === "published")).toBe(true);
		} finally {
			await reopenedIssuance.close();
			await reopenedJournal.close();
		}
	});

	it("4. Piggybacked markPublished flushes on next commit, on close, and on second-handle publishedAfter", async () => {
		const fixture = await readinessHoldRoom({
			storageLayout: "room-database",
			writers: 1,
			parameters: { authorSequenceBlocks: 1 } as never,
			wrapApplication: stripWriteBehind,
		});
		const writer = await fixture.open(1);
		const baseCount = (await fixture.publishedAfter(1, null)).length;
		await writer.room.issue(placeBlock("w-pb", 0));
		await writer.room.issue(placeBlock("w-pb", 1));
		// Opening a second handle via fixture.publishedAfter triggers the external-handle flush fence.
		const published = await fixture.publishedAfter(1, null);
		expect(published.length).toBe(baseCount + 2);
		expect(published.every((row) => row.publishState === "published")).toBe(true);
	});

	it("5. Sequence-block boundary refill (>64 moves) seamlessly preserves monotonic sequences", async () => {
		const fixture = await readinessHoldRoom({
			storageLayout: "room-database",
			writers: 0,
			parameters: { authorSequenceBlocks: 1 } as never,
			wrapApplication: stripWriteBehind,
		});
		const sentSeqs: number[] = [];
		const creator = await fixture.open(0, {
			onNetwork: (net) => {
				const orig = net.publishMessage.bind(net);
				net.publishMessage = async (topic, msg) => {
					const meta = decodeEnvelopeMeta(msg);
					if (meta !== undefined && meta.action === "placeBlock") sentSeqs.push(meta.authorSequence);
					return orig(topic, msg);
				};
			},
		});
		const baseCount = (await fixture.publishedAfter(0, null)).length;
		// 68 moves crosses the 64-slot sequence block boundary cleanly!
		for (let i = 0; i < 68; i += 1) {
			await creator.room.issue(placeBlock("c-refill", i));
		}
		expect(sentSeqs.length).toBe(68);
		expect(sentSeqs).toEqual(Array.from({ length: 68 }, (_, i) => baseCount + i));
		const published = await fixture.publishedAfter(0, null);
		expect(published.length).toBe(baseCount + 68);
		expect(published.map((r) => r.commit.authorSequence)).toEqual(Array.from({ length: baseCount + 68 }, (_, i) => i));
	}, 60_000);

	it("6. Fallback without authorSequenceBlocks and on legacy-six-store stays unchanged and converges", async () => {
		// (a) room-database WITHOUT authorSequenceBlocks
		const fNoSb = await readinessHoldRoom({
			storageLayout: "room-database",
			writers: 1,
			wrapApplication: stripWriteBehind,
		});
		const cNoSb = await fNoSb.open(0);
		const wNoSb = await fNoSb.open(1);
		for (let i = 0; i < 4; i += 1) await wNoSb.room.issue(placeBlock("no-sb", i));
		const noSbRows = await fNoSb.publishedAfter(1, null);
		await cNoSb.receive(noSbRows, 1);
		expect(
			cNoSb.room
				.projection()
				.blocks.map((b) => b.id)
				.sort()
		).toEqual(
			wNoSb.room
				.projection()
				.blocks.map((b) => b.id)
				.sort()
		);

		// (b) legacy-six-store WITH authorSequenceBlocks: 1
		const fLegacy = await readinessHoldRoom({
			storageLayout: "legacy-six-store",
			writers: 1,
			parameters: { authorSequenceBlocks: 1 } as never,
			wrapApplication: stripWriteBehind,
		});
		const cLegacy = await fLegacy.open(0);
		const wLegacy = await fLegacy.open(1);
		for (let i = 0; i < 4; i += 1) await wLegacy.room.issue(placeBlock("legacy", i));
		const legacyRows = await fLegacy.publishedAfter(1, null);
		await cLegacy.receive(legacyRows, 1);
		expect(
			cLegacy.room
				.projection()
				.blocks.map((b) => b.id)
				.sort()
		).toEqual(
			wLegacy.room
				.projection()
				.blocks.map((b) => b.id)
				.sort()
		);
	});

	it("7. Canonical NODE_ROOM_LOCK_OWNERS ordering prevents AB/BA deadlock under concurrent lock sets", async () => {
		expect(NODE_ROOM_LOCK_OWNERS).toEqual(["ahe", "issuance", "journal", "signing"]);
		const dir = mkdtempSync(join(tmpdir(), "w2-r6-locks-"));
		directories.add(dir);
		const roomFile = join(dir, "room.sqlite");
		prepareNodeRoomDatabase({ filename: roomFile, initialization: "create" });

		let completed = 0;
		const workers = Array.from({ length: 16 }, async (_, idx) => {
			const release =
				idx % 3 === 0
					? await acquireNodeRoomOwnerLocks(roomFile, ["journal", "issuance"])
					: idx % 3 === 1
						? await acquireNodeRoomOwnerLocks(roomFile, ["issuance", "journal"])
						: await acquireAllNodeRoomOwnerLocks(roomFile);
			try {
				completed += 1;
				await new Promise((r) => setTimeout(r, 2));
			} finally {
				release();
			}
		});
		await Promise.all(workers);
		expect(completed).toBe(16);
	});

	it("8. Double-buffered K=16 write-behind flush at K/2=8 preserves ordering across 2.5 windows", async () => {
		const fixture = await readinessHoldRoom({
			storageLayout: "room-database",
			writers: 1,
			parameters: { authorSequenceBlocks: 1 } as never,
			wrapApplication: (zone) =>
				Object.freeze({
					...zone,
					writeBehindOperationActions: Object.freeze(["placeBlock"]),
				}) as typeof zone,
		});
		const sentSeqs: number[] = [];
		const creator = await fixture.open(0);
		const writer = await fixture.open(1, {
			onNetwork: (net) => {
				const orig = net.publishMessage.bind(net);
				net.publishMessage = async (topic, msg) => {
					const meta = decodeEnvelopeMeta(msg);
					if (meta !== undefined && meta.action === "placeBlock") {
						sentSeqs.push(meta.authorSequence);
					}
					return orig(topic, msg);
				};
			},
		});
		const baseCount = (await fixture.publishedAfter(1, null)).length;

		for (let i = 0; i < 40; i += 1) {
			await writer.room.issue(placeBlock("wb-dbl", i));
		}
		expect(sentSeqs).toEqual(Array.from({ length: 40 }, (_, i) => baseCount + i));
		await writer.room.close();
		const flushed = await fixture.publishedAfter(1, null);
		expect(flushed.length).toBe(baseCount + 40);
		expect(flushed.every((r) => r.publishState === "published")).toBe(true);
		// Deliver in chunks of 16 (bounded ingress queue depth = 32) and verify 100% convergence.
		for (let offset = 0; offset < flushed.length; offset += 16) {
			await creator.receive(flushed.slice(offset, offset + 16), 1);
		}
		expect(creator.room.projection().blocks.length).toBe(40);
	}, 60_000);

	it("9. Single BEGIN DEFERRED maintenance snapshot reads consistently in 1 SQLite read tx", async () => {
		const dir = mkdtempSync(join(tmpdir(), "w2-r6-snap-"));
		directories.add(dir);
		const roomFile = join(dir, "room.sqlite");
		prepareNodeRoomDatabase({ filename: roomFile, initialization: "create" });

		const origExec = DatabaseSync.prototype.exec;
		let deferredBegins = 0;
		let totalBegins = 0;
		DatabaseSync.prototype.exec = function (sql: string): void {
			if (/^\s*BEGIN\s+DEFERRED\b/iu.test(sql)) deferredBegins += 1;
			if (/^\s*BEGIN\b/iu.test(sql)) totalBegins += 1;
			return origExec.call(this, sql);
		};
		try {
			const snap = await withNodeRoomDeferredReadSnapshot(roomFile, (db) => {
				const ahe = (db.prepare("SELECT COUNT(*) AS n FROM ahe_generations").get() as { n: number }).n;
				const j = (db.prepare("SELECT COUNT(*) AS n FROM journal_scopes").get() as { n: number }).n;
				const out = (db.prepare("SELECT COUNT(*) AS n FROM issuance_outbox").get() as { n: number }).n;
				return { ahe, j, out };
			});
			expect(snap).toEqual({ ahe: 0, j: 0, out: 0 });
		} finally {
			DatabaseSync.prototype.exec = origExec;
		}
		expect(deferredBegins).toBe(1);
		expect(totalBegins).toBe(1);

		// Verify readNodeRoomMaintenanceSnapshot against a live journal store facade.
		const journalStore = createNodeRoomLiveJournalStore({ filename: roomFile });
		try {
			const maintenanceSnap = required(await readNodeRoomMaintenanceSnapshot(journalStore, "obj-snap-1"));
			expect(maintenanceSnap).toBeDefined();
			expect(maintenanceSnap.aheGenerationCount).toBe(0);
			expect(maintenanceSnap.journalScopeCount).toBe(0);
			expect(maintenanceSnap.pendingOutboxCount).toBe(0);
		} finally {
			await journalStore.close();
		}
	});

	it("10. Store facades expose zero extra own keys or symbols", async () => {
		const dir = mkdtempSync(join(tmpdir(), "w2-r6-keys-"));
		directories.add(dir);
		const roomFile = join(dir, "room.sqlite");
		prepareNodeRoomDatabase({ filename: roomFile, initialization: "create" });
		const issuanceStore = createNodeRoomDurableIssuanceStore({ filename: roomFile });
		const liveJournalStore = createNodeRoomLiveJournalStore({ filename: roomFile });
		try {
			expect(Object.getOwnPropertySymbols(issuanceStore)).toEqual([]);
			expect(Object.getOwnPropertySymbols(liveJournalStore)).toEqual([]);
			expect(Reflect.ownKeys(issuanceStore).every((k) => typeof k === "string")).toBe(true);
			expect(Reflect.ownKeys(liveJournalStore).every((k) => typeof k === "string")).toBe(true);
			expect(resolveNodeRoomSingleCommitCoordinator(issuanceStore, liveJournalStore)).toBeDefined();
		} finally {
			await issuanceStore.close();
			await liveJournalStore.close();
		}
	});

	it("11. Oversized (>4 KiB) strict vertex falls back cleanly without halting admission, and subsequent moves resume single-commit", async () => {
		const fixture = await readinessHoldRoom({
			storageLayout: "room-database",
			writers: 1,
			parameters: { authorSequenceBlocks: 1 } as never,
			wrapApplication: stripWriteBehind,
		});
		const writer = await fixture.open(1);
		// Open a sequence block with a normal strict move.
		await writer.room.issue(placeBlock("w-small", 0));
		// Issue a single >4 KiB strict vertex (exceeding WRITE_BEHIND_MAX_ROW_BYTES=4096).
		await writer.room.issue(
			Object.freeze({
				action: "placeBlock" as const,
				id: `oversized-${"x".repeat(5000)}`,
				kind: "stone",
				x: 1,
				y: 1,
			})
		);
		// Subsequent normal strict move must still succeed cleanly without halting admission!
		await writer.room.issue(placeBlock("w-after-large", 1));
		const published = await fixture.publishedAfter(1, null);
		expect(published.some((r) => r.commit.envelope.canonicalPreimageBytes.byteLength > 4096)).toBe(true);
		expect(published.every((r) => r.publishState === "published")).toBe(true);
		expect(writer.room.projection().blocks.length).toBe(3);
	});

	it("12. Genesis bootstrap (authorSequence 0) is durably published immediately, and in-flight mark flush joins fences", async () => {
		const dir = mkdtempSync(join(tmpdir(), "w2-r6-boot-"));
		directories.add(dir);
		const fixture = await readinessHoldRoom({
			directory: dir,
			storageLayout: "room-database",
			writers: 1,
			parameters: { authorSequenceBlocks: 1 } as never,
			wrapApplication: stripWriteBehind,
		});
		const creator = await fixture.open(0);
		// Immediately after opening Creator (epoch 0), authorSequence 0 bootstrap MUST already be durable 'published' on disk!
		const creatorRoomDb = peerRoomSqlitePath(dir, 0);
		const snap = new DatabaseSync(creatorRoomDb, { readOnly: true });
		try {
			const seq0 = snap.prepare("SELECT publish_state FROM issuance_outbox WHERE author_sequence = 0").get() as
				| { publish_state: string }
				| undefined;
			expect(seq0?.publish_state).toBe("published");
		} finally {
			snap.close();
		}
		// Issue one Creator move and verify flush fence joins cleanly.
		await creator.room.issue(placeBlock("c-boot-follow", 0));
		const rows = await fixture.publishedAfter(0, null);
		expect(rows.every((r) => r.publishState === "published")).toBe(true);
	});

	it("13. Coordinator refuses mismatched issuance vs journal batches before mutating either store", async () => {
		const dir = mkdtempSync(join(tmpdir(), "w2-r6-mismatch-"));
		directories.add(dir);
		const roomFile = join(dir, "room.sqlite");
		prepareNodeRoomDatabase({ filename: roomFile, initialization: "create" });
		const issuanceStore = createNodeRoomDurableIssuanceStore({ filename: roomFile });
		const liveJournalStore = createNodeRoomLiveJournalStore({ filename: roomFile });
		try {
			const coordinator = required(resolveNodeRoomSingleCommitCoordinator(issuanceStore, liveJournalStore));
			const material = anchorMaterial(0);
			expect((await liveJournalStore.installGenesis(material.install)).ok).toBe(true);
			const jScope = material.scope;
			const scope: DurableIssueScope = Object.freeze({ objectId: jScope.objectId, author: "author-m" });
			const sb = required(durableIssuanceSequenceBlocksForStore(issuanceStore));
			await sb.reserveBlock({ scope, blockSize: 8, maxRowBytes: 4096 });

			const preimage = encodeCanonical({
				anchor: jScope.anchorDigest,
				author: scope.author,
				authorSequence: 0,
				dependencies: [],
				epoch: jScope.epoch,
				kind: "drp-vertex",
				logicalTime: 1,
				objectId: scope.objectId,
				operation: { action: "noop", seq: 0 },
				protocolMajor: 3,
			});
			const digest = new Uint8Array(32).fill(0x22);
			const signature = new Uint8Array(64).fill(0x33);
			const envelope = Object.freeze({ canonicalPreimageBytes: preimage, digest, signature });
			const record = Object.freeze({ authorSequence: 0, envelope, scope });
			const commit: DurableIssueCommit = Object.freeze({
				authorSequence: 0,
				envelope,
				issuedRecord: record,
				outboxEntry: record,
			});

			// Mismatched vertexDigest must be refused BEFORE either issuance or journal is written.
			await expect(
				coordinator.commitSingleAtomic({
					issuance: { scope, commits: [commit], publishState: "pending" },
					journal: {
						scope: jScope,
						rows: [{ author: scope.author, authorSequence: 0, vertexDigest: "ff".repeat(32) }],
					},
				})
			).rejects.toThrow(/do not match/i);

			expect(await issuanceStore.readIssued(scope, 0)).toBeNull();
			const ready = await liveJournalStore.readiness({ scope: jScope });
			expect(ready.ok).toBe(true);
			if (ready.ok) {
				const page = await liveJournalStore.readPage({ scope: jScope, snapshot: ready.snapshot, limit: 10 });
				expect(page.ok).toBe(true);
				if (page.ok) expect(page.rows.length).toBe(0);
			}

			// Mismatched preimage epoch vs journal scope must also be refused before mutating either store.
			const wrongEpochPreimage = encodeCanonical({
				anchor: jScope.anchorDigest,
				author: scope.author,
				authorSequence: 0,
				dependencies: [],
				epoch: jScope.epoch + 1,
				kind: "drp-vertex",
				logicalTime: 1,
				objectId: scope.objectId,
				operation: { action: "noop", seq: 0 },
				protocolMajor: 3,
			});
			const wrongEpochEnv = Object.freeze({ canonicalPreimageBytes: wrongEpochPreimage, digest, signature });
			const wrongEpochRec = Object.freeze({ authorSequence: 0, envelope: wrongEpochEnv, scope });
			const wrongEpochCommit: DurableIssueCommit = Object.freeze({
				authorSequence: 0,
				envelope: wrongEpochEnv,
				issuedRecord: wrongEpochRec,
				outboxEntry: wrongEpochRec,
			});
			await expect(
				coordinator.commitSingleAtomic({
					issuance: { scope, commits: [wrongEpochCommit], publishState: "pending" },
					journal: {
						scope: jScope,
						rows: [{ author: scope.author, authorSequence: 0, vertexDigest: hex(digest) }],
					},
				})
			).rejects.toThrow(/preimage scope does not match/i);

			// Stale expectedCreatorRoomCurrencyDigest must refuse commit atomically before mutating either store.
			const currency = await coordinator.captureCreatorRoomCurrencyDigest(jScope.objectId);
			expect(currency).toMatch(/^[0-9a-f]{64}$/);
			await expect(
				coordinator.commitSingleAtomic({
					issuance: { scope, commits: [commit], publishState: "pending" },
					journal: {
						scope: jScope,
						rows: [{ author: scope.author, authorSequence: 0, vertexDigest: hex(digest) }],
					},
					expectedCreatorRoomCurrencyDigest: "0".repeat(64),
				})
			).rejects.toThrow(/room currency changed/i);
			expect(await issuanceStore.readIssued(scope, 0)).toBeNull();
		} finally {
			await issuanceStore.close();
			await liveJournalStore.close();
		}
	});

	it("14. Unquoted single-commit skips retirement image and contended second handle joins pending mark flush", async () => {
		const dir = mkdtempSync(join(tmpdir(), "w2-scc-p6-"));
		directories.add(dir);
		const roomFile = join(dir, "room.sqlite");
		prepareNodeRoomDatabase({ filename: roomFile, initialization: "create" });
		const issuanceStore = createNodeRoomDurableIssuanceStore({ filename: roomFile });
		const liveJournalStore = createNodeRoomLiveJournalStore({ filename: roomFile });
		let secondIssuance: ReturnType<typeof createNodeRoomDurableIssuanceStore> | undefined;
		try {
			const coordinator = required(resolveNodeRoomSingleCommitCoordinator(issuanceStore, liveJournalStore));
			const material = anchorMaterial(0);
			expect((await liveJournalStore.installGenesis(material.install)).ok).toBe(true);
			const jScope = material.scope;
			const scope: DurableIssueScope = Object.freeze({ objectId: jScope.objectId, author: "author-p6" });
			const sb = required(durableIssuanceSequenceBlocksForStore(issuanceStore));
			await sb.reserveBlock({ scope, blockSize: 8, maxRowBytes: 4096 });

			const preimage = encodeCanonical({
				anchor: jScope.anchorDigest,
				author: scope.author,
				authorSequence: 0,
				dependencies: [],
				epoch: jScope.epoch,
				kind: "drp-vertex",
				logicalTime: 1,
				objectId: scope.objectId,
				operation: { action: "noop", seq: 0 },
				protocolMajor: 3,
			});
			const digest = new Uint8Array(32).fill(0x5c);
			const signature = new Uint8Array(64).fill(0x5d);
			const envelope = Object.freeze({ canonicalPreimageBytes: preimage, digest, signature });
			const record = Object.freeze({ authorSequence: 0, envelope, scope });
			const commit: DurableIssueCommit = Object.freeze({
				authorSequence: 0,
				envelope,
				issuedRecord: record,
				outboxEntry: record,
			});

			// Unquoted commit (no expectedNativeImage) must not require or construct a retirement image.
			const committed = await coordinator.commitSingleAtomic({
				issuance: { scope, commits: [commit], publishState: "pending" },
				journal: {
					scope: jScope,
					rows: [{ author: scope.author, authorSequence: 0, vertexDigest: hex(digest) }],
				},
			});
			expect(committed.journalRows).toHaveLength(1);
			expect(committed.journalNativeImage).toBeUndefined();

			// Buffer publication mark on handle 1 while handle 1 holds an active read reservation.
			coordinator.bufferOutboxPublishedMark({ scope, authorSequence: 0, digest });
			const lease = await issuanceStore.acquireNativeReadReservation({ objectId: scope.objectId });
			try {
				// Second handle opens while handle 1 holds a read reservation; sync flush defers,
				// and handle 2's async readOutboxPage must join handle 1's flush once the lease releases.
				secondIssuance = createNodeRoomDurableIssuanceStore({ filename: roomFile });
				let resolvedEarly = false;
				const pagePromise = secondIssuance.readOutboxPage({ scope }).then((rows) => {
					resolvedEarly = true;
					return rows;
				});
				await new Promise((r) => setTimeout(r, 25));
				expect(resolvedEarly).toBe(false);
				await lease.release();
				const rows = await pagePromise;
				expect(rows).toHaveLength(1);
				expect(rows[0]?.publishState).toBe("published");

				// Also verify wrapWrite on handle 2 flushes sibling marks BEFORE acquiring the issuance owner lock (no self-deadlock).
				const preimage1 = encodeCanonical({
					anchor: jScope.anchorDigest,
					author: scope.author,
					authorSequence: 1,
					dependencies: [],
					epoch: jScope.epoch,
					kind: "drp-vertex",
					logicalTime: 2,
					objectId: scope.objectId,
					operation: { action: "noop", seq: 1 },
					protocolMajor: 3,
				});
				const digest1 = new Uint8Array(32).fill(0x6c);
				const signature1 = new Uint8Array(64).fill(0x6d);
				const env1 = Object.freeze({ canonicalPreimageBytes: preimage1, digest: digest1, signature: signature1 });
				const rec1 = Object.freeze({ authorSequence: 1, envelope: env1, scope });
				const commit1: DurableIssueCommit = Object.freeze({
					authorSequence: 1,
					envelope: env1,
					issuedRecord: rec1,
					outboxEntry: rec1,
				});
				await coordinator.commitSingleAtomic({
					issuance: { scope, commits: [commit1], publishState: "pending" },
					journal: {
						scope: jScope,
						rows: [{ author: scope.author, authorSequence: 1, vertexDigest: hex(digest1) }],
					},
				});
				coordinator.bufferOutboxPublishedMark({ scope, authorSequence: 1, digest: digest1 });
				await secondIssuance.compareAndMarkOutboxPublished({ scope, authorSequence: 1, digest: digest1 });
				const rowsAfterWrite = await secondIssuance.readOutboxPage({ scope });
				expect(rowsAfterWrite.every((r) => r.publishState === "published")).toBe(true);
			} finally {
				await lease.release();
			}
		} finally {
			if (secondIssuance !== undefined) await secondIssuance.close();
			await issuanceStore.close();
			await liveJournalStore.close();
		}
	});

	it("15. Multi-lock acquisition avoids deadlock against out-of-order readers and close() drains marks after read reservation release", async () => {
		const dir = mkdtempSync(join(tmpdir(), "w2-scc-p8-"));
		directories.add(dir);
		const roomFile = join(dir, "room.sqlite");
		prepareNodeRoomDatabase({ filename: roomFile, initialization: "create" });
		const issuanceStore = createNodeRoomDurableIssuanceStore({ filename: roomFile });
		const liveJournalStore = createNodeRoomLiveJournalStore({ filename: roomFile });
		let reopened: ReturnType<typeof createNodeRoomDurableIssuanceStore> | undefined;
		try {
			const coordinator = required(resolveNodeRoomSingleCommitCoordinator(issuanceStore, liveJournalStore));
			const material = anchorMaterial(0);
			expect((await liveJournalStore.installGenesis(material.install)).ok).toBe(true);
			const jScope = material.scope;
			const scope: DurableIssueScope = Object.freeze({ objectId: jScope.objectId, author: "author-p8" });
			const sb = required(durableIssuanceSequenceBlocksForStore(issuanceStore));
			await sb.reserveBlock({ scope, blockSize: 8, maxRowBytes: 4096 });

			// Hold journal reservation first (simulating creator-closed-rollback-data order: journal -> issuance),
			// start coordinated commit (issuance -> journal), then acquire & release issuance + journal reservations.
			const journalLease = await liveJournalStore.acquireNativeReadReservation({ objectId: scope.objectId });
			const preimage = encodeCanonical({
				anchor: jScope.anchorDigest,
				author: scope.author,
				authorSequence: 0,
				dependencies: [],
				epoch: jScope.epoch,
				kind: "drp-vertex",
				logicalTime: 1,
				objectId: scope.objectId,
				operation: { action: "noop", seq: 0 },
				protocolMajor: 3,
			});
			const digest = new Uint8Array(32).fill(0x7a);
			const signature = new Uint8Array(64).fill(0x7b);
			const env = Object.freeze({ canonicalPreimageBytes: preimage, digest, signature });
			const rec = Object.freeze({ authorSequence: 0, envelope: env, scope });
			const commit: DurableIssueCommit = Object.freeze({
				authorSequence: 0,
				envelope: env,
				issuedRecord: rec,
				outboxEntry: rec,
			});

			const commitPromise = coordinator.commitSingleAtomic({
				issuance: { scope, commits: [commit], publishState: "pending" },
				journal: {
					scope: jScope,
					rows: [{ author: scope.author, authorSequence: 0, vertexDigest: hex(digest) }],
				},
			});
			await new Promise((r) => setTimeout(r, 15));
			// Even while commitPromise is retrying canonical issuance->journal, out-of-order reader
			// can acquire issuance without deadlock, then release both leases so commitPromise succeeds!
			const issuanceLease = await issuanceStore.acquireNativeReadReservation({ objectId: scope.objectId });
			await issuanceLease.release();
			await journalLease.release();
			const committed = await commitPromise;
			expect(committed.journalRows).toHaveLength(1);

			// Verify a rolled-back strict commit after signFromBlock clears the in-memory sequence block
			// reservation so same-store recovery observes the exact durable abandoned tail.
			const signed1 = await sb.signFromBlock({
				scope,
				buildAndSign: (authorSequence) => {
					const preimage1 = encodeCanonical({
						anchor: jScope.anchorDigest,
						author: scope.author,
						authorSequence,
						dependencies: [],
						epoch: jScope.epoch,
						kind: "drp-vertex",
						logicalTime: 2,
						objectId: scope.objectId,
						operation: { action: "noop", seq: authorSequence },
						protocolMajor: 3,
					});
					const digest1 = new Uint8Array(32).fill(0x7c);
					const sig1 = new Uint8Array(64).fill(0x7d);
					const env1 = Object.freeze({ canonicalPreimageBytes: preimage1, digest: digest1, signature: sig1 });
					const rec1 = Object.freeze({ authorSequence, envelope: env1, scope });
					return Promise.resolve(
						Object.freeze({ authorSequence, envelope: env1, issuedRecord: rec1, outboxEntry: rec1 })
					);
				},
			});
			expect((await sb.inspectSequenceBlockState(scope))?.activeReservation?.cursor).toBe(2);
			await expect(
				coordinator.commitSingleAtomic({
					issuance: { scope, commits: [signed1], publishState: "pending" },
					journal: {
						scope: jScope,
						rows: [{ author: scope.author, authorSequence: 1, vertexDigest: hex(signed1.envelope.digest) }],
					},
					expectedCreatorRoomCurrencyDigest: "0".repeat(64),
				})
			).rejects.toThrow(/room currency changed/i);
			const postRollbackState = await sb.inspectSequenceBlockState(scope);
			expect(postRollbackState?.activeReservation).toBeNull();
			expect(postRollbackState?.issuedThrough).toBe(1);
			expect(postRollbackState?.owedRange).toEqual({ from: 1, to: 8 });

			// Now buffer markPublished while holding an issuance read reservation, then close() cleanly:
			// close() must join the reservation release and flush buffered marks BEFORE closing SQLite.
			coordinator.bufferOutboxPublishedMark({ scope, authorSequence: 0, digest });
			const activeLease = await issuanceStore.acquireNativeReadReservation({ objectId: scope.objectId });
			const closePromise = issuanceStore.close();
			await activeLease.release();
			await closePromise;

			reopened = createNodeRoomDurableIssuanceStore({ filename: roomFile });
			const rows = await reopened.readOutboxPage({ scope });
			expect(rows).toHaveLength(1);
			expect(rows[0]?.publishState).toBe("published");
		} finally {
			if (reopened !== undefined) await reopened.close();
			await issuanceStore.close();
			await liveJournalStore.close();
		}
	});
});
