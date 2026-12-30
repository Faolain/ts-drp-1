import "fake-indexeddb/auto";
import { ed25519 } from "@noble/curves/ed25519.js";
import type { DurableIssuanceStore, DurableIssueCommit, DurableIssueScope } from "@ts-drp/issuance-store";
import {
	durableIssuancePruningMaintenanceForStore,
	durableIssuanceSequenceBlocksForStore,
	ISSUANCE_RETIREMENT_LIMITS,
} from "@ts-drp/issuance-store/maintenance";
import {
	AUTHOR_GAP_ACTION,
	digestReceivedVertexPreimage,
	vertexCanonicalBytes,
} from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import { afterEach, describe, expect, it } from "vitest";

import { required } from "./fixtures/requirements.js";
import { prepareBrowserRoomDatabase } from "../src/internal/schema-idb.js";
import { createBrowserDurableIssuanceStore, createBrowserRoomDurableIssuanceStore } from "../src/issuance.js";

// Track 2e SB3 (Owner #35, decision row 213):
// Browser IndexedDB Issuance Store parity with SB2 (Node SQLite):
//   - `reserveBlock(B)` commits in 1 strict-durability readwrite IDB txn, advancing `lineage.next += B`,
//     persisting `issuedThrough` + G22 pre-charge, while non-block rooms remain 100% schema/byte-identical.
//   - `signFromBlock` signs from memory with 0 IDB transactions and enforces G4 session currency.
//   - `flushIssued` commits signed rows + outbox + advances `issuedThrough` atomically in 1 txn.
//   - Crash/reopen with `issuedThrough < next` exposes `owedRange: [issuedThrough, next)` without
//     triggering `readIssued` corruption latch, while unexplained missing rows below `issuedThrough`
//     still latch `ISSUANCE_RECOVERY_CORRUPT`.
//   - `issueGapAndReserve` atomically commits `$drp.author-gap.v1` at `next` + reserves next block
//     in 1 strict-durability IDB txn without reusing `[issuedThrough, next)`.
//   - `adoptIssued` verifies exact bytes / Ed25519 signature / canonical preimage / lineage inside
//     abandoned ranges (G5, idempotent).
//   - Pruning advances across gap-covered prefixes below `issuedThrough` and retains >= `issuedThrough` (G19).
//   - Fail-closed format version guard rejects unknown future sequenceBlock formatVersion with
//     `ISSUANCE_UNSUPPORTED_SCHEMA`; room-database mode preserves exact `ROOM_CATALOG`.

const ANCHOR = "a".repeat(64);
const SEED = new Uint8Array(32).fill(0x53);
const PUBLIC_KEY = ed25519.getPublicKey(SEED);
const AUTHOR = Array.from(PUBLIC_KEY, (b) => b.toString(16).padStart(2, "0")).join("");
const SCOPE: DurableIssueScope = Object.freeze({ author: AUTHOR, objectId: `creator:${"b3".repeat(16)}` });

let dbCounter = 0;
const stores: DurableIssuanceStore[] = [];
const restores: (() => void)[] = [];

afterEach(async () => {
	for (const restore of restores.splice(0).reverse()) restore();
	await Promise.all(stores.splice(0).map((s) => s.close()));
});

function makeSignedCommit(
	scope: DurableIssueScope,
	authorSequence: number,
	operation: Readonly<Record<string, unknown>>,
	signingSeed = SEED,
	epoch = 0
): DurableIssueCommit {
	const canonicalPreimageBytes = vertexCanonicalBytes({
		anchor: ANCHOR,
		author: scope.author,
		authorSequence,
		dependencies: [ANCHOR],
		epoch,
		kind: "drp-vertex",
		logicalTime: authorSequence + 1,
		objectId: scope.objectId,
		operation,
		protocolMajor: 3,
	});
	const digest = digestReceivedVertexPreimage(canonicalPreimageBytes);
	const signature = ed25519.sign(digest, signingSeed);
	const envelope = Object.freeze({ canonicalPreimageBytes, digest, signature });
	return Object.freeze({
		authorSequence,
		envelope,
		issuedRecord: Object.freeze({ authorSequence, envelope, scope }),
		outboxEntry: Object.freeze({ authorSequence, envelope, scope }),
	});
}

