import "fake-indexeddb/auto";
import { encodeCanonical } from "@ts-drp/canonical";
import { verifySnapshotStreamWithReceipt } from "@ts-drp/compaction/snapshot-quarantine-receipt";
import type { SnapshotVerificationReceipt } from "@ts-drp/compaction/snapshot-quarantine-receipt";
import {
	type BlobDigest,
	digestBlob,
	type GenerationId,
	type GenerationRef,
	parseGenerationId,
	parseStorageObjectId,
	type StorageObjectId,
} from "@ts-drp/storage";
import type { SnapshotQuarantineScope, VerifiedSnapshotQuarantineReference } from "@ts-drp/storage/snapshot-transfer";
import { afterEach, describe, expect, it } from "vitest";

import { required, requireMethods } from "./fixtures/requirements.js";
import { createSnapshotQuarantineFixture } from "../../../tests/fixtures/phase-4c-v3/snapshot-quarantine-contract.js";
import { createBrowserRoomAheDurableStore } from "../src/internal/idb-adapter.js";
import { acquireSharedRoomReadReservation } from "../src/internal/native-read-reservation.js";
import { prepareBrowserRoomDatabase } from "../src/internal/schema-idb.js";
import { createInternalSealEvidenceStore } from "../src/internal/seal-evidence-store.js";
import { createInternalSealVoteStore } from "../src/internal/seal-vote-store.js";
import { openSigningBackend } from "../src/internal/signing-backend.js";
import { createBrowserRoomDurableIssuanceStore } from "../src/issuance.js";
import { createBrowserRoomLiveJournalStore } from "../src/live-journal.js";
import { openBrowserRoomSealSigningStore } from "../src/seal-signing.js";
import { createBrowserRoomSnapshotQuarantineStore } from "../src/snapshot-transfer.js";

const restores: (() => void)[] = [];
const closers: (() => Promise<void>)[] = [];
let dbSeq = 0;

afterEach(async () => {
	for (const restore of restores.splice(0).reverse()) restore();
	for (const close of closers.splice(0).reverse()) await close();
});

const freshDb = (label: string): string => `tx-collapse-${label}-${++dbSeq}-${crypto.randomUUID()}`;

function mustObjectId(label: string): StorageObjectId {
	const parsed = parseStorageObjectId(`${label}:${"a".repeat(32)}`);
	if (!parsed.ok) throw new Error("invalid objectId fixture");
	return parsed.value;
}

function mustGenId(hexByte: string): GenerationId {
	const parsed = parseGenerationId(hexByte.repeat(32));
	if (!parsed.ok) throw new Error("invalid generationId fixture");
	return parsed.value;
}

function mustDigest(bytes: Uint8Array): BlobDigest {
	const result = digestBlob(bytes);
	if (!result.ok) throw new Error("invalid blob digest");
	return result.value;
}

function countTransactions(): Readonly<{
	readwriteStrict: number;
	readwriteRelaxed: number;
	readonly: number;
	reset(): void;
}> {
	const counts = { readwriteStrict: 0, readwriteRelaxed: 0, readonly: 0 };
	const proto = IDBDatabase.prototype;
	const original = proto.transaction;
	proto.transaction = function (this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>): IDBTransaction {
		const mode = args[1] ?? "readonly";
		const opts = args[2];
		if (mode === "readwrite") {
			if (opts?.durability === "strict") counts.readwriteStrict += 1;
			else counts.readwriteRelaxed += 1;
		} else {
			counts.readonly += 1;
		}
		return Reflect.apply(original, this, args) as IDBTransaction;
	};
	restores.push(() => {
		proto.transaction = original;
	});
	return {
		get readwriteStrict(): number {
			return counts.readwriteStrict;
		},
		get readwriteRelaxed(): number {
			return counts.readwriteRelaxed;
		},
		get readonly(): number {
			return counts.readonly;
		},
		reset(): void {
			counts.readwriteStrict = 0;
			counts.readwriteRelaxed = 0;
			counts.readonly = 0;
		},
	};
}

