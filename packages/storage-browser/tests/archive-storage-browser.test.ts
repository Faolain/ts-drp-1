import "fake-indexeddb/auto";
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	type ArchiveLimits,
	type ArchiveRecord,
	type ClosedArchiveSourceRecord,
	type ClosedEpochArchive,
	CompactMerkleAccumulator,
	createVerifiedArchivePager,
	deriveClosedEpochArchiveAppend,
	EMPTY_MERKLE_ROOT,
	type EpochVertex,
	produceClosedEpochArchive,
	type UntrustedArchivePageSource,
	verifyInclusion,
} from "@ts-drp/compaction";
import {
	digestReceivedVertexPreimage,
	vertexCanonicalBytes,
} from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import {
	type ArchiveAppendCapacityBound,
	type ArchiveAppendDeclaration,
	type ArchiveArtifactRef,
	type ArchiveCapacityDeclaration,
	type ArchiveIndexPosition,
	type ArchiveStorage,
	type ArchiveStorageCapacity,
	digestBlob,
} from "@ts-drp/storage";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createNodeArchiveStorage } from "../../storage-node/src/archive.js";
import { createBrowserArchiveStorage } from "../src/archive.js";

const CAPACITY: ArchiveStorageCapacity = {
	maxArtifactBytes: 4096,
	maxTotalEncodedBytes: 65536,
	maxArtifacts: 64,
	maxAppendArtifacts: 16,
	maxAppendEncodedBytes: 16384,
	maxControlBytes: 8192,
	maxReadPageEntries: 4,
	maxReadPageBytes: 8192,
	maxReadHandles: 1,
	maxQueuedCalls: 8,
};

const ARCHIVE_LIMITS: ArchiveLimits = {
	maxSegmentBytes: 4096,
	maxRecordsPerSegment: 1,
	chunkBytes: 256,
	maxChunks: 16,
	maxSegments: 4,
};

const OBJECT_ID = "creator:archive-browser-parity";
const GENESIS = "1".repeat(64);
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const hashBytes = (value: string): Uint8Array => new Uint8Array(Buffer.from(value, "hex"));
const blobHash = (bytes: Uint8Array): string => {
	const result = digestBlob(bytes);
	if (!result.ok) throw new Error("invalid fixture bytes");
	return result.value;
};

const openStores: ArchiveStorage[] = [];
const tempDirs: string[] = [];
let dbCounter = 0;

function freshDbName(label: string): string {
	return `ts-drp-archive-browser-${label}-${++dbCounter}-${Date.now()}`;
}

async function freshSqliteFile(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "ts-drp-archive-browser-parity-"));
	tempDirs.push(dir);
	return join(dir, "archive.sqlite");
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = (): void => resolve(request.result);
		request.onerror = (): void => reject(request.error ?? new Error("IDB request failed"));
	});
}

function idbTerminal(tx: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		tx.oncomplete = (): void => resolve();
		tx.onabort = (): void => reject(tx.error ?? new Error("IDB transaction aborted"));
	});
}

