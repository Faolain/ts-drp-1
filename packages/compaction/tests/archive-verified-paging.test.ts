import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	digestReceivedVertexPreimage,
	vertexCanonicalBytes,
} from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
	appendArchiveIndex,
	type ArchiveLimits,
	type ArchiveRecord,
	type ArchiveSegment,
	type ClosedArchiveSourceRecord,
	produceClosedEpochArchive,
} from "../src/archive.js";
import { buildMerkleTree, CompactMerkleAccumulator, EMPTY_MERKLE_ROOT, inclusionProof } from "../src/ct-merkle.js";
import { deriveCloseSetHistoryCommitment } from "../src/history-commitment.js";
import {
	applyArchiveOverlayMutation,
	createVerifiedArchivePager,
	fetchVerifiedArchivePage,
	resolveArchivedPageWithOverlay,
	type UntrustedArchivePageFetchResult,
	verifyColdJoinPin,
} from "../src/index.js";
import type { AccumulatorSnapshot, EpochVertex } from "../src/types.js";

const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const LIMITS: ArchiveLimits = {
	maxSegmentBytes: 8192,
	maxRecordsPerSegment: 2,
	chunkBytes: 512,
	maxChunks: 16,
	maxSegments: 8,
};

const OBJECT_ID = "chat:phase7a-verified-paging";

interface ChatMessageValue {
	readonly id: string;
	readonly text: string;
	readonly epoch: number;
}

interface BuiltEpochChain {
	readonly epochs: number;
	readonly segments: readonly ArchiveSegment[];
	readonly archiveIndexRoot: string;
	readonly archiveIndexSize: number;
	readonly lastArchivedOrdinal: number;
	readonly totalArchiveBytes: number;
	readonly allMessages: readonly Readonly<{ ordinal: number; vertexDigest: string; message: ChatMessageValue }>[];
	readonly pageSource: {
		fetchLeafPage(
			input: Readonly<{
				objectId: string;
				archiveIndexRoot: string;
				archiveIndexSize: number;
				leafIndex: number;
			}>
		): Promise<UntrustedArchivePageFetchResult>;
		fetchCount(): number;
		fetchedLeaves(): readonly number[];
	};
}

function extractChatMessage(record: ArchiveRecord): Readonly<{ key: string; value: ChatMessageValue }> {
	const decoded = decodeCanonical(record.exactCanonicalPreimageBytes) as Record<string, unknown>;
	const op = decoded.operation as Record<string, unknown>;
	const id = String(op.messageId);
	return Object.freeze({
		key: id,
		value: Object.freeze({
			id,
			text: String(op.text),
			epoch: Number(decoded.epoch),
		}),
	});
}