function rawReadAll(databaseName: string, storeName: string): Promise<unknown[]> {
	return new Promise((resolve, reject) => {
		const openReq = indexedDB.open(databaseName);
		openReq.onerror = (): void => reject(openReq.error);
		openReq.onsuccess = (): void => {
			const db = openReq.result;
			const tx = db.transaction([storeName], "readonly");
			const req = tx.objectStore(storeName).getAll();
			req.onerror = (): void => {
				db.close();
				reject(req.error);
			};
			req.onsuccess = (): void => {
				const rows = req.result as unknown[];
				tx.oncomplete = (): void => {
					db.close();
					resolve(rows);
				};
				tx.onabort = (): void => {
					db.close();
					reject(tx.error ?? new Error("aborted"));
				};
			};
		};
	});
}

describe("Track 11a Wave 1: Browser IDB Hold & Transaction Collapse", () => {
	it("commits AHE begin + blobs + promotions + complete in ONE strict IDB tx and leaves zero orphans on mid-tx failure", async () => {
		const databaseName = freshDb("ahe-batch");
		await prepareBrowserRoomDatabase({ databaseName });
		const store = await createBrowserRoomAheDurableStore({ databaseName });
		closers.push(() => store.close());

		const objectId = mustObjectId("ahe-batch");
		const gen1 = mustGenId("11");
		const b1 = encodeCanonical({ kind: "blob", n: 1 });
		const b2 = encodeCanonical({ kind: "blob", n: 2 });
		const b3 = encodeCanonical({ kind: "blob", n: 3 });
		const d1 = mustDigest(b1);
		const d2 = mustDigest(b2);
		const d3 = mustDigest(b3);
		const closure: readonly GenerationRef[] = [
			{ digest: d1, byteLength: b1.byteLength },
			{ digest: d2, byteLength: b2.byteLength },
			{ digest: d3, byteLength: b3.byteLength },
		];

		const commitBatch = Reflect.get(
			store as object,
			Symbol.for("ts-drp.storage-browser.aheCommitStagedGenerationBatch")
		) as (
			input: unknown
		) => Promise<
			| { ok: true; value: { generation: { state: string }; stepResults: readonly unknown[] } }
			| { ok: false; reason: string }
		>;
		expect(typeof commitBatch).toBe("function");
		const counter = countTransactions();
		const committed = await commitBatch({
			objectId,
			generationId: gen1,
			baseExpectedHead: { kind: "none", objectId },
			closure,
			blobs: [
				{ digest: d1, bytes: b1 },
				{ digest: d2, bytes: b2 },
				{ digest: d3, bytes: b3 },
			],
			promotedDigests: [d1, d2, d3],
		});
		expect(committed.ok).toBe(true);
		if (!committed.ok) throw new Error("expected batch commit success");
		expect(committed.value.generation.state).toBe("Complete");
		expect(committed.value.stepResults).toHaveLength(1 + 3 + 3 + 1);
		// Single strict readwrite transaction instead of 8 serial strict transactions.
		expect(counter.readwriteStrict).toBe(1);
		expect(counter.readwriteRelaxed).toBe(0);

		const swapped = await store.swapHead({
			objectId,
			generationId: gen1,
			expectedHead: { kind: "none", objectId },
		});
		expect(swapped.ok).toBe(true);

		// Atomic rollback on mid-tx failure: omit b3 from blobs so promoteReference(d3) fails mid-tx.
		const gen2 = mustGenId("22");
		const b4 = encodeCanonical({ kind: "blob", n: 4 });
		const b5 = encodeCanonical({ kind: "blob", n: 5 });
		const d4 = mustDigest(b4);
		const d5 = mustDigest(b5);
		const head = await store.readHead(objectId);
		if (!head.ok || head.value.kind !== "present") throw new Error("expected present head");
		counter.reset();
		const failed = await commitBatch({
			objectId,
			generationId: gen2,
			baseExpectedHead: head.value,
			closure: [
				{ digest: d4, byteLength: b4.byteLength },
				{ digest: d5, byteLength: b5.byteLength },
			],
			blobs: [{ digest: d4, bytes: b4 }], // d5 intentionally missing
			promotedDigests: [d4, d5],
		});
		expect(failed.ok).toBe(false);
		expect(counter.readwriteStrict).toBe(1);
		// Zero half-staged orphans for gen2 or d4 on disk.
		const generations = (await rawReadAll(databaseName, "ahe:generations")) as Array<{ generationId: string }>;
		expect(generations.map((row) => row.generationId)).toEqual([gen1]);
		const blobProbe = await store.probeBlobPresence([d4, d5]);
		expect(blobProbe).toEqual({ ok: true, value: [false, false] });
	});

	it("shares ONE HeldReadView across all 5 room-DB namespaces with strict isolation and per-handle revocation", async () => {
		const databaseName = freshDb("shared-view");
		await prepareBrowserRoomDatabase({ databaseName });
		const ahe = await createBrowserRoomAheDurableStore({ databaseName });
		const issuance = await createBrowserRoomDurableIssuanceStore({ databaseName });
		const journal = await createBrowserRoomLiveJournalStore({ databaseName });
		const signing = await openBrowserRoomSealSigningStore({ databaseName });
		const snapshot = await createBrowserRoomSnapshotQuarantineStore({ databaseName });
		closers.push(
			() => snapshot.close(),
			() => signing.close(),
			() => journal.close(),
			() => issuance.close(),
			() => ahe.close()
		);

		const objectId = mustObjectId("shared-view");
		const counter = countTransactions();
		const shared = await acquireSharedRoomReadReservation({ databaseName, objectId });
		try {
			// Opening the room connection takes 1 layout check readonly tx + 1 single HeldReadView readonly tx
			// covering ALL 5 room namespaces (not 5 separate HeldReadViews).
			expect(shared.namespaces).toEqual(["ahe", "issuance", "journal", "signing", "snapshot"]);
			expect(counter.readwriteStrict).toBe(0);
			const readonlyAfterAcquire = counter.readonly;

			// Reads across the owners join the single shared HeldReadView without opening new IDB transactions.
			const headRead = await ahe.readHead(objectId);
			expect(headRead).toEqual({ ok: true, value: { kind: "none", objectId } });
			expect(counter.readonly).toBe(readonlyAfterAcquire);

			// Releasing one namespace handle immediately revokes that handle (including in-flight checks)
			// while remaining handles stay active.
			const aheHandle = shared.handle("ahe");
			const journalHandle = shared.handle("journal");
			const inflightAheCheck = aheHandle.check();
			await aheHandle.release();
			await expect(inflightAheCheck).rejects.toThrow("NATIVE_READ_RESERVATION_RELEASED");
			await expect(aheHandle.check()).rejects.toThrow("NATIVE_READ_RESERVATION_RELEASED");
			await expect(journalHandle.check()).resolves.toBeUndefined();

			// Releasing the remaining handles closes the single shared view cleanly.
			await shared.handle("issuance").release();
			await shared.handle("signing").release();
			await shared.handle("snapshot").release();
			await journalHandle.release();
			await expect(shared.check()).rejects.toThrow("NATIVE_READ_RESERVATION_RELEASED");
		} finally {
			await shared.release();
		}
	});

	it("commits <= 1 MiB small snapshots in ONE strict IDB tx and reuses verified scopes without readwrite txns", async () => {
		const databaseName = freshDb("small-snap");
		await prepareBrowserRoomDatabase({ databaseName });
		const store = await createBrowserRoomSnapshotQuarantineStore({ databaseName });
		closers.push(() => store.close());

		const fixture = createSnapshotQuarantineFixture({
			objectId: "small-snap-room",
			chunks: [new Uint8Array(131_072).fill(1), new Uint8Array(131_072).fill(2), new Uint8Array(1024).fill(3)],
		});

		// Path 1: single-tx openAndCommitSmallSnapshot (openScope + 3 chunks + verify + complete in 1 strict tx).
		const counter = countTransactions();
		const openAtomic = Reflect.get(
			store as object,
			Symbol.for("ts-drp.storage-browser.openAndCommitSmallSnapshot")
		) as (
			decl: unknown,
			chunks: readonly Uint8Array[]
		) => Promise<
			Readonly<{
				scope: SnapshotQuarantineScope<SnapshotVerificationReceipt>;
				reference: VerifiedSnapshotQuarantineReference;
			}>
		>;
		expect(typeof openAtomic).toBe("function");
		// Mutating caller-owned input after invoking openAndCommitSmallSnapshot cannot affect reopen.
		const mutableDecl = {
			chunks: fixture.declaration.chunks.map((chunk) => ({ ...chunk })),
			exactCanonicalManifestBytes: new Uint8Array(fixture.declaration.exactCanonicalManifestBytes),
			scope: { ...fixture.declaration.scope },
			totalBytes: fixture.declaration.totalBytes,
		};
		const commitPromise = openAtomic(mutableDecl, fixture.chunks);
		mutableDecl.exactCanonicalManifestBytes.fill(0);
		mutableDecl.scope.manifestDigest = "00".repeat(32);
		const committed = await commitPromise;
		expect(committed.reference.chunkCount).toBe(3);
		expect(counter.readwriteStrict).toBe(1);
		expect(counter.readwriteRelaxed).toBe(0);
		expect(await committed.scope.status()).toMatchObject({ kind: "verified", missingIndices: [] });
		await committed.scope.release();

		// Re-opening an already-verified scope takes ZERO readwrite transactions.
		counter.reset();
		const reopened = await store.openScope(fixture.declaration);
		expect(counter.readwriteStrict).toBe(0);
		expect(await reopened.missingIndices()).toEqual([]);
		await reopened.release();

		// Path 2: smallSnapshotBatch hook used by receiveKernel (all chunk writes + complete in 1 strict tx).
		const fixture2 = createSnapshotQuarantineFixture({
			objectId: "small-snap-batch-room",
			chunks: [new Uint8Array(131_072).fill(4), new Uint8Array(512).fill(5)],
		});
		const scope2 = await store.openScope(fixture2.declaration);
		const batchHook = Reflect.get(scope2 as object, Symbol.for("ts-drp.storage-browser.smallSnapshotBatch")) as
			| Readonly<{ begin(): void; abort(): Promise<void> }>
			| undefined;
		expect(batchHook).toBeDefined();
		counter.reset();
		required(batchHook, "small snapshot batch hook").begin();
		const verified = verifySnapshotStreamWithReceipt({
			exactCanonicalManifestBytes: fixture2.declaration.exactCanonicalManifestBytes,
			expectedManifestDigest: fixture2.declaration.scope.manifestDigest,
			expectedScope: fixture2.declaration.scope,
			profile: { maxManifestBytes: 212_387, maxSnapshotBytes: 268_435_456, snapshotChunkBytes: 131_072 },
			quarantine: scope2.verificationQuarantine,
			source: {
				read: (descriptor) => Promise.resolve(new Uint8Array(fixture2.chunks[descriptor.index])),
			},
		});
		const ref2 = await scope2.complete(await verified.receipt);
		expect(ref2.chunkCount).toBe(2);
		// Both chunk writes + complete committed inside ONE strict readwrite tx (vs 3).
		expect(counter.readwriteStrict).toBe(1);
		expect(counter.readwriteRelaxed).toBe(0);
		await scope2.release();
	});

	it("coalesces 1-of-1 creator-seal prepare + commit + QCs + evidence into ONE strict IDB tx", async () => {
		const databaseName = freshDb("solo-seal");
		await prepareBrowserRoomDatabase({ databaseName });
		const backend = await openSigningBackend({ databaseName }, true);
		const voteStore = createInternalSealVoteStore(backend, { databaseName }, true);
		const evidenceStore = createInternalSealEvidenceStore(backend, true);
		closers.push(() => backend.participant.close());

		const objectId = "solo-seal-room";
		const signerId = "creator-1";
		const anchor = "aa".repeat(32);
		const valueDigest = "bb".repeat(32);
		const proposalHash = "cc".repeat(32);
		const prepareQcDigest = "dd".repeat(32);
		const commitQcDigest = "ee".repeat(32);
		const sig = new Uint8Array(64).fill(7);
		const pub = new Uint8Array(32).fill(9);
		const cutBytes = encodeCanonical({ kind: "drp-hard-epoch-cut", objectId, epoch: 0 });
		const prepPreimage = encodeCanonical({
			kind: "drp-seal-vote",
			objectId,
			epoch: 0,
			phase: "prepare",
			round: 0,
			signerId,
			proposalDigest: valueDigest,
		});
		const commitPreimage = encodeCanonical({
			kind: "drp-seal-vote",
			objectId,
			epoch: 0,
			phase: "commit",
			round: 0,
			signerId,
			proposalDigest: valueDigest,
		});
		const prepareQcBytes = encodeCanonical({
			kind: "drp-seal-qc",
			objectId,
			epoch: 0,
			phase: "prepare",
			round: 0,
			proposalDigest: valueDigest,
			proposalHash,
			votes: [{ signerId, signature: sig, exactCanonicalPreimageBytes: prepPreimage }],
		});
		const commitQcBytes = encodeCanonical({
			kind: "drp-seal-qc",
			objectId,
			epoch: 0,
			phase: "commit",
			round: 0,
			proposalDigest: valueDigest,
			proposalHash,
			votes: [{ signerId, signature: sig, exactCanonicalPreimageBytes: commitPreimage }],
		});
		const evidenceRecord = {
			anchor,
			epoch: 0,
			exactCanonicalCommitQcBytes: commitQcBytes,
			exactCanonicalCutValueBytes: cutBytes,
			exactCanonicalPrepareQcBytes: prepareQcBytes,
			exactCanonicalTrustStateRecordBytes: null,
			objectId,
			phase: "commit-qc-committed" as const,
			revision: 4,
			signerId,
			signerPublicKey: pub,
			storageIncarnation: backend.incarnation,
			valueDigest,
		};

		const counter = countTransactions();
		requireMethods(voteStore, "commitSoloSealBatch");
		const res = await voteStore.commitSoloSealBatch({
			anchor,
			epoch: 0,
			expectedIncarnation: backend.incarnation,
			expectedRevision: 0,
			objectId,
			proposalHash,
			quorum: 1,
			round: 0,
			signerId,
			signers: [signerId],
			valueDigest,
			prepareVoteCarrier: {
				exactCanonicalPreimageBytes: prepPreimage,
				signature: sig,
			},
			prepareQcDigest,
			prepareQcBytes,
			commitVoteCarrier: {
				exactCanonicalPreimageBytes: commitPreimage,
				signature: sig,
			},
			commitQcDigest,
			commitQcBytes,
			evidenceRecord,
			expectedEvidencePhase: null,
		});
		expect(res).toEqual({ ok: true, revision: 4, writes: 6 });
		expect(counter.readwriteStrict).toBe(1);
		expect(counter.readwriteRelaxed).toBe(0);

		const allEvidence = await evidenceStore.readAll();
		expect(allEvidence).toHaveLength(1);
		expect(allEvidence[0]?.phase).toBe("commit-qc-committed");

		// Attempting another solo batch on an already-finalized epoch fails closed with FINALIZED_VALUE_CONFLICT.
		const prepPreimageR1 = encodeCanonical({
			kind: "drp-seal-vote",
			objectId,
			epoch: 0,
			phase: "prepare",
			round: 1,
			signerId,
			proposalDigest: valueDigest,
		});
		const commitPreimageR1 = encodeCanonical({
			kind: "drp-seal-vote",
			objectId,
			epoch: 0,
			phase: "commit",
			round: 1,
			signerId,
			proposalDigest: valueDigest,
		});
		const prepareQcBytesR1 = encodeCanonical({
			kind: "drp-seal-qc",
			objectId,
			epoch: 0,
			phase: "prepare",
			round: 1,
			proposalDigest: valueDigest,
			proposalHash,
			votes: [{ signerId, signature: sig, exactCanonicalPreimageBytes: prepPreimageR1 }],
		});
		const commitQcBytesR1 = encodeCanonical({
			kind: "drp-seal-qc",
			objectId,
			epoch: 0,
			phase: "commit",
			round: 1,
			proposalDigest: valueDigest,
			proposalHash,
			votes: [{ signerId, signature: sig, exactCanonicalPreimageBytes: commitPreimageR1 }],
		});
		const finalizedConflict = await voteStore.commitSoloSealBatch({
			anchor,
			epoch: 0,
			expectedIncarnation: backend.incarnation,
			expectedRevision: 4,
			objectId,
			proposalHash,
			quorum: 1,
			round: 1,
			signerId,
			signers: [signerId],
			valueDigest,
			prepareVoteCarrier: { exactCanonicalPreimageBytes: prepPreimageR1, signature: sig },
			prepareQcDigest: "11".repeat(32),
			prepareQcBytes: prepareQcBytesR1,
			commitVoteCarrier: { exactCanonicalPreimageBytes: commitPreimageR1, signature: sig },
			commitQcDigest: "22".repeat(32),
			commitQcBytes: commitQcBytesR1,
			evidenceRecord: {
				...evidenceRecord,
				exactCanonicalPrepareQcBytes: prepareQcBytesR1,
				exactCanonicalCommitQcBytes: commitQcBytesR1,
			},
			expectedEvidencePhase: "commit-qc-committed",
		});
		expect(finalizedConflict).toEqual({ ok: false, reason: "FINALIZED_VALUE_CONFLICT", writes: 0 });

		// Stale incarnation returns STORAGE_LOSS promptly without hanging on aborted frontier checks.
		const prepPreimageE2 = encodeCanonical({
			kind: "drp-seal-vote",
			objectId,
			epoch: 2,
			phase: "prepare",
			round: 0,
			signerId,
			proposalDigest: valueDigest,
		});
		const commitPreimageE2 = encodeCanonical({
			kind: "drp-seal-vote",
			objectId,
			epoch: 2,
			phase: "commit",
			round: 0,
			signerId,
			proposalDigest: valueDigest,
		});
		const prepareQcBytesE2 = encodeCanonical({
			kind: "drp-seal-qc",
			objectId,
			epoch: 2,
			phase: "prepare",
			round: 0,
			proposalDigest: valueDigest,
			proposalHash,
			votes: [{ signerId, signature: sig, exactCanonicalPreimageBytes: prepPreimageE2 }],
		});
		const commitQcBytesE2 = encodeCanonical({
			kind: "drp-seal-qc",
			objectId,
			epoch: 2,
			phase: "commit",
			round: 0,
			proposalDigest: valueDigest,
			proposalHash,
			votes: [{ signerId, signature: sig, exactCanonicalPreimageBytes: commitPreimageE2 }],
		});
		const staleIncarnation = await voteStore.commitSoloSealBatch({
			anchor,
			epoch: 2,
			expectedIncarnation: "stale-incarnation-value",
			expectedRevision: 0,
			objectId,
			proposalHash,
			quorum: 1,
			round: 0,
			signerId,
			signers: [signerId],
			valueDigest,
			prepareVoteCarrier: { exactCanonicalPreimageBytes: prepPreimageE2, signature: sig },
			prepareQcDigest,
			prepareQcBytes: prepareQcBytesE2,
			commitVoteCarrier: { exactCanonicalPreimageBytes: commitPreimageE2, signature: sig },
			commitQcDigest,
			commitQcBytes: commitQcBytesE2,
			evidenceRecord: {
				...evidenceRecord,
				epoch: 2,
				exactCanonicalPrepareQcBytes: prepareQcBytesE2,
				exactCanonicalCommitQcBytes: commitQcBytesE2,
				storageIncarnation: "stale-incarnation-value",
			},
			expectedEvidencePhase: null,
		});
		expect(staleIncarnation).toEqual({ ok: false, reason: "STORAGE_LOSS", writes: 0 });

		// Multi-signer requests are rejected fail-closed with zero writes.
		counter.reset();
		const bad = await voteStore.commitSoloSealBatch({
			anchor,
			epoch: 1,
			expectedIncarnation: backend.incarnation,
			expectedRevision: 0,
			objectId,
			proposalHash,
			quorum: 2 as unknown as 1,
			round: 0,
			signerId,
			signers: [signerId, "signer-2"] as unknown as readonly [string],
			valueDigest,
			prepareVoteCarrier: {
				exactCanonicalPreimageBytes: prepPreimage,
				signature: sig,
			},
			prepareQcDigest,
			prepareQcBytes,
			commitVoteCarrier: {
				exactCanonicalPreimageBytes: commitPreimage,
				signature: sig,
			},
			commitQcDigest,
			commitQcBytes,
			evidenceRecord: { ...evidenceRecord, epoch: 1 },
			expectedEvidencePhase: null,
		});
		expect(bad).toEqual({ ok: false, reason: "MALFORMED_INPUT", writes: 0 });
		expect(counter.readwriteStrict).toBe(0);
	});
});
