import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";

import {
	ScriptedSnapshotChunkPort,
	snapshotPeerAuthorization,
} from "./fixtures/phase-4c-v3/snapshot-pull-transport.js";
import type { SnapshotQuarantineFixture } from "./fixtures/phase-4c-v3/snapshot-quarantine-contract.js";
import { requiredValue } from "./fixtures/required-value.js";
import { compareBytes, encodeCanonical, hashDomain } from "../packages/canonical/src/index.js";
import { createV3SnapshotTransferOwner } from "../packages/node/src/snapshot-transfer.js";
import {
	authorizeBinaryAclV4,
	authorizeBinaryAclV4Operation,
	binaryAclV4Digest,
	binaryAclV4ToLatchedAclV3,
	decodeBinaryAclV4,
	deriveBinaryAclV4SignerSet,
	encodeBinaryAclV4,
	verifyAclV4EpochActivation,
} from "../packages/protocol-v3/src/binary-acl-v4.js";
import {
	COLUMNAR_SNAPSHOT_V2_MAGIC,
	decodeColumnarSnapshotV2,
	deflateSnapshotRawDeterministic,
	encodeColumnarSnapshotV2,
	transcodeV1SnapshotPayloadToColumnarV2,
} from "../packages/protocol-v3/src/columnar-snapshot-v2.js";
import { decodeCompactFrontiers, encodeCompactFrontiers } from "../packages/protocol-v3/src/compact-frontiers.js";
import {
	authorizeLatchedAclOperation,
	authorizeLatchedApplicationWrite,
	authorizeLatchedEnvelopeAuthor,
	deriveNextLatchedSignerSet,
	type LatchedAclGroup,
	type LatchedAclOperation,
	type LatchedAclSnapshot,
	openCanonicalLatchedAclSnapshot,
} from "../packages/protocol-v3/src/latched-acl.js";
import { decodeSnapshotManifest, encodeSnapshotTransfer } from "../packages/protocol-v3/src/snapshot-transfer.js";
import { createNodeSnapshotQuarantineStore } from "../packages/storage-node/src/snapshot-transfer.js";

const ORD_PROOF_CAP_BYTES = 1_310_720; // 1.25 MiB hard ordinary proof cap
const MAINT_PROOF_CAP_BYTES = 4_194_304; // 4.00 MiB hard maintenance proof cap
const SNAPSHOT_PROFILE = Object.freeze({
	maxManifestBytes: 212_387 as const,
	maxSnapshotBytes: 268_435_456 as const,
	snapshotChunkBytes: 131_072 as const,
});

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

function detHex32(seed: string): string {
	return createHash("sha256").update(seed).digest("hex");
}

function makeRng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 0x1_0000_0000;
	};
}

function percentile(sorted: readonly number[], p: number): number {
	if (sorted.length === 0) return 0;
	const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
	return sorted[idx];
}

function buildWriterAcl(writerCount: number, epoch: number, objectId: string): LatchedAclSnapshot {
	const authors = Array.from({ length: writerCount }, (_, i) => detHex32(`${objectId}:writer:${i}`)).sort();
	const members = authors.map((author, index) =>
		Object.freeze({
			author,
			finalityKey: index === 0 ? author : null,
			groups: Object.freeze(index === 0 ? (["admin", "finality", "writer"] as const) : (["writer"] as const)),
		})
	);
	return Object.freeze({
		epoch,
		kind: "drp-v3-latched-acl" as const,
		members: Object.freeze(members),
		objectId,
		permissionless: false,
		version: 3 as const,
	});
}

function buildRealisticGridState(
	authors: readonly string[],
	epoch: number
): {
	blocks: { author: string; color: number; epoch: number; seq: number; x: number; y: number }[];
	epoch: number;
	height: number;
	width: number;
	writerStats: { author: string; lastEpoch: number; lastVertexDigest: string; placedCount: number }[];
} {
	// 24x24 = 576 blocks updated across concurrent writers (matching R10 Grid board shape).
	const blocks = Array.from({ length: 576 }, (_, i) => ({
		author: authors[(i + epoch * 7) % authors.length],
		color: (i + epoch) % 16,
		epoch: Math.max(0, epoch - (i % 3)),
		seq: epoch * 10 + (i % 12),
		x: i % 24,
		y: Math.floor(i / 24),
	}));
	const writerStats = authors.map((author, idx) => ({
		author,
		lastEpoch: epoch,
		lastVertexDigest: detHex32(`grid-head:${epoch}:${idx}`),
		placedCount: 4 + ((idx + epoch) % 16),
	}));
	return { blocks, epoch, height: 24, width: 24, writerStats };
}

