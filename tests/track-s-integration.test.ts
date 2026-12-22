import { ed25519 } from "@noble/curves/ed25519.js";
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	appendArchiveIndex,
	buildMerkleTree,
	type ClosedArchiveSourceRecord,
	CompactMerkleAccumulator,
	EMPTY_MERKLE_ROOT,
	type EpochVertex,
	inclusionProof,
	produceClosedEpochArchive,
} from "@ts-drp/compaction";
import {
	buildEpochOpMerkleTree,
	bytesToHex,
	computeReservationDigest,
	computeTransferCutDigest,
	createDestinationSagaShard,
	createObjectTrustPin,
	createSourceSagaShard,
	deriveCreatorBoundObjectId,
	destinationMintRedemptionReceipt,
	destinationRecordNonRedemptionAndAttest,
	destinationRedeemTransferCert,
	encodeTransferOpLeaf,
	mintEpochSealCert,
	mintLiveTransferCert,
	sagaReservationDigest,
	sourceCompactUpToEpoch,
	sourceFinalizeReservation,
	sourceReserveAsset,
	sourceSealEpoch,
	transferCutRecord,
	unreconciledReserveEpochs,
	upgradeTransferCertToArchived,
} from "@ts-drp/sharding";
import { describe, expect, it } from "vitest";

import {
	releaseRollbackGeneration,
	type RollbackMaintenance,
	type RollbackObservation,
	rollbackPolicyDigest,
} from "../packages/node/src/internal/archive-release.js";
import {
	digestReceivedVertexPreimage,
	vertexCanonicalBytes,
} from "../packages/protocol-v3/src/index.js";

function keypair(seedByte: number): { secretKey: Uint8Array; publicKey: Uint8Array } {
	const secretKey = new Uint8Array(32).fill(seedByte);
	return { secretKey, publicKey: ed25519.getPublicKey(secretKey) };
}

const EMPTY_ROOT = bytesToHex(EMPTY_MERKLE_ROOT);
const EMPTY_ACL_DIGEST = bytesToHex(hashDomain("ts-drp/latched-acl/v3", new Uint8Array([0xa0])));