async function buildMultiEpochArchiveChain(epochCount: number, messagesPerEpoch = 4): Promise<BuiltEpochChain> {
	const keyPair = generateKeyPairSync("ed25519");
	let historySnapshot: AccumulatorSnapshot = new CompactMerkleAccumulator().snapshot();
	let archiveSnapshot: AccumulatorSnapshot = new CompactMerkleAccumulator().snapshot();
	let archiveRoot = hex(EMPTY_MERKLE_ROOT);
	let previousEndOrdinal = -1;
	const allSegments: ArchiveSegment[] = [];
	const allLeaves: Uint8Array[] = [];
	const allMessages: Array<{ ordinal: number; vertexDigest: string; message: ChatMessageValue }> = [];
	let globalOrdinal = 0;

	for (let epoch = 0; epoch < epochCount; epoch++) {
		const prevHistory = CompactMerkleAccumulator.fromSnapshot(historySnapshot);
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
			historyRoot: hex(prevHistory.root()),
			historySize: prevHistory.size,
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
		let dependency = anchor;
		for (let i = 0; i < messagesPerEpoch; i++) {
			const messageId = `msg-e${epoch}-m${i}`;
			const text = `epoch ${epoch} message ${i} payload ${"x".repeat(48)}`;
			const operation = { kind: "chat-post", messageId, text };
			const exactCanonicalPreimageBytes = vertexCanonicalBytes({
				kind: "drp-vertex",
				protocolMajor: 3,
				objectId: OBJECT_ID,
				epoch,
				anchor,
				author: "writer-0",
				authorSequence: i,
				logicalTime: i + 1,
				dependencies: [dependency],
				operation,
			});
			const vertexDigest = hex(digestReceivedVertexPreimage(exactCanonicalPreimageBytes));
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
			allMessages.push({
				ordinal: globalOrdinal++,
				vertexDigest,
				message: { id: messageId, text, epoch },
			});
			dependency = vertexDigest;
		}
		const close = {
			exactCanonicalEpochAnchorPreimageBytes: anchorBytes,
			vertices,
			frontier: [dependency],
			authenticatedCanonicalPreimageByteLengths: new Map(
				sources.map((source) => [source.vertexDigest, source.exactCanonicalPreimageBytes.byteLength])
			),
			maxEpochBytes: 32_768,
			maxEpochVertices: messagesPerEpoch + 2,
			previousHistorySnapshot: historySnapshot,
		};
		const archived = await produceClosedEpochArchive({ close, sourceRecords: sources, limits: LIMITS });
		const historyCommitment = await deriveCloseSetHistoryCommitment(close);
		historySnapshot = historyCommitment.historySnapshot;

		let previousLastEntry:
			| { exactCanonicalEntryBytes: Uint8Array; proof: ReturnType<typeof inclusionProof> }
			| undefined;
		if (allLeaves.length > 0) {
			const priorTree = await buildMerkleTree(allLeaves);
			const lastLeaf = allLeaves[allLeaves.length - 1];
			if (lastLeaf === undefined) throw new Error("expected non-empty leaves");
			previousLastEntry = {
				exactCanonicalEntryBytes: lastLeaf,
				proof: inclusionProof(priorTree, allLeaves.length - 1),
			};
		}
		const appended = await appendArchiveIndex({
			objectId: OBJECT_ID,
			expectedPreviousRoot: archiveRoot,
			previousSnapshot: archiveSnapshot,
			previousEndOrdinal,
			...(previousLastEntry === undefined ? {} : { previousLastEntry }),
			segments: archived.segments,
			limits: LIMITS,
		});
		archiveRoot = appended.root;
		archiveSnapshot = appended.snapshot;
		allSegments.push(...archived.segments);
		allLeaves.push(...archived.segments.map((segment) => segment.exactCanonicalIndexEntryBytes));
		const lastSegment = archived.segments[archived.segments.length - 1];
		if (lastSegment === undefined) throw new Error("expected archived segment");
		previousEndOrdinal = lastSegment.endOrdinal;
	}

	const finalTree = await buildMerkleTree(allLeaves);
	expect(hex(finalTree.root)).toBe(archiveRoot);

	let totalArchiveBytes = 0;
	for (const segment of allSegments) {
		totalArchiveBytes +=
			segment.exactCanonicalIndexEntryBytes.byteLength +
			segment.exactCanonicalDescriptorBytes.byteLength +
			segment.chunks.reduce((sum, chunk) => sum + chunk.bytes.byteLength, 0);
	}

	const fetchedLeaves: number[] = [];
	const pageSource: BuiltEpochChain["pageSource"] = {
		fetchLeafPage: (input): Promise<UntrustedArchivePageFetchResult> => {
			if (input.leafIndex >= allSegments.length) {
				return Promise.resolve({ status: "uncommitted" as const, reason: "leaf beyond committed tree" });
			}
			fetchedLeaves.push(input.leafIndex);
			const segment = allSegments[input.leafIndex];
			if (segment === undefined) {
				return Promise.resolve({ status: "unavailable" as const, reason: "missing segment" });
			}
			const proof = inclusionProof(finalTree, input.leafIndex);
			const chunks = new Map(segment.chunks.map((chunk) => [chunk.digest, chunk.bytes]));
			const transferredBytes =
				segment.exactCanonicalIndexEntryBytes.byteLength +
				proof.auditPath.length * 32 +
				segment.exactCanonicalDescriptorBytes.byteLength +
				segment.chunks.reduce((sum, chunk) => sum + chunk.bytes.byteLength, 0);
			return Promise.resolve({
				status: "ok" as const,
				page: {
					exactCanonicalEntryBytes: segment.exactCanonicalIndexEntryBytes,
					proof,
					exactCanonicalDescriptorBytes: segment.exactCanonicalDescriptorBytes,
					chunks,
				},
				transferredBytes,
			});
		},
		fetchCount: (): number => fetchedLeaves.length,
		fetchedLeaves: (): readonly number[] => [...fetchedLeaves],
	};

	return {
		epochs: epochCount,
		segments: allSegments,
		archiveIndexRoot: archiveRoot,
		archiveIndexSize: allSegments.length,
		lastArchivedOrdinal: previousEndOrdinal,
		totalArchiveBytes,
		allMessages,
		pageSource,
	};
}

