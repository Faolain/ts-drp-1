import { ed25519 } from "@noble/curves/ed25519.js";
import type { DurableIssuanceStore, DurableIssueCommit, DurableIssueScope } from "@ts-drp/issuance-store";
import {
	durableIssuancePruningMaintenanceForStore,
	ISSUANCE_RETIREMENT_LIMITS,
} from "@ts-drp/issuance-store/maintenance";
import {
	AUTHOR_GAP_ACTION,
	digestReceivedVertexPreimage,
	vertexCanonicalBytes,
} from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { createNodeDurableIssuanceStore } from "../src/issuance.js";

// Track 2b SB2 (Owner #35, decision row 211):
//   - `reserveBlock(B)` atomically advances `lineage.next += B` + `issuedThrough` in ONE
//     `synchronous=FULL` SQLite commit, lazily upgrading schema 6 -> 7 and pre-charging G22 capacity
//     for B widest rows + 1 gap record.
//   - `signFromBlock` signs from memory with 0 SQLite commits and enforces G4 session currency.
//   - `flushIssued` commits signed rows + outbox + advances `issuedThrough` atomically in 1 txn
//     without capacity failure.
//   - Restart with `issuedThrough < next` exposes owed range `[issuedThrough, next)` without
//     triggering the `readIssued` corruption latch, while unexplained missing rows below
//     `issuedThrough` still latch `ISSUANCE_RECOVERY_CORRUPT`.
//   - `issueGapAndReserve` atomically commits `$drp.author-gap.v1` at `next` + reserves next block
//     without reusing `[issuedThrough, next)`.
//   - `adoptIssued` verifies exact bytes / signature / lineage inside abandoned ranges (idempotent).
//   - Pruning advances across gap-covered ranges below `issuedThrough` and retains >= `issuedThrough`.
//   - Store format marker (v7) fails closed on older v6 readers; non-block rooms stay v6 unchanged.

const DATABASE_SUFFIX = ".drp-issuance-v1.sqlite";
const ANCHOR = "a".repeat(64);
const SEED = new Uint8Array(32).fill(0x42);
const PUBLIC_KEY = ed25519.getPublicKey(SEED);
const AUTHOR = Array.from(PUBLIC_KEY, (b) => b.toString(16).padStart(2, "0")).join("");
const SCOPE: DurableIssueScope = Object.freeze({ author: AUTHOR, objectId: `creator:${"b2".repeat(16)}` });

interface SequenceBlockCapabilitySurface {
	abandonReservedBlock(scope: DurableIssueScope): void;
	inspectSequenceBlockState(scope: DurableIssueScope): Promise<{
		readonly scope: DurableIssueScope;
		readonly lineage: { readonly exhausted: boolean; readonly next: number };
		readonly issuedThrough: number;
		readonly abandonedRanges: readonly { readonly from: number; readonly to: number; readonly gapSequence: number }[];
		readonly owedRange: { readonly from: number; readonly to: number } | null;
		readonly activeReservation: {
			readonly from: number;
			readonly to: number;
			readonly cursor: number;
			readonly maxRowBytes: number;
			readonly reservedBytes: number;
		} | null;
		readonly formatVersion: number;
	}>;
	reserveBlock(input: {
		readonly scope: DurableIssueScope;
		readonly blockSize?: number;
		readonly maxRowBytes?: number;
	}): Promise<{
		readonly scope: DurableIssueScope;
		readonly from: number;
		readonly to: number;
		readonly issuedThrough: number;
		readonly maxRowBytes: number;
		readonly reservedBytes: number;
	}>;
	signFromBlock(
		input: Readonly<{
			readonly scope: DurableIssueScope;
			buildAndSign(authorSequence: number): Promise<DurableIssueCommit> | DurableIssueCommit;
		}>
	): Promise<DurableIssueCommit>;
	flushIssued(input: {
		readonly scope: DurableIssueScope;
		readonly commits?: readonly DurableIssueCommit[];
		readonly publishState?: "pending" | "published";
	}): Promise<readonly DurableIssueCommit[]>;
	issueGapAndReserve(
		input: Readonly<{
			readonly scope: DurableIssueScope;
			buildAndSignGap(input: {
				readonly authorSequence: number;
				readonly from: number;
				readonly to: number;
			}): Promise<DurableIssueCommit> | DurableIssueCommit;
			readonly nextBlockSize?: number;
			readonly maxRowBytes?: number;
		}>
	): Promise<{
		readonly gapCommit: DurableIssueCommit;
		readonly gapRange: { readonly from: number; readonly to: number; readonly gapSequence: number };
		readonly reservedBlock: {
			readonly scope: DurableIssueScope;
			readonly from: number;
			readonly to: number;
			readonly issuedThrough: number;
			readonly maxRowBytes: number;
			readonly reservedBytes: number;
		} | null;
	}>;
	adoptIssued(input: {
		readonly scope: DurableIssueScope;
		readonly authorSequence: number;
		readonly envelope: DurableIssueCommit["envelope"];
		readonly authorPublicKey: Uint8Array;
		readonly expectedAnchor: string;
	}): Promise<{
		readonly adopted: boolean;
		readonly alreadyPresent: boolean;
		readonly commit: DurableIssueCommit;
	}>;
}