async function countIdbTransactions<T>(
	fn: () => Promise<T>
): Promise<{ result: T; readwriteTxns: number; readonlyTxns: number; totalTxns: number }> {
	const proto = IDBDatabase.prototype;
	const original = proto.transaction;
	let readwriteTxns = 0;
	let readonlyTxns = 0;
	proto.transaction = function (this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>) {
		const mode = args[1] ?? "readonly";
		if (mode === "readwrite") readwriteTxns += 1;
		else readonlyTxns += 1;
		return Reflect.apply(original, this, args) as IDBTransaction;
	} as IDBDatabase["transaction"];
	const restore = (): void => {
		proto.transaction = original;
	};
	restores.push(restore);
	try {
		const result = await fn();
		return { result, readwriteTxns, readonlyTxns, totalTxns: readwriteTxns + readonlyTxns };
	} finally {
		const idx = restores.lastIndexOf(restore);
		if (idx >= 0) restores.splice(idx, 1);
		restore();
	}
}

async function openDedicatedStore(primaryDatabaseName?: string): Promise<{
	primaryDatabaseName: string;
	idbName: string;
	store: DurableIssuanceStore;
}> {
	const name = primaryDatabaseName ?? `sb3-dedicated-${++dbCounter}`;
	const store = await createBrowserDurableIssuanceStore({ primaryDatabaseName: name });
	stores.push(store);
	return { primaryDatabaseName: name, idbName: `${name}--drp-issuance-v1`, store };
}

async function openRoomStore(databaseName?: string): Promise<{
	databaseName: string;
	store: DurableIssuanceStore;
}> {
	const name = databaseName ?? `sb3-room-${++dbCounter}`;
	await prepareBrowserRoomDatabase({ databaseName: name });
	const store = await createBrowserRoomDurableIssuanceStore({ databaseName: name });
	stores.push(store);
	return { databaseName: name, store };
}

function rawIdbRequest<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = (): void => resolve(req.result);
		req.onerror = (): void => reject(req.error ?? new Error("IDB request failed"));
	});
}

function rawIdbTxComplete(tx: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		tx.oncomplete = (): void => resolve();
		tx.onabort = (): void => reject(tx.error ?? new Error("IDB transaction aborted"));
		tx.onerror = (): void => reject(tx.error ?? new Error("IDB transaction error"));
	});
}

