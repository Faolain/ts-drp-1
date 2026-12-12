import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	digestReceivedVertexPreimage,
	vertexCanonicalBytes,
} from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import {
	decodeRleAvailabilityBitmap,
	encodeRleAvailabilityBitmap,
	MAX_RLE_AVAILABILITY_BITMAP_BYTES,
	MAX_RLE_AVAILABILITY_SEGMENTS,
} from "../src/archive-availability.js";
import {
	appendArchiveIndex,
	ARCHIVE_AVAILABILITY_RECEIPT_DOMAIN,
	ARCHIVE_AVAILABILITY_RECEIPT_PROFILE_ID,
	type ArchiveAvailabilityPolicy,
	type ArchiveAvailabilityReceiptPayload,
	type ArchiveLimits,
	type ArchiveMirrorLocalStore,
	type ArchiveMirrorRemotePeer,
	ArchiveMirrorRepairController,
	type ArchiveSegment,
	type ArchiveSegmentBlob,
	type ArchiveSettlementProfile,
	buildMerkleTree,
	type ClosedArchiveSourceRecord,
	CompactMerkleAccumulator,
	deriveCloseSetHistoryCommitment,
	EMPTY_MERKLE_ROOT,
	generateArchiveMirrorKeyPair,
	inclusionProof,
	produceClosedEpochArchive,
	signArchiveAvailabilityReceipt,
	validateArchiveAvailabilityPolicy,
	verifyArchiveAvailabilityReceipt,
	verifyArchiveSegmentBlobAgainstRoot,
	verifyArchiveSegmentIntegrityFast,
} from "../src/index.js";
import type { AccumulatorSnapshot, EpochVertex } from "../src/types.js";

function requireFixture<T>(value: T | undefined | null): T {
	if (value == null) throw new Error("Missing test fixture");
	return value;
}

const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const LIMITS: ArchiveLimits = {
	maxSegmentBytes: 8192,
	maxRecordsPerSegment: 2,
	chunkBytes: 512,
	maxChunks: 16,
	maxSegments: 8,
};

const ROOM_ID = "room:phase7b-availability-repair";

interface BuiltArchiveFixture {
	readonly archiveRootDigest: string;
	readonly archiveIndexSize: number;
	readonly fromEpoch: number;
	readonly toEpoch: number;
	readonly totalBytes: number;
	readonly blobs: readonly ArchiveSegmentBlob[];
}

async function buildArchiveFixture(epochCount = 2, recordsPerEpoch = 4): Promise<BuiltArchiveFixture> {
	const keyPair = generateKeyPairSync("ed25519");
	let historySnapshot: AccumulatorSnapshot = new CompactMerkleAccumulator().snapshot();
	let archiveSnapshot: AccumulatorSnapshot = new CompactMerkleAccumulator().snapshot();
	let archiveRoot = hex(EMPTY_MERKLE_ROOT);
	let previousEndOrdinal = -1;
	const allSegments: ArchiveSegment[] = [];
	const allLeaves: Uint8Array[] = [];

	for (let epoch = 0; epoch < epochCount; epoch++) {
		const prevHistory = CompactMerkleAccumulator.fromSnapshot(historySnapshot);
		const anchorBytes = encodeCanonical({
			kind: "drp-epoch-anchor",
			protocolMajor: 3,
			objectId: ROOM_ID,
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
					objectId: ROOM_ID,
					epoch,
					hash: anchor,
					dependencies: [],
				},
			],
		]);
		const sourceRecords: ClosedArchiveSourceRecord[] = [];
		let prevHash = anchor;
		for (let i = 0; i < recordsPerEpoch; i++) {
			const msgId = `ep${epoch}-m${i}`;
			const operation = { kind: "chat-post", messageId: msgId, text: `hello-${epoch}-${i}` };
			const vertexBody = {
				kind: "drp-vertex",
				protocolMajor: 3,
				objectId: ROOM_ID,
				epoch,
				anchor,
				author: "peer:author-1",
				authorSequence: i,
				logicalTime: i + 1,
				dependencies: [prevHash],
				operation,
			};
			const exactCanonicalPreimageBytes = vertexCanonicalBytes(vertexBody);
			const vertexDigest = hex(digestReceivedVertexPreimage(exactCanonicalPreimageBytes));
			const detachedSignature = new Uint8Array(
				sign(null, digestReceivedVertexPreimage(exactCanonicalPreimageBytes), keyPair.privateKey)
			);
			vertices.set(vertexDigest, {
				kind: "drp-vertex",
				objectId: ROOM_ID,
				epoch,
				anchor,
				dependencies: [prevHash],
				hash: vertexDigest,
				operation,
			});
			sourceRecords.push({ vertexDigest, exactCanonicalPreimageBytes, detachedSignature });
			prevHash = vertexDigest;
		}
		const closeInput = {
			exactCanonicalEpochAnchorPreimageBytes: anchorBytes,
			vertices,
			frontier: [prevHash],
			authenticatedCanonicalPreimageByteLengths: new Map(
				sourceRecords.map((source) => [source.vertexDigest, source.exactCanonicalPreimageBytes.byteLength])
			),
			previousHistorySnapshot: historySnapshot,
			maxEpochVertices: recordsPerEpoch + 2,
			maxEpochBytes: 65_536,
		};
		const commitment = await deriveCloseSetHistoryCommitment(closeInput);
		historySnapshot = commitment.historySnapshot;
		const epochArchive = await produceClosedEpochArchive({
			close: closeInput,
			sourceRecords,
			limits: LIMITS,
		});
		const prevTree = allLeaves.length > 0 ? await buildMerkleTree(allLeaves) : undefined;
		const appended = await appendArchiveIndex({
			objectId: ROOM_ID,
			expectedPreviousRoot: archiveRoot,
			previousSnapshot: archiveSnapshot,
			previousEndOrdinal,
			...(prevTree === undefined
				? {}
				: {
						previousLastEntry: {
							exactCanonicalEntryBytes: allLeaves[allLeaves.length - 1],
							proof: inclusionProof(prevTree, allLeaves.length - 1),
						},
					}),
			segments: epochArchive.segments,
			limits: LIMITS,
		});
		archiveRoot = appended.root;
		archiveSnapshot = appended.snapshot;
		for (const seg of epochArchive.segments) {
			allSegments.push(seg);
			allLeaves.push(seg.exactCanonicalIndexEntryBytes);
			previousEndOrdinal = seg.endOrdinal;
		}
	}

	const finalTree = await buildMerkleTree(allLeaves);
	const blobs: ArchiveSegmentBlob[] = allSegments.map((seg, leafIndex) => {
		const chunkBytes = seg.chunks.reduce((acc, ch) => acc + ch.bytes.byteLength, 0);
		const byteLength =
			seg.exactCanonicalDescriptorBytes.byteLength + seg.exactCanonicalIndexEntryBytes.byteLength + chunkBytes;
		return Object.freeze({
			leafIndex,
			segmentDigest: seg.segmentDigest,
			exactCanonicalEntryBytes: seg.exactCanonicalIndexEntryBytes,
			proof: inclusionProof(finalTree, leafIndex),
			exactCanonicalDescriptorBytes: seg.exactCanonicalDescriptorBytes,
			chunks: new Map(seg.chunks.map((ch) => [ch.digest, new Uint8Array(ch.bytes)])),
			byteLength,
		});
	});
	const totalBytes = blobs.reduce((acc, b) => acc + b.byteLength, 0);
	return {
		archiveRootDigest: archiveRoot,
		archiveIndexSize: allLeaves.length,
		fromEpoch: 0,
		toEpoch: epochCount - 1,
		totalBytes,
		blobs,
	};
}