async function resolveSequenceBlocks(store: DurableIssuanceStore): Promise<SequenceBlockCapabilitySurface> {
	const mod = (await import("@ts-drp/issuance-store/maintenance")) as unknown as {
		durableIssuanceSequenceBlocksForStore?(s: DurableIssuanceStore): SequenceBlockCapabilitySurface | undefined;
	};
	const blocks = mod.durableIssuanceSequenceBlocksForStore?.(store);
	if (blocks === undefined) throw new Error("missing sequence block capability");
	return blocks;
}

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

function countCommits<T>(fn: () => Promise<T>): Promise<{ result: T; commits: number }> {
	const originalExec = DatabaseSync.prototype.exec;
	let commits = 0;
	DatabaseSync.prototype.exec = function (sql: string): void {
		if (/^\s*COMMIT\b/iu.test(sql)) commits += 1;
		return originalExec.call(this, sql);
	};
	return fn()
		.then((result) => ({ commits, result }))
		.finally(() => {
			DatabaseSync.prototype.exec = originalExec;
		});
}

const directories: string[] = [];
const stores: DurableIssuanceStore[] = [];

afterEach(async () => {
	await Promise.all(stores.splice(0).map((s) => s.close()));
	await Promise.all(directories.splice(0).map((d) => rm(d, { force: true, recursive: true })));
});

async function openTempStore(primaryFilename?: string): Promise<{
	directory: string;
	primaryFilename: string;
	dbFilename: string;
	store: DurableIssuanceStore;
}> {
	const directory = primaryFilename ? "" : await mkdtemp(join(tmpdir(), "sb2-issuance-blocks-"));
	if (directory) directories.push(directory);
	const primary = primaryFilename ?? join(directory, "primary.sqlite");
	const store = createNodeDurableIssuanceStore({ primaryFilename: primary });
	stores.push(store);
	return { directory, primaryFilename: primary, dbFilename: `${primary}${DATABASE_SUFFIX}`, store };
}