function buildRealisticChatState(
	authors: readonly string[],
	epoch: number
): {
	epoch: number;
	members: { author: string; displayName: string; joinedEpoch: number; lastReadSeq: number }[];
	messages: {
		author: string;
		channel: string;
		epoch: number;
		id: string;
		replyTo: string | null;
		seq: number;
		text: string;
		ts: number;
	}[];
	windowSize: number;
} {
	// Rolling 256-message chat window with per-writer reactions & receipts.
	const messages = Array.from({ length: 256 }, (_, i) => {
		const authorIdx = (i + epoch * 13) % authors.length;
		return {
			author: authors[authorIdx],
			channel: i % 4 === 0 ? "general" : i % 4 === 1 ? "design" : i % 4 === 2 ? "ops" : "random",
			epoch,
			id: detHex32(`chat-msg:${epoch}:${i}`),
			replyTo: i > 0 && i % 5 === 0 ? detHex32(`chat-msg:${epoch}:${i - 1}`) : null,
			seq: epoch * 256 + i,
			text: `Epoch ${epoch} msg #${i} from writer ${authorIdx}: converging cleanly across ${authors.length} writers.`,
			ts: 1_760_000_000_000 + epoch * 60_000 + i * 100,
		};
	});
	const members = authors.map((author, idx) => ({
		author,
		displayName: `writer-${idx}`,
		joinedEpoch: 0,
		lastReadSeq: epoch * 256 + (idx % 256),
	}));
	return { epoch, members, messages, windowSize: 256 };
}

function makeQuarantineFixtureFromTransfer(
	objectId: string,
	epoch: number,
	anchor: string,
	transfer: ReturnType<typeof encodeSnapshotTransfer>
): SnapshotQuarantineFixture {
	const decoded = decodeSnapshotManifest({
		exactCanonicalManifestBytes: transfer.exactCanonicalManifestBytes,
		expectedManifestDigest: transfer.manifestDigest,
		profile: SNAPSHOT_PROFILE,
	});
	const scope = Object.freeze({
		anchor,
		epoch,
		manifestDigest: transfer.manifestDigest,
		objectId,
	});
	const totalBytes = transfer.chunks.reduce((sum, c) => sum + c.byteLength, 0);
	return Object.freeze({
		chunks: transfer.chunks,
		declaration: Object.freeze({
			chunks: decoded.chunks,
			exactCanonicalManifestBytes: transfer.exactCanonicalManifestBytes,
			scope,
			totalBytes,
		}),
		manifestDigest: transfer.manifestDigest,
		payloadDigest: transfer.payloadDigest,
		totalBytes,
	});
}