afterEach(async () => {
	for (const store of openStores.splice(0)) {
		await store.close();
	}
	for (const dir of tempDirs.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

async function openBrowserArchive(
	databaseName: string,
	initialization: "create" | "reopen" = "create",
	policy: ArchiveStorageCapacity = CAPACITY,
	objectId = OBJECT_ID,
	pinnedGenesisAnchorDigest = GENESIS
): Promise<ArchiveStorage> {
	const store = await createBrowserArchiveStorage({
		databaseName,
		initialization,
		objectId,
		pinnedGenesisAnchorDigest,
		capacity: policy,
	});
	openStores.push(store);
	return store;
}

function openNodeArchive(
	filename: string,
	initialization: "create" | "reopen" = "create",
	policy: ArchiveStorageCapacity = CAPACITY
): ArchiveStorage {
	const store = createNodeArchiveStorage({
		filename,
		initialization,
		objectId: OBJECT_ID,
		pinnedGenesisAnchorDigest: GENESIS,
		capacity: policy,
	});
	openStores.push(store);
	return store;
}

function buildMechanicalAppend(
	expected: ArchiveIndexPosition,
	previous = new CompactMerkleAccumulator(),
	count = 2
): {
	declaration: ArchiveAppendDeclaration;
	artifacts: Array<{ ref: ArchiveArtifactRef; bytes: Uint8Array }>;
	accumulator: CompactMerkleAccumulator;
} {
	const accumulator = CompactMerkleAccumulator.fromSnapshot(previous.snapshot());
	const artifacts: Array<{ ref: ArchiveArtifactRef; bytes: Uint8Array }> = [];
	const entries: ArchiveArtifactRef[] = [];
	for (let offset = 0; offset < count; offset++) {
		const ordinal = expected.lastOrdinal + 1 + offset;
		const payload = encodeCanonical({ browserParityFixture: true, ordinal });
		const payloadDigest = hex(hashDomain("ts-drp/archive-payload/v3", payload));
		const chunkDigest = hex(
			hashDomain(
				"ts-drp/archive-chunk/v3",
				encodeCanonical(OBJECT_ID),
				encodeCanonical(ordinal),
				encodeCanonical(0),
				payload
			)
		);
		const chunkRef: ArchiveArtifactRef = {
			kind: "chunk",
			digest: chunkDigest,
			byteLength: payload.byteLength,
			startOrdinal: ordinal,
			chunkIndex: 0,
		};
		const descriptor = encodeCanonical({
			kind: "drp-archive-segment",
			protocolMajor: 3,
			encodingVersion: "drp-canonical-profile-1",
			schemaVersion: 1,
			objectId: OBJECT_ID,
			epoch: expected.revision,
			startOrdinal: ordinal,
			endOrdinal: ordinal,
			recordCount: 1,
			payloadDigest,
			totalBytes: payload.byteLength,
			chunks: [{ index: 0, digest: chunkDigest, byteLength: payload.byteLength }],
		});
		const segmentRef: ArchiveArtifactRef = {
			kind: "segment",
			digest: hex(hashDomain("ts-drp/archive-segment/v3", descriptor)),
			byteLength: descriptor.byteLength,
		};
		const leaf = encodeCanonical({
			objectId: OBJECT_ID,
			startOrdinal: ordinal,
			endOrdinal: ordinal,
			recordCount: 1,
			segmentDigest: segmentRef.digest,
			payloadDigest,
		});
		const entryRef: ArchiveArtifactRef = {
			kind: "index-entry",
			digest: blobHash(leaf),
			byteLength: leaf.byteLength,
		};
		artifacts.push(
			{ ref: chunkRef, bytes: payload },
			{ ref: segmentRef, bytes: descriptor },
			{ ref: entryRef, bytes: leaf }
		);
		entries.push(entryRef);
		accumulator.append(leaf);
	}
	const declaration: ArchiveAppendDeclaration = {
		objectId: OBJECT_ID,
		pinnedGenesisAnchorDigest: GENESIS,
		sourceEpoch: expected.revision,
		sourceAnchorDigest: "3".repeat(64),
		sourceCloseSetRoot: "4".repeat(64),
		expected,
		targetRoot: hex(accumulator.root()),
		artifacts: artifacts.map((item) => item.ref),
		indexEntries: entries,
	};
	return { declaration, artifacts, accumulator };
}

function buildCapacityDeclaration(
	plan: ReturnType<typeof buildMechanicalAppend>,
	continuation = plan
): ArchiveCapacityDeclaration {
	const bound = (source: ReturnType<typeof buildMechanicalAppend>): ArchiveAppendCapacityBound => ({
		artifactBytes: source.artifacts.reduce((sum, item) => sum + item.bytes.byteLength, 0),
		artifactCount: source.artifacts.length,
		indexEntries: source.declaration.indexEntries.length,
		maxArtifactBytes: Math.max(...source.artifacts.map((item) => item.bytes.byteLength)),
	});
	return {
		objectId: OBJECT_ID,
		pinnedGenesisAnchorDigest: GENESIS,
		sourceEpoch: plan.declaration.sourceEpoch,
		sourceAnchorDigest: plan.declaration.sourceAnchorDigest,
		expected: plan.declaration.expected,
		current: bound(plan),
		continuation: bound(continuation),
	};
}

async function completeAppend(
	store: ArchiveStorage,
	plan: ReturnType<typeof buildMechanicalAppend>
): Promise<ArchiveIndexPosition> {
	const begun = await store.beginAppend(plan.declaration);
	for (const artifact of plan.artifacts) {
		await store.writeArtifact({ intentDigest: begun.intentDigest, ref: artifact.ref, bytes: artifact.bytes });
	}
	const prepared = await store.prepareAppend(begun.intentDigest);
	expect(prepared.target.root).toBe(plan.declaration.targetRoot);
	return store.commitPreparedAppend({ intentDigest: begun.intentDigest, expected: plan.declaration.expected });
}

async function produceEpochFixture(
	epoch: number,
	previousHistorySnapshot = new CompactMerkleAccumulator().snapshot(),
	archiveRoot = hex(EMPTY_MERKLE_ROOT)
): Promise<ClosedEpochArchive> {
	const previous = CompactMerkleAccumulator.fromSnapshot(previousHistorySnapshot);
	const anchorBytes = encodeCanonical({
		kind: "drp-epoch-anchor",
		protocolMajor: 3,
		objectId: OBJECT_ID,
		epoch,
		aclDigest: "11".repeat(32),
		archiveIndexRoot: archiveRoot,
		blueprintDigest: "22".repeat(32),
		cryptoSuiteId: "ed25519-sha256-v3",
		cutDigest: "33".repeat(32),
		historyRoot: hex(previous.root()),
		historySize: previous.size,
		parametersDigest: "44".repeat(32),
		previousAnchor: "55".repeat(32),
		profileDigest: "66".repeat(32),
		signerSetDigest: "77".repeat(32),
		stateDigest: "88".repeat(32),
	});
	const anchor = hex(hashDomain("ts-drp/epoch-anchor/v3", anchorBytes));
	const vertices = new Map<string, EpochVertex>([
		[
			anchor,
			{
				kind: "drp-epoch-anchor",
				objectId: OBJECT_ID,
				epoch,
				hash: anchor,
				dependencies: [],
			},
		],
	]);
	const sources: ClosedArchiveSourceRecord[] = [];
	const keys = [generateKeyPairSync("ed25519"), generateKeyPairSync("ed25519")];
	let dependency = anchor;
	for (let index = 0; index < keys.length; index++) {
		const operation = { kind: "chat-message", text: `epoch ${epoch} msg ${index}` };
		const exactCanonicalPreimageBytes = vertexCanonicalBytes({
			kind: "drp-vertex",
			protocolMajor: 3,
			objectId: OBJECT_ID,
			epoch,
			anchor,
			author: `writer-${index}`,
			authorSequence: 0,
			logicalTime: index + 1,
			dependencies: [dependency],
			operation,
		});
		const vertexDigest = hex(digestReceivedVertexPreimage(exactCanonicalPreimageBytes));
		const keyPair = keys[index];
		if (keyPair === undefined) throw new Error("missing fixture key pair");
		const detachedSignature = new Uint8Array(
			sign(null, digestReceivedVertexPreimage(exactCanonicalPreimageBytes), keyPair.privateKey)
		);
		vertices.set(vertexDigest, {
			kind: "drp-vertex",
			objectId: OBJECT_ID,
			epoch,
			anchor,
			dependencies: [dependency],
			hash: vertexDigest,
			operation,
		});
		sources.push({ vertexDigest, exactCanonicalPreimageBytes, detachedSignature });
		dependency = vertexDigest;
	}
	return produceClosedEpochArchive({
		close: {
			exactCanonicalEpochAnchorPreimageBytes: anchorBytes,
			vertices,
			frontier: [dependency],
			authenticatedCanonicalPreimageByteLengths: new Map(
				sources.map((source) => [source.vertexDigest, source.exactCanonicalPreimageBytes.byteLength])
			),
			maxEpochBytes: 8192,
			maxEpochVertices: 4,
			previousHistorySnapshot,
		},
		sourceRecords: sources,
		limits: ARCHIVE_LIMITS,
	});
}

describe("Phase 7a.1 Browser IndexedDB ArchiveStorage", () => {
	it("matches Node createNodeArchiveStorage byte-for-byte across multi-epoch appends, Merkle proofs, frontiers, and status", async () => {
		const dbName = freshDbName("node-parity");
		const sqliteFile = await freshSqliteFile();
		const browser = await openBrowserArchive(dbName, "create");
		const node = openNodeArchive(sqliteFile, "create");

		expect(await browser.inspect()).toEqual(await node.inspect());

		// Epoch 0 (3 segments) + Epoch 1 (2 segments) + Epoch 2 (2 segments)
		let previousAcc = new CompactMerkleAccumulator();
		const allArtifacts: Array<{ ref: ArchiveArtifactRef; bytes: Uint8Array }> = [];
		for (const segmentCount of [3, 2, 2]) {
			const expected = (await browser.inspect()).position;
			const plan = buildMechanicalAppend(expected, previousAcc, segmentCount);
			const capacityDecl = buildCapacityDeclaration(plan);
			const [browserPromise, nodePromise] = await Promise.all([
				browser.reserveCapacity(capacityDecl),
				node.reserveCapacity(capacityDecl),
			]);
			expect(browserPromise).toEqual(nodePromise);

			const [browserPos, nodePos] = await Promise.all([completeAppend(browser, plan), completeAppend(node, plan)]);
			expect(browserPos).toEqual(nodePos);
			expect(await browser.inspect()).toEqual(await node.inspect());
			allArtifacts.push(...plan.artifacts);
			previousAcc = plan.accumulator;
		}

		const finalPos = (await browser.inspect()).position;
		expect(finalPos.size).toBe(7);
		expect(finalPos.lastOrdinal).toBe(6);

		// Verify exact byte parity for every artifact, frontier, and paginated Merkle inclusion proofs
		const [browserRead, nodeRead] = await Promise.all([browser.acquireRead(finalPos), node.acquireRead(finalPos)]);
		try {
			expect(await browserRead.readIndexFrontier()).toEqual(await nodeRead.readIndexFrontier());

			for (const artifact of allArtifacts) {
				expect(await browserRead.lookupArtifact(artifact.ref.digest)).toEqual(
					await nodeRead.lookupArtifact(artifact.ref.digest)
				);
				expect(await browserRead.readArtifact(artifact.ref)).toEqual(await nodeRead.readArtifact(artifact.ref));
			}

			const [browserPage1, nodePage1] = await Promise.all([
				browserRead.readIndexPage({ afterLeafIndex: null, limit: 4 }),
				nodeRead.readIndexPage({ afterLeafIndex: null, limit: 4 }),
			]);
			const [browserPage2, nodePage2] = await Promise.all([
				browserRead.readIndexPage({ afterLeafIndex: 3, limit: 4 }),
				nodeRead.readIndexPage({ afterLeafIndex: 3, limit: 4 }),
			]);
			expect(browserPage1).toEqual(nodePage1);
			expect(browserPage2).toEqual(nodePage2);

			const allPages = [...browserPage1, ...browserPage2];
			expect(allPages.map((entry) => entry.leafIndex)).toEqual([0, 1, 2, 3, 4, 5, 6]);
			for (const entry of allPages) {
				expect(verifyInclusion(entry.exactCanonicalEntryBytes, entry.proof, hashBytes(finalPos.root))).toBe(true);
			}
			await browserRead.check();
			await nodeRead.check();
		} finally {
			await browserRead.release();
			await nodeRead.release();
		}
	});

	it("persists partial appends, prepared state, capacity promises, and committed history across reopen", async () => {
		const dbName = freshDbName("reopen-resume");
		let browser = await openBrowserArchive(dbName, "create");
		const initial = (await browser.inspect()).position;
		const plan = buildMechanicalAppend(initial, undefined, 2);
		const promise = await browser.reserveCapacity(buildCapacityDeclaration(plan));

		const begun = await browser.beginAppend(plan.declaration);
		const firstArtifact = plan.artifacts[0];
		if (firstArtifact === undefined) throw new Error("missing first artifact");
		await browser.writeArtifact({ intentDigest: begun.intentDigest, ...firstArtifact });
		const partialStatus = await browser.inspect();
		await expect(browser.prepareAppend(begun.intentDigest)).rejects.toThrow(/MISSING/);

		// Close & reopen mid-append
		await browser.close();
		browser = await openBrowserArchive(dbName, "reopen");
		expect(await browser.inspect()).toEqual(partialStatus);
		expect(await browser.reserveCapacity(buildCapacityDeclaration(plan))).toEqual(partialStatus.capacityPromise);
		expect(promise.promiseDigest).toBe(partialStatus.capacityPromise?.promiseDigest);
		expect(await browser.beginAppend(plan.declaration)).toEqual(begun);
		expect(
			await browser.readAppendDeclaration({
				sourceEpoch: plan.declaration.sourceEpoch,
				sourceAnchorDigest: plan.declaration.sourceAnchorDigest,
				sourceCloseSetRoot: plan.declaration.sourceCloseSetRoot,
			})
		).toEqual({ intentDigest: begun.intentDigest, declaration: plan.declaration, phase: "writing" });

		// Finish writing, prepare, close & reopen before commit
		for (const artifact of plan.artifacts) {
			await browser.writeArtifact({ intentDigest: begun.intentDigest, ...artifact });
		}
		const prepared = await browser.prepareAppend(begun.intentDigest);
		expect((await browser.inspect()).position).toEqual(initial);
		await browser.close();

		browser = await openBrowserArchive(dbName, "reopen");
		expect(await browser.prepareAppend(begun.intentDigest)).toEqual(prepared);
		const committed = await browser.commitPreparedAppend({ intentDigest: begun.intentDigest, expected: initial });
		expect(committed).toEqual(prepared.target);
		expect(await browser.commitPreparedAppend({ intentDigest: begun.intentDigest, expected: initial })).toEqual(
			committed
		);
		expect(await browser.beginAppend(plan.declaration)).toEqual({
			intentDigest: begun.intentDigest,
			phase: "committed",
		});

		await browser.close();
		browser = await openBrowserArchive(dbName, "reopen");
		const read = await browser.acquireRead(committed);
		try {
			for (const artifact of plan.artifacts) {
				expect(await read.readArtifact(artifact.ref)).toEqual(artifact.bytes);
			}
		} finally {
			await read.release();
		}
	});

	it("stores real closed-epoch archive artifacts from produceClosedEpochArchive + deriveClosedEpochArchiveAppend", async () => {
		const dbName = freshDbName("real-archive");
		const browser = await openBrowserArchive(dbName, "create");
		const archive = await produceEpochFixture(0);
		const plan = await deriveClosedEpochArchiveAppend({
			archive,
			expectedPreviousRoot: hex(EMPTY_MERKLE_ROOT),
			previousSnapshot: new CompactMerkleAccumulator().snapshot(),
			previousEndOrdinal: -1,
			limits: ARCHIVE_LIMITS,
		});
		const expected = (await browser.inspect()).position;
		const declaration: ArchiveAppendDeclaration = {
			objectId: archive.objectId,
			pinnedGenesisAnchorDigest: GENESIS,
			sourceEpoch: archive.epoch,
			sourceAnchorDigest: archive.sourceAnchorDigest,
			sourceCloseSetRoot: archive.closeSetRoot,
			expected,
			targetRoot: plan.binding.targetArchiveIndexRoot,
			artifacts: plan.artifacts.map((item) => item.ref),
			indexEntries: plan.indexEntries,
		};
		const begun = await browser.beginAppend(declaration);
		for (const artifact of plan.artifacts) {
			await browser.writeArtifact({ intentDigest: begun.intentDigest, ref: artifact.ref, bytes: artifact.bytes });
		}
		await browser.prepareAppend(begun.intentDigest);
		const committed = await browser.commitPreparedAppend({ intentDigest: begun.intentDigest, expected });
		expect(committed.root).toBe(plan.binding.targetArchiveIndexRoot);

		const read = await browser.acquireRead(committed);
		try {
			const page = await read.readIndexPage({ afterLeafIndex: null, limit: 4 });
			expect(page).toHaveLength(archive.segments.length);
			for (const entry of page) {
				expect(verifyInclusion(entry.exactCanonicalEntryBytes, entry.proof, hashBytes(committed.root))).toBe(true);
			}
		} finally {
			await read.release();
		}
	});

	it("fails closed on missing reopen, duplicate create, version downgrade, scope/policy mismatch, and on-disk tampering", async () => {
		const missing = freshDbName("missing-reopen");
		await expect(openBrowserArchive(missing, "reopen")).rejects.toThrow();

		// Create succeeds once, duplicate create refuses without clobbering
		const dbName = freshDbName("tamper-and-guards");
		let browser = await openBrowserArchive(dbName, "create");
		const initial = (await browser.inspect()).position;
		const plan = buildMechanicalAppend(initial, undefined, 2);
		const committed = await completeAppend(browser, plan);
		await browser.close();

		await expect(openBrowserArchive(dbName, "create")).rejects.toThrow(/EMPTY_STORE|CREATE/);
		await expect(openBrowserArchive(dbName, "reopen", CAPACITY, "creator:foreign")).rejects.toThrow(/MISMATCH/);
		await expect(
			openBrowserArchive(dbName, "reopen", { ...CAPACITY, maxReadHandles: CAPACITY.maxReadHandles + 1 })
		).rejects.toThrow(/MISMATCH/);

		// Tamper with a stored artifact's bytes directly in IndexedDB -> read & next append fail closed
		const rawDb = await idbRequest(indexedDB.open(dbName));
		const lastArtifact = plan.artifacts[plan.artifacts.length - 1];
		if (lastArtifact === undefined) throw new Error("missing last artifact");
		const tamperedBytes = new Uint8Array(lastArtifact.bytes);
		tamperedBytes[0] = (tamperedBytes[0] ?? 0) ^ 0xff;
		const tamperTx = rawDb.transaction(["archive_artifacts"], "readwrite", { durability: "strict" });
		const store = tamperTx.objectStore("archive_artifacts");
		const existing = (await idbRequest(store.get(lastArtifact.ref.digest))) as Record<string, unknown>;
		store.put({ ...existing, bytes: tamperedBytes });
		await idbTerminal(tamperTx);
		rawDb.close();

		browser = await openBrowserArchive(dbName, "reopen");
		const read = await browser.acquireRead(committed);
		try {
			await expect(read.readArtifact(lastArtifact.ref)).rejects.toThrow(/ALTERED|CORRUPT/);
		} finally {
			await read.release();
		}
		const nextPlan = buildMechanicalAppend(committed, plan.accumulator, 1);
		await expect(browser.beginAppend(nextPlan.declaration)).rejects.toThrow(/ALTERED|CORRUPT/);
		await browser.close();

		// Version downgrade refusal: create a DB at version 2 and attempt to reopen at version 1
		const futureDbName = freshDbName("future-v2");
		const openReq = indexedDB.open(futureDbName, 2);
		openReq.onupgradeneeded = (): void => {
			openReq.result.createObjectStore("archive_control");
			openReq.result.createObjectStore("archive_artifacts", { keyPath: "digest" });
			openReq.result.createObjectStore("archive_leaves", { keyPath: "leafIndex" });
			openReq.result.createObjectStore("archive_nodes", { keyPath: ["start", "size"] });
		};
		const futureDb = await idbRequest(openReq);
		futureDb.close();
		await expect(openBrowserArchive(futureDbName, "reopen")).rejects.toThrow(/SCHEMA|VERSION|UNSUPPORTED/);
	});

	it("captures writeArtifact bytes synchronously before queueing and enforces capacity and read revocation", async () => {
		const dbName = freshDbName("sync-capture");
		const browser = await openBrowserArchive(dbName, "create", { ...CAPACITY, maxQueuedCalls: 2 });
		const first = await browser.inspect();
		const plan = buildMechanicalAppend(first.position, undefined, 1);
		const begun = await browser.beginAppend(plan.declaration);

		// Mutate caller's Uint8Array right after calling writeArtifact -> stored bytes must stay intact
		const firstArtifact = plan.artifacts[0];
		if (firstArtifact === undefined) throw new Error("missing first artifact");
		const mutable = new Uint8Array(firstArtifact.bytes);
		const writePromise = browser.writeArtifact({
			intentDigest: begun.intentDigest,
			ref: firstArtifact.ref,
			bytes: mutable,
		});
		mutable.fill(0);
		await writePromise;

		for (const artifact of plan.artifacts.slice(1)) {
			await browser.writeArtifact({ intentDigest: begun.intentDigest, ...artifact });
		}
		await browser.prepareAppend(begun.intentDigest);
		const committed = await browser.commitPreparedAppend({
			intentDigest: begun.intentDigest,
			expected: first.position,
		});

		const read = await browser.acquireRead(committed);
		expect(await read.readArtifact(firstArtifact.ref)).toEqual(firstArtifact.bytes);
		const next = browser.acquireRead(committed);
		await read.release();
		await (await next).release(); // The next reader waited for its turn.
		await expect(read.check()).rejects.toThrow(/REVOKED/);
		await browser.close();
		await expect(browser.inspect()).rejects.toThrow(/CLOSED/);
	});

	it("integrates browser IndexedDB ArchiveStorage with createVerifiedArchivePager for Merkle-verified demand paging and hot overlay", async () => {
		const dbName = freshDbName("pager-integration");
		const browser = await openBrowserArchive(dbName, "create");
		const archive = await produceEpochFixture(0);
		const plan = await deriveClosedEpochArchiveAppend({
			archive,
			expectedPreviousRoot: hex(EMPTY_MERKLE_ROOT),
			previousSnapshot: new CompactMerkleAccumulator().snapshot(),
			previousEndOrdinal: -1,
			limits: ARCHIVE_LIMITS,
		});
		const initial = (await browser.inspect()).position;
		const declaration: ArchiveAppendDeclaration = {
			objectId: archive.objectId,
			pinnedGenesisAnchorDigest: GENESIS,
			sourceEpoch: archive.epoch,
			sourceAnchorDigest: archive.sourceAnchorDigest,
			sourceCloseSetRoot: archive.closeSetRoot,
			expected: initial,
			targetRoot: plan.binding.targetArchiveIndexRoot,
			artifacts: plan.artifacts.map((item) => item.ref),
			indexEntries: plan.indexEntries,
		};
		const begun = await browser.beginAppend(declaration);
		for (const artifact of plan.artifacts) {
			await browser.writeArtifact({ intentDigest: begun.intentDigest, ref: artifact.ref, bytes: artifact.bytes });
		}
		await browser.prepareAppend(begun.intentDigest);
		const committed = await browser.commitPreparedAppend({ intentDigest: begun.intentDigest, expected: initial });

		const source: UntrustedArchivePageSource = {
			fetchLeafPage: async ({ leafIndex }) => {
				const read = await browser.acquireRead(committed);
				try {
					const entries = await read.readIndexPage({
						afterLeafIndex: leafIndex === 0 ? null : leafIndex - 1,
						limit: 1,
					});
					const leaf = entries[0];
					if (leaf === undefined || leaf.leafIndex !== leafIndex) {
						return { status: "unavailable" };
					}
					const decodedEntry = decodeCanonical(leaf.exactCanonicalEntryBytes) as { segmentDigest: string };
					const descriptorRef = await read.lookupArtifact(decodedEntry.segmentDigest);
					const descriptorBytes = await read.readArtifact(descriptorRef);
					const decodedDescriptor = decodeCanonical(descriptorBytes) as {
						chunks: readonly { digest: string }[];
					};
					const chunks = new Map<string, Uint8Array>();
					let chunkBytesTotal = 0;
					for (const chunkInfo of decodedDescriptor.chunks) {
						const chunkRef = await read.lookupArtifact(chunkInfo.digest);
						const chunkBytes = await read.readArtifact(chunkRef);
						chunks.set(chunkInfo.digest, chunkBytes);
						chunkBytesTotal += chunkBytes.byteLength;
					}
					return {
						status: "ok",
						page: {
							exactCanonicalEntryBytes: leaf.exactCanonicalEntryBytes,
							proof: leaf.proof,
							exactCanonicalDescriptorBytes: descriptorBytes,
							chunks,
						},
						transferredBytes:
							leaf.exactCanonicalEntryBytes.byteLength +
							leaf.proof.auditPath.length * 32 +
							descriptorBytes.byteLength +
							chunkBytesTotal,
					};
				} finally {
					await read.release();
				}
			},
		};

		const pager = createVerifiedArchivePager<string>({
			objectId: archive.objectId,
			maxCachePages: 1,
			limits: ARCHIVE_LIMITS,
			source,
			extract: (record: ArchiveRecord) => {
				const vertex = decodeCanonical(record.exactCanonicalPreimageBytes) as { operation: { text: string } };
				return { key: record.vertexDigest, value: vertex.operation.text };
			},
		});
		const boot = pager.bootstrap({
			objectId: archive.objectId,
			epoch: 1,
			archiveIndexRoot: committed.root,
			archiveIndexSize: committed.size,
			lastArchivedOrdinal: committed.lastOrdinal,
		});
		expect(boot.ok).toBe(true);

		const leaf0 = await pager.getPage(0);
		expect(leaf0.ok).toBe(true);
		if (leaf0.ok) {
			expect(leaf0.items).toHaveLength(1);
			const firstItem = leaf0.items[0];
			if (firstItem === undefined) throw new Error("expected first item");
			expect(firstItem).toMatchObject({ status: "original", value: "epoch 0 msg 0" });
			pager.applyOverlay({ kind: "edit", key: firstItem.key, value: "edited in hot window", version: 1 });
			const leaf0Edited = await pager.getPage(0);
			expect(leaf0Edited.ok).toBe(true);
			if (leaf0Edited.ok) {
				expect(leaf0Edited.fromCache).toBe(true);
				expect(leaf0Edited.items[0]).toMatchObject({ status: "edited", value: "edited in hot window" });
			}
		}

		const leaf1 = await pager.getPage(1);
		expect(leaf1.ok).toBe(true);
		expect(pager.inspect().cachedPageCount).toBe(1);
		expect(pager.inspect().cachedLeafIndices).toEqual([1]);
	});
});