function createInMemoryLocalStore(initial: readonly ArchiveSegmentBlob[]): ArchiveMirrorLocalStore & {
	readonly segments: Map<number, ArchiveSegmentBlob>;
} {
	const segments = new Map<number, ArchiveSegmentBlob>();
	for (const blob of initial) {
		segments.set(blob.leafIndex, blob);
	}
	return {
		segments,
		getSegment(leafIndex: number): Promise<ArchiveSegmentBlob | undefined> {
			return Promise.resolve(segments.get(leafIndex));
		},
		putSegmentAtomic(segment: ArchiveSegmentBlob): Promise<void> {
			segments.set(segment.leafIndex, segment);
			return Promise.resolve();
		},
		totalPinnedBytes(): Promise<number> {
			let sum = 0;
			for (const seg of segments.values()) sum += seg.byteLength;
			return Promise.resolve(sum);
		},
	};
}

describe("Phase 7b availability policy, 7b-r signed receipts & mirror repair loop", () => {
	it("validates ArchiveAvailabilityPolicy bounds and rejects malformed configs", () => {
		const policy = validateArchiveAvailabilityPolicy({
			minReplicas: 2,
			targetReplicas: 3,
			receiptTtlMs: 60_000,
			maxRepairConcurrency: 2,
			maxRepairBytesPerPass: 64 * 1024,
			maxPinBudgetBytes: 512 * 1024,
		});
		expect(policy.minReplicas).toBe(2);
		expect(policy.targetReplicas).toBe(3);

		expect(() =>
			validateArchiveAvailabilityPolicy({
				minReplicas: 4,
				targetReplicas: 3,
				receiptTtlMs: 60_000,
				maxRepairConcurrency: 2,
				maxRepairBytesPerPass: 64 * 1024,
				maxPinBudgetBytes: 512 * 1024,
			})
		).toThrow(RangeError);
		expect(() =>
			validateArchiveAvailabilityPolicy({
				minReplicas: 1,
				targetReplicas: 2,
				receiptTtlMs: 0,
				maxRepairConcurrency: 2,
				maxRepairBytesPerPass: 64 * 1024,
				maxPinBudgetBytes: 512 * 1024,
			})
		).toThrow(RangeError);
	});

	it("signs and verifies 7b-r receipts identically across all three settlement profiles", async () => {
		const mirrorKp = await generateArchiveMirrorKeyPair();
		const root = "aa".repeat(32);
		const nowMs = 1_700_000_000_000;
		const payload: ArchiveAvailabilityReceiptPayload = {
			version: 1,
			kind: "drp-archive-availability-receipt",
			roomId: ROOM_ID,
			archiveRootDigest: root,
			fromEpoch: 0,
			toEpoch: 3,
			segmentCount: 4,
			totalBytes: 12_345,
			mirrorPeerId: "mirror-1",
			issuedAtMs: nowMs - 1_000,
			expiresAtMs: nowMs + 30_000,
		};
		const receipt = await signArchiveAvailabilityReceipt({
			payload,
			privateKey: mirrorKp.privateKeySeed,
			publicKey: mirrorKp.publicKey,
		});
		expect(receipt.profileId).toBe(ARCHIVE_AVAILABILITY_RECEIPT_PROFILE_ID);
		expect(ARCHIVE_AVAILABILITY_RECEIPT_DOMAIN).toBe("ts-drp/archive-availability-receipt/v1");

		const authorizedMirrors = new Map([["mirror-1", mirrorKp.publicKey]]);
		const profiles: readonly ArchiveSettlementProfile[] = [
			"creator-trusted-settlement-v1",
			"delegated-trusted-v1",
			"attested-bft-v1",
		];
		for (const settlementProfile of profiles) {
			const verified = await verifyArchiveAvailabilityReceipt({
				receipt,
				expectedRoomId: ROOM_ID,
				expectedArchiveRootDigest: root,
				expectedFromEpoch: 0,
				expectedToEpoch: 3,
				expectedSegmentCount: 4,
				authorizedMirrors,
				nowMs,
				maxReceiptTtlMs: 60_000,
				settlementProfile,
			});
			expect(verified.ok).toBe(true);
			if (verified.ok) {
				expect(verified.settlementProfile).toBe(settlementProfile);
				expect(verified.receipt.payload.mirrorPeerId).toBe("mirror-1");
			}
		}
	});

	it("rejects forged, unauthorized, expired, future, TTL-exceeded, wrong-root, wrong-room, and wrong-range receipts", async () => {
		const mirror1 = await generateArchiveMirrorKeyPair();
		const rogue = await generateArchiveMirrorKeyPair();
		const root = "bb".repeat(32);
		const nowMs = 1_700_000_050_000;
		const basePayload: ArchiveAvailabilityReceiptPayload = {
			version: 1,
			kind: "drp-archive-availability-receipt",
			roomId: ROOM_ID,
			archiveRootDigest: root,
			fromEpoch: 0,
			toEpoch: 2,
			segmentCount: 3,
			totalBytes: 4_096,
			mirrorPeerId: "mirror-1",
			issuedAtMs: nowMs - 5_000,
			expiresAtMs: nowMs + 25_000,
		};
		const valid = await signArchiveAvailabilityReceipt({
			payload: basePayload,
			privateKey: mirror1.privateKeySeed,
			publicKey: mirror1.publicKey,
		});
		const authorizedMirrors = new Map([["mirror-1", mirror1.publicKey]]);

		// Forged signature (bit flip)
		const flippedSig = new Uint8Array(valid.signature);
		flippedSig[0] = (flippedSig[0] ?? 0) ^ 0x01;
		const forgedRes = await verifyArchiveAvailabilityReceipt({
			receipt: { ...valid, signature: flippedSig },
			expectedRoomId: ROOM_ID,
			expectedArchiveRootDigest: root,
			authorizedMirrors,
			nowMs,
		});
		expect(forgedRes).toMatchObject({ ok: false, code: "RECEIPT_INVALID_SIGNATURE" });

		// Signed by rogue key claiming to be mirror-1
		const rogueSigned = await signArchiveAvailabilityReceipt({
			payload: basePayload,
			privateKey: rogue.privateKeySeed,
			publicKey: rogue.publicKey,
		});
		const unauthRes = await verifyArchiveAvailabilityReceipt({
			receipt: rogueSigned,
			expectedRoomId: ROOM_ID,
			expectedArchiveRootDigest: root,
			authorizedMirrors,
			nowMs,
		});
		expect(unauthRes).toMatchObject({ ok: false, code: "RECEIPT_UNAUTHORIZED_MIRROR" });

		// Expired receipt (expiresAtMs <= nowMs)
		const expiredRes = await verifyArchiveAvailabilityReceipt({
			receipt: valid,
			expectedRoomId: ROOM_ID,
			expectedArchiveRootDigest: root,
			authorizedMirrors,
			nowMs: basePayload.expiresAtMs,
		});
		expect(expiredRes).toMatchObject({ ok: false, code: "RECEIPT_EXPIRED" });

		// Not yet valid (issuedAtMs > nowMs)
		const notYetRes = await verifyArchiveAvailabilityReceipt({
			receipt: valid,
			expectedRoomId: ROOM_ID,
			expectedArchiveRootDigest: root,
			authorizedMirrors,
			nowMs: basePayload.issuedAtMs - 1,
		});
		expect(notYetRes).toMatchObject({ ok: false, code: "RECEIPT_NOT_YET_VALID" });

		// TTL exceeded
		const ttlRes = await verifyArchiveAvailabilityReceipt({
			receipt: valid,
			expectedRoomId: ROOM_ID,
			expectedArchiveRootDigest: root,
			authorizedMirrors,
			nowMs,
			maxReceiptTtlMs: 10_000,
		});
		expect(ttlRes).toMatchObject({ ok: false, code: "RECEIPT_TTL_EXCEEDED" });

		// Wrong root
		const wrongRootRes = await verifyArchiveAvailabilityReceipt({
			receipt: valid,
			expectedRoomId: ROOM_ID,
			expectedArchiveRootDigest: "cc".repeat(32),
			authorizedMirrors,
			nowMs,
		});
		expect(wrongRootRes).toMatchObject({ ok: false, code: "RECEIPT_WRONG_ROOT" });

		// Wrong room
		const wrongRoomRes = await verifyArchiveAvailabilityReceipt({
			receipt: valid,
			expectedRoomId: "room:other",
			expectedArchiveRootDigest: root,
			authorizedMirrors,
			nowMs,
		});
		expect(wrongRoomRes).toMatchObject({ ok: false, code: "RECEIPT_WRONG_ROOM" });

		// Wrong epoch range / segment count
		const wrongRangeRes = await verifyArchiveAvailabilityReceipt({
			receipt: valid,
			expectedRoomId: ROOM_ID,
			expectedArchiveRootDigest: root,
			expectedFromEpoch: 0,
			expectedToEpoch: 5,
			authorizedMirrors,
			nowMs,
		});
		expect(wrongRangeRes).toMatchObject({ ok: false, code: "RECEIPT_WRONG_RANGE" });
	});

	it("enforces k-of-n quorum, detects missing & corrupt local segments, rejects corrupt mirror payloads, and repairs from healthy mirror", async () => {
		const fixture = await buildArchiveFixture(2, 4);
		expect(fixture.archiveIndexSize).toBe(4);
		const nowMs = 1_700_001_000_000;

		const [m1Key, m2Key, m3Key] = await Promise.all([
			generateArchiveMirrorKeyPair(),
			generateArchiveMirrorKeyPair(),
			generateArchiveMirrorKeyPair(),
		]);

		// Mirror 1: valid receipt, BUT serves corrupted chunk bytes for leaf 1!
		const m1Receipt = await signArchiveAvailabilityReceipt({
			payload: {
				version: 1,
				kind: "drp-archive-availability-receipt",
				roomId: ROOM_ID,
				archiveRootDigest: fixture.archiveRootDigest,
				fromEpoch: fixture.fromEpoch,
				toEpoch: fixture.toEpoch,
				segmentCount: fixture.archiveIndexSize,
				totalBytes: fixture.totalBytes,
				mirrorPeerId: "mirror-1",
				issuedAtMs: nowMs - 2_000,
				expiresAtMs: nowMs + 40_000,
			},
			privateKey: m1Key.privateKeySeed,
			publicKey: m1Key.publicKey,
		});

		// Mirror 2: valid receipt AND healthy segments for all leaves.
		const m2Receipt = await signArchiveAvailabilityReceipt({
			payload: {
				version: 1,
				kind: "drp-archive-availability-receipt",
				roomId: ROOM_ID,
				archiveRootDigest: fixture.archiveRootDigest,
				fromEpoch: fixture.fromEpoch,
				toEpoch: fixture.toEpoch,
				segmentCount: fixture.archiveIndexSize,
				totalBytes: fixture.totalBytes,
				mirrorPeerId: "mirror-2",
				issuedAtMs: nowMs - 1_000,
				expiresAtMs: nowMs + 40_000,
			},
			privateKey: m2Key.privateKeySeed,
			publicKey: m2Key.publicKey,
		});

		// Mirror 3: expired receipt (must be rejected and NOT counted toward quorum!)
		const m3ExpiredReceipt = await signArchiveAvailabilityReceipt({
			payload: {
				version: 1,
				kind: "drp-archive-availability-receipt",
				roomId: ROOM_ID,
				archiveRootDigest: fixture.archiveRootDigest,
				fromEpoch: fixture.fromEpoch,
				toEpoch: fixture.toEpoch,
				segmentCount: fixture.archiveIndexSize,
				totalBytes: fixture.totalBytes,
				mirrorPeerId: "mirror-3",
				issuedAtMs: nowMs - 20_000,
				expiresAtMs: nowMs - 1,
			},
			privateKey: m3Key.privateKeySeed,
			publicKey: m3Key.publicKey,
		});

		const corruptBlob = (orig: ArchiveSegmentBlob): ArchiveSegmentBlob => {
			const badChunks = new Map<string, Uint8Array>();
			for (const [k, v] of orig.chunks.entries()) {
				const tampered = new Uint8Array(v);
				tampered[0] = (tampered[0] ?? 0) ^ 0xff;
				badChunks.set(k, tampered);
			}
			return { ...orig, chunks: badChunks };
		};

		// Local store: leaf 0 healthy, leaf 1 corrupt, leaf 2 missing, leaf 3 healthy.
		const localStore = createInMemoryLocalStore([fixture.blobs[0], corruptBlob(fixture.blobs[1]), fixture.blobs[3]]);

		const mirrors: readonly ArchiveMirrorRemotePeer[] = [
			{
				mirrorPeerId: "mirror-1",
				publicKey: m1Key.publicKey,
				probeManifest(): ReturnType<ArchiveMirrorRemotePeer["probeManifest"]> {
					return Promise.resolve({ availableLeafIndices: [0, 1, 2, 3], receipt: m1Receipt });
				},
				fetchSegment({ leafIndex }): Promise<ArchiveSegmentBlob | undefined> {
					const b = fixture.blobs[leafIndex];
					if (b === undefined) return Promise.resolve(undefined);
					// Serve corrupt payload for leaf 1 and leaf 2!
					return Promise.resolve(leafIndex === 1 || leafIndex === 2 ? corruptBlob(b) : b);
				},
			},
			{
				mirrorPeerId: "mirror-2",
				publicKey: m2Key.publicKey,
				probeManifest(): ReturnType<ArchiveMirrorRemotePeer["probeManifest"]> {
					return Promise.resolve({ availableLeafIndices: [0, 1, 2, 3], receipt: m2Receipt });
				},
				fetchSegment({ leafIndex }): Promise<ArchiveSegmentBlob> {
					return Promise.resolve(fixture.blobs[leafIndex]);
				},
				async issueReceipt(req): ReturnType<typeof signArchiveAvailabilityReceipt> {
					return signArchiveAvailabilityReceipt({
						payload: {
							version: 1,
							kind: "drp-archive-availability-receipt",
							roomId: req.roomId,
							archiveRootDigest: req.archiveRootDigest,
							fromEpoch: req.fromEpoch,
							toEpoch: req.toEpoch,
							segmentCount: req.segmentCount,
							totalBytes: req.totalBytes,
							mirrorPeerId: "mirror-2",
							issuedAtMs: req.nowMs,
							expiresAtMs: req.nowMs + req.ttlMs,
						},
						privateKey: m2Key.privateKeySeed,
						publicKey: m2Key.publicKey,
					});
				},
			},
			{
				mirrorPeerId: "mirror-3",
				publicKey: m3Key.publicKey,
				probeManifest(): ReturnType<ArchiveMirrorRemotePeer["probeManifest"]> {
					return Promise.resolve({ availableLeafIndices: [0, 1, 2, 3], receipt: m3ExpiredReceipt });
				},
				fetchSegment(): Promise<undefined> {
					return Promise.resolve(undefined);
				},
			},
		];

		const policy: ArchiveAvailabilityPolicy = {
			minReplicas: 2,
			targetReplicas: 3,
			receiptTtlMs: 60_000,
			maxRepairConcurrency: 2,
			maxRepairBytesPerPass: 1024 * 1024,
			maxPinBudgetBytes: 2 * 1024 * 1024,
		};
		const controller = new ArchiveMirrorRepairController(policy);
		const result = await controller.runRepairPass({
			roomId: ROOM_ID,
			archiveRootDigest: fixture.archiveRootDigest,
			archiveIndexSize: fixture.archiveIndexSize,
			fromEpoch: fixture.fromEpoch,
			toEpoch: fixture.toEpoch,
			limits: LIMITS,
			localStore,
			mirrors,
			nowMs,
			settlementProfile: "attested-bft-v1",
		});

		// Audit verified mirror-1 and mirror-2 receipts (k=2 satisfied), rejected mirror-3 expired receipt (n=3 not satisfied).
		expect(result.audit.verifiedReceipts.map((r) => r.payload.mirrorPeerId)).toEqual(["mirror-1", "mirror-2"]);
		expect(result.audit.rejectedReceipts).toHaveLength(1);
		expect(result.audit.rejectedReceipts[0]).toMatchObject({
			mirrorPeerId: "mirror-3",
			code: "RECEIPT_EXPIRED",
		});
		expect(result.audit.quorumSatisfied).toBe(true);
		expect(result.audit.targetSatisfied).toBe(false);
		expect(result.audit.localMissingLeaves).toEqual([2]);
		expect(result.audit.localCorruptLeaves).toEqual([1]);

		// Repair rejected mirror-1's corrupt payloads for leaves 1 & 2, then healed both from mirror-2!
		expect(result.rejectedCorruptPayloads).toHaveLength(2);
		expect(result.rejectedCorruptPayloads.every((e) => e.mirrorPeerId === "mirror-1")).toBe(true);
		expect(result.repairedLeaves).toEqual([1, 2]);
		expect(result.failedLeaves).toEqual([]);
		expect(result.refreshedReceipts).toHaveLength(1);
		expect(result.refreshedReceipts[0].payload.mirrorPeerId).toBe("mirror-2");

		// Post-repair audit shows zero missing and zero corrupt local segments!
		const postAudit = await controller.auditAvailability({
			roomId: ROOM_ID,
			archiveRootDigest: fixture.archiveRootDigest,
			archiveIndexSize: fixture.archiveIndexSize,
			fromEpoch: fixture.fromEpoch,
			toEpoch: fixture.toEpoch,
			limits: LIMITS,
			localStore,
			mirrors,
			nowMs,
		});
		expect(postAudit.localMissingLeaves).toEqual([]);
		expect(postAudit.localCorruptLeaves).toEqual([]);
	});

	it("enforces bounded repair concurrency, maxRepairBytesPerPass, and maxPinBudgetBytes", async () => {
		const fixture = await buildArchiveFixture(2, 4);
		const nowMs = 1_700_002_000_000;
		const mKey = await generateArchiveMirrorKeyPair();
		const receipt = await signArchiveAvailabilityReceipt({
			payload: {
				version: 1,
				kind: "drp-archive-availability-receipt",
				roomId: ROOM_ID,
				archiveRootDigest: fixture.archiveRootDigest,
				fromEpoch: fixture.fromEpoch,
				toEpoch: fixture.toEpoch,
				segmentCount: fixture.archiveIndexSize,
				totalBytes: fixture.totalBytes,
				mirrorPeerId: "mirror-healthy",
				issuedAtMs: nowMs - 500,
				expiresAtMs: nowMs + 30_000,
			},
			privateKey: mKey.privateKeySeed,
			publicKey: mKey.publicKey,
		});

		let inFlight = 0;
		let peakInFlight = 0;
		const mirror: ArchiveMirrorRemotePeer = {
			mirrorPeerId: "mirror-healthy",
			publicKey: mKey.publicKey,
			probeManifest() {
				return Promise.resolve({ availableLeafIndices: [0, 1, 2, 3], receipt });
			},
			async fetchSegment({ leafIndex }) {
				inFlight++;
				if (inFlight > peakInFlight) peakInFlight = inFlight;
				await new Promise((resolve) => setTimeout(resolve, 15));
				inFlight--;
				return fixture.blobs[leafIndex];
			},
		};

		// Empty local store; allow concurrency=2 and byte budget enough for only 2 segments!
		const localStore = createInMemoryLocalStore([]);
		const twoSegmentBudget = fixture.blobs[0].byteLength + fixture.blobs[1].byteLength;
		const controller = new ArchiveMirrorRepairController({
			minReplicas: 1,
			targetReplicas: 2,
			receiptTtlMs: 60_000,
			maxRepairConcurrency: 2,
			maxRepairBytesPerPass: twoSegmentBudget,
			maxPinBudgetBytes: 10 * 1024 * 1024,
		});

		const pass1 = await controller.runRepairPass({
			roomId: ROOM_ID,
			archiveRootDigest: fixture.archiveRootDigest,
			archiveIndexSize: fixture.archiveIndexSize,
			fromEpoch: fixture.fromEpoch,
			toEpoch: fixture.toEpoch,
			limits: LIMITS,
			localStore,
			mirrors: [mirror],
			nowMs,
		});

		expect(pass1.maxObservedConcurrency).toBeLessThanOrEqual(2);
		expect(peakInFlight).toBeLessThanOrEqual(2);
		expect(pass1.bytesRepaired).toBeLessThanOrEqual(twoSegmentBudget);
		expect(pass1.repairedLeaves.length).toBe(2);
		expect(pass1.skippedBudgetLeaves.length).toBe(2);

		// Pin budget enforcement: cap maxPinBudgetBytes to current pinned bytes so pass 2 skips remaining leaves!
		const tightPinController = new ArchiveMirrorRepairController({
			minReplicas: 1,
			targetReplicas: 2,
			receiptTtlMs: 60_000,
			maxRepairConcurrency: 2,
			maxRepairBytesPerPass: 10 * 1024 * 1024,
			maxPinBudgetBytes: await localStore.totalPinnedBytes(),
		});
		const pass2 = await tightPinController.runRepairPass({
			roomId: ROOM_ID,
			archiveRootDigest: fixture.archiveRootDigest,
			archiveIndexSize: fixture.archiveIndexSize,
			fromEpoch: fixture.fromEpoch,
			toEpoch: fixture.toEpoch,
			limits: LIMITS,
			localStore,
			mirrors: [mirror],
			nowMs,
		});
		expect(pass2.repairedLeaves).toEqual([]);
		expect(pass2.skippedBudgetLeaves.length).toBe(2);
	});

	it("verifyArchiveSegmentIntegrityFast fails closed on every single-bit flip in proof, entry, descriptor, chunk, or payload", async () => {
		const fixture = await buildArchiveFixture(2, 4);
		const validBlob = fixture.blobs[1];
		const baseInput = {
			roomId: ROOM_ID,
			archiveRootDigest: fixture.archiveRootDigest,
			archiveIndexSize: fixture.archiveIndexSize,
			leafIndex: 1,
			blob: validBlob,
			limits: LIMITS,
		};
		expect(verifyArchiveSegmentIntegrityFast(baseInput)).toBe(true);
		expect(verifyArchiveSegmentBlobAgainstRoot(baseInput)).toBe(true);

		const flipByte = (bytes: Uint8Array, idx: number): Uint8Array => {
			const copy = new Uint8Array(bytes);
			copy[idx] = (copy[idx] ?? 0) ^ 0x01;
			return copy;
		};

		// 1. Single-bit flip in Merkle inclusion auditPath
		const badProofPath = validBlob.proof.auditPath.map((node, i) => (i === 0 ? flipByte(node, 0) : node));
		expect(
			verifyArchiveSegmentIntegrityFast({
				...baseInput,
				blob: { ...validBlob, proof: { ...validBlob.proof, auditPath: badProofPath } },
			})
		).toBe(false);

		// 2. Wrong pinned archiveRootDigest (1 nibble flipped)
		const badRoot = (fixture.archiveRootDigest[0] === "0" ? "1" : "0") + fixture.archiveRootDigest.slice(1);
		expect(verifyArchiveSegmentIntegrityFast({ ...baseInput, archiveRootDigest: badRoot })).toBe(false);

		// 3. Wrong roomId or wrong leafIndex / treeSize
		expect(verifyArchiveSegmentIntegrityFast({ ...baseInput, roomId: "room:other" })).toBe(false);
		expect(verifyArchiveSegmentIntegrityFast({ ...baseInput, leafIndex: 2 })).toBe(false);
		expect(verifyArchiveSegmentIntegrityFast({ ...baseInput, archiveIndexSize: fixture.archiveIndexSize + 1 })).toBe(
			false
		);

		// 4. Single-bit flip in exactCanonicalEntryBytes
		expect(
			verifyArchiveSegmentIntegrityFast({
				...baseInput,
				blob: {
					...validBlob,
					exactCanonicalEntryBytes: flipByte(validBlob.exactCanonicalEntryBytes, 5),
				},
			})
		).toBe(false);

		// 5. Single-bit flip in exactCanonicalDescriptorBytes (first, middle, last byte)
		for (const pos of [
			0,
			Math.floor(validBlob.exactCanonicalDescriptorBytes.byteLength / 2),
			validBlob.exactCanonicalDescriptorBytes.byteLength - 1,
		]) {
			expect(
				verifyArchiveSegmentIntegrityFast({
					...baseInput,
					blob: {
						...validBlob,
						exactCanonicalDescriptorBytes: flipByte(validBlob.exactCanonicalDescriptorBytes, pos),
					},
				})
			).toBe(false);
		}

		// 6. Single-bit flip in any chunk (first and last chunk, first and last byte)
		const chunkKeys = [...validBlob.chunks.keys()];
		expect(chunkKeys.length).toBeGreaterThanOrEqual(2);
		for (const targetKey of [chunkKeys[0], chunkKeys[chunkKeys.length - 1]]) {
			const originalChunk = requireFixture(validBlob.chunks.get(targetKey));
			for (const pos of [0, originalChunk.byteLength - 1]) {
				const tamperedChunks = new Map(validBlob.chunks);
				tamperedChunks.set(targetKey, flipByte(originalChunk, pos));
				expect(
					verifyArchiveSegmentIntegrityFast({
						...baseInput,
						blob: { ...validBlob, chunks: tamperedChunks },
					})
				).toBe(false);
			}
		}

		// 7. Missing chunk and truncated / extended chunk
		const missingChunkMap = new Map(validBlob.chunks);
		missingChunkMap.delete(chunkKeys[0]);
		expect(
			verifyArchiveSegmentIntegrityFast({
				...baseInput,
				blob: { ...validBlob, chunks: missingChunkMap },
			})
		).toBe(false);

		const truncatedChunkMap = new Map(validBlob.chunks);
		truncatedChunkMap.set(chunkKeys[0], requireFixture(validBlob.chunks.get(chunkKeys[0])).slice(0, -1));
		expect(
			verifyArchiveSegmentIntegrityFast({
				...baseInput,
				blob: { ...validBlob, chunks: truncatedChunkMap },
			})
		).toBe(false);

		const extendedChunkMap = new Map(validBlob.chunks);
		const origFirst = requireFixture(validBlob.chunks.get(chunkKeys[0]));
		const extended = new Uint8Array(origFirst.byteLength + 1);
		extended.set(origFirst, 0);
		extendedChunkMap.set(chunkKeys[0], extended);
		expect(
			verifyArchiveSegmentIntegrityFast({
				...baseInput,
				blob: { ...validBlob, chunks: extendedChunkMap },
			})
		).toBe(false);

		// 7b. Exact byte-carrier contract: partial-buffer view or resizable ArrayBuffer chunk must be rejected!
		const partialBacking = new Uint8Array(origFirst.byteLength + 8);
		partialBacking.set(origFirst, 4);
		const partialViewChunks = new Map(validBlob.chunks);
		partialViewChunks.set(chunkKeys[0], partialBacking.subarray(4, 4 + origFirst.byteLength));
		expect(
			verifyArchiveSegmentIntegrityFast({
				...baseInput,
				blob: { ...validBlob, chunks: partialViewChunks },
			})
		).toBe(false);

		const ResizableArrayBuffer = ArrayBuffer as unknown as new (
			byteLength: number,
			options?: { maxByteLength?: number }
		) => ArrayBuffer;
		const resizableBuffer = new ResizableArrayBuffer(origFirst.byteLength, {
			maxByteLength: origFirst.byteLength + 64,
		});
		const resizableView = new Uint8Array(resizableBuffer);
		resizableView.set(origFirst);
		const resizableChunks = new Map(validBlob.chunks);
		resizableChunks.set(chunkKeys[0], resizableView);
		expect(
			verifyArchiveSegmentIntegrityFast({
				...baseInput,
				blob: { ...validBlob, chunks: resizableChunks },
			})
		).toBe(false);

		// 8. Tampered payloadDigest (chunks match chunkDigests & descriptor matches Merkle leaf, ONLY payloadDigest is wrong!)
		const rawChunk = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
		const fakeChunkDigest = hex(
			hashDomain("ts-drp/archive-chunk/v3", encodeCanonical(ROOM_ID), encodeCanonical(0), encodeCanonical(0), rawChunk)
		);
		const wrongPayloadDigest = "ff".repeat(32);
		const badPayloadDescriptorBytes = encodeCanonical({
			kind: "drp-archive-segment",
			protocolMajor: 3,
			encodingVersion: "drp-canonical-profile-1",
			schemaVersion: 1,
			objectId: ROOM_ID,
			epoch: 0,
			startOrdinal: 0,
			endOrdinal: 0,
			recordCount: 1,
			payloadDigest: wrongPayloadDigest,
			totalBytes: rawChunk.byteLength,
			chunks: [{ index: 0, digest: fakeChunkDigest, byteLength: rawChunk.byteLength }],
		});
		const badPayloadSegDigest = hex(hashDomain("ts-drp/archive-segment/v3", badPayloadDescriptorBytes));
		const badPayloadEntryBytes = encodeCanonical({
			objectId: ROOM_ID,
			startOrdinal: 0,
			endOrdinal: 0,
			recordCount: 1,
			segmentDigest: badPayloadSegDigest,
			payloadDigest: wrongPayloadDigest,
		});
		const badPayloadTree = await buildMerkleTree([badPayloadEntryBytes]);
		expect(
			verifyArchiveSegmentIntegrityFast({
				roomId: ROOM_ID,
				archiveRootDigest: hex(badPayloadTree.root),
				archiveIndexSize: 1,
				leafIndex: 0,
				blob: {
					leafIndex: 0,
					segmentDigest: badPayloadSegDigest,
					exactCanonicalEntryBytes: badPayloadEntryBytes,
					proof: inclusionProof(badPayloadTree, 0),
					exactCanonicalDescriptorBytes: badPayloadDescriptorBytes,
					chunks: new Map([[fakeChunkDigest, rawChunk]]),
					byteLength: badPayloadDescriptorBytes.byteLength + badPayloadEntryBytes.byteLength + rawChunk.byteLength,
				},
				limits: LIMITS,
			})
		).toBe(false);

		// 9. Entry vs descriptor metadata mismatch (entry commits a different payloadDigest than descriptor)
		const realPayloadDigest = hex(hashDomain("ts-drp/archive-payload/v3", rawChunk));
		const goodDescBytes = encodeCanonical({
			kind: "drp-archive-segment",
			protocolMajor: 3,
			encodingVersion: "drp-canonical-profile-1",
			schemaVersion: 1,
			objectId: ROOM_ID,
			epoch: 0,
			startOrdinal: 0,
			endOrdinal: 0,
			recordCount: 1,
			payloadDigest: realPayloadDigest,
			totalBytes: rawChunk.byteLength,
			chunks: [{ index: 0, digest: fakeChunkDigest, byteLength: rawChunk.byteLength }],
		});
		const goodSegDigest = hex(hashDomain("ts-drp/archive-segment/v3", goodDescBytes));
		const mismatchedEntryBytes = encodeCanonical({
			objectId: ROOM_ID,
			startOrdinal: 0,
			endOrdinal: 0,
			recordCount: 1,
			segmentDigest: goodSegDigest,
			payloadDigest: "ee".repeat(32),
		});
		const mismatchedTree = await buildMerkleTree([mismatchedEntryBytes]);
		expect(
			verifyArchiveSegmentIntegrityFast({
				roomId: ROOM_ID,
				archiveRootDigest: hex(mismatchedTree.root),
				archiveIndexSize: 1,
				leafIndex: 0,
				blob: {
					leafIndex: 0,
					segmentDigest: goodSegDigest,
					exactCanonicalEntryBytes: mismatchedEntryBytes,
					proof: inclusionProof(mismatchedTree, 0),
					exactCanonicalDescriptorBytes: goodDescBytes,
					chunks: new Map([[fakeChunkDigest, rawChunk]]),
					byteLength: goodDescBytes.byteLength + mismatchedEntryBytes.byteLength + rawChunk.byteLength,
				},
				limits: LIMITS,
			})
		).toBe(false);
	});

	it("caches imported WebCrypto Ed25519 verify keys per public key without weakening signature refusal", async () => {
		const mirrorKp = await generateArchiveMirrorKeyPair();
		const root = "dd".repeat(32);
		const nowMs = 1_700_005_000_000;
		const receipt = await signArchiveAvailabilityReceipt({
			payload: {
				version: 1,
				kind: "drp-archive-availability-receipt",
				roomId: ROOM_ID,
				archiveRootDigest: root,
				fromEpoch: 0,
				toEpoch: 1,
				segmentCount: 2,
				totalBytes: 2048,
				mirrorPeerId: "mirror-cache-test",
				issuedAtMs: nowMs - 1000,
				expiresAtMs: nowMs + 60_000,
			},
			privateKey: mirrorKp.privateKeySeed,
			publicKey: mirrorKp.publicKey,
		});
		const authorizedMirrors = new Map([["mirror-cache-test", mirrorKp.publicKey]]);
		const importSpy = vi.spyOn(globalThis.crypto.subtle, "importKey");
		try {
			for (let i = 0; i < 10; i++) {
				const res = await verifyArchiveAvailabilityReceipt({
					receipt,
					expectedRoomId: ROOM_ID,
					expectedArchiveRootDigest: root,
					authorizedMirrors,
					nowMs,
				});
				expect(res.ok).toBe(true);
			}
			// Raw Ed25519 verify key imported once, cached for all subsequent verifications!
			expect(importSpy).toHaveBeenCalledTimes(1);

			// Tampered signature must still fail closed even when public key is cached!
			const badSig = new Uint8Array(receipt.signature);
			badSig[63] = (badSig[63] ?? 0) ^ 0x01;
			const badRes = await verifyArchiveAvailabilityReceipt({
				receipt: { ...receipt, signature: badSig },
				expectedRoomId: ROOM_ID,
				expectedArchiveRootDigest: root,
				authorizedMirrors,
				nowMs,
			});
			expect(badRes).toMatchObject({ ok: false, code: "RECEIPT_INVALID_SIGNATURE" });
			expect(importSpy).toHaveBeenCalledTimes(1);
		} finally {
			importSpy.mockRestore();
		}
	});

	it("encodes and decodes Phase 7b RLE availability bitmaps (10,000 segments in <= 20 B, >= 1,500x smaller) with DoS caps", async () => {
		const totalSegments = 10_000;
		const allTenThousand = Array.from({ length: totalSegments }, (_, i) => i);
		const v1CanonicalBytes = encodeCanonical(allTenThousand, {
			maxBytes: 128 * 1024,
			maxDepth: 2,
			maxItems: totalSegments + 1,
		}).byteLength;
		const v2Rle = encodeRleAvailabilityBitmap(totalSegments, allTenThousand);

		expect(v2Rle.byteLength).toBeLessThanOrEqual(20);
		expect(v1CanonicalBytes / v2Rle.byteLength).toBeGreaterThanOrEqual(1_500);

		const decodedAll = decodeRleAvailabilityBitmap(v2Rle, { maxSegments: totalSegments });
		expect(decodedAll.totalSegments).toBe(totalSegments);
		expect(decodedAll.availableCount).toBe(totalSegments);
		expect(decodedAll.presentRanges).toEqual([{ start: 0, end: totalSegments }]);
		expect(decodedAll.has(0)).toBe(true);
		expect(decodedAll.has(5_000)).toBe(true);
		expect(decodedAll.has(9_999)).toBe(true);
		expect(decodedAll.has(10_000)).toBe(false);
		expect(decodedAll.toLeafIndices()).toEqual(allTenThousand);

		// Sparse / fragmented round-trip fuzzing
		const patterns: Array<{ total: number; present: number[] }> = [
			{ total: 0, present: [] },
			{ total: 1, present: [] },
			{ total: 1, present: [0] },
			{ total: 100, present: [0, 1, 2, 50, 51, 99] },
			{ total: 257, present: Array.from({ length: 128 }, (_, i) => i * 2 + 1) },
			{ total: 10_000, present: allTenThousand.filter((i) => i !== 100 && i !== 5_000 && i !== 9_999) },
		];
		for (const { total, present } of patterns) {
			const encoded = encodeRleAvailabilityBitmap(total, present);
			const decoded = decodeRleAvailabilityBitmap(encoded, { maxSegments: total });
			expect(decoded.totalSegments).toBe(total);
			expect(decoded.availableCount).toBe(present.length);
			expect(decoded.toLeafIndices()).toEqual(present);
			const presentSet = new Set(present);
			for (let probe = 0; probe < Math.min(total, 64); probe++) {
				expect(decoded.has(probe)).toBe(presentSet.has(probe));
			}
		}

		// Strict DoS cap enforcement: malicious totalSegments > maxSegments rejected before expansion
		const overCap = encodeRleAvailabilityBitmap(1_000, [0, 500, 999]);
		expect(() => decodeRleAvailabilityBitmap(overCap, { maxSegments: 999 })).toThrow(RangeError);
		// Crafted DoS bomb claiming MAX_RLE_AVAILABILITY_SEGMENTS + 1 segments in tiny payload
		const dosBomb = Uint8Array.of(0x11, 0x81, 0x84, 0xbd, 0x00); // > 1,000,000 or non-minimal
		expect(() => decodeRleAvailabilityBitmap(dosBomb, { maxSegments: 10_000 })).toThrow();
		// Zero-length run rejected
		expect(() => decodeRleAvailabilityBitmap(Uint8Array.of(0x11, 0x05, 0x00, 0x05), { maxSegments: 10 })).toThrow();
		// Trailing garbage rejected
		expect(() => decodeRleAvailabilityBitmap(Uint8Array.of(0x11, 0x04, 0x04, 0x00), { maxSegments: 10 })).toThrow();
		// Reserved header bits rejected
		expect(() => decodeRleAvailabilityBitmap(Uint8Array.of(0x31, 0x04, 0x04), { maxSegments: 10 })).toThrow();
		// Overlong varint rejected
		expect(() => decodeRleAvailabilityBitmap(Uint8Array.of(0x11, 0x84, 0x00, 0x04), { maxSegments: 10 })).toThrow();
		// Bounds sanity
		expect(MAX_RLE_AVAILABILITY_SEGMENTS).toBe(1_000_000);
		expect(MAX_RLE_AVAILABILITY_BITMAP_BYTES).toBe(65_536);

		// Mixed v1 + v2 RLE mirrors and fail-closed on malformed RLE probe inside ArchiveMirrorRepairController
		const fixture = await buildArchiveFixture(2, 4);
		const localStore = createInMemoryLocalStore(fixture.blobs);
		const m1 = await generateArchiveMirrorKeyPair();
		const m2 = await generateArchiveMirrorKeyPair();
		const m3 = await generateArchiveMirrorKeyPair();
		const nowMs = 1_700_010_000_000;
		const makeReceipt = async (
			peerId: string,
			kp: { privateKeySeed: Uint8Array; publicKey: Uint8Array }
		): ReturnType<typeof signArchiveAvailabilityReceipt> =>
			signArchiveAvailabilityReceipt({
				payload: {
					version: 1,
					kind: "drp-archive-availability-receipt",
					roomId: ROOM_ID,
					archiveRootDigest: fixture.archiveRootDigest,
					fromEpoch: fixture.fromEpoch,
					toEpoch: fixture.toEpoch,
					segmentCount: fixture.archiveIndexSize,
					totalBytes: fixture.totalBytes,
					mirrorPeerId: peerId,
					issuedAtMs: nowMs - 1_000,
					expiresAtMs: nowMs + 60_000,
				},
				privateKey: kp.privateKeySeed,
				publicKey: kp.publicKey,
			});

		const m1Receipt = await makeReceipt("mirror-v2-rle", m1);
		const m2Receipt = await makeReceipt("mirror-v1-list", m2);
		const m3Receipt = await makeReceipt("mirror-bad-rle", m3);
		const allLeaves = Array.from({ length: fixture.archiveIndexSize }, (_, i) => i);

		const mirrors: ArchiveMirrorRemotePeer[] = [
			{
				mirrorPeerId: "mirror-v2-rle",
				publicKey: m1.publicKey,
				probeManifest(): ReturnType<ArchiveMirrorRemotePeer["probeManifest"]> {
					return Promise.resolve({
						availabilityBitmapRle: encodeRleAvailabilityBitmap(fixture.archiveIndexSize, allLeaves),
						receipt: m1Receipt,
					});
				},
				fetchSegment(): Promise<undefined> {
					return Promise.resolve(undefined);
				},
			},
			{
				mirrorPeerId: "mirror-v1-list",
				publicKey: m2.publicKey,
				probeManifest(): ReturnType<ArchiveMirrorRemotePeer["probeManifest"]> {
					return Promise.resolve({
						availableLeafIndices: [0, 2],
						receipt: m2Receipt,
					});
				},
				fetchSegment(): Promise<undefined> {
					return Promise.resolve(undefined);
				},
			},
			{
				mirrorPeerId: "mirror-bad-rle",
				publicKey: m3.publicKey,
				probeManifest(): ReturnType<ArchiveMirrorRemotePeer["probeManifest"]> {
					// Oversized DoS RLE bitmap claiming archiveIndexSize + 100 leaves: must fail closed (0 leaves credited)
					return Promise.resolve({
						availabilityBitmapRle: encodeRleAvailabilityBitmap(fixture.archiveIndexSize + 100, [0, 1, 2, 3]),
						receipt: m3Receipt,
					});
				},
				fetchSegment(): Promise<undefined> {
					return Promise.resolve(undefined);
				},
			},
		];

		const controller = new ArchiveMirrorRepairController({
			minReplicas: 2,
			targetReplicas: 3,
			receiptTtlMs: 120_000,
			maxRepairConcurrency: 2,
			maxRepairBytesPerPass: 64 * 1024,
			maxPinBudgetBytes: 512 * 1024,
		});
		const audit = await controller.auditAvailability({
			roomId: ROOM_ID,
			archiveRootDigest: fixture.archiveRootDigest,
			archiveIndexSize: fixture.archiveIndexSize,
			fromEpoch: fixture.fromEpoch,
			toEpoch: fixture.toEpoch,
			limits: LIMITS,
			localStore,
			mirrors,
			nowMs,
		});

		// Leaf 0 & 2: local (1) + mirror-v2-rle (1) + mirror-v1-list (1) = 3 replicas (target met; mirror-bad-rle credited 0!)
		// Leaf 1 & 3: local (1) + mirror-v2-rle (1) = 2 replicas (deficit 1)
		expect(audit.underReplicatedLeaves.map((u) => [u.leafIndex, u.replicaCount])).toEqual([
			[1, 2],
			[3, 2],
		]);
	});
});