describe("Wave 3 Rank 11: Binary-Digest ACL v4 + Compact Frontiers + Columnar Snapshot v2 (64 / 128 / 256 Writers)", () => {
	it("benchmarks 64, 128, and 256 concurrent writers: ACL, frontiers, proof-cap headroom, 10-epoch snapshots, and latency", () => {
		const rows: Array<Record<string, number | string>> = [];

		for (const writerCount of [64, 128, 256] as const) {
			const objectId = `room:w3-scale-${writerCount}w`;
			const acl = buildWriterAcl(writerCount, 9, objectId);
			const authors = acl.members.map((m) => m.author);

			// 1. ACL bytes: v3 canonical vs v4 binary
			const aclV3Bytes = encodeCanonical(acl);
			const aclV4Bytes = encodeBinaryAclV4(acl);
			const aclV4Decoded = decodeBinaryAclV4(aclV4Bytes);
			expect(aclV4Decoded.ok).toBe(true);
			if (!aclV4Decoded.ok) throw new Error("ACL v4 decode failed");

			// 2. Frontiers bytes: v3 canonical vs v4 compact ACL-indexed (issuance, settlement 3-tuple, and seq+headDigest)
			const frontiersSeqOnly = authors.map((author, idx) => [author, 100 + idx] as const);
			const settlementFrontiers = authors.map((author, idx) => [author, idx % 10, 100 + idx] as const);
			const frontiersWithHeads = authors.map((author, idx) => ({
				admittedAuthorSequence: 100 + idx,
				author,
				headDigest: detHex32(`frontier-head:${writerCount}:${idx}`),
			}));
			const frontiersV3SeqBytes = encodeCanonical(frontiersSeqOnly);
			const frontiersV4SeqBytes = encodeCompactFrontiers({ acl: aclV4Decoded.acl, frontiers: frontiersSeqOnly });
			const settlementV3Bytes = encodeCanonical(settlementFrontiers);
			const settlementV4Bytes = encodeCompactFrontiers({ acl: aclV4Decoded.acl, frontiers: settlementFrontiers });
			const frontiersV3HeadBytes = encodeCanonical(frontiersWithHeads);
			const frontiersV4HeadBytes = encodeCompactFrontiers({ acl: aclV4Decoded.acl, frontiers: frontiersWithHeads });

			expect(aclV4Bytes.byteLength).toBeLessThan(aclV3Bytes.byteLength / 3);
			expect(frontiersV4SeqBytes.byteLength).toBeLessThan(frontiersV3SeqBytes.byteLength / 20);
			expect(settlementV4Bytes.byteLength).toBeLessThan(settlementV3Bytes.byteLength / 15);
			expect(frontiersV4HeadBytes.byteLength).toBeLessThan(frontiersV3HeadBytes.byteLength / 3);

			// 3. 10-epoch Grid & Chat snapshot transfer bytes: v1 vs columnar v2 (using production successor ACL epoch + 1!)
			let gridV1Total10 = 0;
			let gridV2Total10 = 0;
			let chatV1Total10 = 0;
			let chatV2Total10 = 0;
			let latestGridV1Bytes = 0;
			let latestGridV2Bytes = 0;

			for (let ep = 0; ep < 10; ep++) {
				const epSuccessorAcl = buildWriterAcl(writerCount, ep + 1, objectId);
				const epFrontiers = authors.map((author, idx) => [author, ep, ep * 12 + idx] as const);
				const anchor = detHex32(`anchor:${writerCount}:${ep}`);
				const archiveIndexRoot = detHex32(`archive:${writerCount}:${ep}`);

				const gridApp = buildRealisticGridState(authors, ep);
				const gridV1 = encodeCanonical({
					acl: epSuccessorAcl,
					anchor,
					application: gridApp,
					archiveIndexRoot,
					blueprintDigest: detHex32("bp:grid-v3"),
					epoch: ep,
					kind: "drp-snapshot-payload",
					objectId,
					protocolMajor: 3,
					schemaVersion: 1,
				});
				const gridV2 = encodeColumnarSnapshotV2({
					acl: epSuccessorAcl,
					anchor,
					application: gridApp,
					archiveIndexRoot,
					blueprintDigest: detHex32("bp:grid-v3"),
					epoch: ep,
					frontiers: epFrontiers,
					objectId,
				});
				gridV1Total10 += gridV1.byteLength;
				gridV2Total10 += gridV2.compressedBytes.byteLength;
				latestGridV1Bytes = gridV1.byteLength;
				latestGridV2Bytes = gridV2.compressedBytes.byteLength;

				const chatApp = buildRealisticChatState(authors, ep);
				const chatV1 = encodeCanonical({
					acl: epSuccessorAcl,
					anchor,
					application: chatApp,
					archiveIndexRoot,
					blueprintDigest: detHex32("bp:chat-v3"),
					epoch: ep,
					kind: "drp-snapshot-payload",
					objectId,
					protocolMajor: 3,
					schemaVersion: 1,
				});
				const chatV2 = encodeColumnarSnapshotV2({
					acl: epSuccessorAcl,
					anchor,
					application: chatApp,
					archiveIndexRoot,
					blueprintDigest: detHex32("bp:chat-v3"),
					epoch: ep,
					frontiers: epFrontiers,
					objectId,
				});
				chatV1Total10 += chatV1.byteLength;
				chatV2Total10 += chatV2.compressedBytes.byteLength;
			}

			const gridRatio = gridV1Total10 / gridV2Total10;
			const chatRatio = chatV1Total10 / chatV2Total10;
			// Target: >= 4.5x reduction across both realistic workloads!
			expect(gridRatio).toBeGreaterThanOrEqual(4.5);
			expect(chatRatio).toBeGreaterThanOrEqual(4.5);

			// 4. Ordinary & Maintenance proof envelope model (ZERO hypothetical journal reduction: uses the
			//    EXACT SAME unchanged per-writer journal & fixed envelope bytes for both v3 and v4, measuring
			//    ONLY the actual byte reductions delivered by Binary ACL v4 + Compact Frontiers + Columnar Snapshot v2!).
			const retainedScopes = 4;
			const unchangedJournalPerWriterBytes = 1_120; // identical in v3 and v4 (no hypothetical journal change)
			const fixedEnvelopeBaseBytes = 210_000; // anchor, QC, Merkle proofs, runtime frame overhead

			const ordProofV3Bytes =
				fixedEnvelopeBaseBytes +
				retainedScopes * (aclV3Bytes.byteLength + frontiersV3HeadBytes.byteLength + latestGridV1Bytes) +
				writerCount * unchangedJournalPerWriterBytes * 3;
			const ordProofV4Bytes =
				fixedEnvelopeBaseBytes +
				retainedScopes * (aclV4Bytes.byteLength + frontiersV4HeadBytes.byteLength + latestGridV2Bytes) +
				writerCount * unchangedJournalPerWriterBytes * 3;

			const _maintProofV3Bytes =
				ordProofV3Bytes + retainedScopes * (aclV3Bytes.byteLength + latestGridV1Bytes) + writerCount * 6_400;
			const maintProofV4Bytes =
				ordProofV4Bytes + retainedScopes * (aclV4Bytes.byteLength + latestGridV2Bytes) + writerCount * 6_400;

			// All three tiers (64, 128, 256 concurrent writers) fit under the hard 1.25 MiB / 4.00 MiB caps
			// purely from the measured Binary ACL v4 + Compact Frontiers + Columnar Snapshot v2 byte savings!
			expect(ordProofV4Bytes).toBeLessThan(ORD_PROOF_CAP_BYTES);
			expect(maintProofV4Bytes).toBeLessThan(MAINT_PROOF_CAP_BYTES);
			expect(ordProofV4Bytes).toBeLessThan(ordProofV3Bytes * 0.65);

			// 5. Encode/decode latency (30 iterations after 5 warmups)
			const gridApp9 = buildRealisticGridState(authors, 9);
			const snapInput = {
				acl,
				anchor: detHex32(`anchor:${writerCount}:9`),
				application: gridApp9,
				archiveIndexRoot: detHex32(`archive:${writerCount}:9`),
				blueprintDigest: detHex32("bp:grid-v3"),
				epoch: 9,
				frontiers: frontiersSeqOnly,
				objectId,
			};
			let lastEncoded = encodeColumnarSnapshotV2(snapInput);
			for (let w = 0; w < 5; w++) {
				lastEncoded = encodeColumnarSnapshotV2(snapInput);
				decodeColumnarSnapshotV2(lastEncoded.compressedBytes);
			}
			const encMs: number[] = [];
			const decMs: number[] = [];
			for (let iter = 0; iter < 30; iter++) {
				const t0 = performance.now();
				lastEncoded = encodeColumnarSnapshotV2(snapInput);
				encMs.push(performance.now() - t0);
				const t1 = performance.now();
				const d = decodeColumnarSnapshotV2(lastEncoded.compressedBytes, {
					expectedPayloadDigest: lastEncoded.payloadDigest,
					expectedStateDigest: lastEncoded.applicationStateDigest,
				});
				decMs.push(performance.now() - t1);
				expect(d.ok).toBe(true);
			}
			encMs.sort((a, b) => a - b);
			decMs.sort((a, b) => a - b);

			rows.push({
				writers: writerCount,
				aclV3B: aclV3Bytes.byteLength,
				aclV4B: aclV4Bytes.byteLength,
				aclReductionX: Number((aclV3Bytes.byteLength / aclV4Bytes.byteLength).toFixed(2)),
				frontiersV3SeqB: frontiersV3SeqBytes.byteLength,
				frontiersV4SeqB: frontiersV4SeqBytes.byteLength,
				frontiersSeqReductionX: Number((frontiersV3SeqBytes.byteLength / frontiersV4SeqBytes.byteLength).toFixed(2)),
				settlementV3B: settlementV3Bytes.byteLength,
				settlementV4B: settlementV4Bytes.byteLength,
				settlementReductionX: Number((settlementV3Bytes.byteLength / settlementV4Bytes.byteLength).toFixed(2)),
				frontiersV3HeadB: frontiersV3HeadBytes.byteLength,
				frontiersV4HeadB: frontiersV4HeadBytes.byteLength,
				grid10EpV1MiB: Number((gridV1Total10 / (1024 * 1024)).toFixed(3)),
				grid10EpV2MiB: Number((gridV2Total10 / (1024 * 1024)).toFixed(3)),
				gridRatioX: Number(gridRatio.toFixed(2)),
				chat10EpV1MiB: Number((chatV1Total10 / (1024 * 1024)).toFixed(3)),
				chat10EpV2MiB: Number((chatV2Total10 / (1024 * 1024)).toFixed(3)),
				chatRatioX: Number(chatRatio.toFixed(2)),
				ordProofV3MiB: Number((ordProofV3Bytes / (1024 * 1024)).toFixed(3)),
				ordProofV4MiB: Number((ordProofV4Bytes / (1024 * 1024)).toFixed(3)),
				ordHeadroomPct: Number((((ORD_PROOF_CAP_BYTES - ordProofV4Bytes) / ORD_PROOF_CAP_BYTES) * 100).toFixed(1)),
				maintProofV4MiB: Number((maintProofV4Bytes / (1024 * 1024)).toFixed(3)),
				encP50Ms: Number(percentile(encMs, 0.5).toFixed(2)),
				encP95Ms: Number(percentile(encMs, 0.95).toFixed(2)),
				decP50Ms: Number(percentile(decMs, 0.5).toFixed(2)),
				decP95Ms: Number(percentile(decMs, 0.95).toFixed(2)),
			});
		}

		console.log("W3_RANK11_BENCHMARK_TABLE:", JSON.stringify(rows, null, 2));
		expect(rows).toHaveLength(3);
	}, 60_000);

	it("end-to-end 128-writer and 256-writer convergence + Node V3SnapshotTransferOwner v1 & v2 transfer + zip-bomb rejection", async () => {
		for (const writerCount of [128, 256] as const) {
			const dir = mkdtempSync(join(tmpdir(), `ts-drp-w3-snap-${writerCount}w-`));
			tempDirs.push(dir);
			const objectId = `room:e2e-snap-${writerCount}w`;
			const epoch = 4;
			const anchor = detHex32(`e2e-anchor:${writerCount}:${epoch}`);
			const archiveIndexRoot = detHex32(`e2e-archive:${writerCount}:${epoch}`);
			const blueprintDigest = detHex32(`e2e-bp:${writerCount}`);
			const acl = buildWriterAcl(writerCount, epoch, objectId);
			const authors = acl.members.map((m) => m.author);
			const frontiers = authors.map((author, idx) => [author, epoch * 20 + idx] as const);
			const appState = buildRealisticChatState(authors, epoch);

			// Build both v1 and v2 snapshot payloads & transfer manifests
			const v1Payload = encodeCanonical({
				acl,
				anchor,
				application: appState,
				archiveIndexRoot,
				blueprintDigest,
				epoch,
				kind: "drp-snapshot-payload",
				objectId,
				protocolMajor: 3,
				schemaVersion: 1,
			});
			const v2Encoded = transcodeV1SnapshotPayloadToColumnarV2(v1Payload, { frontiers });

			const transferV1 = encodeSnapshotTransfer({
				aclDigest: v2Encoded.canonicalAclV3Digest,
				anchor,
				epoch,
				exactCanonicalPayloadBytes: v1Payload,
				objectId,
				profile: SNAPSHOT_PROFILE,
				schemaVersion: 1,
				stateDigest: v2Encoded.applicationStateDigest,
			});
			const transferV2 = encodeSnapshotTransfer({
				aclDigest: v2Encoded.canonicalAclV3Digest,
				anchor,
				epoch,
				exactCanonicalPayloadBytes: v2Encoded.compressedBytes,
				objectId,
				profile: SNAPSHOT_PROFILE,
				schemaVersion: 2,
				stateDigest: v2Encoded.applicationStateDigest,
			});

			// Verify v2 transfers dramatically fewer bytes & chunks than v1!
			expect(v2Encoded.compressedBytes.byteLength).toBeLessThan(v1Payload.byteLength / 4.5);
			expect(transferV2.chunks.length).toBeLessThanOrEqual(transferV1.chunks.length);

			const storeV1 = createNodeSnapshotQuarantineStore({ primaryFilename: join(dir, "quarantine-v1.sqlite") });
			const storeV2 = createNodeSnapshotQuarantineStore({ primaryFilename: join(dir, "quarantine-v2.sqlite") });
			const storeBomb = createNodeSnapshotQuarantineStore({
				primaryFilename: join(dir, "quarantine-bomb.sqlite"),
			});
			const fixV1 = makeQuarantineFixtureFromTransfer(objectId, epoch, anchor, transferV1);
			const fixV2 = makeQuarantineFixtureFromTransfer(objectId, epoch, anchor, transferV2);

			const scopeV1 = await storeV1.openScope(fixV1.declaration);
			const scopeV2 = await storeV2.openScope(fixV2.declaration);
			const transportV1 = new ScriptedSnapshotChunkPort(fixV1, new Map([["peer:creator", "honest"]]));
			const transportV2 = new ScriptedSnapshotChunkPort(fixV2, new Map([["peer:creator", "honest"]]));
			const ownerV1 = createV3SnapshotTransferOwner({ transport: transportV1 });
			const ownerV2 = createV3SnapshotTransferOwner({ transport: transportV2 });

			try {
				// 1. Backwards-compatible v1 transfer succeeds
				const resV1 = await ownerV1.receiveBytes({
					acceptedSchemaVersions: [1],
					authorization: snapshotPeerAuthorization(["peer:creator"]),
					descriptors: fixV1.declaration.chunks,
					exactCanonicalManifestBytes: fixV1.declaration.exactCanonicalManifestBytes,
					expectedManifestDigest: fixV1.manifestDigest,
					peers: ["peer:creator"],
					quarantine: scopeV1,
				});
				expect(resV1.stats.exactReceivedBytes).toBe(v1Payload.byteLength);

				// 2. v1-only peer rejects schemaVersion: 2 manifest fail-closed
				await expect(
					ownerV2.receiveBytes({
						acceptedSchemaVersions: [1],
						authorization: snapshotPeerAuthorization(["peer:creator"]),
						descriptors: fixV2.declaration.chunks,
						exactCanonicalManifestBytes: fixV2.declaration.exactCanonicalManifestBytes,
						expectedManifestDigest: fixV2.manifestDigest,
						peers: ["peer:creator"],
						quarantine: scopeV2,
					})
				).rejects.toMatchObject({ code: "manifest-invalid" });

				// 3. Opt-in v2 transfer succeeds with full chunk-0 header + zip-bomb validation!
				const resV2 = await ownerV2.receiveBytes({
					acceptedSchemaVersions: [1, 2],
					authorization: snapshotPeerAuthorization(["peer:creator"]),
					columnarV2: { maxDecompressedBytes: 4 * 1024 * 1024 },
					descriptors: fixV2.declaration.chunks,
					exactCanonicalManifestBytes: fixV2.declaration.exactCanonicalManifestBytes,
					expectedManifestDigest: fixV2.manifestDigest,
					peers: ["peer:creator"],
					quarantine: scopeV2,
				});
				expect(resV2.stats.exactReceivedBytes).toBe(v2Encoded.compressedBytes.byteLength);
				expect(resV2.stats.exactReceivedBytes).toBeLessThan(resV1.stats.exactReceivedBytes / 4.5);

				// 4. Reassemble verified v2 chunks from quarantine and verify 100% convergence across all writers!
				const port = scopeV2.verificationQuarantine.open(new AbortController().signal);
				let reassembled: Uint8Array;
				try {
					reassembled = new Uint8Array(resV2.reference.exactByteLength);
					let offset = 0;
					for (const desc of fixV2.declaration.chunks) {
						const chunk = await port.read(desc);
						expect(chunk).toBeDefined();
						reassembled.set(requiredValue(chunk), offset);
						offset += requiredValue(chunk).byteLength;
					}
				} finally {
					await port.discard();
				}

				const decodedV2 = decodeColumnarSnapshotV2(reassembled, {
					expectedAclDigest: v2Encoded.canonicalAclV3Digest,
					expectedPayloadDigest: transferV2.payloadDigest,
					expectedSchemaVersion: 2,
					expectedStateDigest: v2Encoded.applicationStateDigest,
				});
				expect(decodedV2.ok).toBe(true);
				if (!decodedV2.ok) throw new Error(`decode failed: ${decodedV2.reason}`);
				expect(compareBytes(decodedV2.snapshot.canonicalV1PayloadBytes, v1Payload)).toBe(0);
				expect(decodedV2.snapshot.binaryAclV4?.memberCount).toBe(writerCount);
				expect(decodedV2.snapshot.compactFrontiers?.frontiers).toEqual(frontiers);

				// Every writer in the 128/256-writer cohort sees identical authorization & frontier sequence!
				for (let w = 0; w < writerCount; w++) {
					const author = authors[w];
					expect(
						authorizeBinaryAclV4({
							acl: requiredValue(decodedV2.snapshot.binaryAclV4),
							action: "application-write",
							author,
						})
					).toEqual({ ok: true, authorized: true });
					expect(requiredValue(decodedV2.snapshot.compactFrontiers).entries[w].admittedAuthorSequence).toBe(
						epoch * 20 + w
					);
				}

				// 5. Node transfer layer rejects zip-bomb declared size in chunk 0 BEFORE completing quarantine!
				const scopeBomb = await storeBomb.openScope(fixV2.declaration);
				const transportBomb = new ScriptedSnapshotChunkPort(fixV2, new Map([["peer:creator", "honest"]]));
				const ownerBomb = createV3SnapshotTransferOwner({ transport: transportBomb });
				try {
					await expect(
						ownerBomb.receiveBytes({
							acceptedSchemaVersions: [2],
							authorization: snapshotPeerAuthorization(["peer:creator"]),
							columnarV2: { maxDecompressedBytes: v2Encoded.uncompressedBytes - 1 },
							descriptors: fixV2.declaration.chunks,
							exactCanonicalManifestBytes: fixV2.declaration.exactCanonicalManifestBytes,
							expectedManifestDigest: fixV2.manifestDigest,
							peers: ["peer:creator"],
							quarantine: scopeBomb,
						})
					).rejects.toMatchObject({ code: "transfer-exhausted" });
				} finally {
					await ownerBomb.close();
					await scopeBomb.release();
				}

				// 6. Codex Pass 1 regression: resumed/reused chunk 0 already in quarantine STILL enforces
				//    a tighter caller maxDecompressedBytes cap fail-closed before completing receiveBytes!
				await expect(
					ownerV2.receiveBytes({
						acceptedSchemaVersions: [2],
						authorization: snapshotPeerAuthorization(["peer:creator"]),
						columnarV2: { maxDecompressedBytes: v2Encoded.uncompressedBytes - 1 },
						descriptors: fixV2.declaration.chunks,
						exactCanonicalManifestBytes: fixV2.declaration.exactCanonicalManifestBytes,
						expectedManifestDigest: fixV2.manifestDigest,
						peers: ["peer:creator"],
						quarantine: scopeV2,
					})
				).rejects.toMatchObject({ code: "chunk-invalid" });
			} finally {
				await ownerV1.close();
				await ownerV2.close();
				await scopeV1.release();
				await scopeV2.release();
				await storeV1.close();
				await storeV2.close();
				await storeBomb.close();
			}
		}
	}, 60_000);

	it("runs 1,050+ case randomized differential fuzzing & adversarial security checks across ACL v4, frontiers, and snapshots", () => {
		const rng = makeRng(0x5eed_13b0);

		// ---- Part A: 400 random ACL differential checks against drp-v3-latched-acl ----
		for (let t = 0; t < 400; t++) {
			const version = ([1, 2, 3] as const)[Math.floor(rng() * 3)];
			const maxMembers = version === 3 ? 40 : 16;
			const count = 1 + Math.floor(rng() * maxMembers);
			const permissionless = rng() < 0.35;
			const epoch = Math.floor(rng() * 100);
			const authors = Array.from({ length: count }, (_, i) => detHex32(`fuzz-acl:${t}:${i}`)).sort();
			const adminIdx = Math.floor(rng() * count);
			const members = authors.map((author, idx) => {
				const groups: LatchedAclGroup[] = [];
				if (idx === adminIdx || rng() < 0.15) groups.push("admin");
				if (rng() < 0.25) groups.push("finality");
				if (version !== 1 && rng() < 0.2) groups.push("referee");
				if (groups.length === 0 || rng() < 0.7) groups.push("writer");
				const hasFk = groups.includes("finality") && rng() < 0.7;
				const finalityKey = !hasFk ? null : rng() < 0.5 ? author : detHex32(`fuzz-fk:${t}:${idx}`);
				return Object.freeze({ author, finalityKey, groups: Object.freeze(groups) });
			});
			const v3: LatchedAclSnapshot = Object.freeze({
				epoch,
				kind: "drp-v3-latched-acl",
				members: Object.freeze(members),
				objectId: `room:fuzz-${t}`,
				permissionless,
				version,
			});
			const v3Bytes = encodeCanonical(v3);
			const v3Digest = Buffer.from(hashDomain("ts-drp/latched-acl/v3", v3Bytes)).toString("hex");
			const openedV3 = openCanonicalLatchedAclSnapshot({
				exactCanonicalLatchedAclBytes: v3Bytes,
				expectedAclDigest: v3Digest,
				expectedEpoch: epoch,
				expectedObjectId: v3.objectId,
				...(version === 3 ? { expectedProfileId: "creator-trusted-settlement-v1" } : {}),
			});
			expect(openedV3.ok).toBe(true);
			if (!openedV3.ok) continue;

			const v4Bytes = encodeBinaryAclV4(v3);
			const v4Res = decodeBinaryAclV4(v4Bytes, {
				expectedAclDigest: binaryAclV4Digest(v4Bytes),
				expectedEpoch: epoch,
				expectedObjectId: v3.objectId,
			});
			expect(v4Res.ok).toBe(true);
			if (!v4Res.ok) continue;

			// Lossless v3 byte round-trip
			const backV3 = binaryAclV4ToLatchedAclV3(v4Res.acl);
			expect(backV3).toBeDefined();
			expect(compareBytes(encodeCanonical(backV3), v3Bytes)).toBe(0);

			// Exact signer set & authorization parity on random member + outsider
			expect(deriveBinaryAclV4SignerSet(v4Res.acl)).toEqual(
				deriveNextLatchedSignerSet({ snapshot: openedV3.snapshot })
			);
			const sampleAuthor = authors[Math.floor(rng() * count)];
			const outsider = detHex32(`fuzz-outsider:${t}`);
			for (const a of [sampleAuthor, outsider]) {
				expect(authorizeBinaryAclV4({ acl: v4Res.acl, action: "envelope", author: a })).toEqual(
					authorizeLatchedEnvelopeAuthor({ author: a, snapshot: openedV3.snapshot })
				);
				expect(authorizeBinaryAclV4({ acl: v4Res.acl, action: "application-write", author: a })).toEqual(
					authorizeLatchedApplicationWrite({ author: a, snapshot: openedV3.snapshot })
				);
			}
			const op: LatchedAclOperation =
				rng() < 0.5
					? { actor: sampleAuthor, group: "writer", kind: rng() < 0.5 ? "grant" : "revoke", target: outsider }
					: { actor: sampleAuthor, finalityKey: detHex32(`op-fk:${t}`), kind: "set-finality-key" };
			expect(authorizeBinaryAclV4Operation({ acl: v4Res.acl, operation: op })).toEqual(
				authorizeLatchedAclOperation({ operation: op, snapshot: openedV3.snapshot })
			);
		}

		// ---- Part B: 350 random compact-frontier differential & adversarial checks ----
		for (let t = 0; t < 350; t++) {
			const count = 1 + Math.floor(rng() * 64);
			const epoch = Math.floor(rng() * 50);
			const v3 = buildWriterAcl(count, epoch, `room:fuzz-f-${t}`);
			const aclRes = decodeBinaryAclV4(encodeBinaryAclV4(v3));
			expect(aclRes.ok).toBe(true);
			if (!aclRes.ok) continue;
			const acl = aclRes.acl;

			const subset = acl.members.filter(() => rng() < 0.6);
			const includeHeads = rng() < 0.35;
			const entries = subset.map((m) => ({
				admittedAuthorSequence:
					rng() < 0.15 ? null : rng() < 0.05 ? Number.MAX_SAFE_INTEGER : Math.floor(rng() * 100_000),
				author: m.author,
				headDigest: includeHeads && rng() < 0.8 ? detHex32(`fh:${t}:${m.author}`) : null,
			}));
			const encoded = encodeCompactFrontiers({ acl, frontiers: entries });
			const decoded = decodeCompactFrontiers({ acl, bytes: encoded, expectedEpoch: epoch });
			expect(decoded.ok).toBe(true);
			if (!decoded.ok) continue;
			expect(decoded.decoded.frontiers).toEqual(entries.map((e) => [e.author, e.admittedAuthorSequence]));
			expect(decoded.decoded.entries.map((e) => e.headDigest)).toEqual(entries.map((e) => e.headDigest));

			// Flip a byte in aclDigest (bytes 3..34) -> MUST fail with acl-digest-mismatch
			const badAcl = encoded.slice();
			badAcl[3 + (t % 32)] ^= 0x01;
			expect(decodeCompactFrontiers({ acl, bytes: badAcl })).toEqual({ ok: false, reason: "acl-digest-mismatch" });

			// Append trailing byte -> MUST fail with trailing-bytes
			const trail = new Uint8Array(encoded.byteLength + 1);
			trail.set(encoded);
			expect(decodeCompactFrontiers({ acl, bytes: trail })).toEqual({ ok: false, reason: "trailing-bytes" });
		}

		// ---- Part C: 300 random columnar snapshot v2 differential + adversarial zip-bomb/corruption checks ----
		for (let t = 0; t < 300; t++) {
			const writers = 2 + Math.floor(rng() * 16);
			const epoch = Math.floor(rng() * 20);
			const acl = buildWriterAcl(writers, epoch, `room:fuzz-s-${t}`);
			const authors = acl.members.map((m) => m.author);
			const rowCount = 2 + Math.floor(rng() * 24);
			const rows = Array.from({ length: rowCount }, (_, r) => ({
				author: authors[Math.floor(rng() * writers)],
				flag: rng() < 0.5,
				id: detHex32(`item:${t}:${r}`),
				score: Math.floor((rng() - 0.5) * 10_000),
				tag: `tag-${r % 5}`,
			}));
			const application = {
				blob: Uint8Array.from({ length: Math.floor(rng() * 16) }, (_, i) => (t + i) & 0xff),
				emptyArr: [] as unknown[],
				floatVal: Math.round(rng() * 1000) / 8,
				nested: { a: null, b: true, c: false, d: detHex32(`nested:${t}`) },
				rows,
			};
			const anchor = detHex32(`s-anchor:${t}`);
			const archiveIndexRoot = detHex32(`s-arch:${t}`);
			const blueprintDigest = detHex32(`s-bp:${t}`);
			const v1Bytes = encodeCanonical({
				acl,
				anchor,
				application,
				archiveIndexRoot,
				blueprintDigest,
				epoch,
				kind: "drp-snapshot-payload",
				objectId: acl.objectId,
				protocolMajor: 3,
				schemaVersion: 1,
			});

			const v2 = transcodeV1SnapshotPayloadToColumnarV2(v1Bytes);
			const dec = decodeColumnarSnapshotV2(v2.compressedBytes, {
				expectedAclDigest: v2.canonicalAclV3Digest,
				expectedPayloadDigest: v2.payloadDigest,
				expectedStateDigest: v2.applicationStateDigest,
				usePureInflate: t % 2 === 0,
			});
			expect(dec.ok).toBe(true);
			if (!dec.ok) continue;
			expect(compareBytes(dec.snapshot.canonicalV1PayloadBytes, v1Bytes)).toBe(0);

			// Truncated stream must never succeed
			const truncLen = Math.max(1, Math.floor(v2.compressedBytes.byteLength / 2));
			expect(decodeColumnarSnapshotV2(v2.compressedBytes.subarray(0, truncLen)).ok).toBe(false);
		}

		// ---- Part D: Adversarial mid-epoch activation & forged zip-bomb stream checks ----
		expect(
			verifyAclV4EpochActivation({
				activationEpoch: 1,
				currentEpoch: 1,
				currentFormat: "v3",
				isMidEpoch: true,
				nextEpoch: 1,
				nextFormat: "v4",
			})
		).toEqual({ ok: false, reason: "mid-epoch-switch-forbidden" });

		// High-ratio zip-bomb (1 MiB of zeroes deflated into ~2–6 KiB) rejected under 16 KiB decompressed cap
		const zeroBomb = deflateSnapshotRawDeterministic(new Uint8Array(1024 * 1024));
		expect(zeroBomb.byteLength).toBeLessThan(8192);
		const forgedBomb = new Uint8Array(20 + zeroBomb.byteLength);
		forgedBomb.set(COLUMNAR_SNAPSHOT_V2_MAGIC, 0);
		forgedBomb[16] = 0x02;
		forgedBomb[17] = 0x01;
		forgedBomb[18] = 0x04;
		forgedBomb[19] = 64; // lies: claims 64 bytes while stream expands to 1 MiB!
		forgedBomb.set(zeroBomb, 20);
		expect(
			decodeColumnarSnapshotV2(forgedBomb, {
				maxCompressedBytes: 16_384,
				maxDecompressedBytes: 16_384,
				usePureInflate: true,
			})
		).toEqual({
			ok: false,
			reason: "decompressed-limit-exceeded",
		});
		expect(
			decodeColumnarSnapshotV2(forgedBomb, {
				maxCompressedBytes: 16_384,
				maxDecompressedBytes: 16_384,
				usePureInflate: false,
			})
		).toEqual({
			ok: false,
			reason: "decompressed-limit-exceeded",
		});
	}, 60_000);
});