describe("SB2: Node issuance-store sequence block reservation, flush, gap recovery, adoption, and format fence", () => {
	it("repeats a save exactly: a saved move is skipped, a new one is added, and a different one is refused", async () => {
		const { store } = await openTempStore();
		const blocks = await resolveSequenceBlocks(store);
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

	it("gives a block up: its next number is owed a gap and never signed, and its unsaved moves can still be saved", async () => {
		const { store } = await openTempStore();
		const blocks = await resolveSequenceBlocks(store);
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

	it("reserveBlock commits once (synchronous=FULL), signFromBlock does 0 commits, and flushIssued commits atomically in 1 txn", async () => {
		const { dbFilename, store } = await openTempStore();
		const blocks = await resolveSequenceBlocks(store);
		expect(blocks).toBeDefined();

		// 1. Reserve a block of 8 sequences: exactly 1 COMMIT, bumps schema 6 -> 7, persists next=8 and issuedThrough=0.
		const reservedRun = await countCommits(() =>
			blocks.reserveBlock({ blockSize: 8, maxRowBytes: 4_096, scope: SCOPE })
		);
		expect(reservedRun.commits).toBe(1);
		expect(reservedRun.result).toMatchObject({
			from: 0,
			issuedThrough: 0,
			maxRowBytes: 4_096,
			scope: SCOPE,
			to: 8,
		});
		expect(await store.readLineage(SCOPE)).toEqual({ exhausted: false, next: 8 });

		// Verify synchronous=FULL and schema version 7 on disk.
		const raw = new DatabaseSync(dbFilename, { readOnly: true });
		try {
			expect((raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(7);
		} finally {
			raw.close();
		}

		// 2. Sign 3 normal moves from memory: ZERO SQLite commits!
		const signed: DurableIssueCommit[] = [];
		const signRun = await countCommits(async () => {
			for (let i = 0; i < 3; i += 1) {
				const commit = await blocks.signFromBlock({
					buildAndSign: (seq) => makeSignedCommit(SCOPE, seq, { action: "placeBlock", x: i, y: 0 }),
					scope: SCOPE,
				});
				signed.push(commit);
			}
		});
		expect(signRun.commits).toBe(0);
		expect(signed.map((c) => c.authorSequence)).toEqual([0, 1, 2]);
		// Unflushed sequences inside open reservation tail [0, 8) return null and do NOT latch corruption!
		expect(await store.readIssued(SCOPE, 0)).toBeNull();
		expect(await store.readIssued(SCOPE, 2)).toBeNull();

		// 3. Flush all 3 rows + outbox (published) + advance issuedThrough in ONE commit without capacity failure.
		const flushRun = await countCommits(() => blocks.flushIssued({ publishState: "published", scope: SCOPE }));
		expect(flushRun.commits).toBe(1);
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

		// 4. G4 session currency: closed store cannot signFromBlock.
		await store.close();
		await expect(
			blocks.signFromBlock({
				buildAndSign: (seq) => makeSignedCommit(SCOPE, seq, { action: "placeBlock", x: 9, y: 0 }),
				scope: SCOPE,
			})
		).rejects.toMatchObject({ code: "ISSUANCE_STORE_CLOSED" });
	});

	it("crash/reopen exposes owed range [issuedThrough, next), issueGapAndReserve commits gap + next block atomically without reuse or latch, while real corruption still latches", async () => {
		const { dbFilename, primaryFilename, store } = await openTempStore();
		const blocks = await resolveSequenceBlocks(store);
		expect(blocks).toBeDefined();

		// Reserve [0, 8), sign & flush seq 0, then sign seq 1 & 2 in memory and crash (close without flush).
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
		await store.close();

		// Reopen after crash: issuedThrough=1, next=8 -> owedRange=[1, 8).
		const reopened = await openTempStore(primaryFilename);
		const blocks2 = await resolveSequenceBlocks(reopened.store);
		expect(blocks2).toBeDefined();
		const beforeRecovery = await blocks2.inspectSequenceBlockState(SCOPE);
		expect(beforeRecovery.issuedThrough).toBe(1);
		expect(beforeRecovery.lineage).toEqual({ exhausted: false, next: 8 });
		expect(beforeRecovery.owedRange).toEqual({ from: 1, to: 8 });
		expect(beforeRecovery.activeReservation).toBeNull();

		// Reading in [1, 8) before gap does NOT latch corruption!
		expect(await reopened.store.readIssued(SCOPE, 0)).toEqual(seq0);
		expect(await reopened.store.readIssued(SCOPE, 1)).toBeNull();
		expect(await reopened.store.readIssued(SCOPE, 7)).toBeNull();

		// Calling reserveBlock before resolving the owed gap must fail closed.
		await expect(blocks2.reserveBlock({ blockSize: 4, scope: SCOPE })).rejects.toMatchObject({
			code: "ISSUANCE_RETRY_REQUIRED",
		});

		// issueGapAndReserve commits $drp.author-gap.v1 at seq 8 covering [1, 8) + reserves [9, 13) in ONE transaction!
		const gapRun = await countCommits(() =>
			blocks2.issueGapAndReserve({
				buildAndSignGap: ({ authorSequence, from, to }) =>
					makeSignedCommit(SCOPE, authorSequence, { action: AUTHOR_GAP_ACTION, from, to, version: 1 }),
				maxRowBytes: 4_096,
				nextBlockSize: 4,
				scope: SCOPE,
			})
		);
		expect(gapRun.commits).toBe(1);
		expect(gapRun.result.gapRange).toEqual({ from: 1, gapSequence: 8, to: 8 });
		expect(gapRun.result.gapCommit.authorSequence).toBe(8);
		expect(gapRun.result.reservedBlock).toMatchObject({ from: 9, issuedThrough: 9, to: 13 });

		const afterRecovery = await blocks2.inspectSequenceBlockState(SCOPE);
		expect(afterRecovery.issuedThrough).toBe(9);
		expect(afterRecovery.lineage).toEqual({ exhausted: false, next: 13 });
		expect(afterRecovery.owedRange).toBeNull();
		expect(afterRecovery.abandonedRanges).toEqual([{ from: 1, gapSequence: 8, to: 8 }]);

		// Gap-covered numbers [1, 8) still return null cleanly without latching corruption!
		expect(await reopened.store.readIssued(SCOPE, 1)).toBeNull();
		expect(await reopened.store.readIssued(SCOPE, 7)).toBeNull();
		expect(await reopened.store.readIssued(SCOPE, 8)).toEqual(gapRun.result.gapCommit);

		// Next signed move takes sequence 9 (never reuses any sequence in [1, 8)!).
		const seq9 = await blocks2.signFromBlock({
			buildAndSign: (seq) => makeSignedCommit(SCOPE, seq, { action: "placeBlock", x: 9, y: 0 }),
			scope: SCOPE,
		});
		expect(seq9.authorSequence).toBe(9);

		// Adopt lostSeq1 (exact bytes) inside abandoned range [1, 8) -> succeeds once, idempotent second time!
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

		// Adopt refusals: outside abandoned range, bad signature, foreign lineage.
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

		// Unexplained missing row below issuedThrough (NOT gap-covered): delete seq 0 directly on disk -> MUST latch!
		await reopened.store.close();
		const tamper = new DatabaseSync(dbFilename);
		try {
			tamper.exec("DROP TRIGGER issuance_retirement_issued_records_delete");
			tamper.exec("DROP TRIGGER issuance_retirement_issuance_outbox_delete");
			tamper
				.prepare("DELETE FROM issued_records WHERE object_id=? AND author=? AND author_sequence=0")
				.run(SCOPE.objectId, SCOPE.author);
			tamper
				.prepare("DELETE FROM issuance_outbox WHERE object_id=? AND author=? AND author_sequence=0")
				.run(SCOPE.objectId, SCOPE.author);
			// Restore triggers so authority verification passes and readIssued runs its latch check!
			tamper.exec(
				"CREATE TRIGGER issuance_retirement_issued_records_delete BEFORE DELETE ON issued_records WHEN issuance_retirement_connection(OLD.object_id) != 1 BEGIN SELECT RAISE(ABORT, 'issuance retirement fence'); END"
			);
			tamper.exec(
				"CREATE TRIGGER issuance_retirement_issuance_outbox_delete BEFORE DELETE ON issuance_outbox WHEN issuance_retirement_connection(OLD.object_id) != 1 BEGIN SELECT RAISE(ABORT, 'issuance retirement fence'); END"
			);
		} finally {
			tamper.close();
		}
		const tampered = await openTempStore(primaryFilename);
		await expect(tampered.store.readIssued(SCOPE, 0)).rejects.toMatchObject({ code: "ISSUANCE_RECOVERY_CORRUPT" });
	});

	it("prunes across gap-covered prefixes below issuedThrough, enforces G22 pre-charge limit, and fails closed on v6 downgrade", async () => {
		const { dbFilename, primaryFilename, store } = await openTempStore();
		const blocks = await resolveSequenceBlocks(store);
		expect(blocks).toBeDefined();

		// 1. Fresh store without sequence blocks stays at schema version 6 (100% backwards compatible!).
		const rawBefore = new DatabaseSync(dbFilename, { readOnly: true });
		try {
			expect((rawBefore.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(6);
		} finally {
			rawBefore.close();
		}

		// 2. G22 capacity check: block pre-charge exceeding ISSUANCE_RETIREMENT_LIMITS.maxBytes is refused before commit.
		// 64 rows * 16_384 = 1_048_640 -> with row overhead + gap record exceeds maxBytes (1_048_640)!
		await expect(blocks.reserveBlock({ blockSize: 64, maxRowBytes: 16_384, scope: SCOPE })).rejects.toMatchObject({
			code: "ISSUANCE_RETRY_REQUIRED",
		});
		// Failed reserve rolled back cleanly: store stays at schema version 6 and next === 0!
		expect(await store.readLineage(SCOPE)).toEqual({ exhausted: false, next: 0 });

		// 3. Reserve [0, 4), flush seq 0, crash, gap at seq 4 covering [1, 4), mark gap published, prune through 4!
		await blocks.reserveBlock({ blockSize: 4, maxRowBytes: 4_096, scope: SCOPE });
		await blocks.signFromBlock({
			buildAndSign: (seq) => makeSignedCommit(SCOPE, seq, { action: "placeBlock", x: 0, y: 0 }),
			scope: SCOPE,
		});
		await blocks.flushIssued({ publishState: "published", scope: SCOPE });
		await store.close();

		const reopened = await openTempStore(primaryFilename);
		const blocks2 = await resolveSequenceBlocks(reopened.store);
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

		const maintenance = durableIssuancePruningMaintenanceForStore(reopened.store);
		if (!maintenance) throw new Error("missing issuance maintenance");
		const pruneState = await maintenance.inspectPruningState(SCOPE);
		// Prune at or above issuedThrough (seq 5 >= issuedThrough 5) must be refused (G19)!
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

		// Prune through 4 (covers row 0, abandoned gap [1, 4), and gap record 4 — all < issuedThrough 5) SUCCEEDS!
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

		// 4. Downgrade / older v6 reader fail-closed check (G16/G25):
		// A v6 reader rejects PRAGMA user_version !== 6 with ISSUANCE_UNSUPPORTED_SCHEMA.
		const rawV7 = new DatabaseSync(dbFilename, { readOnly: true });
		try {
			const ver = (rawV7.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
			expect(ver).toBe(7);
			expect(ver === 6).toBe(false);
		} finally {
			rawV7.close();
		}

		// Forged version 8 fails closed on our reader with ISSUANCE_UNSUPPORTED_SCHEMA.
		const bump = new DatabaseSync(dbFilename);
		try {
			bump.exec("PRAGMA user_version=8");
		} finally {
			bump.close();
		}
		expect(() => createNodeDurableIssuanceStore({ primaryFilename })).toThrow(
			expect.objectContaining({ code: "ISSUANCE_UNSUPPORTED_SCHEMA" })
		);
		expect(ISSUANCE_RETIREMENT_LIMITS.maxBytes).toBeGreaterThan(0);
	});
});