describe("SB3: Browser IndexedDB issuance-store sequence blocks parity", () => {
	it("repeats a save exactly: a saved move is skipped, a new one is added, and a different one is refused", async () => {
		const { store } = await openDedicatedStore();
		const blocks = required(durableIssuanceSequenceBlocksForStore(store), "issuance blocks");
		await blocks.reserveBlock({ blockSize: 8, maxRowBytes: 4_096, scope: SCOPE });
		const sign = (x: number): Promise<DurableIssueCommit> =>
			blocks.signFromBlock({
				buildAndSign: (seq) => makeSignedCommit(SCOPE, seq, { action: "placeBlock", x, y: 0 }),
				scope: SCOPE,
			});
		const signed = [await sign(0), await sign(1)];
		const save = (commits: readonly DurableIssueCommit[]): ReturnType<typeof blocks.flushIssued> =>
			blocks.flushIssued({ commits, publishState: "published", scope: SCOPE });
		const saved = async (): Promise<readonly DurableIssueCommit[]> =>
			(await store.readOutboxPage({ scope: SCOPE })).map((row) => row.commit);
		await save(signed);
		await save(signed);
		expect(await saved()).toEqual(signed);
		signed.push(await sign(2));
		await save(signed);
		await save(signed.slice(1));
		expect(await saved()).toEqual(signed);
		expect((await blocks.inspectSequenceBlockState(SCOPE)).issuedThrough).toBe(3);

		const other = makeSignedCommit(SCOPE, 1, { action: "placeBlock", x: 9, y: 9 });
		await expect(save([other])).rejects.toMatchObject({ code: "ISSUANCE_INVALID_ARGUMENT" });
		const { digest, signature } = signed[1].envelope;
		const envelope = { canonicalPreimageBytes: other.envelope.canonicalPreimageBytes, digest, signature };
		const record = { authorSequence: 1, envelope, scope: SCOPE };
		await expect(
			save([{ authorSequence: 1, envelope, issuedRecord: record, outboxEntry: record }])
		).rejects.toMatchObject({ code: "ISSUANCE_INVALID_ARGUMENT" });
		await expect(save([signed[0], signed[2]] as DurableIssueCommit[])).rejects.toMatchObject({
			code: "ISSUANCE_COMMIT_INVALID",
		});
		await expect(save([null as unknown as DurableIssueCommit])).rejects.toMatchObject({
			code: "ISSUANCE_COMMIT_INVALID",
		});
		expect(await saved()).toEqual(signed);
	});

	it("a pure repeat keeps the evidence of a later issue that was signed and not committed", async () => {
		const { idbName, store } = await openDedicatedStore();
		const blocks = required(durableIssuanceSequenceBlocksForStore(store), "issuance blocks");
		await blocks.reserveBlock({ blockSize: 1, maxRowBytes: 4_096, scope: SCOPE });
		const last = await blocks.signFromBlock({
			buildAndSign: (seq) => makeSignedCommit(SCOPE, seq, { action: "placeBlock" }),
			scope: SCOPE,
		});
		await blocks.flushIssued({ commits: [last], publishState: "published", scope: SCOPE });
		await expect(
			store.transactIssue(SCOPE, async (seq, admit) => {
				const { envelope } = makeSignedCommit(SCOPE, seq, { action: "other" });
				await required(admit, "sign admission")(envelope.canonicalPreimageBytes, () =>
					Promise.resolve(envelope.signature)
				);
				throw new Error("the commit is never reached");
			})
		).rejects.toThrow();
		const lineage = async (): Promise<unknown> => {
			const raw = await rawIdbRequest(indexedDB.open(idbName));
			try {
				const rows = raw.transaction(["lineages"], "readonly").objectStore("lineages");
				return await rawIdbRequest(rows.get([SCOPE.objectId, SCOPE.author]));
			} finally {
				raw.close();
			}
		};
		const before = await lineage();
		expect(before).toHaveProperty("pendingUnsigned.authorSequence", 1);
		await blocks.flushIssued({ commits: [last], publishState: "published", scope: SCOPE });
		expect(await lineage()).toEqual(before);
	});

	it("gives a block up: its next number is owed a gap and never signed, and its unsaved moves can still be saved", async () => {
		const { store } = await openDedicatedStore();
		const blocks = required(durableIssuanceSequenceBlocksForStore(store), "issuance blocks");
		await blocks.reserveBlock({ blockSize: 8, maxRowBytes: 4_096, scope: SCOPE });
		const buildAndSign = (seq: number): DurableIssueCommit => makeSignedCommit(SCOPE, seq, { action: "placeBlock" });
		const first = await blocks.signFromBlock({ buildAndSign, scope: SCOPE });
		blocks.abandonReservedBlock(SCOPE);
		await expect(blocks.signFromBlock({ buildAndSign, scope: SCOPE })).rejects.toMatchObject({
			code: "ISSUANCE_RETRY_REQUIRED",
		});
		await blocks.flushIssued({ commits: [first], publishState: "published", scope: SCOPE });
		expect(await blocks.inspectSequenceBlockState(SCOPE)).toMatchObject({
			activeReservation: null,
			issuedThrough: 1,
			lineage: { next: 8 },
			owedRange: { from: 1, to: 8 },
		});
	});

	it("reserveBlock commits in 1 readwrite IDB txn, signFromBlock does 0 txns, flushIssued commits in 1 txn, and G4 session currency holds", async () => {
		const { store } = await openDedicatedStore();
		const blocks = required(durableIssuanceSequenceBlocksForStore(store), "issuance blocks");
		expect(blocks).toBeDefined();

		// 1. Reserve a block of 8 sequences: 1 readwrite IDB txn, persists next=8 and issuedThrough=0.
		const reservedRun = await countIdbTransactions(() =>
			blocks.reserveBlock({ blockSize: 8, maxRowBytes: 4_096, scope: SCOPE })
		);
		expect(reservedRun.readwriteTxns).toBe(1);
		expect(reservedRun.result).toMatchObject({
			from: 0,
			issuedThrough: 0,
			maxRowBytes: 4_096,
			scope: SCOPE,
			to: 8,
		});
		expect(await store.readLineage(SCOPE)).toEqual({ exhausted: false, next: 8 });

		// 2. Sign 3 normal moves from memory: ZERO IDB transactions!
		const signed: DurableIssueCommit[] = [];
		const signRun = await countIdbTransactions(async () => {
			for (let i = 0; i < 3; i += 1) {
				const commit = await blocks.signFromBlock({
					buildAndSign: (seq) => makeSignedCommit(SCOPE, seq, { action: "placeBlock", x: i, y: 0 }),
					scope: SCOPE,
				});
				signed.push(commit);
			}
		});
		expect(signRun.totalTxns).toBe(0);
		expect(signed.map((c) => c.authorSequence)).toEqual([0, 1, 2]);

		// Unflushed sequences inside open reservation tail [0, 8) return null and do NOT latch corruption.
		expect(await store.readIssued(SCOPE, 0)).toBeNull();
		expect(await store.readIssued(SCOPE, 2)).toBeNull();

		// 3. Flush all 3 rows + outbox (published) + advance issuedThrough in ONE readwrite IDB txn.
		const flushRun = await countIdbTransactions(() => blocks.flushIssued({ publishState: "published", scope: SCOPE }));
		expect(flushRun.readwriteTxns).toBe(1);
		expect(flushRun.result.map((c) => c.authorSequence)).toEqual([0, 1, 2]);

		const state = await blocks.inspectSequenceBlockState(SCOPE);
		expect(state.issuedThrough).toBe(3);
		expect(state.lineage).toEqual({ exhausted: false, next: 8 });
		expect(await store.readIssued(SCOPE, 0)).toEqual(signed[0]);
		expect(await store.readIssued(SCOPE, 2)).toEqual(signed[2]);
		const outbox = await store.readOutboxPage({ scope: SCOPE });
		expect(outbox.map((r) => [r.commit.authorSequence, r.publishState])).toEqual([
			[0, "published"],
			[1, "published"],
			[2, "published"],
		]);

		// 4. G4 session currency: closed store refuses signFromBlock.
		await store.close();
		await expect(
			blocks.signFromBlock({
				buildAndSign: (seq) => makeSignedCommit(SCOPE, seq, { action: "placeBlock", x: 9, y: 0 }),
				scope: SCOPE,
			})
		).rejects.toMatchObject({ code: "ISSUANCE_STORE_CLOSED" });
	});

	it("crash/reopen exposes owed range [issuedThrough, next), issueGapAndReserve commits gap + next block in 1 txn without reuse, adoptIssued verifies G5, and real corruption latches", async () => {
		const { idbName, primaryDatabaseName, store } = await openDedicatedStore();
		const blocks = required(durableIssuanceSequenceBlocksForStore(store), "issuance blocks");
		expect(blocks).toBeDefined();

		await blocks.reserveBlock({ blockSize: 8, maxRowBytes: 4_096, scope: SCOPE });
		const seq0 = await blocks.signFromBlock({
			buildAndSign: (seq) => makeSignedCommit(SCOPE, seq, { action: "placeBlock", x: 0, y: 0 }),
			scope: SCOPE,
		});
		await blocks.flushIssued({ publishState: "published", scope: SCOPE });
		const lostSeq1 = await blocks.signFromBlock({
			buildAndSign: (seq) => makeSignedCommit(SCOPE, seq, { action: "placeBlock", x: 1, y: 0 }),
			scope: SCOPE,
		});
		await blocks.signFromBlock({
			buildAndSign: (seq) => makeSignedCommit(SCOPE, seq, { action: "placeBlock", x: 2, y: 0 }),
			scope: SCOPE,
		});
		// Simulated page crash: close without flushing seq 1 & 2.
		await store.close();

		const reopened = await openDedicatedStore(primaryDatabaseName);
		const blocks2 = required(durableIssuanceSequenceBlocksForStore(reopened.store), "reopened issuance blocks");
		expect(blocks2).toBeDefined();
		const beforeRecovery = await blocks2.inspectSequenceBlockState(SCOPE);
		expect(beforeRecovery.issuedThrough).toBe(1);
		expect(beforeRecovery.lineage).toEqual({ exhausted: false, next: 8 });
		expect(beforeRecovery.owedRange).toEqual({ from: 1, to: 8 });
		expect(beforeRecovery.activeReservation).toBeNull();

		// Reading in [1, 8) before gap does NOT latch corruption.
		expect(await reopened.store.readIssued(SCOPE, 0)).toEqual(seq0);
		expect(await reopened.store.readIssued(SCOPE, 1)).toBeNull();
		expect(await reopened.store.readIssued(SCOPE, 7)).toBeNull();

		// Calling reserveBlock before resolving owed range fails closed.
		await expect(blocks2.reserveBlock({ blockSize: 4, scope: SCOPE })).rejects.toMatchObject({
			code: "ISSUANCE_RETRY_REQUIRED",
		});

		// issueGapAndReserve commits $drp.author-gap.v1 at seq 8 covering [1, 8) + reserves [9, 13) in 1 readwrite txn.
		const gapRun = await countIdbTransactions(() =>
			blocks2.issueGapAndReserve({
				buildAndSignGap: ({ authorSequence, from, to }) =>
					makeSignedCommit(SCOPE, authorSequence, { action: AUTHOR_GAP_ACTION, from, to, version: 1 }),
				maxRowBytes: 4_096,
				nextBlockSize: 4,
				scope: SCOPE,
			})
		);
		expect(gapRun.readwriteTxns).toBe(1);
		expect(gapRun.result.gapRange).toEqual({ from: 1, gapSequence: 8, to: 8 });
		expect(gapRun.result.gapCommit.authorSequence).toBe(8);
		expect(gapRun.result.reservedBlock).toMatchObject({ from: 9, issuedThrough: 9, to: 13 });

		const afterRecovery = await blocks2.inspectSequenceBlockState(SCOPE);
		expect(afterRecovery.issuedThrough).toBe(9);
		expect(afterRecovery.lineage).toEqual({ exhausted: false, next: 13 });
		expect(afterRecovery.owedRange).toBeNull();
		expect(afterRecovery.abandonedRanges).toEqual([{ from: 1, gapSequence: 8, to: 8 }]);

		// Gap-covered numbers [1, 8) still return null cleanly without latching corruption.
		expect(await reopened.store.readIssued(SCOPE, 1)).toBeNull();
		expect(await reopened.store.readIssued(SCOPE, 7)).toBeNull();
		expect(await reopened.store.readIssued(SCOPE, 8)).toEqual(gapRun.result.gapCommit);

		// Next signed move takes sequence 9 (never reuses [1, 8)!).
		const seq9 = await blocks2.signFromBlock({
			buildAndSign: (seq) => makeSignedCommit(SCOPE, seq, { action: "placeBlock", x: 9, y: 0 }),
			scope: SCOPE,
		});
		expect(seq9.authorSequence).toBe(9);

		// Adopt lostSeq1 inside abandoned range [1, 8): succeeds once, idempotent second time.
		const adopted1 = await blocks2.adoptIssued({
			authorPublicKey: PUBLIC_KEY,
			authorSequence: 1,
			envelope: lostSeq1.envelope,
			expectedAnchor: ANCHOR,
			scope: SCOPE,
		});
		expect(adopted1).toMatchObject({ adopted: true, alreadyPresent: false });
		expect(await reopened.store.readIssued(SCOPE, 1)).toEqual(lostSeq1);

		const adoptedAgain = await blocks2.adoptIssued({
			authorPublicKey: PUBLIC_KEY,
			authorSequence: 1,
			envelope: lostSeq1.envelope,
			expectedAnchor: ANCHOR,
			scope: SCOPE,
		});
		expect(adoptedAgain).toMatchObject({ adopted: false, alreadyPresent: true });

		// Adopt refusals: outside abandoned range, forged signature.
		const outside = makeSignedCommit(SCOPE, 10, { action: "placeBlock", x: 10, y: 0 });
		await expect(
			blocks2.adoptIssued({
				authorPublicKey: PUBLIC_KEY,
				authorSequence: 10,
				envelope: outside.envelope,
				expectedAnchor: ANCHOR,
				scope: SCOPE,
			})
		).rejects.toMatchObject({ code: "ISSUANCE_INVALID_ARGUMENT" });

		const forgedSeed = new Uint8Array(32).fill(0x99);
		const forged = makeSignedCommit(SCOPE, 2, { action: "placeBlock", x: 2, y: 0 }, forgedSeed);
		await expect(
			blocks2.adoptIssued({
				authorPublicKey: PUBLIC_KEY,
				authorSequence: 2,
				envelope: forged.envelope,
				expectedAnchor: ANCHOR,
				scope: SCOPE,
			})
		).rejects.toMatchObject({ code: "ISSUANCE_INVALID_ARGUMENT" });

		// Unexplained missing row below issuedThrough (NOT gap-covered): delete seq 0 directly -> MUST latch!
		await reopened.store.close();
		const rawDb = await rawIdbRequest(indexedDB.open(idbName));
		try {
			const tx = rawDb.transaction(["issuedRecords", "issuanceOutbox"], "readwrite");
			tx.objectStore("issuedRecords").delete([SCOPE.objectId, SCOPE.author, 0]);
			tx.objectStore("issuanceOutbox").delete([SCOPE.objectId, SCOPE.author, 0]);
			await rawIdbTxComplete(tx);
		} finally {
			rawDb.close();
		}
		const tampered = await openDedicatedStore(primaryDatabaseName);
		await expect(tampered.store.readIssued(SCOPE, 0)).rejects.toMatchObject({ code: "ISSUANCE_RECOVERY_CORRUPT" });
	});

	it("prunes across gap-covered prefixes below issuedThrough, enforces G22 capacity, preserves non-block schema, and fails closed on future formatVersion", async () => {
		const { idbName, primaryDatabaseName, store } = await openDedicatedStore();
		const blocks = required(durableIssuanceSequenceBlocksForStore(store), "issuance blocks");
		expect(blocks).toBeDefined();

		// 1. Fresh store without sequence blocks keeps exact v3 schema (formatVersion 3).
		const initialState = await blocks.inspectSequenceBlockState(SCOPE);
		expect(initialState.formatVersion).toBe(3);

		// 2. G22 capacity check: block pre-charge exceeding ISSUANCE_RETIREMENT_LIMITS.maxBytes is refused.
		await expect(blocks.reserveBlock({ blockSize: 64, maxRowBytes: 16_384, scope: SCOPE })).rejects.toMatchObject({
			code: "ISSUANCE_RETRY_REQUIRED",
		});
		expect(await store.readLineage(SCOPE)).toEqual({ exhausted: false, next: 0 });

		// 3. Reserve [0, 4), flush seq 0, crash, gap at seq 4 covering [1, 4), mark published, prune through 4.
		await blocks.reserveBlock({ blockSize: 4, maxRowBytes: 4_096, scope: SCOPE });
		await blocks.signFromBlock({
			buildAndSign: (seq) => makeSignedCommit(SCOPE, seq, { action: "placeBlock", x: 0, y: 0 }),
			scope: SCOPE,
		});
		await blocks.flushIssued({ publishState: "published", scope: SCOPE });
		await store.close();

		const reopened = await openDedicatedStore(primaryDatabaseName);
		const blocks2 = required(durableIssuanceSequenceBlocksForStore(reopened.store), "reopened issuance blocks");
		const { gapCommit } = await blocks2.issueGapAndReserve({
			buildAndSignGap: ({ authorSequence, from, to }) =>
				makeSignedCommit(SCOPE, authorSequence, { action: AUTHOR_GAP_ACTION, from, to, version: 1 }),
			maxRowBytes: 4_096,
			nextBlockSize: 4,
			scope: SCOPE,
		});
		await reopened.store.compareAndMarkOutboxPublished({
			authorSequence: gapCommit.authorSequence,
			digest: gapCommit.envelope.digest,
			scope: SCOPE,
		});

		const maintenance = required(durableIssuancePruningMaintenanceForStore(reopened.store), "issuance maintenance");
		const pruneState = await maintenance.inspectPruningState(SCOPE);
		// Prune at or above issuedThrough (5 >= 5) must fail closed (G19).
		await expect(
			maintenance.prunePublishedPrefix({
				closedEpoch: 0,
				commitQcRef: { byteLength: 64, digest: "c".repeat(64) },
				expectedLineage: pruneState.lineage,
				expectedPrunedThroughAuthorSequence: pruneState.prunedThroughAuthorSequence,
				scope: SCOPE,
				snapshotManifestDigest: "d".repeat(64),
				throughAuthorSequence: 5,
			})
		).rejects.toMatchObject({ code: "ISSUANCE_RETRY_REQUIRED" });

		// Prune through 4 (row 0, abandoned [1, 4), gap record 4) succeeds!
		const receipt = await maintenance.prunePublishedPrefix({
			closedEpoch: 0,
			commitQcRef: { byteLength: 64, digest: "c".repeat(64) },
			expectedLineage: pruneState.lineage,
			expectedPrunedThroughAuthorSequence: pruneState.prunedThroughAuthorSequence,
			scope: SCOPE,
			snapshotManifestDigest: "d".repeat(64),
			throughAuthorSequence: 4,
		});
		expect(receipt.prunedThroughAuthorSequence).toBe(4);
		expect(await reopened.store.readIssued(SCOPE, 0)).toBeNull();
		expect(await reopened.store.readIssued(SCOPE, 4)).toBeNull();
		await reopened.store.close();

		// 4. Fail-closed version guard (G16/G25): unknown future sequenceBlock formatVersion fails closed!
		const rawDb = await rawIdbRequest(indexedDB.open(idbName));
		try {
			const tx = rawDb.transaction(["lineages"], "readwrite");
			const lineages = tx.objectStore("lineages");
			const existing = (await rawIdbRequest(lineages.get([SCOPE.objectId, SCOPE.author]))) as Record<string, unknown>;
			expect(existing.sequenceBlock).toBeDefined();
			lineages.put({
				...existing,
				sequenceBlock: {
					...(existing.sequenceBlock as Record<string, unknown>),
					formatVersion: 99,
				},
			});
			await rawIdbTxComplete(tx);
		} finally {
			rawDb.close();
		}
		const futureReader = await openDedicatedStore(primaryDatabaseName);
		await expect(futureReader.store.readLineage(SCOPE)).rejects.toMatchObject({
			code: "ISSUANCE_UNSUPPORTED_SCHEMA",
		});
		expect(ISSUANCE_RETIREMENT_LIMITS.maxBytes).toBeGreaterThan(0);
	});

	it("supports sequence blocks in room-database mode while keeping ROOM_CATALOG store names unchanged", async () => {
		const { databaseName, store } = await openRoomStore();
		const blocks = required(durableIssuanceSequenceBlocksForStore(store), "issuance blocks");
		expect(blocks).toBeDefined();

		const reserveRun = await countIdbTransactions(() =>
			blocks.reserveBlock({ blockSize: 4, maxRowBytes: 4_096, scope: SCOPE })
		);
		expect(reserveRun.readwriteTxns).toBe(1);

		const signRun = await countIdbTransactions(() =>
			blocks.signFromBlock({
				buildAndSign: (seq) => makeSignedCommit(SCOPE, seq, { action: "placeBlock", x: 1, y: 1 }),
				scope: SCOPE,
			})
		);
		expect(signRun.totalTxns).toBe(0);
		expect(signRun.result.authorSequence).toBe(0);

		const flushRun = await countIdbTransactions(() => blocks.flushIssued({ publishState: "published", scope: SCOPE }));
		expect(flushRun.readwriteTxns).toBe(1);
		expect(await store.readIssued(SCOPE, 0)).toEqual(signRun.result);

		// Verify ROOM_CATALOG object stores remain unchanged (no extra stores added).
		await store.close();
		const rawDb = await rawIdbRequest(indexedDB.open(databaseName));
		try {
			const issuanceStores = [...rawDb.objectStoreNames].filter((n) => n.startsWith("issuance:")).sort();
			expect(issuanceStores).toEqual([
				"issuance:issuanceOutbox",
				"issuance:issuedRecords",
				"issuance:lineages",
				"issuance:retirementControls",
				"issuance:settlementPlans",
			]);
		} finally {
			rawDb.close();
		}
	});

	it("SB7 browser contract: adoptIssued accepts genuine own row in open post-crash owedRange [issuedThrough, next) before gap commit and preserves exact bytes across issueGapAndReserve", async () => {
		const { primaryDatabaseName, store } = await openDedicatedStore();
		const blocks = durableIssuanceSequenceBlocksForStore(store);
		expect(blocks).toBeDefined();
		if (blocks === undefined) throw new TypeError("missing sequence blocks");
		await blocks.reserveBlock({ blockSize: 6, maxRowBytes: 4_096, scope: SCOPE });
		await blocks.signFromBlock({
			buildAndSign: (seq) => makeSignedCommit(SCOPE, seq, { action: "placeBlock", x: 0, y: 0 }),
			scope: SCOPE,
		});
		await blocks.flushIssued({ publishState: "published", scope: SCOPE });
		const unsavedMove1 = await blocks.signFromBlock({
			buildAndSign: (seq) => makeSignedCommit(SCOPE, seq, { action: "placeBlock", x: 1, y: 1 }),
			scope: SCOPE,
		});
		await store.close();

		const reopened = await openDedicatedStore(primaryDatabaseName);
		const blocks2 = durableIssuanceSequenceBlocksForStore(reopened.store);
		expect(blocks2).toBeDefined();
		if (blocks2 === undefined) throw new TypeError("missing sequence blocks on reopen");
		// Pre-gap open owed range [1, 6): peer returns unsavedMove1 BEFORE gap commit!
		const preGapAdopted = await blocks2.adoptIssued({
			authorPublicKey: PUBLIC_KEY,
			authorSequence: 1,
			envelope: unsavedMove1.envelope,
			expectedAnchor: ANCHOR,
			scope: SCOPE,
		});
		expect(preGapAdopted).toMatchObject({ adopted: true, alreadyPresent: false });
		expect(await reopened.store.readIssued(SCOPE, 1)).toEqual(unsavedMove1);

		// Outside owedRange (seq 6) is still strictly refused!
		const outside = makeSignedCommit(SCOPE, 6, { action: "placeBlock", x: 6, y: 6 });
		await expect(
			blocks2.adoptIssued({
				authorPublicKey: PUBLIC_KEY,
				authorSequence: 6,
				envelope: outside.envelope,
				expectedAnchor: ANCHOR,
				scope: SCOPE,
			})
		).rejects.toThrow();

		// Committing gap at seq 6 preserves exact adopted bytes at seq 1!
		const gapRes = await blocks2.issueGapAndReserve({
			buildAndSignGap: ({ authorSequence, from, to }) =>
				makeSignedCommit(SCOPE, authorSequence, { action: AUTHOR_GAP_ACTION, from, to, version: 1 }),
			maxRowBytes: 4_096,
			nextBlockSize: 4,
			scope: SCOPE,
		});
		expect(gapRes.gapRange).toEqual({ from: 1, gapSequence: 6, to: 6 });
		expect(await reopened.store.readIssued(SCOPE, 1)).toEqual(unsavedMove1);
		await reopened.store.close();
	});
});