describe("Track S integration: S2 TransferCert <-> S3 Conservation Saga <-> archive-release pruning guard", () => {
	it("computes byte-identical reservation digests between S2 and S3 with and without metadataDigest", () => {
		const base = {
			assetId: "asset-001",
			srcObjectId: "inv:alice",
			dstObjectId: "inv:bob",
			owner: "alice",
			recipient: "bob",
			nonce: "nonce-1",
			ttlEpochs: 5,
		};
		expect(computeReservationDigest(base)).toBe(sagaReservationDigest(base));
		const withMeta = { ...base, metadataDigest: "a".repeat(64) };
		expect(computeReservationDigest(withMeta)).toBe(sagaReservationDigest(withMeta));
	});

	it("redeems live and post-compaction archived S2 TransferCerts directly into S3 destination and enforces I2/I4", async () => {
		const srcKey = keypair(11);
		const dstKey = keypair(22);
		const srcId = deriveCreatorBoundObjectId("inv", srcKey.publicKey, "alice");
		const dstId = deriveCreatorBoundObjectId("inv", dstKey.publicKey, "bob");
		const srcAuthority = {
			profile: "creator-certified" as const,
			quorum: 1,
			signers: [{ id: "src-creator", publicKey: srcKey.publicKey }],
		};
		const dstAuthority = {
			profile: "creator-certified" as const,
			quorum: 1,
			signers: [{ id: "dst-creator", publicKey: dstKey.publicKey }],
		};
		const srcPin = createObjectTrustPin({
			objectId: srcId,
			genesisAuthority: srcAuthority,
			creatorBoundNamespace: "inv",
			creatorBoundSalt: "alice",
		});
		const dstPin = createObjectTrustPin({
			objectId: dstId,
			genesisAuthority: dstAuthority,
			creatorBoundNamespace: "inv",
			creatorBoundSalt: "bob",
		});
		const srcChain = { pin: srcPin, handoffs: [] as const };
		const dstChain = { pin: dstPin, handoffs: [] as const };

		const srcShard = createSourceSagaShard({
			objectId: srcId,
			assets: [
				["relic-1", "alice"],
				["relic-2", "alice"],
			],
		});
		const dstShard = createDestinationSagaShard({ objectId: dstId });

		const res1 = {
			assetId: "relic-1",
			srcObjectId: srcId,
			dstObjectId: dstId,
			owner: "alice",
			recipient: "bob",
			nonce: "n-1",
			ttlEpochs: 4,
		};
		const r1 = sourceReserveAsset(srcShard, res1, "op-1");
		expect(r1.ok).toBe(true);
		const sealed = sourceSealEpoch(srcShard);
		expect(sealed.sealedReservations).toHaveLength(1);

		// Build S2 live TransferCert for epoch 0
		const leaf1 = encodeTransferOpLeaf({ srcObjectId: srcId, epoch: 0, opRef: "op-1", reservation: res1 });
		const opTree = await buildEpochOpMerkleTree([leaf1]);
		const cutDigest0 = computeTransferCutDigest(srcId, 0, opTree.rootHex, EMPTY_ACL_DIGEST);
		const seal0 = mintEpochSealCert({
			objectId: srcId,
			epoch: 0,
			cutDigest: cutDigest0,
			aclDigest: EMPTY_ACL_DIGEST,
			archiveIndexRoot: EMPTY_ROOT,
			archiveIndexSize: 0,
			authorityEpoch: 0,
			authority: srcAuthority,
			signers: [{ signerId: "src-creator", secretKey: srcKey.secretKey }],
		});
		const liveCert = mintLiveTransferCert({
			srcObjectId: srcId,
			epoch: 0,
			opRef: "op-1",
			reservation: res1,
			sealCert: seal0,
			authorityChain: srcChain,
			opMerkleRoot: opTree.rootHex,
			opInclusionProof: opTree.getInclusionProof(0),
		});

		// Archive epoch 0 into real @ts-drp/compaction archive index and upgrade cert to archived mode
		const limits = { maxSegmentBytes: 16_384, maxRecordsPerSegment: 4, chunkBytes: 1_024, maxChunks: 32, maxSegments: 8 };
		const anchorBytes = encodeCanonical({
			kind: "drp-epoch-anchor",
			protocolMajor: 3,
			objectId: srcId,
			epoch: 0,
			aclDigest: EMPTY_ACL_DIGEST,
			archiveIndexRoot: EMPTY_ROOT,
			blueprintDigest: "22".repeat(32),
			cryptoSuiteId: "ed25519-sha256-v3",
			cutDigest: "33".repeat(32),
			historyRoot: EMPTY_ROOT,
			historySize: 0,
			parametersDigest: "44".repeat(32),
			previousAnchor: "55".repeat(32),
			profileDigest: "66".repeat(32),
			signerSetDigest: "77".repeat(32),
			stateDigest: "88".repeat(32),
		});
		const anchor = bytesToHex(hashDomain("ts-drp/epoch-anchor/v3", anchorBytes));
		const vertices = new Map<string, EpochVertex>([
			[anchor, { kind: "drp-epoch-anchor", objectId: srcId, epoch: 0, hash: anchor, dependencies: [] }],
		]);
		const sourceRecords: ClosedArchiveSourceRecord[] = [];
		let previous = anchor;
		const operations = [decodeCanonical(leaf1) as Record<string, unknown>, transferCutRecord(cutDigest0, 1)];
		for (const [i, operation] of operations.entries()) {
			const body = {
				kind: "drp-vertex" as const,
				protocolMajor: 3,
				objectId: srcId,
				epoch: 0,
				anchor,
				author: "src-creator",
				authorSequence: i,
				logicalTime: i + 1,
				dependencies: [previous],
				operation,
			};
			const exactCanonicalPreimageBytes = vertexCanonicalBytes(body);
			const digest = digestReceivedVertexPreimage(exactCanonicalPreimageBytes);
			const vertexDigest = bytesToHex(digest);
			const detachedSignature = ed25519.sign(digest, srcKey.secretKey);
			vertices.set(vertexDigest, {
				kind: body.kind,
				objectId: srcId,
				epoch: 0,
				anchor,
				hash: vertexDigest,
				dependencies: body.dependencies,
				operation,
			});
			sourceRecords.push({ vertexDigest, exactCanonicalPreimageBytes, detachedSignature });
			previous = vertexDigest;
		}
		const emptySnapshot = new CompactMerkleAccumulator().snapshot();
		const { segments } = await produceClosedEpochArchive({
			close: {
				exactCanonicalEpochAnchorPreimageBytes: anchorBytes,
				vertices,
				frontier: [previous],
				authenticatedCanonicalPreimageByteLengths: new Map(
					sourceRecords.map((r) => [r.vertexDigest, r.exactCanonicalPreimageBytes.byteLength])
				),
				previousHistorySnapshot: emptySnapshot,
				maxEpochVertices: 10,
				maxEpochBytes: 65_536,
			},
			sourceRecords,
			limits,
		});
		const appended = await appendArchiveIndex({
			objectId: srcId,
			expectedPreviousRoot: EMPTY_ROOT,
			previousSnapshot: emptySnapshot,
			previousEndOrdinal: -1,
			segments,
			limits,
		});
		const indexTree = await buildMerkleTree(segments.map((s) => s.exactCanonicalIndexEntryBytes));
		const segment = segments[segments.length - 1];
		expect(segment).toBeDefined();
		if (segment === undefined) throw new Error("expected archived segment");

		const archiveRootSeal = mintEpochSealCert({
			objectId: srcId,
			epoch: 3,
			cutDigest: bytesToHex(hashDomain("ts-drp/test-cut/v1", new Uint8Array([3]))),
			aclDigest: EMPTY_ACL_DIGEST,
			archiveIndexRoot: appended.root,
			archiveIndexSize: segments.length,
			authorityEpoch: 0,
			authority: srcAuthority,
			signers: [{ signerId: "src-creator", secretKey: srcKey.secretKey }],
		});
		const archivedCert = upgradeTransferCertToArchived(liveCert, {
			exactCanonicalArchiveIndexEntryBytes: segment.exactCanonicalIndexEntryBytes,
			archiveIndexInclusionProof: inclusionProof(indexTree, segments.length - 1),
			archiveRootSealCert: archiveRootSeal,
			archiveSegment: {
				exactCanonicalDescriptorBytes: segment.exactCanonicalDescriptorBytes,
				chunks: segment.chunks,
			},
		});

		// Source compaction MUST be blocked while epoch 0 reservation is unreconciled
		const blockedCompaction = sourceCompactUpToEpoch(srcShard, 0);
		expect(blockedCompaction.ok).toBe(false);

		// Redeem post-compaction archived cert directly into S3 destination
		const redeemed = destinationRedeemTransferCert(dstShard, archivedCert, srcPin);
		expect(redeemed.status).toBe("redeemed");
		expect(dstShard.ownedAssets.get("relic-1")).toBe("bob");

		// Duplicate delivery (live or archived) is idempotent (I2)
		expect(destinationRedeemTransferCert(dstShard, liveCert, srcPin).status).toBe("duplicate");
		expect(destinationRedeemTransferCert(dstShard, archivedCert, srcPin).status).toBe("duplicate");

		// Finalize on source unlocks epoch 0 compaction
		const receiptRes = destinationMintRedemptionReceipt(dstShard, {
			srcObjectId: srcId,
			nonce: "n-1",
			authorityEpoch: 0,
			authority: dstAuthority,
			signers: [{ signerId: "dst-creator", secretKey: dstKey.secretKey }],
			dstAuthorityChain: dstChain,
		});
		expect(receiptRes.ok).toBe(true);
		if (!receiptRes.ok) throw new Error("expected receipt");
		const finalized = sourceFinalizeReservation(srcShard, receiptRes.receipt, dstPin);
		expect(finalized.ok).toBe(true);
		expect(sourceCompactUpToEpoch(srcShard, 0).ok).toBe(true);

		// I4: tombstone on destination blocks subsequent S2 TransferCert redemption
		const res2 = {
			assetId: "relic-2",
			srcObjectId: srcId,
			dstObjectId: dstId,
			owner: "alice",
			recipient: "bob",
			nonce: "n-2",
			ttlEpochs: 2,
		};
		expect(sourceReserveAsset(srcShard, res2, "op-2").ok).toBe(true);
		sourceSealEpoch(srcShard);
		const leaf2 = encodeTransferOpLeaf({ srcObjectId: srcId, epoch: 1, opRef: "op-2", reservation: res2 });
		const opTree2 = await buildEpochOpMerkleTree([leaf2]);
		const cutDigest1 = computeTransferCutDigest(srcId, 1, opTree2.rootHex, EMPTY_ACL_DIGEST);
		const seal1 = mintEpochSealCert({
			objectId: srcId,
			epoch: 1,
			cutDigest: cutDigest1,
			aclDigest: EMPTY_ACL_DIGEST,
			archiveIndexRoot: appended.root,
			archiveIndexSize: segments.length,
			authorityEpoch: 0,
			authority: srcAuthority,
			signers: [{ signerId: "src-creator", secretKey: srcKey.secretKey }],
		});
		const cert2 = mintLiveTransferCert({
			srcObjectId: srcId,
			epoch: 1,
			opRef: "op-2",
			reservation: res2,
			sealCert: seal1,
			authorityChain: srcChain,
			opMerkleRoot: opTree2.rootHex,
			opInclusionProof: opTree2.getInclusionProof(0),
		});
		const attest = destinationRecordNonRedemptionAndAttest(dstShard, {
			reservation: res2,
			authorityEpoch: 0,
			authority: dstAuthority,
			signers: [{ signerId: "dst-creator", secretKey: dstKey.secretKey }],
			dstAuthorityChain: dstChain,
		});
		expect(attest.ok).toBe(true);
		const lateRedeem = destinationRedeemTransferCert(dstShard, cert2, srcPin);
		expect(lateRedeem).toEqual({ status: "rejected", reason: "tombstoned-non-redeemed" });
	});

	it("blocks releaseRollbackGeneration in @ts-drp/node when unreconciledReserveEpochs intersects [fromEpoch, epoch]", async () => {
		const srcShard = createSourceSagaShard({
			objectId: "room:economy-1",
			assets: [["gold-1", "alice"]],
		});
		const res = {
			assetId: "gold-1",
			srcObjectId: "room:economy-1",
			dstObjectId: "room:economy-2",
			owner: "alice",
			recipient: "bob",
			nonce: "n-gold",
			ttlEpochs: 3,
		};
		expect(sourceReserveAsset(srcShard, res, "op-gold").ok).toBe(true);
		const unreconciled = unreconciledReserveEpochs(srcShard.escrowedReservations.values());
		expect(unreconciled).toEqual([0]);

		const policyDigest = rollbackPolicyDigest(0);
		const makeObservation = (reserveEpochs: readonly number[]): RollbackObservation => ({
			availabilityPolicyDigest: policyDigest,
			headRevision: 5,
			policyRevision: 1,
			storageRevision: 2,
			generationRevision: 3,
			headEpoch: 5,
			epoch: 1,
			certified: true,
			usableRollbackIds: ["gen-0", "gen-1", "gen-2"],
			released: false,
			manifest: {
				objectId: "room:economy-1",
				archiveRootDigest: "b".repeat(64),
				archiveIndexSize: 1,
				revision: 2,
				epoch: 1,
			},
			fromEpoch: 0,
			minMirrorReceipts: 0,
			receiptTtlMs: 60_000,
			mirrors: new Map(),
			unreconciledReserveEpochs: reserveEpochs,
		});

		let marked = false;
		const maintenance: RollbackMaintenance = {
			minMirrorReceipts: 0,
			observe: async () => makeObservation(unreconciled),
			markReleased: async (_id, decide) => {
				if (!decide(makeObservation(unreconciled))) return false;
				marked = true;
				return true;
			},
		};
		const result = await releaseRollbackGeneration(
			{
				local: {
					getSegment: async () => {
						throw new Error("should not reach segment challenge while pinned by unreconciled reserve");
					},
				},
				limits: {
					maxSegments: 16,
					maxEntryBytes: 65_536,
					maxDescriptorBytes: 65_536,
					maxChunkBytes: 262_144,
					maxChunksPerSegment: 16,
					maxSegmentBytes: 1_048_576,
				},
				current: () => ({ objectId: "room:economy-1", root: "b".repeat(64), epoch: 5 }),
			},
			{
				maintenance,
				generationId: "gen-0",
				receipts: [],
			}
		);
		expect(result).toBe("ROLLBACK_PINNED");
		expect(marked).toBe(false);
	});
});
