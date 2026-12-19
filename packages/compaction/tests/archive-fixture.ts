import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	digestReceivedVertexPreimage,
	vertexCanonicalBytes,
} from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import { generateKeyPairSync, sign } from "node:crypto";

import {
	appendArchiveIndex,
	type ArchiveLimits,
	type ArchiveSegment,
	type ArchiveSegmentBlob,
	buildMerkleTree,
	type ClosedArchiveSourceRecord,
	CompactMerkleAccumulator,
	deriveCloseSetHistoryCommitment,
	EMPTY_MERKLE_ROOT,
	inclusionProof,
	produceClosedEpochArchive,
} from "../src/index.js";
import type { AccumulatorSnapshot, EpochVertex } from "../src/types.js";

export const hex = (bytes: Uint8Array): string =>
	Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

export const LIMITS: ArchiveLimits = {
	maxSegmentBytes: 8192,
	maxRecordsPerSegment: 2,
	chunkBytes: 512,
	maxChunks: 16,
	maxSegments: 8,
};

export const ROOM_ID = "room:phase7b-availability-repair";

interface BuiltArchiveFixture {
	readonly archiveRootDigest: string;
	readonly archiveIndexSize: number;
	readonly fromEpoch: number;
	readonly toEpoch: number;
	readonly totalBytes: number;
	readonly blobs: readonly ArchiveSegmentBlob[];
}

export async function buildArchiveFixture(epochCount = 2, recordsPerEpoch = 4): Promise<BuiltArchiveFixture> {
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