describe("Phase 7a.2 Verified Demand-Paging, Cold-Join Anti-Rollback Pin, and Hot Overlay", () => {
	it("enforces monotonic cold-join bootstrap pin (G6/G24) and refuses stale/lowered or equivocated roots", () => {
		const root5 = "a".repeat(64);
		const root10 = "b".repeat(64);
		const equivocatedRoot10 = "c".repeat(64);
		const floor0 = {
			objectId: OBJECT_ID,
			minEpoch: 5,
			minArchiveIndexSize: 10,
			lastAcceptedPin: null,
		};

		// Stale epoch below floor -> refused
		expect(
			verifyColdJoinPin({
				offered: {
					objectId: OBJECT_ID,
					epoch: 4,
					archiveIndexRoot: root5,
					archiveIndexSize: 10,
					lastArchivedOrdinal: 19,
				},
				floor: floor0,
			})
		).toMatchObject({ ok: false, code: "ARCHIVE_PIN_STALE_ROLLBACK" });

		// Stale index size below floor -> refused
		expect(
			verifyColdJoinPin({
				offered: {
					objectId: OBJECT_ID,
					epoch: 5,
					archiveIndexRoot: root5,
					archiveIndexSize: 9,
					lastArchivedOrdinal: 17,
				},
				floor: floor0,
			})
		).toMatchObject({ ok: false, code: "ARCHIVE_PIN_STALE_ROLLBACK" });

		// Valid pin at epoch 10 advances floor monotonically
		const accepted10 = verifyColdJoinPin({
			offered: {
				objectId: OBJECT_ID,
				epoch: 10,
				archiveIndexRoot: root10,
				archiveIndexSize: 20,
				lastArchivedOrdinal: 39,
			},
			floor: floor0,
		});
		expect(accepted10.ok).toBe(true);
		if (!accepted10.ok) throw new Error("expected pin 10 to succeed");
		expect(accepted10.nextFloor).toMatchObject({ minEpoch: 10, minArchiveIndexSize: 20 });

		// Rollback back to epoch 5 after accepting epoch 10 -> refused
		expect(
			verifyColdJoinPin({
				offered: {
					objectId: OBJECT_ID,
					epoch: 5,
					archiveIndexRoot: root5,
					archiveIndexSize: 10,
					lastArchivedOrdinal: 19,
				},
				floor: accepted10.nextFloor,
			})
		).toMatchObject({ ok: false, code: "ARCHIVE_PIN_STALE_ROLLBACK" });

		// Equivocated distinct root at already-accepted epoch 10 -> refused
		expect(
			verifyColdJoinPin({
				offered: {
					objectId: OBJECT_ID,
					epoch: 10,
					archiveIndexRoot: equivocatedRoot10,
					archiveIndexSize: 20,
					lastArchivedOrdinal: 39,
				},
				floor: accepted10.nextFloor,
			})
		).toMatchObject({ ok: false, code: "ARCHIVE_PIN_STALE_ROLLBACK" });

		// Empty archive must match EMPTY_MERKLE_ROOT and lastArchivedOrdinal === -1
		expect(
			verifyColdJoinPin({
				offered: {
					objectId: OBJECT_ID,
					epoch: 0,
					archiveIndexRoot: "f".repeat(64),
					archiveIndexSize: 0,
					lastArchivedOrdinal: -1,
				},
				floor: { objectId: OBJECT_ID, minEpoch: 0, minArchiveIndexSize: 0, lastAcceptedPin: null },
			})
		).toMatchObject({ ok: false, code: "ARCHIVE_PIN_INVALID" });
	});

	it("rejects tampered, wrong-root, and withheld segments and distinguishes CERTIFIED_UNAVAILABLE from ARCHIVE_UNCOMMITTED", async () => {
		const chain = await buildMultiEpochArchiveChain(4, 2);
		const pin = {
			objectId: OBJECT_ID,
			epoch: 4,
			archiveIndexRoot: chain.archiveIndexRoot,
			archiveIndexSize: chain.archiveIndexSize,
			lastArchivedOrdinal: chain.lastArchivedOrdinal,
		};

		// Valid leaf fetch succeeds
		const okResult = await fetchVerifiedArchivePage({
			pin,
			leafIndex: 1,
			source: chain.pageSource,
			limits: LIMITS,
		});
		expect(okResult.ok).toBe(true);
		if (!okResult.ok) throw new Error("expected valid leaf 1 fetch");
		expect(okResult.page.leafIndex).toBe(1);
		expect(okResult.page.records).toHaveLength(2);

		// Pure overlay functions also apply deterministically and never resurrect tombstones
		let pureOverlay = applyArchiveOverlayMutation<ChatMessageValue>(new Map(), {
			kind: "edit",
			key: "msg-e0-m0",
			value: { id: "msg-e0-m0", text: "pure edit", epoch: 0 },
			version: 1,
		});
		pureOverlay = applyArchiveOverlayMutation(pureOverlay, { kind: "tombstone", key: "msg-e0-m1", version: 1 });
		pureOverlay = applyArchiveOverlayMutation(pureOverlay, {
			kind: "edit",
			key: "msg-e0-m1",
			value: { id: "msg-e0-m1", text: "cannot resurrect", epoch: 0 },
			version: 100,
		});
		const resolvedPure = resolveArchivedPageWithOverlay({
			page: okResult.page,
			overlay: pureOverlay,
			extract: extractChatMessage,
		});
		expect(resolvedPure).toHaveLength(2);

		// Uncommitted leaf (>= archiveIndexSize) -> ARCHIVE_UNCOMMITTED (zero network fetches)
		const fetchesBefore = chain.pageSource.fetchCount();
		const uncommitted = await fetchVerifiedArchivePage({
			pin,
			leafIndex: chain.archiveIndexSize,
			source: chain.pageSource,
			limits: LIMITS,
		});
		expect(uncommitted).toMatchObject({ ok: false, code: "ARCHIVE_UNCOMMITTED" });
		expect(chain.pageSource.fetchCount()).toBe(fetchesBefore);

		// Missing/withheld certified segment -> CERTIFIED_UNAVAILABLE (never forges empty history)
		const unavailableSource = {
			fetchLeafPage: (): Promise<UntrustedArchivePageFetchResult> =>
				Promise.resolve({ status: "unavailable" as const, reason: "mirror churn" }),
		};
		expect(
			await fetchVerifiedArchivePage({ pin, leafIndex: 0, source: unavailableSource, limits: LIMITS })
		).toMatchObject({ ok: false, code: "CERTIFIED_UNAVAILABLE" });

		// Hostile mirror falsely claiming "uncommitted" for a certified leaf -> CERTIFIED_UNAVAILABLE
		const lyingUncommittedSource = {
			fetchLeafPage: (): Promise<UntrustedArchivePageFetchResult> =>
				Promise.resolve({ status: "uncommitted" as const, reason: "withheld" }),
		};
		expect(
			await fetchVerifiedArchivePage({ pin, leafIndex: 0, source: lyingUncommittedSource, limits: LIMITS })
		).toMatchObject({ ok: false, code: "CERTIFIED_UNAVAILABLE" });

		// Wrong certified root -> ARCHIVE_PROOF_INVALID
		expect(
			await fetchVerifiedArchivePage({
				pin: { ...pin, archiveIndexRoot: "9".repeat(64) },
				leafIndex: 0,
				source: chain.pageSource,
				limits: LIMITS,
			})
		).toMatchObject({ ok: false, code: "ARCHIVE_PROOF_INVALID" });

		// Tampered chunk bytes -> ARCHIVE_PROOF_INVALID
		const tamperedChunkSource = {
			fetchLeafPage: async (
				input: Readonly<{
					objectId: string;
					archiveIndexRoot: string;
					archiveIndexSize: number;
					leafIndex: number;
				}>
			): Promise<UntrustedArchivePageFetchResult> => {
				const genuine = await chain.pageSource.fetchLeafPage(input);
				if (genuine.status !== "ok") return genuine;
				const tamperedChunks = new Map(genuine.page.chunks);
				const firstEntry = tamperedChunks.entries().next().value as [string, Uint8Array];
				const mutated = new Uint8Array(firstEntry[1]);
				mutated[0] = (mutated[0] ?? 0) ^ 0xff;
				tamperedChunks.set(firstEntry[0], mutated);
				return {
					...genuine,
					page: { ...genuine.page, chunks: tamperedChunks },
				};
			},
		};
		expect(
			await fetchVerifiedArchivePage({ pin, leafIndex: 0, source: tamperedChunkSource, limits: LIMITS })
		).toMatchObject({ ok: false, code: "ARCHIVE_PROOF_INVALID" });

		// Substituted leaf index / proof mismatch -> ARCHIVE_PROOF_INVALID
		const substitutedLeafSource = {
			fetchLeafPage: (
				input: Readonly<{
					objectId: string;
					archiveIndexRoot: string;
					archiveIndexSize: number;
					leafIndex: number;
				}>
			): Promise<UntrustedArchivePageFetchResult> =>
				chain.pageSource.fetchLeafPage({ ...input, leafIndex: input.leafIndex + 1 }),
		};
		expect(
			await fetchVerifiedArchivePage({ pin, leafIndex: 0, source: substitutedLeafSource, limits: LIMITS })
		).toMatchObject({ ok: false, code: "ARCHIVE_PROOF_INVALID" });
	});

	it("cold-joins a 60-epoch pruned archive in O(hot + requestedPages) bytes with strictly bounded LRU cache and 100% edit/tombstone overlay equivalence vs full replay", async () => {
		// 60 closed epochs * 4 messages/epoch = 240 archived messages across 120 segments!
		const chain = await buildMultiEpochArchiveChain(60, 4);
		expect(chain.archiveIndexSize).toBe(120);
		expect(chain.allMessages).toHaveLength(240);

		const MAX_CACHE_PAGES = 3;
		const pager = createVerifiedArchivePager<ChatMessageValue>({
			objectId: OBJECT_ID,
			maxCachePages: MAX_CACHE_PAGES,
			limits: LIMITS,
			source: chain.pageSource,
			extract: extractChatMessage,
		});

		// Before bootstrap: zero pages downloaded, getPage refuses
		expect(pager.inspect().downloadedPages).toBe(0);
		expect(await pager.getPage(0)).toMatchObject({ ok: false, code: "ARCHIVE_NOT_BOOTSTRAPPED" });

		// Cold-join bootstrap with certified pin at epoch 60 -> ZERO archive pages downloaded!
		const pin = {
			objectId: OBJECT_ID,
			epoch: 60,
			archiveIndexRoot: chain.archiveIndexRoot,
			archiveIndexSize: chain.archiveIndexSize,
			lastArchivedOrdinal: chain.lastArchivedOrdinal,
		};
		expect(pager.bootstrap(pin)).toMatchObject({ ok: true });
		expect(chain.pageSource.fetchCount()).toBe(0);
		expect(pager.inspect().downloadedPages).toBe(0);
		expect(pager.inspect().transferredBytes).toBe(0);

		// Apply hot-window edits and tombstones across old & recent epochs (including out-of-order versions and tombstone-then-edit)
		const fullReplay = new Map<string, { status: "original" | "edited" | "tombstoned"; text?: string }>();
		for (const item of chain.allMessages) {
			fullReplay.set(item.message.id, { status: "original", text: item.message.text });
		}
		const overlayOps = [
			// Edit an epoch-0 message, then edit it again with higher version, then try stale lower version
			{ kind: "edit" as const, key: "msg-e0-m0", value: { id: "msg-e0-m0", text: "v1 edit", epoch: 0 }, version: 1 },
			{
				kind: "edit" as const,
				key: "msg-e0-m0",
				value: { id: "msg-e0-m0", text: "v2 final edit", epoch: 0 },
				version: 2,
			},
			{
				kind: "edit" as const,
				key: "msg-e0-m0",
				value: { id: "msg-e0-m0", text: "stale v1 ignored", epoch: 0 },
				version: 1,
			},
			// Tombstone an epoch-0 message, then attempt a higher-version edit (tombstone MUST NEVER resurrect!)
			{ kind: "tombstone" as const, key: "msg-e0-m1", version: 1 },
			{
				kind: "edit" as const,
				key: "msg-e0-m1",
				value: { id: "msg-e0-m1", text: "resurrected?", epoch: 0 },
				version: 99,
			},
			// Edit then tombstone an epoch-30 message
			{
				kind: "edit" as const,
				key: "msg-e30-m0",
				value: { id: "msg-e30-m0", text: "before delete", epoch: 30 },
				version: 1,
			},
			{ kind: "tombstone" as const, key: "msg-e30-m0", version: 2 },
			// Edit an epoch-59 message
			{
				kind: "edit" as const,
				key: "msg-e59-m3",
				value: { id: "msg-e59-m3", text: "recent edit", epoch: 59 },
				version: 5,
			},
		];
		for (const op of overlayOps) {
			pager.applyOverlay(op);
		}
		// Compute full replay oracle
		fullReplay.set("msg-e0-m0", { status: "edited", text: "v2 final edit" });
		fullReplay.set("msg-e0-m1", { status: "tombstoned" });
		fullReplay.set("msg-e30-m0", { status: "tombstoned" });
		fullReplay.set("msg-e59-m3", { status: "edited", text: "recent edit" });

		// Demand-page ONLY 3 pages out of 120 (leaf 0 from epoch 0, leaf 60 from epoch 30, leaf 119 from epoch 59)
		const p0 = await pager.getPage(0);
		const p60 = await pager.getPage(60);
		const p119 = await pager.getPage(119);
		if (!p0.ok || !p60.ok || !p119.ok) throw new Error("expected verified pages 0, 60, 119");
		expect(p0.fromCache).toBe(false);
		expect(p60.fromCache).toBe(false);
		expect(p119.fromCache).toBe(false);

		// O(hot + requestedPages) byte accounting: transferred bytes << 10% of full 60-epoch archive!
		const statsAfter3 = pager.inspect();
		expect(statsAfter3.cachedPageCount).toBe(3);
		expect(statsAfter3.downloadedPages).toBe(3);
		expect(chain.pageSource.fetchCount()).toBe(3);
		expect(statsAfter3.transferredBytes).toBeLessThan(chain.totalArchiveBytes * 0.08);

		// Verify 100% overlay equivalence vs full replay on every item of the 3 paged segments
		for (const res of [p0, p60, p119]) {
			for (const item of res.items) {
				const expected = fullReplay.get(item.key);
				if (expected === undefined) throw new Error(`missing oracle entry for ${item.key}`);
				expect(item.status).toBe(expected.status);
				if (expected.status === "tombstoned") {
					expect("value" in item).toBe(false);
				} else if (item.status !== "tombstoned") {
					expect(item.value.text).toBe(expected.text);
				}
			}
		}

		// Cache hit on leaf 0 promotes it to MRU (zero network fetches!)
		const p0Hit = await pager.getPage(0);
		expect(p0Hit.ok).toBe(true);
		if (p0Hit.ok) expect(p0Hit.fromCache).toBe(true);
		expect(chain.pageSource.fetchCount()).toBe(3);
		expect(pager.inspect().cacheHits).toBe(1);

		// Live edit arrives while leaf 0 is cached -> next read sees updated overlay immediately without refetching
		pager.applyOverlay({
			kind: "edit",
			key: "msg-e0-m0",
			value: { id: "msg-e0-m0", text: "v3 live overlay edit", epoch: 0 },
			version: 3,
		});
		const p0Live = await pager.getPage(0);
		if (!p0Live.ok) throw new Error("expected cached page 0");
		expect(p0Live.fromCache).toBe(true);
		expect(p0Live.items[0]).toMatchObject({
			key: "msg-e0-m0",
			status: "edited",
			value: { text: "v3 live overlay edit" },
		});

		// Load leaf 10 -> LRU evicts leaf 60 (since leaf 0 was touched most recently!), cache stays strictly <= 3!
		const p10 = await pager.getPage(10);
		if (!p10.ok) throw new Error("expected page 10");
		expect(p10.fromCache).toBe(false);
		expect(pager.inspect().cachedPageCount).toBe(MAX_CACHE_PAGES);
		expect(pager.inspect().cachedLeafIndices).toEqual([119, 0, 10]);

		// Sweep 15 more pages across all 60 epochs -> cache NEVER exceeds MAX_CACHE_PAGES (G1/G21)
		for (const leaf of [5, 15, 25, 35, 45, 55, 65, 75, 85, 95, 105, 115, 2, 42, 82]) {
			const pageRes = await pager.getPage(leaf);
			expect(pageRes.ok).toBe(true);
			expect(pager.inspect().cachedPageCount).toBeLessThanOrEqual(MAX_CACHE_PAGES);
		}
		expect(pager.inspect().downloadedPages).toBe(pager.inspect().totalRequests);
	}, 30_000);

	it("never admits tampered pages into cache or view and tracks rejectedBadPages (G5)", async () => {
		const chain = await buildMultiEpochArchiveChain(2, 2);
		let tamperNext = true;
		const hostileSource = {
			fetchLeafPage: async (
				input: Readonly<{
					objectId: string;
					archiveIndexRoot: string;
					archiveIndexSize: number;
					leafIndex: number;
				}>
			): Promise<UntrustedArchivePageFetchResult> => {
				const res = await chain.pageSource.fetchLeafPage(input);
				if (res.status !== "ok" || !tamperNext) return res;
				tamperNext = false;
				const mutated = new Uint8Array(res.page.exactCanonicalDescriptorBytes);
				mutated[0] = (mutated[0] ?? 0) ^ 1;
				return { ...res, page: { ...res.page, exactCanonicalDescriptorBytes: mutated } };
			},
		};
		const pager = createVerifiedArchivePager<ChatMessageValue>({
			objectId: OBJECT_ID,
			maxCachePages: 2,
			limits: LIMITS,
			source: hostileSource,
			extract: extractChatMessage,
		});
		expect(
			pager.bootstrap({
				objectId: OBJECT_ID,
				epoch: 2,
				archiveIndexRoot: chain.archiveIndexRoot,
				archiveIndexSize: chain.archiveIndexSize,
				lastArchivedOrdinal: chain.lastArchivedOrdinal,
			}).ok
		).toBe(true);

		const bad = await pager.getPage(0);
		expect(bad).toMatchObject({ ok: false, code: "ARCHIVE_PROOF_INVALID" });
		expect(pager.inspect().cachedPageCount).toBe(0);
		expect(pager.inspect().downloadedPages).toBe(0);
		expect(pager.inspect().rejectedBadPages).toBe(1);

		const good = await pager.getPage(0);
		expect(good.ok).toBe(true);
		expect(pager.inspect().cachedPageCount).toBe(1);
		expect(pager.inspect().downloadedPages).toBe(1);
	});
});
